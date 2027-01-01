using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace ChaosRoll;

internal sealed record DiagnosticValues(int Health, float Cooldown);
internal sealed record PriestStatRoll(int Health, float Regen, string RulesHash, string BaseHash, string PayloadHash,
    int CompensationLinks, JsonElement Result);
internal sealed record WeaponRangeRoll(float FalloffStart, float FalloffEnd, float MaxRange, string RulesHash, string BaseHash,
    string PayloadHash, int CompensationLinks, JsonElement Result);
internal sealed record FlaskStatRoll(float Damage, float Cooldown, float WeaponPowerDebuff, float DebuffDuration,
    string RulesHash, string BaseHash, string PayloadHash, int CompensationLinks, JsonElement Result);
internal sealed record GrenadeStatRoll(float Damage, float Recharge, float SlowPercent, float SlowDuration,
    string RulesHash, string BaseHash, string PayloadHash, int CompensationLinks, JsonElement Result);
internal sealed record HeroLoadout(string Hero, string[] Native, string[] Abilities);
internal sealed record AbilityRoll(string? Candidate, string CompatibilityHash, HeroLoadout[] Loadouts, string[] Precache,
    string[] Resources, string PayloadHash);
internal sealed record NativeRosterEntry(string Hero, string[] Slots);
internal sealed record NativeStatValue(string Name, float Base, float Value);
internal sealed record NativeUpgradeValue(string Name, float Base, float Value, int Tier, int Index);
internal sealed record ExpandedHeroStats(string Hero, NativeStatValue[] Starting, NativeStatValue[] Level);
internal sealed record ExpandedAbilityStats(string Ability, NativeStatValue[] Spirit, NativeStatValue[] Boons, NativeUpgradeValue[] Upgrades,
    NativeStatValue[] Summons);
internal sealed record TrooperBullet(float Base, float Damage);
internal sealed record TrooperHealth(string Type, int Base, int Health, TrooperBullet? PrimaryBullet = null);
internal sealed record NpcIntegerRoll(int Base, int Value);
internal sealed record TrooperStats(TrooperHealth[] Units, string BaseHash, JsonElement Result, string PayloadHash,
    int? RollVersion = null, NpcIntegerRoll? Bounty = null);
internal sealed record NeutralStats(string Type, NpcIntegerRoll Health, NpcIntegerRoll Reward, string BaseHash, JsonElement Result, string PayloadHash);
internal sealed record ItemStats(string Item, NpcIntegerRoll Health, int StockPrice, string BaseHash, JsonElement Result, string PayloadHash);
internal sealed record ShopItemRoll(string Item, int Tier, int StockOverride, int PriceBase, int Price, NativeStatValue[] Fields);
internal sealed record WeaponBulletRoll(float Base, float Value);
internal sealed record WeaponRoll(string Weapon, int Base, int Value, WeaponBulletRoll? BulletDamage = null, string? Hero = null,
    NativeStatValue[]? Ranges = null);
internal sealed record ArsenalRoll(int Version, ShopItemRoll[] Items, WeaponRoll[] Weapons, string PayloadHash);
internal sealed record ObjectiveHealth(string[] Variants, int Base, int Health);
internal sealed record ObjectiveBullet(float Base, float Damage);
internal sealed record ObjectiveStats(ObjectiveHealth Walker, string BaseHash, JsonElement Result, string PayloadHash,
    int? RollVersion = null, ObjectiveHealth? Guardian = null, ObjectiveBullet? GuardianPrimaryBullet = null);
internal sealed record NativeStatDefinition(string Ability, NativeStatValue[] Fields, float? Multiplier = null);
internal sealed record GlobalAbilityStats(NativeRosterEntry[] Heroes, NativeStatDefinition[] Definitions, JsonElement Audit,
    string PayloadHash, int? RollVersion = null, ExpandedHeroStats[]? HeroStats = null, ExpandedAbilityStats[]? AbilityStats = null);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Skip)]
