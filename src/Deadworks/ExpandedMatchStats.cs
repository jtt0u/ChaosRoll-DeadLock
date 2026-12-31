using System.Globalization;
using System.Runtime.InteropServices;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private static readonly SchemaField StartingStatsMap = new("CitadelHeroData_t", "m_mapStartingStats");
    private static readonly SchemaField LevelStatsMap = new("CitadelHeroData_t", "m_mapStandardLevelUpUpgrades");
    private static readonly SchemaField SpiritScale = new("CScaleFunctionVData", "m_flStatScale");
    private static readonly SchemaField StreetBrawlUpgradeBonus = new("PropertyUpgrade_t", "m_strStreetBrawlBonus");
    private static readonly SchemaField UpgradeType = new("PropertyUpgrade_t", "m_eUpgradeType");
    private readonly Dictionary<string, ExpandedAbilityStats> _expandedAbilities = new(StringComparer.Ordinal);
    private readonly Dictionary<Heroes, ExpandedHeroStats> _expandedHeroes = [];

    private void LoadExpandedStats(GlobalAbilityStats stats)
    {
        if (stats.HeroStats is null || stats.AbilityStats is null) return;
        foreach (var (id, hero) in _globalRoster)
            _expandedHeroes.Add(id, stats.HeroStats.Single(entry => entry.Hero == hero.Hero));
        foreach (var row in stats.AbilityStats) _expandedAbilities.Add(row.Ability, row);
        Log($"expanded-table heroes={_expandedHeroes.Count} hero-fields={stats.HeroStats.Sum(row => row.Starting.Length + row.Level.Length)} " +
            $"spirit={stats.AbilityStats.Sum(row => row.Spirit.Length)} boon-scaling={stats.AbilityStats.Sum(row => row.Boons.Length)} " +
            $"upgrades={stats.AbilityStats.Sum(row => row.Upgrades.Length)} " +
            $"summon-counts={stats.AbilityStats.Sum(row => row.Summons.Length)}");
    }

    private void ApplyExpandedHeroStats()
    {
        if (_expandedHeroes.Count == 0) return;
        var changes = new List<AbilityValueChange>();
        foreach (var (hero, row) in _expandedHeroes)
        {
            var handle = hero.GetHeroData()?.Pointer ?? throw new InvalidOperationException($"Missing hero data for {row.Hero}.");
            var definition = SchemaObject.At<Schema.CitadelHeroData_t>(handle);
            var starting = definition.m_mapStartingStats;
            var level = definition.m_mapStandardLevelUpUpgrades;
            foreach (var field in row.Starting)
            {
                var key = Enum.Parse<Schema.EStatsType>(field.Name);
                changes.Add(PlanHeroMapValue(handle + StartingStatsMap.Offset, (uint)key, fourByteKey: true,
                    starting.Count, starting[key], row.Hero, field));
            }
            foreach (var field in row.Level)
            {
                var key = Enum.Parse<Schema.EModifierValue>(field.Name);
                changes.Add(PlanHeroMapValue(handle + LevelStatsMap.Offset, (uint)key, fourByteKey: false,
                    level.Count, level[key], row.Hero, field));
            }
        }
        ApplyNumberChanges(changes.ToArray(), "hero-stat", logValues: false);
        Log($"expanded-hero-stats-applied heroes={_expandedHeroes.Count} fields={changes.Count}");
    }

    private static AbilityValueChange PlanHeroMapValue(nint map, uint key, bool fourByteKey, int expectedCount,
        float? stock, string hero, NativeStatValue field)
    {
        // The SDK exposes these enum-to-float maps as read-only. Resolve a node in the pinned
        // build's CUtlOrderedMap and cross-check its value against the SDK before writing.
        var tree = map + 8;
        var slots = Marshal.ReadInt32(tree);
        var nodes = Marshal.ReadIntPtr(tree + 8);
        // Move speed is authored in metres per second and stored in game units per second.
        var units = field.Name is "EMaxMoveSpeed" ||
            (field.Name is "ESprintSpeed" or "ECrouchSpeed" or "EMoveAcceleration" or
                "EGroundDashDistanceInMeters" or "EAirDashDistanceInMeters" && stock is float candidate &&
                SameStockFloat(candidate, field.Base / 0.0254f)) ? 1f / 0.0254f : 1f;
        var expected = field.Base * units;
        if (stock is not float native || !SameStockFloat(native, expected) ||
            expectedCount != Marshal.ReadInt32(tree + 20) ||
            nodes == 0 || slots < expectedCount || slots > 128)
            throw new InvalidOperationException(FormattableString.Invariant(
                $"Hero map differs for {hero}/{field.Name}: value={stock}/{field.Base}, count={Marshal.ReadInt32(tree + 20)}/{expectedCount}, slots={slots}."));
        for (var index = 0; index < slots; index++)
        {
            var node = nodes + index * 24;
            if (Marshal.ReadInt32(node) == index) continue;
            var nodeKey = fourByteKey ? (uint)Marshal.ReadInt32(node + 16) : (ushort)Marshal.ReadInt16(node + 16);
            if (nodeKey != key) continue;
            return CheckedNumber(node + 20, new($"{hero}/{field.Name}", native, field.Value * units));
        }
        throw new InvalidOperationException($"No hero map entry for {hero}/{field.Name}.");
    }

    private static AbilityValueChange[] PlanExpandedAbility(Schema.CitadelAbilityVData definition, ExpandedAbilityStats stats)
    {
        var changes = PlanAbilityValues(definition,
            stats.Summons.Select(field => new AbilityValue(field.Name, field.Base, field.Value)), stats.Ability).ToList();
        foreach (var field in stats.Spirit) changes.Add(PlanAbilityScale(definition, field, "Spirit"));
        foreach (var field in stats.Boons) changes.Add(PlanAbilityScale(definition, field, "Boon"));
        foreach (var field in stats.Upgrades)
        {
            var tier = definition.m_vecAbilityUpgrades[field.Tier];
            var entry = tier.m_vecPropertyUpgrades[field.Index];
            var bonusText = entry.m_strBonus;
            var metres = bonusText?.EndsWith('m') == true;
            if (entry.m_strPropertyName != field.Name || entry.m_eUpgradeType != Schema.EAbilityUpgradeType.EAddToBase ||
                !float.TryParse(metres ? bonusText![..^1] : bonusText, NumberStyles.Float, CultureInfo.InvariantCulture, out var stock) ||
                !SameStockFloat(stock, field.Base))
                throw new InvalidOperationException(FormattableString.Invariant(
                    $"Unexpected upgrade {stats.Ability}/{field.Tier + 1}/{field.Name}: native={entry.m_strPropertyName}/{entry.m_strBonus}/{entry.m_eUpgradeType}, expected={field.Base}."));

            // The classic-mode parsed bonus precedes the Street Brawl cache and upgrade type.
            var offset = StreetBrawlUpgradeBonus.Offset + IntPtr.Size;
            if (UpgradeType.Offset != offset + 2 * sizeof(float))
                throw new InvalidOperationException("Unexpected layout for native upgrade bonuses.");
            var address = entry.Handle + offset;
            var cached = ReadAbilityNumber(address);
            var units = metres && !SameStockFloat(cached, stock) ? 1f / 0.0254f : 1f;
            if (!SameStockFloat(cached, stock * units) ||
                (float.TryParse(entry.m_strStreetBrawlBonus, NumberStyles.Float, CultureInfo.InvariantCulture, out var brawl) &&
                 !SameStockFloat(ReadAbilityNumber(address + sizeof(float)), brawl)))
                throw new InvalidOperationException($"Unexpected bonus cache for {stats.Ability}/{field.Tier + 1}/{field.Name}.");
            changes.Add(new(address, new($"{field.Name}/AP{field.Tier + 1}", cached, field.Value * units)));
        }
        return changes.ToArray();
    }

    private static AbilityValueChange PlanAbilityScale(Schema.CitadelAbilityVData definition, NativeStatValue field, string kind)
    {
        var property = definition.m_mapAbilityProperties[field.Name] ??
            throw new InvalidOperationException($"Missing {kind} property {field.Name}.");
        // CEmbeddedSubclass stores the VData pointer as its second pointer.
        var scale = Marshal.ReadIntPtr(property.m_subclassScaleFunction.Address + IntPtr.Size);
        if (scale == 0 || (kind == "Boon" && SchemaObject.At<Schema.CScaleFunctionVData>(scale).m_eSpecificStatScaleType != Schema.EStatsType.ELevelUpBoons))
            throw new InvalidOperationException($"Missing {kind} scaling for {field.Name}.");
        return CheckedNumber(scale + SpiritScale.Offset, new($"{field.Name}/{kind}", field.Base, field.Value));
    }

    private static AbilityValueChange CheckedNumber(nint address, AbilityValue field)
    {
        if (ReadAbilityNumber(address) != field.Base)
            throw new InvalidOperationException($"Unexpected stock number for {field.Name}.");
        return new(address, field);
    }

    private static bool SameStockFloat(float actual, float expected) =>
        MathF.Abs(actual - expected) <= MathF.Abs(expected) * 1e-6f;
}
