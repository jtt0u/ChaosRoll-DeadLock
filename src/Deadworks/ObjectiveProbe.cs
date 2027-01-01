using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const int AttackingTeam = 2;
    private const int DefendingTeam = 3;
    private bool _sawPatronTransition;
    private bool _sawPatronFall;
    private bool _objectiveProbeComplete;
    private int _objectiveRequiredClients;
    private readonly HashSet<int> _objectiveClientSlots = [];

    private void ReadObjectiveClientRequirement()
    {
        var target = Environment.GetEnvironmentVariable("CHAOS_ROLL_OBJECTIVE_CLIENTS") ?? "0";
        if (!int.TryParse(target, out _objectiveRequiredClients) || _objectiveRequiredClients is < 0 or > 2)
            throw new InvalidDataException("Invalid objective client count.");
    }

    private void ScheduleObjectiveProbe()
    {
        if (_objectiveRequiredClients == 0)
        {
            Timer.Once(TimeSpan.FromSeconds(2), StartObjectiveProbe).CancelOnMapChange();
            return;
        }
        Log($"objective-awaiting-clients required={_objectiveRequiredClients}");
        Timer.Sequence(step =>
        {
            if (_objectiveClientSlots.Count < _objectiveRequiredClients) return step.Wait(TimeSpan.FromSeconds(1));
            var ready = Players.GetAll().Where(controller => _objectiveClientSlots.Contains(controller.Slot) &&
                controller.GetHeroPawn() is { IsValid: true, TeamNum: 2 or 3 }).ToArray();
            if (ready.Length < _objectiveRequiredClients) return step.Wait(TimeSpan.FromSeconds(1));
            var accounts = ready.Select(controller => controller.PlayerSteamId).Where(id => id != 0).Distinct().Count();
            Log($"objective-client-roster humans={ready.Length} distinct-steam-accounts={accounts} slots={string.Join(',', ready.Select(controller => controller.Slot))}");
            StartObjectiveProbe();
            return step.Done();
        }).CancelOnMapChange();
    }

    private void StartObjectiveProbe()
    {
        if (!GameRules.IsValid || Bots.Add(_probeAttacker, AttackingTeam, Vector3.Zero) is null)
        {
            Fail("Objective probe requires game rules and a test bot.");
            return;
        }
        if (_session?.ObjectiveStats?.Guardian is not null &&
            Bots.Add(_probeDefender, DefendingTeam, Vector3.Zero, assignLane: false) is null)
        {
            Fail("Guardian attack probe requires a second test bot.");
            return;
        }
        Log($"objective-rules mode={GameRules.GameMode} match-mode={GameRules.MatchMode}");
        Timer.Once(TimeSpan.FromSeconds(1), RunObjectiveProbe).CancelOnMapChange();
    }

    private static string? ObjectiveRole(CBaseEntity entity)
    {
        var name = entity.Name;
        if (name.Contains("shrine", StringComparison.OrdinalIgnoreCase) && entity.Health > 0) return "shrine";
        return entity.Classname switch
        {
            "CCitadel_Destroyable_Building" when entity.ModelName.Contains("shrine", StringComparison.OrdinalIgnoreCase) => "shrine",
            "CNPC_TrooperBoss" when name.Contains("base", StringComparison.OrdinalIgnoreCase) => "base-guardian",
            "CNPC_TrooperBoss" => "guardian",
            "CNPC_Boss_Tier2" => "walker",
            "CNPC_BarrackBoss" => "base-guardian",
            "CNPC_Boss_Tier3" => "patron",
            _ => null,
        };
    }

    private void RunObjectiveProbe()
    {
        var attacker = FindReadyBot(_probeAttacker);
        if (attacker is null)
        {
            Fail("Objective probe bot did not load.");
            return;
        }
        if (_session?.ObjectiveStats is { } stats)
        {
            try
            {
                if (_session.IsCombinedStats) VerifyCombinedHero(attacker);
                else VerifyObjectiveHealth(stats);
                if (stats.Guardian is not null)
                {
                    ObserveGuardianAttacks(attacker, () => RunObjectiveSiege(attacker));
                    return;
                }
            }
            catch (Exception exception) { Fail(exception.Message); return; }
        }
        RunObjectiveSiege(attacker);
    }

    private void RunObjectiveSiege(CCitadelPlayerPawn attacker)
    {
        foreach (var building in Entities.ByDesignerName(EntityNames.destroyable_building))
            Log($"objective-building id={building.EntityIndex} team={building.TeamNum} name={building.Name} model={building.ModelName} health={building.Health}");
        var objectives = Entities.All.Where(entity => entity.IsValid && entity.TeamNum == DefendingTeam)
            .Select(entity => (Entity: entity, Role: ObjectiveRole(entity))).Where(entry => entry.Role is not null).ToArray();
        foreach (var (entity, role) in objectives)
            Log($"objective-loaded role={role} id={entity.EntityIndex} name={entity.Name} class={entity.Classname} hp={entity.Health}");
        var patron = objectives.SingleOrDefault(entry => entry.Role == "patron").Entity;
        if (patron is null || !objectives.Any(entry => entry.Role == "shrine"))
        {
            Fail("Expected Patron and Shrines in the standard map.");
            return;
        }

        var initialHealth = patron.Health;
        StrikeWithProbeWeapon(attacker, patron);
        Log($"objective-protection patron-before={initialHealth} patron-after={patron.Health}");
        if (patron.Health != initialHealth)
        {
            Fail("Patron took damage before its Shrines were destroyed.");
            return;
        }
        var phase = Schema.ETier3Phase_t.ETier3Phase_Phase1;
        var stockState = Schema.ETier3State_t.ETier3State_Alive;
        var rank = new[] { "guardian", "walker", "base-guardian", "shrine" };
        var targets = objectives.Where(entry => entry.Role != "patron")
            .OrderBy(entry => Array.IndexOf(rank, entry.Role)).ToArray();
        var start = GlobalVars.CurTime;
        var lastTarget = uint.MaxValue;
        var attempts = 0;
        Timer.Sequence(step =>
        {
            if (_objectiveProbeComplete) return step.Done();
            if (!attacker.IsValid || !attacker.IsAlive || GlobalVars.CurTime - start > 65)
            {
                Fail("Objective probe exceeded its match window or lost the attacking bot.");
                return step.Done();
            }
            var next = targets.FirstOrDefault(entry => IsObjectiveAlive(entry.Entity)).Entity;
            if (next is null)
            {
                if (!patron.IsValid) return step.Wait(TimeSpan.FromMilliseconds(250));
                var schema = patron.AsSchema<Schema.CNPC_Boss_Tier3>();
                if (phase != schema.m_ePhase || stockState != schema.m_eAliveState)
                {
                    phase = schema.m_ePhase;
                    stockState = schema.m_eAliveState;
                    _sawPatronTransition |= phase != Schema.ETier3Phase_t.ETier3Phase_Phase1;
                    _sawPatronFall |= phase == Schema.ETier3Phase_t.ETier3Phase_Phase2 &&
                        stockState == Schema.ETier3State_t.ETier3State_Vulnerable;
                    Log($"objective-patron phase={phase} alive-state={stockState} hp={patron.Health}");
                }
                if (stockState == Schema.ETier3State_t.ETier3State_Vulnerable ||
                    phase == Schema.ETier3Phase_t.ETier3Phase_Phase1 && stockState == Schema.ETier3State_t.ETier3State_Alive)
                    next = patron;
            }
            if (next is not null)
            {
                if (lastTarget != next.EntityHandle) { lastTarget = next.EntityHandle; attempts = 0; }
                var before = next.Health;
                var name = next.Name;
                var role = ObjectiveRole(next);
                StrikeWithProbeWeapon(attacker, next);
                var after = next.IsValid ? next.Health : 0;
                if (attempts == 0 || before != after) Log($"objective-damage role={role} name={name} hp-before={before} hp-after={after}");
                if (before == after && ++attempts == 16 && next.EntityHandle != patron.EntityHandle)
                {
                    Fail($"Stock objective {name} remained protected.");
                    return step.Done();
                }
            }
            return step.Wait(TimeSpan.FromMilliseconds(350));
        }).CancelOnMapChange();
    }

    private static bool IsObjectiveAlive(CBaseEntity entity) => entity.IsValid &&
        (entity.Classname == "CCitadel_Destroyable_Building"
            ? !entity.AsSchema<Schema.CCitadel_Destroyable_Building>().m_bDestroyed
            : entity.IsAlive && entity.Health > 0);

    private static void StrikeWithProbeWeapon(CCitadelPlayerPawn attacker, CBaseEntity target)
    {
        attacker.Teleport(target.Position + new Vector3(100, 0, 40), velocity: Vector3.Zero);
        attacker.Heal(attacker.GetMaxHealth());
        var weapon = attacker.AbilityComponent.GetAbilityBySlot(EAbilitySlot.WeaponPrimary);
        using var damage = new CTakeDamageInfo(10_000, attacker: attacker, inflictor: attacker, ability: weapon, damageType: 2);
        damage.CitadelDamageType = ECitadelDamageType.Bullet;
        target.ApplyDamage(damage);
    }

    private void ObserveObjectiveOutcome(EGameState state)
    {
        if (_objectiveProbeComplete || state != EGameState.PostGame) return;
        _objectiveProbeComplete = true;
        Log($"objective-outcome state={state} winner={GameRules.WinningTeam} patron-transition={_sawPatronTransition} patron-vulnerable={_sawPatronFall}");
        if (GameRules.WinningTeam == AttackingTeam && _sawPatronTransition && _sawPatronFall &&
            (_session?.IsCombinedStats != true || _combinedRosterVerified))
            Log($"diagnostic-complete profile={_session!.Profile}");
        else Fail("Native outcome or Patron phase evidence was incomplete.");
    }
}