internal sealed record AbilityRollAudit(AbilityRollLinks? Result, SpecializedAbilityRoll[]? Specialized, AbilityRollLinks? Balance = null);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Skip)]
internal sealed record SpecializedAbilityRoll(AbilityRollLinks Result);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Skip)]
internal sealed record AbilityRollLinks(string? Status, AbilityCompensationLink[]? Links);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Skip)]
internal sealed record AbilityCompensationLink(string Weak, AbilityCompensationSource[] Sources);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Skip)]
internal sealed record AbilityCompensationSource(string Id);
internal sealed record MatchSession(int SchemaVersion, string MatchId, string GameBuild, string DeadworksVersion,
    string Profile, string? Seed, DiagnosticValues? Expected, PriestStatRoll? Priest = null, WeaponRangeRoll? Weapon = null,
    AbilityRoll? Abilities = null, FlaskStatRoll? Flask = null, GrenadeStatRoll? Grenade = null, GlobalAbilityStats? GlobalStats = null,
    TrooperStats? Troopers = null, NeutralStats? Neutral = null, ItemStats? ItemStats = null, ObjectiveStats? ObjectiveStats = null,
    ArsenalRoll? Arsenal = null)
{
    public bool IsCombinedStats => Profile == "match-stats";

#if CHAOS_ROLL_6968
    private const string TargetBuild = "27800072";
    private const string TargetDeadworks = "0.6.10";
#elif CHAOS_ROLL_6965
    private const string TargetBuild = "27678042";
    private const string TargetDeadworks = "0.6.10";
#else
    private const string TargetBuild = "27334807";
    private const string TargetDeadworks = "0.6.8";
#endif

    public static MatchSession Load()
    {
        var path = Environment.GetEnvironmentVariable("CHAOS_ROLL_SESSION");
        var hash = Environment.GetEnvironmentVariable("CHAOS_ROLL_SESSION_SHA256");
        if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(hash))
            throw new InvalidDataException("Start the server through tools/start-match.ts to supply a match session.");

        var bytes = File.ReadAllBytes(path);
        if (!Convert.ToHexStringLower(SHA256.HashData(bytes)).Equals(hash, StringComparison.Ordinal))
            throw new InvalidDataException("Match session digest mismatch.");

        var session = JsonSerializer.Deserialize(bytes, SessionJson.Default.MatchSession);
        if (session is null || session.SchemaVersion != 1 || !Guid.TryParseExact(session.MatchId, "D", out _) ||
            session.GameBuild != TargetBuild || session.DeadworksVersion != TargetDeadworks)
            throw new InvalidDataException("Unsupported match session or version.");
#if CHAOS_ROLL_6965 || CHAOS_ROLL_6968
        if (!session.IsCombinedStats)
            throw new InvalidDataException("This Deadlock build requires the match-stats profile.");
#endif

        var hasSeed = session.Seed is { Length: 32 } seed && seed.All(Uri.IsHexDigit);
        var valid = (session.Profile == "priest-stats" || session.Priest is null) &&
            (session.Profile == "weapon-stats" || session.Weapon is null) &&
            (session.Profile is "flask-stats" or "ability-stats" || session.Flask is null) &&
            (session.Profile is "grenade-stats" or "ability-stats" || session.Grenade is null) &&
            (session.IsCombinedStats || session.Profile == "global-ability-stats" || session.GlobalStats is null) &&
            (session.IsCombinedStats || session.Profile == "trooper-stats" || session.Troopers is null) &&
            (session.IsCombinedStats || session.Profile == "neutral-stats" || session.Neutral is null) &&
            (session.IsCombinedStats || session.Profile == "item-stats" || session.ItemStats is null) &&
            (session.IsCombinedStats || session.Profile == "objective-stats" || session.ObjectiveStats is null) &&
            (session.GlobalStats?.RollVersion == 8) == (session.Arsenal?.Version == 4) &&
            (session.GlobalStats?.RollVersion == 10) == (session.Arsenal?.Version == 6) &&
            (session.Arsenal?.Version != 5 || session.GlobalStats?.RollVersion == 9) &&
            (session.IsCombinedStats ? session.Arsenal is null || IsArsenal(session.Arsenal) : session.Arsenal is null) &&
            (session.Profile is "abilities" or "ability-probe" || session.Abilities is null) && (session.Profile switch
        {
            "baseline" or "swap" or "objectives" => session.Seed is null && session.Expected is null,
            "numbers" => session.Seed is null && session.Expected is { Health: 900, Cooldown: 8 },
            "abilities" or "ability-probe" => hasSeed && session.Expected is null &&
                session.Abilities is { Loadouts.Length: > 0, Precache: not null, Resources: not null } roll &&
                IsDigest(roll.CompatibilityHash) && IsDigest(roll.PayloadHash) &&
                (session.Profile == "ability-probe") == !string.IsNullOrEmpty(roll.Candidate) &&
                roll.Loadouts.All(IsLoadout) && roll.Loadouts.Select(loadout => loadout.Hero).Distinct().Count() == roll.Loadouts.Length &&
                roll.Precache.All(IsIdentifier) && roll.Resources.All(IsParticlePath),
            "roll" => hasSeed &&
                session.Expected is { Health: >= 850 and <= 950, Cooldown: >= 7 and <= 10 },
            "priest-stats" => hasSeed && session.Expected is null &&
                session.Priest is { Health: >= 8 and <= 38_750, Regen: >= 0.02f and <= 20, CompensationLinks: >= 0 and <= 1,
                    Result.ValueKind: JsonValueKind.Object } stats &&
                IsDigest(stats.RulesHash) && IsDigest(stats.BaseHash) && IsDigest(stats.PayloadHash),
            "weapon-stats" => hasSeed && session.Expected is null &&
                session.Weapon is { FalloffStart: >= 7 and <= 35_434, MaxRange: >= 70 and <= 350_000, CompensationLinks: 0,
                    Result.ValueKind: JsonValueKind.Object } range &&
                range.FalloffStart < range.FalloffEnd && range.FalloffEnd < range.MaxRange &&
                IsDigest(range.RulesHash) && IsDigest(range.BaseHash) && IsDigest(range.PayloadHash),
            "flask-stats" => hasSeed && session.Expected is null && IsFlaskRoll(session.Flask),
            "grenade-stats" => hasSeed && session.Expected is null && IsGrenadeRoll(session.Grenade),
            "ability-stats" => hasSeed && session.Expected is null && IsFlaskRoll(session.Flask) && IsGrenadeRoll(session.Grenade),
            "global-ability-stats" => hasSeed && session.Expected is null && IsGlobalStats(session.GlobalStats),
            "trooper-stats" => hasSeed && session.Expected is null && IsTrooperStats(session.Troopers),
            "neutral-stats" => hasSeed && session.Expected is null && IsNeutralStats(session.Neutral),
            "item-stats" => hasSeed && session.Expected is null && IsItemStats(session.ItemStats),
            "objective-stats" => hasSeed && session.Expected is null && IsObjectiveStats(session.ObjectiveStats),
            "match-stats" => hasSeed && session.Expected is null &&
                session.GlobalStats is { RollVersion: 3 or 4 or 5 or 6 or 7 or 8 or 9 or 10 } && IsGlobalStats(session.GlobalStats) &&
                session.Troopers is { RollVersion: 3 } && IsTrooperStats(session.Troopers, session.GlobalStats.RollVersion == 9) &&
                IsNeutralStats(session.Neutral, session.GlobalStats.RollVersion == 9) && IsItemStats(session.ItemStats, session.GlobalStats.RollVersion == 9) &&
                session.ObjectiveStats is { RollVersion: 3 } && IsObjectiveStats(session.ObjectiveStats, session.GlobalStats.RollVersion == 9),
            _ => false,
        });
        return valid ? session : throw new InvalidDataException("Invalid diagnostic profile or values.");
    }

    private static bool IsTrooperStats(TrooperStats? stats, bool wide = false) =>
        stats is { Units.Length: 2, Result.ValueKind: JsonValueKind.Object, RollVersion: null or 2 or 3 } &&
        IsDigest(stats.BaseHash) && IsDigest(stats.PayloadHash) &&
        (stats.RollVersion == 3 ? IsNpcValue(stats.Bounty, 100, wide) : stats.Bounty is null) &&
        stats.Units.Select(unit => unit?.Type).SequenceEqual(["trooper_medic", "trooper_normal"]) &&
        stats.Units.All(unit => unit.Base is > 0 and <= 1000 && InNpcRange(unit.Base, unit.Health, wide) &&
            (stats.RollVersion is 2 or 3 ? unit.PrimaryBullet is { Base: > 0 and <= 1000 } bullet &&
                InNpcRange(bullet.Base, bullet.Damage, wide) : unit.PrimaryBullet is null));

    private static bool IsNeutralStats(NeutralStats? stats, bool wide = false) =>
        stats is { Type: "neutral_drain_creature_weak", Result.ValueKind: JsonValueKind.Object } &&
        IsDigest(stats.BaseHash) && IsDigest(stats.PayloadHash) &&
        IsNpcValue(stats.Health, 142, wide) && IsNpcValue(stats.Reward, 43, wide);

    private static bool IsItemStats(ItemStats? stats, bool wide = false) =>
        stats is { Item: "upgrade_health", StockPrice: 800, Result.ValueKind: JsonValueKind.Object } &&
        IsDigest(stats.BaseHash) && IsDigest(stats.PayloadHash) && IsNpcValue(stats.Health, 210, wide);

    private static bool IsArsenal(ArsenalRoll arsenal) =>
        arsenal is { Version: 1 or 2 or 3 or 4 or 5 or 6, Items.Length: > 0, Weapons.Length: > 0 } && IsDigest(arsenal.PayloadHash) &&
        arsenal.Items.All(item => item is { Tier: >= 1 and <= 5, StockOverride: >= 0, PriceBase: > 0, Price: > 0 } &&
            IsIdentifier(item.Item) && (arsenal.Version == 1
                ? item.Price >= item.PriceBase * 0.6 && item.Price <= item.PriceBase * 1.6
                : item.Price == item.PriceBase) &&
            IsStatList(item.Fields, IsIdentifier)) &&
        arsenal.Items.Select(item => item.Item).Distinct(StringComparer.Ordinal).Count() == arsenal.Items.Length &&
        arsenal.Items.Count(item => item.Item == "upgrade_health") == 1 &&
        arsenal.Weapons.All(weapon => weapon is { Base: > 0, Value: > 0 } && IsIdentifier(weapon.Weapon) &&
            (arsenal.Version == 5 ? IsFiniteMultiplier(weapon.Base, weapon.Value) :
                weapon.Value >= weapon.Base * 0.5 && weapon.Value <= weapon.Base * 2) &&
            (arsenal.Version >= 3
                ? weapon.BulletDamage is { Base: > 0 } bullet && float.IsFinite(bullet.Base) && float.IsFinite(bullet.Value) &&
                  (arsenal.Version == 5 ? IsFiniteMultiplier(bullet.Base, bullet.Value) : bullet.Value >= bullet.Base * 0.5f && bullet.Value <= bullet.Base * 2f)
                : weapon.BulletDamage is null) &&
            (weapon.Ranges is null || arsenal.Version is 5 or 6 && IsWeaponRangeRoll(weapon.Ranges))) &&
        arsenal.Weapons.Select(weapon => weapon.Weapon).Distinct(StringComparer.Ordinal).Count() == arsenal.Weapons.Length;

    private static bool IsWeaponRangeRoll(NativeStatValue[] ranges) =>
        ranges.Select(field => field?.Name).SequenceEqual(["m_flDamageFalloffStartRange", "m_flDamageFalloffEndRange", "m_flRange"]) &&
        ranges.All(field => field.Base > 0 && IsFiniteMultiplier(field.Base, field.Value)) &&
        ranges[0].Base.CompareTo(ranges[1].Base) == ranges[0].Value.CompareTo(ranges[1].Value) &&
        ranges[1].Base.CompareTo(ranges[2].Base) == ranges[1].Value.CompareTo(ranges[2].Value) &&
        ranges.All(field => MathF.Abs(field.Value / field.Base - ranges[0].Value / ranges[0].Base) <= ranges[0].Value / ranges[0].Base * 1e-6f);

    private static bool IsObjectiveStats(ObjectiveStats? stats, bool wide = false) =>
        stats is { Walker: { Base: 6000, Variants.Length: 4 } walker,
            Result.ValueKind: JsonValueKind.Object } && IsDigest(stats.BaseHash) && IsDigest(stats.PayloadHash) &&
        InNpcRange(walker.Base, walker.Health, wide) &&
        walker.Variants.SequenceEqual(["alt_npc_boss_tier2", "alt_npc_boss_tier2_weak", "npc_boss_tier2", "npc_boss_tier2_weak"]) &&
        (stats is { RollVersion: null, Guardian: null, GuardianPrimaryBullet: null } ||
            (stats.Guardian is { Base: 5500, Variants.Length: 2 } guardian && InNpcRange(guardian.Base, guardian.Health, wide) &&
             guardian.Variants.SequenceEqual(["alt_npc_boss_tier1", "npc_boss_tier1"]) &&
             (stats is { RollVersion: 2, GuardianPrimaryBullet: null } ||
              (stats is { RollVersion: 3, GuardianPrimaryBullet: { Base: 16 } bullet } && InNpcRange(bullet.Base, bullet.Damage, wide) &&
               Math.Abs(bullet.Damage - bullet.Base * guardian.Base / guardian.Health) <= 0.00051f))));

    private static bool InNpcRange(float stock, float value, bool wide) =>
        wide ? IsFiniteMultiplier(stock, value) : value >= stock * 0.5f && value <= stock * 2;

    private static bool IsNpcValue(NpcIntegerRoll? value, int stock, bool wide) =>
        value?.Base == stock && InNpcRange(stock, value.Value, wide);

    private static bool IsGlobalStats(GlobalAbilityStats? stats)
    {
        if (stats is not { Heroes.Length: > 0, Definitions.Length: > 0, Audit.ValueKind: JsonValueKind.Object } ||
            stats.RollVersion is not (null or 2 or 3 or 4 or 5 or 6 or 7 or 8 or 9 or 10) || !IsDigest(stats.PayloadHash) ||
            stats.Heroes.Any(hero => hero is null || !IsIdentifier(hero.Hero) || !IsAbilitySet(hero.Slots)) ||
            stats.Heroes.Select(hero => hero.Hero).Distinct(StringComparer.Ordinal).Count() != stats.Heroes.Length)
            return false;
        var native = stats.Heroes.SelectMany(hero => hero.Slots).ToHashSet(StringComparer.Ordinal);
        var defined = new Dictionary<string, NativeStatDefinition>(StringComparer.Ordinal);
        foreach (var definition in stats.Definitions)
        {
            if (definition is null || !native.Contains(definition.Ability) || !defined.TryAdd(definition.Ability, definition) ||
                definition.Fields is not { Length: > 0 } || definition.Fields.Any(field => !IsGlobalValue(field, definition.Ability, stats.RollVersion)) ||
                definition.Fields.Select(field => field.Name).Distinct(StringComparer.Ordinal).Count() != definition.Fields.Length ||
                !HasValidMultiplier(definition, stats.RollVersion) || !HasValidViktorCoverage(definition, stats.RollVersion))
                return false;
        }
        return stats.Heroes.All(hero => hero.Slots.Any(defined.ContainsKey)) &&
            (stats.RollVersion is >= 3 ? HasExpandedStats(stats, defined) : stats.HeroStats is null && stats.AbilityStats is null);
    }

    private static bool HasExpandedStats(GlobalAbilityStats stats, Dictionary<string, NativeStatDefinition> defined)
    {
        var wide = stats.RollVersion is 9 or 10;
        if (stats.HeroStats is not { } heroes || stats.AbilityStats is not { Length: > 0 } abilities ||
            !heroes.Select(hero => hero?.Hero).SequenceEqual(stats.Heroes.Select(hero => hero.Hero)) ||
            abilities.Select(ability => ability?.Ability).Distinct(StringComparer.Ordinal).Count() != abilities.Length) return false;
        return heroes.All(hero => (wide ? IsRandomStarting(hero.Starting) : IsStatList(hero.Starting,
            name => name is "EMaxHealth" or "EBaseHealthRegen" or "EMaxMoveSpeed" or "ELightMeleeDamage" or "EHeavyMeleeDamage" or "EStamina",
            required: true)) &&
            IsStatList(hero.Level, name => wide ? RandomStats.Level.Contains(name) : name is "MODIFIER_VALUE_BASE_BULLET_DAMAGE_FROM_LEVEL" or
                "MODIFIER_VALUE_BASE_HEALTH_FROM_LEVEL" or "MODIFIER_VALUE_BASE_MELEE_DAMAGE_FROM_LEVEL" or
                "MODIFIER_VALUE_TECH_POWER", required: true)) && abilities.All(ability =>
            ability is not null && IsIdentifier(ability.Ability) && defined.TryGetValue(ability.Ability, out var definition) &&
            IsStatList(ability.Spirit, name => wide ? WideAbilityKind(name) is not null : name is "Damage" or "HealAmount") &&
            IsStatList(ability.Boons, name => (ability.Ability, name) is
                ("citadel_ability_shieldedsentry", "TurretBaseHealth") or
                ("ability_necro_hauntingskull" or "ability_necro_gravestone", "SummonHealth")) &&
            IsStatList(ability.Summons, name => (ability.Ability, name) is
                ("ability_necro_zombiewall", "SummonCount") or ("ability_necro_gravestone", "SummonBurstCount")) &&
            ability.Summons.All(field => field.Value >= 1 && field.Value <= (field.Name == "SummonCount" ? 5 : 6) &&
                field.Value == MathF.Truncate(field.Value)) &&
            ability.Upgrades is not null && ability.Upgrades.All(upgrade => upgrade is not null &&
                upgrade.Tier is >= 0 and < 4 && upgrade.Index is >= 0 and < 64 &&
                ((wide ? WideAbilityKind(upgrade.Name) is not (null or "percent") : upgrade.Name is "Damage" or "HealAmount" or "AbilityCooldown") ||
                    (ability.Ability == "ability_necro_zombiewall" && upgrade.Name == "SummonCount" &&
                        upgrade.Base == 1 && upgrade.Value is >= 1 and <= 3 && upgrade.Value == MathF.Truncate(upgrade.Value))) &&
                IsFiniteMultiplier(upgrade.Base, upgrade.Value) &&
                MathF.Sign(upgrade.Base) == (upgrade.Name == "AbilityCooldown" ||
                    wide && upgrade.Name is ("AbilityCooldownBetweenCharge" or "AbilityCastDelay") ? -1 : 1)) &&
            ability.Upgrades.Select(upgrade => (upgrade.Tier, upgrade.Index)).Distinct().Count() == ability.Upgrades.Length &&
            HasSafeProgression(ability, definition, wide));
    }

    private static bool HasSafeProgression(ExpandedAbilityStats ability, NativeStatDefinition definition, bool wide)
    {
        if (ability.Spirit.Any(scale => !definition.Fields.Any(field => field.Name == scale.Name))) return false;
        foreach (var upgrades in ability.Upgrades.GroupBy(upgrade => upgrade.Name))
        {
            var fields = upgrades.Key == "SummonCount" ? ability.Summons : definition.Fields;
            var rolledBase = fields.SingleOrDefault(field => field.Name == upgrades.Key);
            if (rolledBase is null) return false;
            var upgraded = rolledBase.Value + upgrades.Sum(upgrade => (double)upgrade.Value);
            // The session stores engine floats. Leave room for representation error at the generated 0.125 s floor.
            if (((upgrades.Key == "AbilityCooldown" || wide && upgrades.Key == "AbilityCooldownBetweenCharge") && upgraded < 0.1249) ||
                (wide && upgrades.Key == "AbilityCastDelay" && upgraded < rolledBase.Base * 0.009999) ||
                (upgrades.Key == "SummonCount" && upgraded > 8)) return false;
        }
        return true;
    }

    private static bool IsStatList(NativeStatValue[]? fields, Func<string, bool> allowed, bool required = false) =>
        fields is not null && (!required || fields.Length > 0) && fields.All(field => field is not null &&
            allowed(field.Name) && field.Base > 0 && IsFiniteMultiplier(field.Base, field.Value)) &&
        fields.Select(field => field.Name).Distinct(StringComparer.Ordinal).Count() == fields.Length;

    private static bool IsRandomStarting(NativeStatValue[]? fields) =>
        fields is { Length: > 0 } && fields.All(field => field is not null && IsFiniteMultiplier(field.Base, field.Value) &&
            (RandomStats.StartingPercent.Contains(field.Name) ? MathF.Abs(field.Value) <= 85 :
                RandomStats.Starting.Contains(field.Name) && field.Base > 0)) &&
        fields.Count(field => field.Name == "EMaxHealth") == 1 &&
        fields.Select(field => field.Name).Distinct(StringComparer.Ordinal).Count() == fields.Length;

    private static bool IsFiniteMultiplier(float stock, float value) => float.IsFinite(stock) && float.IsFinite(value) &&
        stock != 0 && value / stock is >= 0.009999f and <= 50.0001f;

    private static bool HasValidMultiplier(NativeStatDefinition definition, int? version)
    {
        if (version is null) return definition.Multiplier is null;
        if (definition.Multiplier is not (float multiplier and >= 0.01f and <= 50f)) return false;
        if (version is 9 or 10) return definition.Fields.All(field => WideAbilityKind(field.Name) == "percent" ||
            MathF.Abs(field.Value / field.Base - multiplier) <= multiplier * 1e-6f);
        var effects = GetAbilityBalanceEffects(definition.Ability, version);
        var extendedCooldown = version >= 6 && definition.Fields.Any(field =>
            field.Name == "AbilityCooldown" && field.Value > AbilityBalance.ExtendedCooldownSeconds);
        var needsEffects = extendedCooldown || multiplier > AbilityBalance.LongCooldownFactor;
        if ((extendedCooldown && effects.Length == 0) || effects.Any(effect =>
            definition.Fields.Any(field => field.Name == effect.Name) != needsEffects))
            return false;
        var budget = effects.Length == 2 ? MathF.Sqrt(multiplier) : multiplier;
        return definition.Fields.All(field =>
        {
            if (version is 4 or 5 && IsViktorCoverageField(definition.Ability, field.Name)) return true;
            var effect = effects.FirstOrDefault(effect => field.Name == effect.Name);
            var expected = effect is null ? multiplier : effect.Kind == "duration" ? budget : MathF.Sqrt(budget);
            return MathF.Abs(field.Value / field.Base - expected) <= expected * 1e-6f;
        });
    }

    private sealed record AbilityBalanceEffect(string Name, string Kind, int Since);

    private sealed record AbilityBalanceProfile(float LongCooldownFactor, float ExtendedCooldownSeconds,
        float MaxCooldownSeconds, Dictionary<string, AbilityBalanceEffect[]> Effects);

    private static readonly AbilityBalanceProfile AbilityBalance = LoadAbilityBalance();

    private sealed record RandomStatsProfile((Regex Pattern, string Kind)[] Ability, HashSet<string> Starting,
        HashSet<string> StartingPercent, HashSet<string> Level);
    private static readonly RandomStatsProfile RandomStats = LoadRandomStats();

    private static RandomStatsProfile LoadRandomStats()
    {
        using var resource = typeof(MatchSession).Assembly.GetManifestResourceStream("ChaosRoll.RandomStats") ??
            throw new InvalidDataException("Missing the Random stat definitions.");
        using var document = JsonDocument.Parse(resource);
        var root = document.RootElement;
        return new(root.GetProperty("ability").EnumerateArray().Select(entry =>
            (new Regex(entry.GetProperty("pattern").GetString()!, RegexOptions.CultureInvariant),
                entry.GetProperty("kind").GetString()!)).ToArray(),
            root.GetProperty("starting").EnumerateArray().Select(entry => entry.GetString()!).ToHashSet(StringComparer.Ordinal),
            root.GetProperty("startingPercent").EnumerateArray().Select(entry => entry.GetString()!).ToHashSet(StringComparer.Ordinal),
            root.GetProperty("level").EnumerateArray().Select(entry => entry.GetString()!).ToHashSet(StringComparer.Ordinal));
    }

    private static string? WideAbilityKind(string name) => IsIdentifier(name) ?
        RandomStats.Ability.FirstOrDefault(entry => entry.Pattern.IsMatch(name)).Kind : null;

    private static AbilityBalanceEffect[] GetAbilityBalanceEffects(string ability, int? version) =>
        AbilityBalance.Effects.TryGetValue(ability, out var effects) ? effects.Where(effect => version >= effect.Since).ToArray() : [];

    private static AbilityBalanceProfile LoadAbilityBalance()
    {
        using var resource = typeof(MatchSession).Assembly.GetManifestResourceStream("ChaosRoll.AbilityBalance") ??
            throw new InvalidDataException("Missing the ability balance definitions.");
        using var document = JsonDocument.Parse(resource);
        var root = document.RootElement;
        var effects = root.GetProperty("effects").EnumerateObject().ToDictionary(entry => entry.Name,
            entry => entry.Value.EnumerateArray().Select(effect => new AbilityBalanceEffect(effect.GetProperty("name").GetString()!,
                effect.GetProperty("kind").GetString()!,
                effect.TryGetProperty("since", out var since) ? since.GetInt32() : 5)).ToArray(), StringComparer.Ordinal);
        return new(root.GetProperty("longCooldownFactor").GetSingle(), root.GetProperty("extendedCooldownSeconds").GetSingle(),
            root.GetProperty("maxCooldownSeconds").GetSingle(), effects);
    }

    private static bool IsViktorCoverageField(string ability, string name) =>
        ability == "ability_frank_revive" && name is "Radius" or "HalfHeight";

    private static bool HasValidViktorCoverage(NativeStatDefinition definition, int? version)
    {
        if (version is not (4 or 5)) return true;
        var coverageFields = definition.Fields.Count(field => IsViktorCoverageField(definition.Ability, field.Name));
        var needsCoverage = definition.Ability == "ability_frank_revive" &&
            definition.Fields.Any(field => field is { Name: "AbilityCooldown", Value: >= 1000 });
        return coverageFields == (needsCoverage ? 2 : 0);
    }

    private static bool IsGlobalValue(NativeStatValue? field, string ability, int? version)
    {
        if (field is null || !IsFiniteMultiplier(field.Base, field.Value)) return false;
        if (version is 9 or 10)
            return WideAbilityKind(field.Name) switch
            {
                "percent" when field.Name == "WeaponPowerDebuff" => field.Base < 0 && field.Value is >= -85 and < 0,
                "percent" => field.Base > 0 && field.Value > 0 && field.Value <= (ability == "ability_ice_grenade" &&
                    field.Name == "SlowPercent" ? 90 : 85),
                not null => field.Base > 0 && field.Value > 0 &&
                    (!field.Name.StartsWith("AbilityCooldown", StringComparison.Ordinal) || field.Value >= 0.125f),
                _ => false,
            };
        if (GetAbilityBalanceEffects(ability, version).Any(effect => effect.Name == field.Name))
            return field.Base > 0 && field.Value > 0;
        return field.Name switch
        {
            "AbilityCooldown" => field.Base > 0 && field.Value > 0 &&
                (version is not (>= 5) || (version == 5 && ability == "ability_frank_revive") ||
                    field.Value <= AbilityBalance.MaxCooldownSeconds),
            "Damage" or "HealAmount" => field.Base > 0 && field.Value > 0,
            "WeaponPowerDebuff" => ability == "ability_warden_crowd_control" && field.Base < 0 && field.Value < 0,
            "DebuffDuration" => ability == "ability_warden_crowd_control" && field.Base > 0 && field.Value > 0,
            "SlowPercent" or "SlowDuration" => ability == "ability_ice_grenade" && field.Base > 0 && field.Value > 0,
            "Radius" => version is 4 or 5 && IsViktorCoverageField(ability, field.Name) && field is { Base: 18, Value: 900 },
            "HalfHeight" => version is 4 or 5 && IsViktorCoverageField(ability, field.Name) && field is { Base: 15, Value: 750 },
            _ => false,
        };
    }

    private static bool IsFlaskRoll(FlaskStatRoll? roll) => roll is
        { Damage: >= 0.6f and <= 3000, Cooldown: >= 7.125f and <= 600,
            WeaponPowerDebuff: >= -60 and <= -0.3f, DebuffDuration: >= 0.07f and <= 70,
            CompensationLinks: >= 0 and <= 2, Result.ValueKind: JsonValueKind.Object } &&
        IsDigest(roll.RulesHash) && IsDigest(roll.BaseHash) && IsDigest(roll.PayloadHash);

    private static bool IsGrenadeRoll(GrenadeStatRoll? roll) => roll is
        { Damage: >= 0.6f and <= 3000, Recharge: >= 10.125f and <= 1500, SlowPercent: >= 0.32f and <= 90,
            SlowDuration: >= 0.04f and <= 40, CompensationLinks: >= 0 and <= 2, Result.ValueKind: JsonValueKind.Object } &&
        IsDigest(roll.RulesHash) && IsDigest(roll.BaseHash) && IsDigest(roll.PayloadHash);

    private static bool IsDigest(string? hash) => hash is { Length: 64 } && hash.All(Uri.IsHexDigit);
    private static bool IsIdentifier(string? name) =>
        name is { Length: > 0 and <= 128 } && name.All(c => char.IsAsciiLetterOrDigit(c) || c == '_');
    private static bool IsParticlePath(string? path) =>
        path is { Length: > 0 and <= 260 } && path.StartsWith("particles/", StringComparison.Ordinal) &&
        path.EndsWith(".vpcf", StringComparison.Ordinal) &&
        path[..^5].Split('/').All(part => part.Length > 0 &&
            part.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-'));
    private static bool IsLoadout(HeroLoadout? loadout) => loadout is not null && IsIdentifier(loadout.Hero) &&
        IsAbilitySet(loadout.Native) && IsAbilitySet(loadout.Abilities);
    private static bool IsAbilitySet(string[]? names) =>
        names is { Length: 4 } && names.All(IsIdentifier) && names.Distinct().Count() == 4;
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow)]
[JsonSerializable(typeof(MatchSession))]
[JsonSerializable(typeof(AbilityRollAudit))]
internal partial class SessionJson : JsonSerializerContext;
