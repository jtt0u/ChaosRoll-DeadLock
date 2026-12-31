using System.Text.Json;
using DeadworksManaged.Api;
using DeadworksManaged.Api.UI;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private static readonly JsonSerializerOptions HudJson = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private readonly Lazy<NativeAbilityReadout?> _nativeAbilityReadout = new(NativeAbilityReadout.Bind);

    private sealed record HudAbilityField(string Name, string Label, float Base, float Current);
    private sealed record HudAbilityStats(string Name, HudAbilityField[] Fields);

    private void UpdateMatchStatsHud(CCitadelPlayerController owner, CCitadelPlayerPawn? pawn, UIPanel panel, MatchHudState state)
    {
        var alive = state.Health.Maximum > 0;
        // Keep HP responsive. Stagger native ability reads across the eight 100 ms ticks.
        if (alive && state.HeroStats is { Length: > 0 } && owner.Slot % 8 != _hudPhase) return;
        if (!alive && state.HeroStats == "") return;
        var heroStats = alive ? ReadHeroHudStats(owner, pawn!, ReadAmmoHud(owner, pawn!)) : "";
        if (state.HeroStats != heroStats)
        {
            state.HeroStats = heroStats;
            panel.Set(owner.Recipients, "heroStats", heroStats);
        }

        var hasKit = alive && _shownAbilityStats.TryGetValue(owner.Slot, out var shown) && shown == (pawn!.EntityHandle, pawn.HeroID);
        for (var index = 0; index < SignatureSlots.Length; index++)
        {
            var ability = hasKit ? pawn!.AbilityComponent.GetAbilityBySlot(SignatureSlots[index]) : null;
            var stats = ability is { IsValid: true } ? ReadHudAbilityStats(ability) : null;
            var payload = stats is null ? "" : JsonSerializer.Serialize(stats, HudJson);
            if ((state.Abilities[index] ?? "") == payload) continue;
            state.Abilities[index] = payload;
            panel.Set(owner.Recipients, $"ability{index + 1}", payload);
        }
    }

    private string ReadHeroHudStats(CCitadelPlayerController owner, CCitadelPlayerPawn pawn, AmmoHudState ammo)
    {
        var stats = new Dictionary<string, object>(StringComparer.Ordinal)
        {
            ["Health"] = pawn.GetMaxHealth(),
        };
        if (ammo.Maximum > 0) stats["Ammo"] = ammo.Maximum;
        if (ammo.ReloadSeconds > 0 && float.IsFinite(ammo.ReloadSeconds))
            stats["ReloadTime"] = MathF.Round(ammo.ReloadSeconds, 3);
        if (owner.AsSchema<Schema.CCitadelPlayerController>()?.m_PlayerDataGlobal.m_flHealthRegen is float regen && float.IsFinite(regen))
            stats["Regen"] = MathF.Round(regen, 2);
        if (pawn.AsSchema<Schema.CBasePlayerPawn>()?.m_pMovementServices?.m_flMaxspeed is > 0 and var speed && float.IsFinite(speed))
            stats["MoveSpeed"] = MathF.Round(speed * 0.0254f, 2);
        if (_arsenalApplied && _session?.Arsenal?.Version >= 3 &&
            ReadPrimaryBulletDamage(pawn) is { } bulletDamage)
            stats["BaseBulletDamage"] = MathF.Round(bulletDamage, 3);
        var hero = pawn.AsSchema<Schema.CCitadelPlayerPawn>();
        if (hero is not null)
        {
            var stamina = hero.m_CCitadelAbilityComponent.m_ResourceStamina;
            if (stamina.m_flMaxValue is > 0 and var maximum && float.IsFinite(maximum))
                stats["Stamina"] = MathF.Round(maximum, 2);
            if (stamina.m_flPrevRegenRate is > 0 and var rate && float.IsFinite(1f / rate))
                stats["StaminaCooldown"] = MathF.Round(1f / rate, 2);
        }
        var bases = new Dictionary<string, float>(StringComparer.Ordinal);
        var deltas = ReadHeroRollDeltas(pawn, hero?.m_nLevel ?? 0, bases);
        if (bases.Count > 0) stats["RollBases"] = bases;
        if (deltas.Count > 0) stats["RollDeltas"] = deltas;
        return JsonSerializer.Serialize(stats, HudJson);
    }

    private Dictionary<string, float> ReadHeroRollDeltas(CCitadelPlayerPawn pawn, int level, Dictionary<string, float> bases)
    {
        var deltas = new Dictionary<string, float>(StringComparer.Ordinal);
        void Add(string name, float stock, float rolled, int digits)
        {
            var delta = MathF.Round(rolled - stock, digits);
            if (float.IsFinite(delta) && delta != 0) deltas[name] = delta;
        }
        // Keep base values separate from live totals. The client can correct a stock
        // label without replacing a total that already includes equipment or buffs.
        void Base(string name, float stock, float rolled)
        {
            if (!float.IsFinite(stock) || !float.IsFinite(rolled)) return;
            bases[name] = MathF.Round(rolled, 2);
            Add(name, stock, rolled, 2);
        }

        if (_expandedHeroes.TryGetValue(pawn.HeroID, out var hero))
        {
            foreach (var field in hero.Starting)
            {
                switch (field.Name)
                {
                    case "EMaxHealth": Add("Health", field.Base, field.Value, 0); break;
                    case "EBaseHealthRegen": Add("Regen", field.Base, field.Value, 2); break;
                    case "EMaxMoveSpeed": Base("MoveSpeed", field.Base, field.Value); break;
                    case "ESprintSpeed": Base("SprintSpeed", field.Base, field.Value); break;
                    case "EStamina": Base("Stamina", field.Base, field.Value); break;
                    case "EStaminaRegenPerSecond": Base("StaminaCooldown", 1f / field.Base, 1f / field.Value); break;
                    case "ETechRange": Base("AbilityRange", (field.Base - 1) * 100, (field.Value - 1) * 100); break;
                    case "ETechDuration": Base("AbilityDuration", (field.Base - 1) * 100, (field.Value - 1) * 100); break;
                    case "EHeroSpiritLifestealEffectiveness": Base("LifestealEffectiveness", field.Base * 100, field.Value * 100); break;
                    case "ETechArmorDamageReduction": Base("SpiritResist", field.Base, field.Value); break;
                    case "EMeleeResist": Base("MeleeResist", field.Base, field.Value); break;
                    case "EDebuffResist": Base("DebuffResist", field.Base, field.Value); break;
                }
            }
            if (level > 1 && hero.Level.FirstOrDefault(field => field.Name == "MODIFIER_VALUE_TECH_POWER") is { } spirit)
                Base("Spirit", spirit.Base * (level - 1), spirit.Value * (level - 1));
            if (hero.Starting.FirstOrDefault(field => field.Name == "EGroundDashDistanceInMeters") is { } distance &&
                hero.Starting.FirstOrDefault(field => field.Name == "EGroundDashDuration") is { } duration)
                Base("DashSpeed", distance.Base / duration.Base, distance.Value / duration.Value);
        }

        if (!_arsenalApplied || _session?.Arsenal is not { } arsenal ||
            pawn.AbilityComponent.GetAbilityBySlot(EAbilitySlot.WeaponPrimary) is not { IsValid: true } weapon)
            return deltas;

        var weaponName = weapon.AbilityName;
        if (arsenal.Weapons.FirstOrDefault(entry => entry.Weapon == weaponName) is not { } roll) return deltas;
        Add("Ammo", roll.Base, roll.Value, 0);
        if (roll.BulletDamage is { } bullet) Add("BaseBulletDamage", bullet.Base, ReadPrimaryBulletDamage(pawn) ?? bullet.Value, 3);
        return deltas;
    }

    private static float? ReadPrimaryBulletDamage(CCitadelPlayerPawn pawn)
    {
        var weapon = pawn.AbilityComponent.GetAbilityBySlot(EAbilitySlot.WeaponPrimary);
        var damage = weapon is { IsValid: true }
            ? weapon.AsSchema<Schema.CCitadel_Ability_PrimaryWeapon>()?.VData?.m_mapWeaponInfos["primary"]?.m_flBulletDamage
            : null;
        return damage is > 0 and var value && float.IsFinite(value) ? value : null;
    }

    private HudAbilityStats? ReadHudAbilityStats(CCitadelBaseAbility ability)
    {
        if (!ability.IsUnlocked) return null;
        var name = ability.AbilityName;
        if (!_globalDefinitions.TryGetValue(name, out var rolled) ||
            !_appliedAbilityDefinitions.TryGetValue(name, out var address) ||
            ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() is not { } definition ||
            definition.Handle != address) return null;

        _expandedAbilities.TryGetValue(name, out var expanded);
        var fields = rolled.Fields.Select(field => (field.Name, field.Value))
            .Concat((expanded?.Summons ?? []).Select(field => (field.Name, field.Value))).ToArray();
        var current = _nativeAbilityReadout.Value?.Read(ability,
            fields.Select(field => field.Name).ToHashSet(StringComparer.Ordinal));
        if (current is not { Count: > 0 }) return null;
        var rows = new List<HudAbilityField>();
        foreach (var (field, value) in fields)
        {
            if (!current.TryGetValue(field, out var live) || definition.m_mapAbilityProperties[field] is not { } property) continue;
            var label = string.IsNullOrEmpty(property.m_strLocTokenOverride) ? field : property.m_strLocTokenOverride;
            var actual = MathF.Round(live / AbilityPropertyUnits(property), 3);
            if (float.IsFinite(actual)) rows.Add(new(field, label, MathF.Round(value, 3), actual));
        }
        return rows.Count == 0 ? null : new(name, rows.ToArray());
    }
}
