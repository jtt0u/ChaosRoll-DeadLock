using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private static void ApplyObjectiveStats(ObjectiveStats stats)
    {
        var rolls = new List<(string Role, ObjectiveHealth Health, ObjectiveBullet? Bullet)> { ("walker", stats.Walker, null) };
        if (stats.Guardian is { } guardian) rolls.Add(("guardian", guardian, stats.GuardianPrimaryBullet));
        var writes = new List<(Schema.CAI_CitadelNPCVData Definition, ObjectiveHealth Health, Schema.CCitadelWeaponInfo? Weapon, ObjectiveBullet? Bullet)>();
        foreach (var (role, roll, name, bullet) in rolls.SelectMany(entry =>
            entry.Health.Variants.Select(name => (entry.Role, entry.Health, name, entry.Bullet))))
        {
            var probe = CBaseEntity.CreateByDesignerName(name) ??
                throw new InvalidOperationException($"Could not resolve {role} variant {name}.");
            try
            {
                var subclass = probe.SubclassVData;
                if (subclass?.Name != name || subclass.AsSchema<Schema.CAI_CitadelNPCVData>() is not { } definition ||
                    definition.m_nMaxHealth != roll.Base || writes.Any(existing => existing.Definition.Handle == definition.Handle))
                    throw new InvalidOperationException($"Unexpected stock {role} definition or health for {name}.");
                var weapon = bullet is null ? null : definition.m_mapWeaponInfos["primary"];
                if (bullet is not null && (weapon is null || weapon.m_flBulletDamage != bullet.Base ||
                    writes.Any(existing => existing.Weapon?.Handle == weapon.Handle)))
                    throw new InvalidOperationException($"Unexpected stock {role} primary weapon for {name}.");
                writes.Add((definition, roll, weapon, bullet));
            }
            finally { probe.Remove(); }
        }

        var written = 0;
        try
        {
            foreach (var (definition, roll, weapon, bullet) in writes)
            {
                written++;
                definition.m_nMaxHealth = roll.Health;
                if (definition.m_nMaxHealth != roll.Health) throw new InvalidOperationException("Native objective HP write failed.");
                if (weapon is not null && bullet is not null)
                {
                    weapon.m_flBulletDamage = bullet.Damage;
                    if (weapon.m_flBulletDamage != bullet.Damage) throw new InvalidOperationException("Native objective primary damage write failed.");
                }
            }
        }
        catch
        {
            foreach (var (definition, roll, weapon, bullet) in writes.Take(written))
            {
                definition.m_nMaxHealth = roll.Base;
                if (weapon is not null && bullet is not null) weapon.m_flBulletDamage = bullet.Base;
            }
            throw;
        }
        foreach (var (role, roll, bullet) in rolls)
        {
            Log($"{role}-vdata variants={roll.Variants.Length} stock={roll.Base} applied={roll.Health}");
            if (bullet is not null)
                Log(FormattableString.Invariant($"{role}-primary-bullet variants={roll.Variants.Length} stock={bullet.Base:F3} applied={bullet.Damage:F3}"));
        }
    }

    private static void VerifyObjectiveHealth(ObjectiveStats stats)
    {
        VerifyBuildingHealth("walker", stats.Walker, GameEntities.OfType<Schema.CNPC_Boss_Tier2>()
            .Select(walker => (walker.m_iLane, walker.Entity)));
        if (stats.Guardian is { } guardian)
            VerifyBuildingHealth("guardian", guardian, GameEntities.OfType<Schema.CNPC_TrooperBoss>()
                .Select(guard => (guard.m_iLane, guard.Entity)).Where(entry => entry.Entity is { IsValid: true } entity && ObjectiveRole(entity) == "guardian"),
                stats.GuardianPrimaryBullet);
    }

    private static void VerifyBuildingHealth(string role, ObjectiveHealth roll, IEnumerable<(int Lane, CAI_CitadelNPC? Entity)> entities,
        ObjectiveBullet? bullet = null)
    {
        var buildings = entities.Where(building => building.Entity is { IsValid: true, IsAlive: true, TeamNum: 2 or 3 }).ToArray();
        var lanes = buildings.GroupBy(building => building.Lane).ToArray();
        if (lanes.Length != 3 || lanes.Any(lane => lane.Count() != 2 || lane.Select(building => building.Entity!.TeamNum).Distinct().Count() != 2))
            throw new InvalidOperationException($"Expected one {role} for each team on every Midtown lane.");

        foreach (var (lane, building) in buildings)
        {
            var variant = building!.SubclassVData?.Name ?? "missing";
            var health = building.GetMaxHealth();
            if (!roll.Variants.Contains(variant, StringComparer.Ordinal) || health != roll.Health)
                throw new InvalidOperationException($"{role} lane={lane} team={building.TeamNum} variant={variant} effective={health}, expected={roll.Health}.");
            if (bullet is not null && building.SubclassVData?.AsSchema<Schema.CAI_CitadelNPCVData>()?.m_mapWeaponInfos["primary"]?.m_flBulletDamage != bullet.Damage)
                throw new InvalidOperationException($"Unexpected {role} primary damage on lane={lane} team={building.TeamNum}.");
            Log($"{role}-hp lane={lane} team={building.TeamNum} variant={variant} health={health}");
        }
    }

    private sealed class GuardianShot(CAI_CitadelNPC shooter, CCitadelPlayerPawn target)
    {
        public CAI_CitadelNPC Shooter { get; } = shooter;
        public CCitadelPlayerPawn Target { get; } = target;
        public float Damage { get; set; }
    }

    private GuardianShot[] _guardianShots = [];

    private void ObserveGuardianAttacks(CCitadelPlayerPawn attacker, Action onVerified)
    {
        var defender = FindReadyBot(_probeDefender) ?? throw new InvalidOperationException("Guardian attack target did not load.");
        if (_session?.IsCombinedStats == true) VerifyCombinedHero(defender);
        var guardians = GameEntities.OfType<Schema.CNPC_TrooperBoss>().Where(guard => guard.m_iLane == 4)
            .Select(guard => guard.Entity).OfType<CAI_CitadelNPC>().Where(guard => guard.IsAlive && ObjectiveRole(guard) == "guardian").ToArray();
        var amber = guardians.Single(guard => guard.TeamNum == AttackingTeam);
        var sapphire = guardians.Single(guard => guard.TeamNum == DefendingTeam);
        var attackerOrigin = attacker.Position;
        var defenderOrigin = defender.Position;
        _guardianShots = [new(amber, defender), new(sapphire, attacker)];
        foreach (var sample in _guardianShots)
        {
            var opposing = sample.Shooter.TeamNum == AttackingTeam ? sapphire : amber;
            var heading = opposing.Position - sample.Shooter.Position;
            heading.Z = 0;
            var position = sample.Shooter.Position + Vector3.Normalize(heading) * 650 + Vector3.UnitZ * 40;
            sample.Target.Teleport(position, velocity: Vector3.Zero);
            sample.Target.Heal(sample.Target.GetMaxHealth());
        }

        var deadline = GlobalVars.CurTime + 10;
        Timer.Sequence(step =>
        {
            var hits = _guardianShots.Count(sample => sample.Damage > 0);
            if (hits != _guardianShots.Length && GlobalVars.CurTime < deadline &&
                _guardianShots.All(sample => sample.Target is { IsValid: true, IsAlive: true }))
                return step.Wait(TimeSpan.FromMilliseconds(125));
            _guardianShots = [];
            if (hits != 2) Fail($"Guardian primary attack probe captured {hits}/2 opposing targets.");
            else if (_session?.IsCombinedStats == true)
            {
                attacker.Teleport(attackerOrigin, velocity: Vector3.Zero);
                defender.Teleport(defenderOrigin, velocity: Vector3.Zero);
                attacker.Heal(attacker.GetMaxHealth());
                defender.Heal(defender.GetMaxHealth());
                try { VerifyCombinedRoster(attacker, defender, onVerified); }
                catch (Exception exception) { Fail(exception.Message); }
            }
            else
            {
                if (defender.Controller is { } owner) Server.Kick(owner.Slot);
                onVerified();
            }
            return step.Done();
        }).CancelOnMapChange();
    }

    private void CaptureGuardianShot(TakeDamageEvent damage)
    {
        if (_guardianShots.Length == 0 || damage.Info.Damage <= 0 || damage.Info.CitadelDamageType != ECitadelDamageType.Bullet ||
            damage.Info.Attacker is not { } attacker) return;
        foreach (var sample in _guardianShots)
        {
            if (sample.Damage > 0 || sample.Shooter.EntityHandle != attacker.EntityHandle || sample.Target.EntityHandle != damage.Entity.EntityHandle) continue;
            sample.Damage = damage.Info.Damage;
            Log(FormattableString.Invariant($"guardian-shot team={sample.Shooter.TeamNum} target={sample.Target.HeroID} damage={sample.Damage:F3} distance={Vector3.Distance(sample.Shooter.Position, sample.Target.Position):F1}"));
        }
    }
}
