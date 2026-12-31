using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private int _summonProbeSlot = -1;

    private void StartGravestoneProbe()
    {
        if (Bots.Add(Heroes.Priest, 3, Vector3.Zero, assignLane: false) is null)
        {
            Fail("Could not spawn the Gravestone probe target.");
            return;
        }
        var deadline = GlobalVars.CurTime + 4;
        Timer.Sequence(step =>
        {
            try
            {
                if (FindReadyBot(Heroes.Priest) is { } target) ProbeExpandedSummons(target);
                else if (GlobalVars.CurTime < deadline) return step.Wait(TimeSpan.FromMilliseconds(125));
                else Fail("The Gravestone probe target did not initialize.");
            }
            catch (Exception exception) { Fail(exception.Message); }
            return step.Done();
        }).CancelOnMapChange();
    }

    private void StartExpandedEffectsProbe()
    {
        if (Bots.Add(Heroes.Warden, 2, Vector3.Zero, assignLane: false) is null ||
            Bots.Add(Heroes.Priest, 3, Vector3.Zero, assignLane: false) is null)
            throw new InvalidOperationException("Could not spawn the expanded-effects probe bots.");
        var deadline = GlobalVars.CurTime + 4;
        Timer.Sequence(step =>
        {
            try
            {
                if (FindReadyBot(Heroes.Warden) is not { } caster || FindReadyBot(Heroes.Priest) is not { } target)
                {
                    if (GlobalVars.CurTime >= deadline) throw new InvalidOperationException("The expanded-effects bots did not initialize.");
                    return step.Wait(TimeSpan.FromMilliseconds(125));
                }
                ProbeExpandedFlask(caster, target);
            }
            catch (Exception exception) { Fail(exception.Message); }
            return step.Done();
        }).CancelOnMapChange();
    }

    private void ProbeExpandedFlask(CCitadelPlayerPawn caster, CCitadelPlayerPawn target)
    {
        var ability = caster.AbilityComponent.GetAbilityBySlot(FirstSlot)!;
        var train = _trainOrUpgrade.Value ?? throw new InvalidOperationException("Native progression is unavailable.");
        var fields = _globalDefinitions[WardenAbility].Fields;
        var rolled = _expandedAbilities[WardenAbility];
        var damage = fields.Single(field => field.Name == "Damage").Value;
        var cooldown = fields.Single(field => field.Name == "AbilityCooldown").Value;
        var duration = fields.Single(field => field.Name == "DebuffDuration").Value;
        var damageBonus = rolled.Upgrades.Where(field => field.Name == "Damage").Sum(field => field.Value);
        var cooldownBonus = rolled.Upgrades.Where(field => field.Name == "AbilityCooldown").Sum(field => field.Value);
        var spiritScale = rolled.Spirit.Single(field => field.Name == "Damage").Value;
        const float spirit = 30;
        var maxHit = damage + damageBonus + spiritScale * spirit;
        var health = Math.Max(target.GetMaxHealth(), (int)MathF.Ceiling(3 * maxHit + 100));
        var healthModifier = target.AddModifier(ModifierNames.upgrade_health__modifier_intrinsic_base,
            new Dictionary<string, float> { [AbilityProperties.BonusHealth] = health - target.GetMaxHealth() });
        if (healthModifier is null) throw new InvalidOperationException("Could not give the probe target enough health.");
        target.Heal(health);
        caster.SetCurrency(ECurrencyType.EAbilityUnlocks, 1);
        train(caster.Handle, ability.Handle);
        if (!ability.IsUnlocked) throw new InvalidOperationException("The expanded Flask could not be trained.");
        PositionSwapBots(target, caster);

        void ClearCast()
        {
            _flaskCast = null;
            _swapAim = null;
            _wardenCastSlot = -1;
        }

        Timer.Once(TimeSpan.FromMilliseconds(250), () =>
            ProbeFlaskCast(target, caster, ability, "expanded-base", damage, cooldown, duration, ClearCast, () =>
            {
                target.RemoveModifier(FlaskDebuff);
                caster.SetCurrency(ECurrencyType.EAbilityPoints, 8);
                for (var tier = 0; tier < 3; tier++) train(caster.Handle, ability.Handle);
                if (ability.UpgradeBits != 15) throw new InvalidOperationException("The expanded Flask could not buy three native upgrades.");
                var modifier = caster.AddModifier(ModifierNames.upgrade_improved_spirit__modifier_intrinsic_base,
                    new Dictionary<string, float> { [AbilityProperties.TechPower] = spirit });
                if (modifier is null) throw new InvalidOperationException("Could not apply controlled Spirit to the probe caster.");
                Timer.Once(TimeSpan.FromSeconds(0.75), () =>
                {
                    ability.ResetCooldown();
                    ProbeFlaskCast(target, caster, ability, "expanded-upgraded-with-spirit", maxHit, cooldown + cooldownBonus, duration, ClearCast, () =>
                    {
                        ClearCast();
                        Log("expanded-effects-verified ability=ability_warden_crowd_control spirit=30 upgrades=3");
                        ProbeExpandedSummons(target);
                    });
                }).CancelOnMapChange();
            })).CancelOnMapChange();
    }

    private void ProbeExpandedSummons(CCitadelPlayerPawn target)
    {
        if (Bots.Add(Heroes.Necro, 2, Vector3.Zero, assignLane: false) is null)
            throw new InvalidOperationException("Could not spawn Graves for the summon probe.");
        var deadline = GlobalVars.CurTime + 11;
        var roll = _expandedAbilities["ability_necro_gravestone"].Summons.Single(field => field.Name == "SummonBurstCount");
        var expected = (int)roll.Value;
        var existing = Entities.ByDesignerName(EntityNames.npc_necro_skele).Select(unit => unit.EntityHandle).ToHashSet();
        var spawned = new HashSet<uint>();
        CCitadelBaseAbility? ability = null;
        float? stop = null;
        var confirmed = false;
        Timer.Sequence(step =>
        {
            try
            {
                if (GlobalVars.CurTime >= deadline)
                    throw new InvalidOperationException($"Gravestone summon probe timed out: observed={spawned.Count}, expected={expected}.");
                if (FindReadyBot(Heroes.Necro) is not { } caster) return step.Wait(TimeSpan.FromMilliseconds(125));
                if (ability is null)
                {
                    if (!ApplyGlobalStats(caster)) return step.Wait(TimeSpan.FromMilliseconds(125));
                    ability = caster.AbilityComponent.GetAbilityBySlot(EAbilitySlot.Signature4)!;
                    ability.UpgradeBits = 1; // Isolate the native cast from the probe bot's level requirement.
                    PositionSwapBots(target, caster);
                    _summonProbeSlot = caster.Controller!.Slot;
                    return step.Wait(TimeSpan.FromMilliseconds(50));
                }
                if (!confirmed && caster.AbilityComponent.AsSchema<Schema.CCitadelAbilityComponent>()
                    .m_hSelectedAbility?.EntityHandle == ability.EntityHandle)
                {
                    _grenadeConfirmSlot = caster.Controller!.Slot;
                    confirmed = true;
                }
                foreach (var unit in Entities.ByDesignerName(EntityNames.npc_necro_skele))
                    if (!existing.Contains(unit.EntityHandle)) spawned.Add(unit.EntityHandle);
                if (spawned.Count > 0) stop ??= GlobalVars.CurTime + 0.9f;
                if (stop is null || GlobalVars.CurTime < stop) return step.Wait(TimeSpan.FromMilliseconds(50));
                Log($"gravestone-first-burst stock={(int)roll.Base} rolled={expected} observed={spawned.Count}");
                if (spawned.Count != expected)
                    throw new InvalidOperationException($"Gravestone summoned {spawned.Count}/{expected} units during its opening burst.");
                Log($"expanded-summons-verified ability=ability_necro_gravestone burst={spawned.Count}");
                Log($"diagnostic-complete profile={_session!.Profile}");
            }
            catch (Exception exception) { Fail(exception.Message); }
            _summonProbeSlot = _grenadeConfirmSlot = -1;
            _swapAim = null;
            return step.Done();
        }).CancelOnMapChange();
    }
}
