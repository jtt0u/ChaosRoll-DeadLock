using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string FlaskDebuff = ModifierNames.ability_warden_crowd_control__modifier_warden_crowd_control_debuff;
    private (uint Caster, uint Target)? _flaskCast;
    private float? _flaskDamage;

    private static AbilityValue[] FlaskValues(FlaskStatRoll roll) =>
    [
        new("Damage", 60, roll.Damage),
        new("AbilityCooldown", 12, roll.Cooldown),
        new("WeaponPowerDebuff", -30, roll.WeaponPowerDebuff),
        new("DebuffDuration", 7, roll.DebuffDuration),
    ];

    private void StartFlaskProbe(CCitadelPlayerPawn target, CCitadelPlayerPawn warden, CCitadelBaseAbility ability,
        FlaskStatRoll roll)
    {
        var definition = ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() ??
            throw new InvalidOperationException("Warden's native Flask has no VData.");
        var train = _trainOrUpgrade.Value ?? throw new InvalidOperationException("Native progression is unavailable.");
        var nativeSlots = SignatureSlots.Select(slot =>
            warden.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle).ToArray();
        if (nativeSlots.Any(handle => handle is null) || ability.IsUnlocked)
            throw new InvalidOperationException("The Flask probe requires Warden's fresh native loadout.");

        var changes = ApplyAbilityValues(definition, FlaskValues(roll), "flask");
        CBaseModifier? targetHealth = null;
        void Restore()
        {
            RestoreAbilityValues(changes);
            if (targetHealth is not null && target.IsValid) target.RemoveModifier(targetHealth);
            _flaskCast = null;
            _swapAim = null;
            _wardenCastSlot = -1;
        }

        try
        {
            var requiredHealth = (int)MathF.Ceiling(2 * roll.Damage + 36);
            var extraHealth = requiredHealth - target.Health;
            if (extraHealth > 0)
            {
                targetHealth = target.AddModifier(ModifierNames.upgrade_health__modifier_intrinsic_base,
                    new Dictionary<string, float> { [AbilityProperties.BonusHealth] = extraHealth });
                if (targetHealth is null) throw new InvalidOperationException("The Flask probe target needs more health.");
                target.Heal(requiredHealth);
            }
            warden.SetCurrency(ECurrencyType.EAbilityUnlocks, 1);
            train(warden.Handle, ability.Handle);
            if (!ability.IsUnlocked || warden.GetCurrency(ECurrencyType.EAbilityUnlocks) != 0)
                throw new InvalidOperationException("Native Flask training did not spend one unlock.");
            PositionSwapBots(target, warden);
            Timer.Once(TimeSpan.FromMilliseconds(250), () =>
            {
                ProbeFlaskCast(target, warden, ability, "learned", roll.Damage, roll.Cooldown, roll.DebuffDuration, Restore, () =>
                {
                    target.RemoveModifier(FlaskDebuff);
                    ability.ResetCooldown();
                    warden.SetCurrency(ECurrencyType.EAbilityPoints, 8);
                    for (var tier = 0; tier < 3; tier++) train(warden.Handle, ability.Handle);
                    if (ability.UpgradeBits != 15 || warden.GetCurrency(ECurrencyType.EAbilityPoints) != 0)
                        throw new InvalidOperationException("Native Flask upgrades did not spend eight ability points across three tiers.");
                    ProbeFlaskCast(target, warden, ability, "tier3", roll.Damage + 35, roll.Cooldown - 7, roll.DebuffDuration, Restore, () =>
                    {
                        void Finish()
                        {
                            Restore();
                            if (!SignatureSlots.Select(slot =>
                                warden.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle).SequenceEqual(nativeSlots))
                                Fail("Warden's native slots changed during the Flask probe.");
                            else if (!AbilityValuesRestored(changes))
                                Fail("The probe did not restore Flask's base properties.");
                            else Log("diagnostic-complete profile=flask-stats");
                        }

                        if (roll.DebuffDuration >= 4)
                            ProbeFlaskWeaponDebuff(target, warden, roll.WeaponPowerDebuff - 25, Restore, Finish);
                        else
                        {
                            Log("flask-weapon-debuff-measurement-skipped short-duration");
                            Finish();
                        }
                    });
                });
            }).CancelOnMapChange();
        }
        catch
        {
            Restore();
            throw;
        }
    }

    private void ProbeFlaskWeaponDebuff(CCitadelPlayerPawn shooter, CCitadelPlayerPawn target, float percent,
        Action restore, Action complete)
    {
        ObserveShot(shooter, target, reduced =>
        {
            if (reduced.Damage is not float reducedDamage || shooter.ModifierProp?.HasModifier(FlaskDebuff) != true)
            {
                restore();
                Fail("No control shot landed during the Flask debuff.");
                return;
            }
            shooter.RemoveModifier(FlaskDebuff);
            ObserveShot(shooter, target, baseline =>
            {
                if (baseline.Damage is not float normalDamage || MathF.Abs(reduced.Distance - baseline.Distance) > 32)
                {
                    restore();
                    Fail("The control shots for the Flask debuff could not be compared.");
                    return;
                }
                var expected = normalDamage * (1 + percent / 100);
                Log(FormattableString.Invariant($"flask-weapon-debuff rolled-percent={percent:F3} stock-shot={normalDamage:F3} reduced-shot={reducedDamage:F3}/{expected:F3}"));
                if (MathF.Abs(reducedDamage - expected) > 0.02f)
                {
                    restore();
                    Fail("Weapon damage during the Flask debuff did not match the roll.");
                    return;
                }
                complete();
            });
        });
    }

    private void ProbeFlaskCast(CCitadelPlayerPawn target, CCitadelPlayerPawn warden, CCitadelBaseAbility ability,
        string phase, float damage, float cooldown, float duration, Action restore, Action complete)
    {
        _flaskCast = (warden.EntityHandle, target.EntityHandle);
        _flaskDamage = null;
        _wardenCastSlot = warden.Controller?.Slot ?? -1;
        var deadline = GlobalVars.CurTime + 3;
        float? castCooldown = null;
        Timer.Sequence(step =>
        {
            try
            {
                if (!target.IsValid || !warden.IsValid || !ability.IsValid || GlobalVars.CurTime > deadline)
                    throw new InvalidOperationException($"No Flask hit and debuff observed during {phase}.");
                if (castCooldown is null && ability.IsOnCooldown)
                    castCooldown = ability.CooldownEnd - ability.CooldownStart;
                if (_flaskDamage is not float observed || castCooldown is not float elapsed ||
                    target.ModifierProp?.Modifiers.FirstOrDefault(modifier =>
                        modifier.SubclassVData?.Name == FlaskDebuff) is not { } debuff)
                    return step.Wait(1.Ticks());

                var debuffTime = debuff.AsSchema<Schema.CBaseModifier>().m_flDuration;
                Log(FormattableString.Invariant($"flask-cast phase={phase} bits={ability.UpgradeBits} damage={observed:F3}/{damage:F3} cooldown={elapsed:F3}/{cooldown:F3} debuff-duration={debuffTime:F3}/{duration:F3}"));
                if (MathF.Abs(observed - damage) > 0.02f || MathF.Abs(elapsed - cooldown) > 0.02f ||
                    MathF.Abs(debuffTime - duration) > 0.02f)
                    throw new InvalidOperationException($"Flask cast did not match the roll during {phase}.");
                complete();
            }
            catch (Exception exception)
            {
                restore();
                Fail(exception.Message);
            }
            return step.Done();
        }).CancelOnMapChange();
    }

    private void CaptureFlaskHit(TakeDamageEvent damage)
    {
        if (_flaskCast is { } pair && damage.Entity.EntityHandle == pair.Target &&
            damage.Info.Attacker?.EntityHandle == pair.Caster && damage.Info.Ability?.SubclassVData?.Name == WardenAbility)
            _flaskDamage = damage.Info.Damage;
    }

}
