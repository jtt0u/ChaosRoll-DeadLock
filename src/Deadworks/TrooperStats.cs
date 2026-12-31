using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private static readonly bool IsNpcStatsProbe = Environment.GetEnvironmentVariable("CHAOS_ROLL_NPC_PROBE") == "1";
    private readonly Dictionary<(string Type, int Team), int> _trooperHitSamples = [];

    private static void ApplyTrooperStats(TrooperStats stats)
    {
        if (stats.Bounty is { } bounty && ConVars.citadel_trooper_gold_reward.Value != bounty.Base)
            throw new InvalidOperationException($"Unexpected stock lane trooper bounty: {ConVars.citadel_trooper_gold_reward.Value}/{bounty.Base}.");
        var changes = new List<(Schema.CAI_CitadelNPCVData Definition, Schema.CCitadelWeaponInfo? Weapon, TrooperHealth Row)>();
        foreach (var row in stats.Units)
        {
            // Resolve the shared definition through the SDK using an unspawned entity.
            var entity = CBaseEntity.CreateByDesignerName(row.Type) ??
                throw new InvalidOperationException($"Could not resolve NPC definition {row.Type}.");
            try
            {
                var subclass = entity.SubclassVData;
                if (subclass?.Name != row.Type || subclass.AsSchema<Schema.CAI_CitadelNPCVData>() is not { } definition ||
                    definition.m_nMaxHealth != row.Base || changes.Any(entry => entry.Definition.Handle == definition.Handle))
                    throw new InvalidOperationException($"Unexpected stock NPC health or definition for {row.Type}.");
                Schema.CCitadelWeaponInfo? weapon = null;
                if (row.PrimaryBullet is { } bullet)
                {
                    weapon = definition.m_mapWeaponInfos["primary"];
                    if (weapon is null || weapon.m_flBulletDamage != bullet.Base || changes.Any(entry => entry.Weapon?.Handle == weapon.Handle))
                        throw new InvalidOperationException($"Unexpected stock primary weapon damage or definition for {row.Type}.");
                }
                changes.Add((definition, weapon, row));
            }
            finally { entity.Remove(); }
        }

        var written = 0;
        var bountyWritten = false;
        try
        {
            foreach (var (definition, weapon, row) in changes)
            {
                written++;
                definition.m_nMaxHealth = row.Health;
                if (definition.m_nMaxHealth != row.Health)
                    throw new InvalidOperationException($"Native health write failed for {row.Type}.");
                if (weapon is not null && row.PrimaryBullet is { } bullet)
                {
                    weapon.m_flBulletDamage = bullet.Damage;
                    if (weapon.m_flBulletDamage != bullet.Damage)
                        throw new InvalidOperationException($"Native primary bullet damage write failed for {row.Type}.");
                }
            }
            if (stats.Bounty is { } roll)
            {
                bountyWritten = true;
                ConVars.citadel_trooper_gold_reward.Value = roll.Value;
                if (ConVars.citadel_trooper_gold_reward.Value != roll.Value)
                    throw new InvalidOperationException("Native lane trooper bounty write failed.");
            }
        }
        catch
        {
            if (bountyWritten && stats.Bounty is { } roll) ConVars.citadel_trooper_gold_reward.Value = roll.Base;
            foreach (var (definition, weapon, row) in changes.Take(written))
            {
                definition.m_nMaxHealth = row.Base;
                if (weapon is not null && row.PrimaryBullet is { } bullet) weapon.m_flBulletDamage = bullet.Base;
            }
            throw;
        }
        if (stats.Bounty is { } applied) Log($"trooper-bounty stock={applied.Base} applied={applied.Value}");
        foreach (var (_, _, row) in changes)
        {
            Log($"trooper-health type={row.Type} stock={row.Base} applied={row.Health}");
            if (row.PrimaryBullet is { } bullet)
                Log(FormattableString.Invariant($"trooper-primary-bullet type={row.Type} stock={bullet.Base:F3} applied={bullet.Damage:F3}"));
        }
    }

    private void CaptureTrooperShot(TakeDamageEvent damage)
    {
        if (_session?.Troopers is not { } stats || !IsNpcStatsProbe || damage.Info.Damage <= 0 ||
            damage.Info.CitadelDamageType != ECitadelDamageType.Bullet ||
            damage.Entity.As<CNPC_Trooper>() is not { TeamNum: 2 or 3 } target ||
            damage.Info.Attacker?.As<CNPC_Trooper>() is not { TeamNum: 2 or 3, UsingBossWeapon: false } shooter ||
            shooter.TeamNum == target.TeamNum || shooter.SubclassVData is not { } subclass) return;
        if (!stats.Units.Any(unit => unit.Type == subclass.Name)) return;
        var key = (subclass.Name, shooter.TeamNum);
        var count = _trooperHitSamples.GetValueOrDefault(key);
        if (count >= 5) return;
        _trooperHitSamples[key] = count + 1;
        Log(FormattableString.Invariant($"trooper-shot type={key.Name} team={key.TeamNum} damage={damage.Info.Damage:F3} distance={Vector3.Distance(shooter.Position, target.Position):F1}"));
    }

    private void ObserveTrooperWaves(TrooperStats stats)
    {
        var expected = stats.Units.ToDictionary(row => row.Type, row => row.Health, StringComparer.Ordinal);
        var firstWave = new HashSet<uint>();
        var seen = new HashSet<(string Type, int Team)>();
        var wave = 1;
        var start = GlobalVars.CurTime;
        var sampleAgainAt = start;
        Timer.Sequence(step =>
        {
            try
            {
                var now = GlobalVars.CurTime;
                if (now - start > 75)
                    throw new InvalidOperationException($"Trooper probe wave {wave}: HP pairs={seen.Count}, bullet pairs={_trooperHitSamples.Count}, expected pairs={expected.Count * 2}.");
                if (now < sampleAgainAt) return step.Wait(TimeSpan.FromSeconds(1));

                foreach (var unit in Entities.ByClass<CNPC_Trooper>())
                {
                    if (unit is not { IsValid: true, IsDormant: false, IsAlive: true, TeamNum: 2 or 3 } ||
                        unit.SubclassVData is not { } subclass || !expected.TryGetValue(subclass.Name, out var health) ||
                        (wave == 2 && firstWave.Contains(unit.EntityHandle))) continue;
                    if (unit.GetMaxHealth() != health)
                        throw new InvalidOperationException($"Trooper health differs for {subclass.Name} team {unit.TeamNum}: {unit.GetMaxHealth()}/{health}.");
                    if (wave == 1) firstWave.Add(unit.EntityHandle);
                    if (seen.Add((subclass.Name, unit.TeamNum)))
                        Log($"trooper-wave-hp wave={wave} type={subclass.Name} team={unit.TeamNum} health={health}");
                }

                if (seen.Count < expected.Count * 2) return step.Wait(TimeSpan.FromSeconds(1));
                if (wave == 1)
                {
                    wave = 2;
                    seen.Clear();
                    sampleAgainAt = now + 30;
                    if (stats.Bounty is { } bounty) StartLaneBountyProbe(bounty);
                    return step.Wait(TimeSpan.FromSeconds(1));
                }
                if ((stats.RollVersion is 2 or 3 && _trooperHitSamples.Count < expected.Count * 2) ||
                    (stats.Bounty is not null && !_laneBountyVerified))
                    return step.Wait(TimeSpan.FromSeconds(1));
                Log($"trooper-shot-coverage pairs={_trooperHitSamples.Count}");
                CompleteStatsProbe("trooper-stats");
            }
            catch (Exception exception) { Fail(exception.Message); }
            return step.Done();
        }).CancelOnMapChange();
    }
}
