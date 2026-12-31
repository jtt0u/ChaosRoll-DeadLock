using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const int PriestBaseHealth = 775;
    private const float PriestBaseRegen = 2;
    private static readonly Vector3 RegenProbeOrigin = new(-80, 0, 1004);

    private static CBaseModifier? AddPriestRegenModifier(CCitadelPlayerPawn priest, float delta) =>
        priest.AddModifier(ModifierNames.upgrade_health_regen_1__modifier_intrinsic_base,
            new Dictionary<string, float>
            {
                [AbilityProperties.BonusHealthRegen] = delta,
                [AbilityProperties.OutOfCombatHealthRegen] = 0,
            });

    private void ProbeRegenModifier(CCitadelPlayerPawn priest, float expected, Action next)
    {
        priest.Teleport(RegenProbeOrigin, velocity: Vector3.Zero);
        Timer.Once(TimeSpan.FromSeconds(1), () => CompareRegen(priest, expected, next)).CancelOnMapChange();
    }

    private void CompareRegen(CCitadelPlayerPawn priest, float expected, Action next)
    {
        if (!priest.IsValid || !priest.IsAlive || priest.InRegenerationZone)
        {
            Fail("Regeneration probe was unable to place Priest outside the healing zone.");
            return;
        }
        var max = priest.GetMaxHealth();
        var wounded = max - 100;
        MeasureRegen(priest, wounded, "stock", (stock, stockSeconds) =>
        {
            var modifier = AddPriestRegenModifier(priest, expected - PriestBaseRegen);
            if (modifier is null) { Fail("Regeneration modifier could not be attached."); return; }
            MeasureRegen(priest, wounded, "rolled", (rolled, rolledSeconds) =>
            {
                var removed = priest.RemoveModifier(modifier);
                priest.Heal(max);
                if (!removed || MathF.Abs(stock / stockSeconds - PriestBaseRegen) > 0.5f ||
                    MathF.Abs(rolled / rolledSeconds - expected) > 0.5f)
                    Fail("Regeneration differed from its stock or modified target.");
                else next();
            });
        });
    }

    private void MeasureRegen(CCitadelPlayerPawn priest, int wounded, string sample, Action<int, float> report,
        double durationSeconds = 5)
    {
        priest.Health = wounded;
        var start = GlobalVars.CurTime;
        Timer.Once(TimeSpan.FromSeconds(durationSeconds), () =>
        {
            if (!priest.IsValid || !priest.IsAlive || priest.InRegenerationZone)
            {
                Fail($"Regeneration probe interrupted. valid={priest.IsValid} alive={priest.IsValid && priest.IsAlive} healing-zone={priest.IsValid && priest.InRegenerationZone}");
                return;
            }
            var seconds = GlobalVars.CurTime - start;
            var gained = priest.Health - wounded;
            Log(FormattableString.Invariant($"regen-sample phase={sample} gained={gained} seconds={seconds:F3} rate={gained / seconds:F3}"));
            report(gained, seconds);
        }).CancelOnMapChange();
    }

    private void StartPriestRollProbe(PriestStatRoll roll)
    {
        if (Bots.Add(Heroes.Priest, 2, Vector3.Zero) is null)
        {
            Fail("Priest roll probe could not spawn its bot.");
            return;
        }
        Timer.Sequence(step =>
        {
            if (FindReadyBot(Heroes.Priest) is { } priest)
            {
                priest.Teleport(RegenProbeOrigin, velocity: Vector3.Zero);
                Timer.Once(TimeSpan.FromSeconds(1), () => ApplyPriestRoll(priest, roll)).CancelOnMapChange();
                return step.Done();
            }
            if (step.Run < 32) return step.Wait(TimeSpan.FromMilliseconds(250));
            Fail("Priest roll probe bot did not load.");
            return step.Done();
        }).CancelOnMapChange();
    }

    private void ApplyPriestRoll(CCitadelPlayerPawn priest, PriestStatRoll roll)
    {
        if (!priest.IsValid || !priest.IsAlive || priest.InRegenerationZone || priest.GetMaxHealth() != PriestBaseHealth)
        {
            Fail("Priest roll probe requires a fresh bot with the original 775 HP outside a healing zone.");
            return;
        }
        var health = priest.AddModifier(ModifierNames.upgrade_health__modifier_intrinsic_base,
            new Dictionary<string, float> { [AbilityProperties.BonusHealth] = roll.Health - PriestBaseHealth });
        var regen = health is null ? null : AddPriestRegenModifier(priest, roll.Regen - PriestBaseRegen);
        if (health is null || regen is null || priest.GetMaxHealth() != roll.Health)
        {
            if (regen is not null) priest.RemoveModifier(regen);
            if (health is not null) priest.RemoveModifier(health);
            Fail($"Priest health and regeneration group could not be applied together. health-modifier={health is not null} regen-modifier={regen is not null}");
            return;
        }
        Timer.Once(TimeSpan.FromMilliseconds(250), () => AuditPriestRoll(priest, roll, health, regen))
            .CancelOnMapChange();
    }

    private void AuditPriestRoll(CCitadelPlayerPawn priest, PriestStatRoll roll, CBaseModifier health, CBaseModifier regen)
    {
        if (!priest.IsValid || !priest.IsAlive || priest.InRegenerationZone || priest.GetMaxHealth() != roll.Health)
        {
            if (priest.IsValid) { priest.RemoveModifier(regen); priest.RemoveModifier(health); }
            Fail("Priest's applied stats did not settle on the diagnostic bot.");
            return;
        }
        var wounded = Math.Clamp(roll.Health - 200, 1, roll.Health / 2);
        var targetDuration = Math.Clamp(3d / roll.Regen, 8, 60);
        var duration = Math.Clamp((roll.Health - wounded - 1) / (2d * roll.Regen), 0.25, targetDuration);
        Log(FormattableString.Invariant($"priest-roll-applied hash={roll.PayloadHash} health={priest.GetMaxHealth()} expected-regen={roll.Regen:F4} compensation-links={roll.CompensationLinks}"));
        priest.Health = wounded;
        var start = GlobalVars.CurTime;
        var startLevel = priest.Level;
        var previousTime = start;
        var previousHealth = wounded;
        var gained = 0;
        var seconds = 0f;
        Timer.Sequence(step =>
        {
            if (!priest.IsValid || !priest.IsAlive || priest.InRegenerationZone)
            {
                if (priest.IsValid) { priest.RemoveModifier(regen); priest.RemoveModifier(health); }
                Fail("Priest roll regeneration measurement was interrupted.");
                return step.Done();
            }
            // Natural level-ups can also heal the pawn. Use the original level for the rate sample.
            var now = GlobalVars.CurTime;
            if (priest.Level == startLevel && priest.GetMaxHealth() == roll.Health)
            {
                gained += priest.Health - previousHealth;
                seconds += now - previousTime;
            }
            previousHealth = priest.Health;
            previousTime = now;
            if (now - start < duration) return step.Wait(4.Ticks());

            var measured = priest.GetMaxHealth();
            var belowCap = priest.Health < measured;
            var rate = seconds > 0 ? gained / seconds : 0;
            var removedRegen = priest.RemoveModifier(regen);
            var removedHealth = priest.RemoveModifier(health);
            var restored = priest.GetMaxHealth();
            priest.Heal(restored);
            Log(FormattableString.Invariant($"regen-sample phase=stage1 gained={gained} seconds={seconds:F3} rate={rate:F3} modeled-budget={roll.Health + 60 * roll.Regen:F3}"));
            Log($"priest-roll-restored health={restored} level={priest.Level}");
            if (!removedRegen || !removedHealth || measured - restored != roll.Health - PriestBaseHealth || !belowCap ||
                seconds < duration * 0.75 || gained <= 0 || MathF.Abs(gained - roll.Regen * seconds) > 2)
                Fail("Priest group failed a health, regeneration or rollback check.");
            else Log("diagnostic-complete profile=priest-stats");
            return step.Done();
        }).CancelOnMapChange();
    }

    private void ProbeHealthModifier(CCitadelPlayerPawn priest, int expectedMax, Action next)
    {
        var baseline = priest.GetMaxHealth();
        var baselineHealth = priest.Health;
        var itemCount = priest.AbilityComponent.Abilities.Count(ability => ability.IsItem);
        var modifier = priest.AddModifier(ModifierNames.upgrade_health__modifier_intrinsic_base,
            new Dictionary<string, float> { [AbilityProperties.BonusHealth] = expectedMax - baseline });
        if (modifier is null) throw new InvalidOperationException("Health modifier could not be attached.");
        Timer.Once(TimeSpan.FromMilliseconds(250), () =>
        {
            try
            {
                if (!priest.IsValid) throw new InvalidOperationException("Priest probe pawn disappeared.");
                var effective = priest.GetMaxHealth();
                priest.Health = Math.Min(baseline, expectedMax) - 25;
                priest.Heal(expectedMax);
                var healed = priest.Health;
                var unchangedItems = itemCount == priest.AbilityComponent.Abilities.Count(ability => ability.IsItem);
                var removed = priest.RemoveModifier(modifier);
                var restored = priest.GetMaxHealth();
                priest.Health = baselineHealth;
                Log($"health-modifier baseline={baseline} requested={expectedMax} effective-max={effective} healed={healed} removed={removed} restored={restored} items-unchanged={unchangedItems}");
                if (effective != expectedMax || healed != expectedMax || !unchangedItems || !removed || restored != baseline)
                    throw new InvalidOperationException("Effective health, healing or rollback differed from the probe.");
                next();
            }
            catch (Exception exception)
            {
                Fail(exception.Message);
            }
        }).CancelOnMapChange();
    }

    private void ProbeCooldown(CCitadelPlayerPawn warden, CCitadelBaseAbility ability, float expected)
    {
        if (!warden.IsValid || !ability.IsValid || warden.Controller is not { IsBot: true } controller)
            throw new InvalidOperationException("Warden probe bot disappeared.");
        ability.UpgradeBits |= 1;
        var firstStart = 0f;
        var waitUntil = GlobalVars.CurTime + 3;
        var secondRequested = false;
        _wardenCastSlot = controller.Slot;
        Timer.Sequence(step =>
        {
            var now = GlobalVars.CurTime;
            if (!ability.IsValid || now > waitUntil)
            {
                _wardenCastSlot = -1;
                Fail("Cooldown probe did not observe the expected cast or expiration.");
                return step.Done();
            }
            if (firstStart == 0 && ability.IsOnCooldown)
            {
                firstStart = ability.CooldownStart;
                var native = ability.CooldownEnd - firstStart;
                ability.CooldownEnd = firstStart + expected;
                Log(FormattableString.Invariant($"cooldown-after-first-cast native={native:F3} configured={expected:F3}"));
                waitUntil = ability.CooldownEnd + 3;
            }
            else if (firstStart > 0 && !secondRequested && !ability.IsOnCooldown)
            {
                secondRequested = true;
                _wardenCastSlot = controller.Slot;
            }
            else if (secondRequested && ability.IsOnCooldown && ability.CooldownStart > firstStart)
            {
                var elapsed = ability.CooldownStart - firstStart;
                Log(FormattableString.Invariant($"cooldown-recast expected={expected:F3} elapsed={elapsed:F3}"));
                if (elapsed < expected - 0.02f || elapsed > expected + 0.5f)
                    Fail("Recast was outside the expected cooldown window.");
                else Log($"diagnostic-complete profile={_session!.Profile}");
                return step.Done();
            }
            return step.Wait(2.Ticks());
        }).CancelOnMapChange();
    }
}
