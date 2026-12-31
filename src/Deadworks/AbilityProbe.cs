using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private static readonly EAbilitySlot[] OtherSignatureSlots = [EAbilitySlot.Signature2, EAbilitySlot.Signature3, EAbilitySlot.Signature4];
    private (CCitadelPlayerPawn Priest, CCitadelPlayerPawn Warden)? _swapAim;
    private bool _priestHitWarden;
    private bool _wardenHitPriest;
    private string?[]? _priestOtherAbilities;

    private static string?[] ReadOtherAbilities(CCitadelPlayerPawn priest) =>
        OtherSignatureSlots.Select(slot => priest.AbilityComponent.GetAbilityBySlot(slot)?.AbilityName).ToArray();

    private CCitadelBaseAbility SwapAbility(CCitadelPlayerPawn priest)
    {
        var otherAbilities = _priestOtherAbilities = ReadOtherAbilities(priest);
        if (otherAbilities.Any(string.IsNullOrEmpty))
            throw new InvalidOperationException("Priest's other signature slots were unavailable.");
        var original = priest.AbilityComponent.GetAbilityBySlot(FirstSlot)!;
        var originalName = original.AbilityName;
        if (!priest.RemoveAbility(original)) throw new InvalidOperationException("Could not remove Priest slot 1.");
        var added = priest.AddAbility(WardenAbility, (ushort)FirstSlot);
        var selected = priest.AbilityComponent.GetAbilityBySlot(FirstSlot);
        Log($"swap hero=hero_priest before={originalName} requested={WardenAbility} selected={selected?.AbilityName ?? "none"}");
        if (added is null || selected is not { IsValid: true, AbilityName: WardenAbility })
            throw new InvalidOperationException("Replacement did not occupy slot 1.");
        if (!otherAbilities.SequenceEqual(ReadOtherAbilities(priest)))
            throw new InvalidOperationException("Replacement changed another signature slot.");
        Log($"swap-other-slots abilities={string.Join(',', otherAbilities)}");
        return selected;
    }

    private void ProbeReplacementCast(CCitadelPlayerPawn priest, CCitadelBaseAbility replacement,
        CCitadelPlayerPawn warden, CCitadelBaseAbility native)
    {
        native.UpgradeBits |= 1;
        replacement.UpgradeBits |= 1;
        PositionSwapBots(priest, warden);
        var vdata = native.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>();
        Log($"swap-cast-request activation={vdata?.m_eAbilityActivation} targeting={vdata?.m_eAbilityTargetingLocation}");
        Timer.Once(TimeSpan.FromMilliseconds(250), () => QueueSwapCasts(priest, warden)).CancelOnMapChange();
        Timer.Once(TimeSpan.FromSeconds(3), () =>
        {
            if (!CheckSwapTimers(replacement, native, expected: 12, phase: "learned") ||
                !CheckSwapEffects(priest, warden, "learned")) return;
            native.ResetCooldown();
            replacement.ResetCooldown();
            native.UpgradeBits |= 0b1110;
            replacement.UpgradeBits |= 0b1110;
            _priestHitWarden = _wardenHitPriest = false;
            QueueSwapCasts(priest, warden);
            Timer.Once(TimeSpan.FromSeconds(3), () =>
            {
                _swapAim = null;
                if (!CheckSwapTimers(replacement, native, expected: 5, phase: "tier3") ||
                    !CheckSwapEffects(priest, warden, "tier3")) return;
                var active = IsAbilityBotProbe ? ProbeAbilityRebuild(priest, replacement) : replacement;
                if (active is not null) ProbeRespawn(priest, warden, active);
            }).CancelOnMapChange();
        }).CancelOnMapChange();
    }

    private CCitadelBaseAbility? ProbeAbilityRebuild(CCitadelPlayerPawn priest, CCitadelBaseAbility replacement)
    {
        var oldHandle = replacement.EntityHandle;
        var oldExpiry = replacement.CooldownEnd;
        var oldUpgrades = replacement.UpgradeBits;
        ObserveAbilityProgress(priest);
        priest.ResetHero();
        var restored = priest.AbilityComponent.GetAbilityBySlot(FirstSlot);
        if (restored is not { IsValid: true, AbilityName: WardenAbility, IsOnCooldown: true } ||
            restored.EntityHandle == oldHandle || restored.UpgradeBits != oldUpgrades ||
            MathF.Abs(restored.CooldownEnd - oldExpiry) > 0.02f)
        {
            Fail("Rebuilding Priest did not restore the generated slot, upgrades and active cooldown.");
            return null;
        }
        Log(FormattableString.Invariant($"ability-rebuild-verified upgrade-bits={oldUpgrades} remaining={oldExpiry - GlobalVars.CurTime:F3}"));
        return restored;
    }

    private void PositionSwapBots(CCitadelPlayerPawn priest, CCitadelPlayerPawn warden)
    {
        // These spawn coordinates were exercised against both bot roles on Midtown build 6913.
        priest.Teleport(new Vector3(-80, 0, 1004), velocity: Vector3.Zero);
        warden.Teleport(new Vector3(80, 0, 1004), velocity: Vector3.Zero);
        _swapAim = (priest, warden);
        Log($"swap-target-pair priest={priest.EntityIndex}@{priest.Position} warden={warden.EntityIndex}@{warden.Position}");
    }

    private bool CheckSwapEffects(CCitadelPlayerPawn priest, CCitadelPlayerPawn warden, string phase)
    {
        const string Debuff = ModifierNames.ability_warden_crowd_control__modifier_warden_crowd_control_debuff;
        var priestDebuff = priest.IsValid && priest.ModifierProp?.HasModifier(Debuff) == true;
        var wardenDebuff = warden.IsValid && warden.ModifierProp?.HasModifier(Debuff) == true;
        Log($"swap-effects phase={phase} priest-debuff={priestDebuff} warden-debuff={wardenDebuff}");
        if (priestDebuff && wardenDebuff && _priestHitWarden && _wardenHitPriest) return true;
        Fail($"The transferred flask and native control must both hit and apply a debuff at {phase}.");
        return false;
    }

    private void ProbeRespawn(CCitadelPlayerPawn priest, CCitadelPlayerPawn warden, CCitadelBaseAbility replacement)
    {
        if (!priest.IsValid || !warden.IsValid || priest.Controller is not { IsBot: true } owner)
        {
            Fail("Priest probe bot was unavailable for respawn.");
            return;
        }
        var upgradeBits = replacement.UpgradeBits;
        var soulsBefore = warden.GetCurrency(ECurrencyType.EGold);
        var start = GlobalVars.CurTime;
        using (var damage = new CTakeDamageInfo(priest.Health + 1000, attacker: warden, inflictor: warden))
        {
            damage.CitadelDamageType = ECitadelDamageType.Pure;
            priest.ApplyDamage(damage);
        }

        var sawDeath = false;
        Timer.Sequence(step =>
        {
            var elapsed = GlobalVars.CurTime - start;
            if (!owner.IsValid || elapsed > 45)
            {
                Fail("Priest's stock death or respawn did not complete in the probe window.");
                return step.Done();
            }
            var pawn = owner.GetHeroPawn();
            if (!sawDeath && pawn is { IsValid: true, IsAlive: false })
            {
                sawDeath = true;
                Log($"swap-death slot={owner.Slot} souls-before={soulsBefore} souls-after={warden.GetCurrency(ECurrencyType.EGold)}");
            }
            else if (sawDeath && pawn is { IsValid: true, IsAlive: true, Health: > 0 })
            {
                var slot = pawn.AbilityComponent.GetAbilityBySlot(FirstSlot);
                var otherSlotsPreserved = _priestOtherAbilities?.SequenceEqual(ReadOtherAbilities(pawn)) == true;
                Log(FormattableString.Invariant($"swap-respawn elapsed={elapsed:F3} health={pawn.Health} slot={slot?.AbilityName} upgrade-bits={slot?.UpgradeBits} expected-bits={upgradeBits} other-slots-preserved={otherSlotsPreserved}"));
                if (slot?.AbilityName == WardenAbility && slot.UpgradeBits == upgradeBits && otherSlotsPreserved)
                    Log($"diagnostic-complete profile={_session!.Profile}");
                else Fail("Respawn did not preserve the replaced ability and its upgrades.");
                return step.Done();
            }
            return step.Wait(8.Ticks());
        }).CancelOnMapChange();
    }

    private void QueueSwapCasts(CCitadelPlayerPawn priest, CCitadelPlayerPawn warden)
    {
        _wardenCastSlot = warden.Controller?.Slot ?? -1;
        _priestCastSlot = priest.Controller?.Slot ?? -1;
    }

    private bool CheckSwapTimers(CCitadelBaseAbility replacement, CCitadelBaseAbility native, float expected, string phase)
    {
        _wardenCastSlot = _priestCastSlot = -1;
        if (replacement.IsValid && native.IsValid)
        {
            var stock = native.CooldownEnd - native.CooldownStart;
            var swapped = replacement.CooldownEnd - replacement.CooldownStart;
            Log(FormattableString.Invariant($"swap-cast-readback phase={phase} warden-active={native.IsOnCooldown} warden-duration={stock:F3} priest-active={replacement.IsOnCooldown} priest-duration={swapped:F3}"));
            if (native.IsOnCooldown && replacement.IsOnCooldown &&
                MathF.Abs(stock - expected) < 0.02f && MathF.Abs(swapped - expected) < 0.02f) return true;
        }
        Fail($"Swap cast or native control did not produce the expected cooldown at {phase}.");
        return false;
    }

    public override void OnProcessUsercmds(ProcessUsercmdsEvent input)
    {
        if (MoveGrenadeProbeTarget(input)) return;
        if (_weaponShot is not null)
        {
            AimWeaponProbe(input);
            return;
        }
        if (_swapAim is not { } pair || !pair.Priest.IsValid || !pair.Warden.IsValid) return;
        var priest = input.PlayerSlot == pair.Priest.Controller?.Slot;
        if (!priest && input.PlayerSlot != pair.Warden.Controller?.Slot) return;
        var (caster, target) = priest ? (pair.Priest, pair.Warden) : (pair.Warden, pair.Priest);
        foreach (var command in input.Usercmds)
            Bots.SetMoveInput(command, caster, caster.Position, lookAt: target.Position - Vector3.UnitZ * 16);
    }

    public override HookResult OnTakeDamage(TakeDamageEvent damage)
    {
        CaptureViktorBlastHit(damage);
        CaptureTrooperShot(damage);
        CaptureGuardianShot(damage);
        CaptureWeaponProbeHit(damage);
        CaptureFlaskHit(damage);
        CaptureGrenadeHit(damage);
        if (_session?.Flask is null && _swapAim is { } pair && (damage.Entity.EntityHandle == pair.Priest.EntityHandle ||
            damage.Entity.EntityHandle == pair.Warden.EntityHandle) && damage.Info.Ability?.SubclassVData?.Name == WardenAbility)
        {
            var attacker = damage.Info.Attacker;
            if (damage.Entity.EntityHandle == pair.Warden.EntityHandle && attacker?.EntityHandle == pair.Priest.EntityHandle && damage.Info.Damage > 0)
                _priestHitWarden = true;
            if (damage.Entity.EntityHandle == pair.Priest.EntityHandle && attacker?.EntityHandle == pair.Warden.EntityHandle && damage.Info.Damage > 0)
                _wardenHitPriest = true;
            Log(FormattableString.Invariant($"swap-hit target={damage.Entity.EntityIndex} source={attacker?.EntityIndex} amount={damage.Info.Damage:F1}"));
        }
        return HookResult.Continue;
    }
}
