using System.Reflection;
using System.Runtime.InteropServices;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const uint StringTokenSeed = 0x31415926;
    private bool _arsenalApplied;

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate nint LookupVDataByHash(int typeFilter, uint hash);

    private void ApplyArsenal(ArsenalRoll arsenal, ItemStats? directHealthRoll)
    {
        var lookup = BindEquipmentLookup();
        var weapons = new List<(WeaponRoll Roll, Schema.CCitadelWeaponInfo Definition)>();
        var bonuses = new List<AbilityValueChange>();
        AbilityValueChange[] health = [];
        foreach (var item in arsenal.Items)
        {
            var definition = ResolveArsenalDefinition<Schema.CitadelItemVData>(lookup, item.Item);
            if ((int)definition.m_iItemTier != item.Tier || Math.Max(0, definition.m_nShopPriceOverride) != item.StockOverride)
                throw new InvalidOperationException($"Unexpected shop definition for {item.Item}.");
            bonuses.AddRange(PlanAbilityValues(definition,
                item.Fields.Select(field => new AbilityValue(field.Name, field.Base, field.Value)), item.Item));
            if (directHealthRoll?.Item == item.Item) health = PlanItemHealth(definition, directHealthRoll);
        }
        if (directHealthRoll is not null && health.Length == 0)
            throw new InvalidOperationException($"Missing shop definition for {directHealthRoll.Item}.");
        foreach (var weapon in arsenal.Weapons)
        {
            var definition = ResolveArsenalDefinition<Schema.CitadelAbilityVData>(lookup, weapon.Weapon).m_mapWeaponInfos["primary"];
            if (definition is null || definition.m_iClipSize != weapon.Base ||
                weapon.Value < definition.m_iAmmoConsumedPerShot ||
                (definition.m_iChargedAmmoConsumedPerShot <= weapon.Base && weapon.Value < definition.m_iChargedAmmoConsumedPerShot))
                throw new InvalidOperationException($"Unexpected magazine or shot cost for {weapon.Weapon}.");
            if (weapon.BulletDamage is { } bullet && definition.m_flBulletDamage != bullet.Base)
                throw new InvalidOperationException($"Unexpected stock bullet damage for {weapon.Weapon}.");
            if (weapon.Ranges is { } ranges && WeaponRanges.Read(definition) != StockRanges(ranges))
                throw new InvalidOperationException($"Unexpected stock range for {weapon.Weapon}.");
            weapons.Add((weapon, definition));
        }

        var written = 0;
        try
        {
            foreach (var (weapon, definition) in weapons)
            {
                written++;
                definition.m_iClipSize = weapon.Value;
                if (definition.m_iClipSize != weapon.Value)
                    throw new InvalidOperationException($"Magazine write failed for {weapon.Weapon}.");
                if (weapon.BulletDamage is { } bullet)
                {
                    definition.m_flBulletDamage = bullet.Value;
                    if (definition.m_flBulletDamage != bullet.Value)
                        throw new InvalidOperationException($"Bullet damage write failed for {weapon.Weapon}.");
                }
                if (weapon.Ranges is { } ranges)
                {
                    var values = new WeaponRanges(ranges[0].Value, ranges[1].Value, ranges[2].Value);
                    values.Apply(definition);
                    if (WeaponRanges.Read(definition) != values)
                        throw new InvalidOperationException($"Weapon range write failed for {weapon.Weapon}.");
                }
            }
            ApplyNumberChanges(bonuses.Concat(health).ToArray(), "shop-item", logValues: false);
        }
        catch
        {
            foreach (var (weapon, definition) in weapons.Take(written))
            {
                definition.m_iClipSize = weapon.Base;
                if (weapon.BulletDamage is { } bullet) definition.m_flBulletDamage = bullet.Base;
                if (weapon.Ranges is { } ranges) StockRanges(ranges).Apply(definition);
            }
            throw;
        }

        // The native shop uses client VData for affordability and recipe previews.
        foreach (var item in arsenal.Items)
            Log($"shop-price item={item.Item} stock={item.PriceBase} applied={item.PriceBase} stats={item.Fields.Length}");
        foreach (var (weapon, _) in weapons)
        {
            Log($"weapon-magazine weapon={weapon.Weapon} stock={weapon.Base} applied={weapon.Value}");
            if (weapon.BulletDamage is { } bullet)
                Log(FormattableString.Invariant($"weapon-bullet weapon={weapon.Weapon} stock={bullet.Base:F3} applied={bullet.Value:F3}"));
            if (weapon.Ranges is { } ranges)
                Log(FormattableString.Invariant($"weapon-range weapon={weapon.Weapon} falloff-start={ranges[0].Value:F3} falloff-end={ranges[1].Value:F3} maximum={ranges[2].Value:F3}"));
        }
        if (directHealthRoll is not null)
        {
            LogNumberChanges(health, directHealthRoll.Item);
            _itemChanges = health;
        }
        _arsenalApplied = true;
        Log($"arsenal-applied items={arsenal.Items.Length} bonuses={bonuses.Count} magazines={weapons.Count}");
    }

    private static WeaponRanges StockRanges(NativeStatValue[] ranges) => new(ranges[0].Base, ranges[1].Base, ranges[2].Base);

    private static LookupVDataByHash BindEquipmentLookup()
    {
        // The pinned SDKs use this callback for imbued abilities but expose no public definition lookup.
        // Resolving through the same callback avoids creating item entities that require a pawn owner.
        var callbacks = typeof(CBaseEntity).Assembly.GetType("DeadworksManaged.Api.NativeInterop")?
            .GetField("_cb", BindingFlags.Static | BindingFlags.NonPublic)?.GetValue(null);
        var entry = callbacks?.GetType().GetField(nameof(LookupVDataByHash))?.GetValue(callbacks);
        if (entry is not nint address || address == 0)
            throw new InvalidOperationException("The Deadworks SDK does not expose the equipment VData lookup.");
        return Marshal.GetDelegateForFunctionPointer<LookupVDataByHash>(address);
    }

    private static T ResolveArsenalDefinition<T>(LookupVDataByHash lookup, string name) where T : SchemaObject, ISchemaClass<T>
    {
        var address = lookup(-1, MurmurHash2.HashLowerCase(name, StringTokenSeed));
        if (address == 0 || SchemaObject.At<Schema.CEntitySubclassVDataBase>(address).EntryName != name)
            throw new InvalidOperationException($"Cannot resolve equipment definition {name}.");
        return SchemaObject.At<T>(address);
    }
}
