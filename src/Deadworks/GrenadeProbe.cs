using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string KelvinGrenade = "ability_ice_grenade";
    private const string GrenadeSlow = ModifierNames.ability_ice_grenade__kelvin_ice_grenade_slow;
    private const int GrenadeCharges = 2;
    private const float GrenadeCastInterval = 7;
    private const float MovementSlowFloor = 80;
    private (uint Caster, uint Target)? _grenadeCast;
    private float? _grenadeDamage;
    private int _grenadeConfirmSlot = -1;
    private (CCitadelPlayerPawn Pawn, Vector3 Goal)? _grenadeWalk;

    private static AbilityValue[] GrenadeValues(GrenadeStatRoll roll) =>
    [
        new("Damage", 60, roll.Damage),
        new("AbilityCooldown", 30, roll.Recharge),
        new("SlowPercent", 32, roll.SlowPercent),
        new("SlowDuration", 4, roll.SlowDuration),
    ];

    private void StartGrenadeProbe(CCitadelPlayerPawn target, CCitadelPlayerPawn kelvin, CCitadelBaseAbility ability,
        GrenadeStatRoll roll)
    {
        var train = _trainOrUpgrade.Value ?? throw new InvalidOperationException("Native progression is unavailable.");
        var definition = ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() ??
            throw new InvalidOperationException("Kelvin's native grenade has no VData.");
        var slots = SignatureSlots.Select(slot => kelvin.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle).ToArray();
        if (ability.IsUnlocked || slots.Any(slot => slot is null))
            throw new InvalidOperationException("Kelvin's fresh native slots are unavailable.");

        var changes = ApplyAbilityValues(definition, GrenadeValues(roll), "grenade");
        CBaseModifier? targetHealth = null;
        void Restore()
        {
            RestoreAbilityValues(changes);
            if (targetHealth is not null && target.IsValid) target.RemoveModifier(targetHealth);
            _grenadeCast = null;
            _grenadeWalk = null;
            _swapAim = null;
            _wardenCastSlot = -1;
            _grenadeConfirmSlot = -1;
        }

        try
        {
            var requiredHealth = (int)MathF.Ceiling(2 * roll.Damage + 31);
            if (requiredHealth > target.Health)
            {
                targetHealth = target.AddModifier(ModifierNames.upgrade_health__modifier_intrinsic_base,
                    new Dictionary<string, float> { [AbilityProperties.BonusHealth] = requiredHealth - target.Health });
                if (targetHealth is null) throw new InvalidOperationException("The grenade probe target needs more health.");
                target.Heal(requiredHealth);
            }
            kelvin.SetCurrency(ECurrencyType.EAbilityUnlocks, 1);
            train(kelvin.Handle, ability.Handle);
            if (!ability.IsUnlocked || kelvin.GetCurrency(ECurrencyType.EAbilityUnlocks) != 0)
                throw new InvalidOperationException("Native Ice Grenade training did not debit one unlock.");

            ability.ResetCooldown();
            PositionSwapBots(target, kelvin);
            Timer.Once(TimeSpan.FromMilliseconds(250), () =>
            {
                ProbeGrenadeCast(target, kelvin, ability, "learned", roll.Damage, roll.Recharge, roll.SlowDuration, null, Restore, () =>
                {
                    target.RemoveModifier(GrenadeSlow);
                    ability.ResetCooldown();
                    kelvin.SetCurrency(ECurrencyType.EAbilityPoints, 3);
                    train(kelvin.Handle, ability.Handle);
                    train(kelvin.Handle, ability.Handle);
                    if (ability.UpgradeBits != 7 || kelvin.GetCurrency(ECurrencyType.EAbilityPoints) != 0)
                        throw new InvalidOperationException("Ice Grenade's two native upgrades did not debit three points.");
                    ProbeGrenadeCast(target, kelvin, ability, "tier2", roll.Damage + 30, roll.Recharge - 10,
                        roll.SlowDuration, roll.SlowPercent, Restore, () =>
                        {
                            Restore();
                            var current = SignatureSlots.Select(slot => kelvin.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle);
                            if (!slots.SequenceEqual(current) || !AbilityValuesRestored(changes))
                                Fail("Ice Grenade probe changed native slots or failed to restore base values.");
                            else Log("diagnostic-complete profile=grenade-stats");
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

    private void ProbeGrenadeCast(CCitadelPlayerPawn target, CCitadelPlayerPawn kelvin, CCitadelBaseAbility ability,
        string phase, float damage, float recharge, float slowDuration, float? measureSlow, Action restore, Action complete)
    {
        if (ability.MaxCharges != GrenadeCharges || ability.RemainingCharges != GrenadeCharges)
            throw new InvalidOperationException($"Ice Grenade has no full native charge pool during {phase}.");

        var state = ability.AsSchema<Schema.CCitadelBaseAbility>();
        _grenadeCast = (kelvin.EntityHandle, target.EntityHandle);
        _grenadeDamage = null;
        _wardenCastSlot = kelvin.Controller?.Slot ?? -1;
        var castDeadline = GlobalVars.CurTime + 3;
        float? replenishAt = null;
        float? observedRecharge = null;
        float? castInterval = null;
        float? observedSlow = null;
        var castConfirmed = false;
        const float slowedWalkTime = 0.75f;
        const float normalWalkTime = 1.5f;
        var measureMovement = measureSlow.HasValue && slowDuration >= 1.25f;
        var walkStarted = 0f;
        var walkPeak = 0f;
        float? slowedSpeed = null;
        var slowWalkStarted = false;
        Timer.Sequence(step =>
        {
            try
            {
                var now = GlobalVars.CurTime;
                if (!target.IsValid || !kelvin.IsValid || !ability.IsValid)
                    throw new InvalidOperationException($"Ice Grenade probe lost a live entity during {phase}.");

                if (!castConfirmed && kelvin.AbilityComponent.AsSchema<Schema.CCitadelAbilityComponent>()
                    .m_hSelectedAbility?.EntityHandle == ability.EntityHandle)
                {
                    _grenadeConfirmSlot = kelvin.Controller?.Slot ?? -1;
                    castConfirmed = true;
                }
                if (replenishAt is null && ability.RemainingCharges == GrenadeCharges - 1)
                {
                    replenishAt = state.m_flChargeRechargeEnd;
                    observedRecharge = state.m_flChargeRechargeEnd.Value - state.m_flChargeRechargeStart.Value;
                    castInterval = ability.CooldownEnd - ability.CooldownStart;
                    Log(FormattableString.Invariant($"grenade-charge-spent phase={phase} remaining={ability.RemainingCharges} recharge={observedRecharge:F3} cooldown={castInterval:F3}"));
                }
                if (observedSlow is null && target.ModifierProp?.Modifiers.FirstOrDefault(modifier =>
                    modifier.SubclassVData?.Name == GrenadeSlow) is { } slow)
                    observedSlow = slow.AsSchema<Schema.CBaseModifier>().m_flDuration;

                if (_grenadeDamage is not float observed || observedSlow is not float duration || replenishAt is not float due)
                {
                    if (now > castDeadline)
                        throw new InvalidOperationException($"Ice Grenade probe missed an expected result during {phase}: confirmed={castConfirmed}, damage={_grenadeDamage}, slow={observedSlow}, remaining={ability.RemainingCharges}, recharge={observedRecharge}.");
                    return step.Wait(1.Ticks());
                }
                if (MathF.Abs(observed - damage) > 0.02f || MathF.Abs(duration - slowDuration) > 0.02f ||
                    MathF.Abs(observedRecharge!.Value - recharge) > 0.02f || MathF.Abs(castInterval!.Value - GrenadeCastInterval) > 0.02f)
                {
                    Log(FormattableString.Invariant($"grenade-cast phase={phase} damage={observed:F3}/{damage:F3} slow={duration:F3}/{slowDuration:F3} recharge={observedRecharge:F3}/{recharge:F3} cast-interval={castInterval:F3}/{GrenadeCastInterval:F3}"));
                    throw new InvalidOperationException($"Ice Grenade damage, slow, recharge or cast interval differed during {phase}.");
                }

                if (measureMovement)
                {
                    if (!slowWalkStarted)
                    {
                        _grenadeWalk = (target, target.Position + Vector3.UnitY * 500);
                        walkStarted = now;
                        slowWalkStarted = true;
                        return step.Wait(1.Ticks());
                    }
                    // The second sample reverses along the same path, avoiding a teleport between samples.
                    var alongPath = slowedSpeed is null ? target.AbsVelocity.Y : -target.AbsVelocity.Y;
                    walkPeak = Math.Max(walkPeak, alongPath);
                    if (now < walkStarted + (slowedSpeed is null ? slowedWalkTime : normalWalkTime))
                        return step.Wait(1.Ticks());
                    if (slowedSpeed is null)
                    {
                        if (!target.RemoveModifier(GrenadeSlow))
                            throw new InvalidOperationException("The grenade slow expired before the movement sample.");
                        slowedSpeed = walkPeak;
                        walkPeak = 0;
                        _grenadeWalk = (target, target.Position - Vector3.UnitY * 500);
                        walkStarted = now;
                        return step.Wait(1.Ticks());
                    }
                    _grenadeWalk = null;
                    // Deadlock applies the percentage only to the speed above its slow floor.
                    var expectedSpeed = walkPeak - (walkPeak - MovementSlowFloor) * measureSlow!.Value / 100;
                    Log(FormattableString.Invariant($"grenade-slow-movement normal={walkPeak:F3} slowed={slowedSpeed:F3}/{expectedSpeed:F3} floor={MovementSlowFloor} rolled-percent={measureSlow:F3}"));
                    if (walkPeak <= MovementSlowFloor || MathF.Abs(slowedSpeed.Value - expectedSpeed) > 0.75f)
                        throw new InvalidOperationException("Ice Grenade's measured movement reduction differed from the roll.");
                    measureMovement = false;
                }

                // Long recharges are verified by their scheduled end. Short rolls also exercise actual recovery.
                var waitForCharge = recharge <= 30;
                if (waitForCharge && ability.RemainingCharges < GrenadeCharges)
                {
                    if (now > due + 1) throw new InvalidOperationException($"Ice Grenade charge did not replenish during {phase}.");
                    return step.Wait(1.Ticks());
                }
                if (waitForCharge && (ability.RemainingCharges != GrenadeCharges || now < due - 0.05f))
                    throw new InvalidOperationException($"Ice Grenade replenished its charge at the wrong time during {phase}.");
                Log(FormattableString.Invariant($"grenade-cast phase={phase} damage={observed:F3}/{damage:F3} slow={duration:F3}/{slowDuration:F3} recharge={observedRecharge:F3}/{recharge:F3} cast-interval={castInterval:F3} replenished={waitForCharge}"));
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

    private bool MoveGrenadeProbeTarget(ProcessUsercmdsEvent input)
    {
        if (_grenadeWalk is not { } walk || !walk.Pawn.IsValid || input.PlayerSlot != walk.Pawn.Controller?.Slot)
            return false;
        foreach (var command in input.Usercmds)
            Bots.SetMoveInput(command, walk.Pawn, walk.Goal, lookAt: walk.Goal);
        return true;
    }

    private void CaptureGrenadeHit(TakeDamageEvent damage)
    {
        if (_grenadeCast is { } pair && damage.Entity.EntityHandle == pair.Target &&
            damage.Info.Attacker?.EntityHandle == pair.Caster && damage.Info.Ability?.SubclassVData?.Name == KelvinGrenade)
            _grenadeDamage = damage.Info.Damage;
    }
}
