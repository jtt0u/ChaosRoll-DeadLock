using System.Runtime.InteropServices;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private readonly record struct AbilityValue(string Name, float Base, float Value);
    private readonly record struct AbilityValueChange(nint Address, AbilityValue Field);
    private static readonly SchemaField StreetBrawlValue = new("CitadelAbilityProperty_t", "m_strStreetBrawlValue");
    private readonly Dictionary<string, nint> _appliedAbilityDefinitions = new(StringComparer.Ordinal);
    private readonly HashSet<int> _nativeConnectedClients = [];
    private readonly Dictionary<int, (uint Pawn, Heroes Hero)> _shownAbilityStats = [];
    private readonly Dictionary<int, (uint Pawn, Heroes Hero, float Deadline)> _pendingGlobalAbilities = [];

    private static bool IsNativeAbilityBotProbe => Environment.GetEnvironmentVariable("CHAOS_ROLL_NATIVE_ABILITY_BOT") == "1";
    private static bool HasNativeAbilityStats(MatchSession session) =>
        session.Flask is not null || session.Grenade is not null || session.GlobalStats is not null;

    private void ObserveNativeAbilityPlayers()
    {
        foreach (var owner in Players.GetAll())
        {
            if (owner.IsBot) continue;
            if (_session?.IsCombinedStats == true && _nativeConnectedClients.Contains(owner.Slot) &&
                !_matchClientSlots.ContainsKey(owner.Slot))
                TrackMatchClient(owner, owner.Slot);
            var pawn = owner.GetHeroPawn();
            if (pawn is { IsValid: true, IsAlive: true })
                ApplyInteractiveAbilityStats(pawn);
        }
    }

    private void ApplyInteractiveAbilityStats(CCitadelPlayerPawn pawn)
    {
        if (_session is not { } session || IsNativeAbilityBotProbe) return;
        if (pawn.Controller is { IsBot: false } owner &&
            _shownAbilityStats.TryGetValue(owner.Slot, out var shown) && shown == (pawn.EntityHandle, pawn.HeroID)) return;
        if (session.GlobalStats is not null)
        {
            try
            {
                var applied = ApplyGlobalStats(pawn);
                if (pawn.Controller is { IsBot: false } player && _nativeConnectedClients.Contains(player.Slot) && pawn.IsAlive)
                {
                    if (applied) _pendingGlobalAbilities.Remove(player.Slot);
                    else CheckGlobalAbilityDeadline(player, pawn);
                }
            }
            catch (Exception exception) { Fail(exception.Message); }
            return;
        }
        ApplyNativeAbilityStats(pawn, session);
    }

    private void CheckGlobalAbilityDeadline(CCitadelPlayerController player, CCitadelPlayerPawn pawn)
    {
        if (!_pendingGlobalAbilities.TryGetValue(player.Slot, out var pending) ||
            pending.Pawn != pawn.EntityHandle || pending.Hero != pawn.HeroID)
        {
            _pendingGlobalAbilities[player.Slot] = (pawn.EntityHandle, pawn.HeroID, GlobalVars.CurTime + 5);
            return;
        }
        if (GlobalVars.CurTime < pending.Deadline) return;
        var actual = SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)?.AbilityName ?? "missing");
        var expected = _globalRoster.TryGetValue(pawn.HeroID, out var hero) ? string.Join(',', hero.Slots) : "hero absent from session";
        throw new InvalidOperationException($"Native slots did not initialize for {pawn.HeroID.ToHeroName()}, slot {player.Slot}. Expected {expected}; observed {string.Join(',', actual)}.");
    }

    private void ApplyNativeAbilityStats(CCitadelPlayerPawn pawn, MatchSession session)
    {
        if (pawn.HeroID == Heroes.Warden && session.Flask is { } flask)
        {
            ApplyInteractiveAbility(pawn, WardenAbility, "flask", FlaskValues(flask));
        }
        else if (pawn.HeroID == Heroes.Kelvin && session.Grenade is { } grenade)
        {
            ApplyInteractiveAbility(pawn, KelvinGrenade, "grenade", GrenadeValues(grenade));
        }
    }

    private void StartCombinedAbilityProbe(MatchSession session)
    {
        if (Bots.Add(Heroes.Warden, 2, System.Numerics.Vector3.Zero) is null ||
            Bots.Add(Heroes.Kelvin, 3, System.Numerics.Vector3.Zero) is null)
        {
            Fail("Could not spawn Warden and Kelvin for the combined ability session.");
            return;
        }

        Timer.Sequence(step =>
        {
            if (FindReadyBot(Heroes.Warden) is not { } warden || FindReadyBot(Heroes.Kelvin) is not { } kelvin)
            {
                if (step.Run < 32) return step.Wait(TimeSpan.FromMilliseconds(250));
                Fail("Warden and Kelvin did not initialize in the combined ability session.");
                return step.Done();
            }

            var heroes = new[] { warden, kelvin };
            var originalSlots = heroes.SelectMany(pawn => SignatureSlots.Select(slot =>
                pawn.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle)).ToArray();
            foreach (var pawn in heroes) ApplyNativeAbilityStats(pawn, session);
            var currentSlots = heroes.SelectMany(pawn => SignatureSlots.Select(slot =>
                pawn.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle));
            if (_appliedAbilityDefinitions.ContainsKey(WardenAbility) && _appliedAbilityDefinitions.ContainsKey(KelvinGrenade) &&
                originalSlots.All(handle => handle is not null) && originalSlots.SequenceEqual(currentSlots))
                Log("diagnostic-complete profile=ability-stats");
            else Fail("The combined ability session did not preserve both native kits and apply both sets of values.");
            return step.Done();
        }).CancelOnMapChange();
    }

    private void ApplyInteractiveAbility(CCitadelPlayerPawn pawn, string abilityName, string logPrefix,
        AbilityValue[] values)
    {
        if (pawn.AbilityComponent.GetAbilityBySlot(FirstSlot) is not { IsValid: true } ability ||
            ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() is not { } definition) return;

        try
        {
            if (ability.AbilityName != abilityName)
                throw new InvalidOperationException($"Unexpected native slot 1 for {pawn.HeroID}.");
            if (_appliedAbilityDefinitions.TryGetValue(abilityName, out var address))
            {
                if (address != definition.Handle) throw new InvalidOperationException($"VData changed for {abilityName}.");
            }
            else
            {
                ApplyAbilityValues(definition, values, logPrefix);
                _appliedAbilityDefinitions.Add(abilityName, definition.Handle);
                Log($"{logPrefix}-native-slot hero={pawn.HeroID.ToHeroName()} ability={abilityName} slot=1");
            }
            if (pawn.Controller is { IsBot: false } owner && _nativeConnectedClients.Contains(owner.Slot))
            {
                _shownAbilityStats[owner.Slot] = (pawn.EntityHandle, pawn.HeroID);
            }
        }
        catch (Exception exception)
        {
            Fail(exception.Message);
        }
    }

    private static AbilityValueChange[] ApplyAbilityValues(Schema.CitadelAbilityVData definition, AbilityValue[] values,
        string logPrefix)
    {
        var changes = PlanAbilityValues(definition, values, logPrefix);
        ApplyNumberChanges(changes, logPrefix);
        return changes;
    }

    private static AbilityValueChange[] PlanAbilityValues(Schema.CitadelAbilityVData definition, IEnumerable<AbilityValue> values,
        string logPrefix)
    {
        // The build's parsed classic-mode float follows the Street Brawl value pointer.
        // The launcher pins the module. Both the text and the cached value must match before the write.
        var cacheOffset = StreetBrawlValue.Offset + IntPtr.Size;
        return values.Select(field =>
        {
            var property = definition.m_mapAbilityProperties[field.Name] ??
                throw new InvalidOperationException($"Missing ability property {field.Name}.");
            var address = property.Handle + cacheOffset;
            var units = AbilityPropertyUnits(property);
            var cached = ReadAbilityNumber(address);
            if (property.Number != field.Base || !SameStockFloat(cached, field.Base * units))
                throw new InvalidOperationException($"Unexpected stock {logPrefix} property {field.Name}: text {property.m_strValue}, cached {cached:R}, expected {field.Base * units:R}.");
            return new AbilityValueChange(address, field with { Base = cached, Value = field.Value * units });
        }).ToArray();
    }

    // The pinned parser caches distances using the exact inches-to-metres conversion.
    private static float AbilityPropertyUnits(Schema.CitadelAbilityProperty_t property) =>
        property.InMetres ? 1f / 0.0254f : 1f;

    private static void ApplyNumberChanges(AbilityValueChange[] changes, string logPrefix, bool logValues = true)
    {
        var addresses = new HashSet<nint>();
        foreach (var (address, field) in changes)
            if (!addresses.Add(address) || ReadAbilityNumber(address) != field.Base)
                throw new InvalidOperationException($"Conflicting native write for {logPrefix}/{field.Name}.");

        var written = 0;
        try
        {
            foreach (var change in changes)
            {
                var field = change.Field;
                WriteAbilityNumber(change.Address, field.Value);
                written++;
                var applied = ReadAbilityNumber(change.Address);
                if (applied != field.Value) throw new InvalidOperationException($"Ability write failed for {field.Name}.");
            }
        }
        catch
        {
            RestoreAbilityValues(changes.AsSpan(0, written));
            throw;
        }

        if (logValues) LogNumberChanges(changes, logPrefix);
    }

    private static void LogNumberChanges(AbilityValueChange[] changes, string logPrefix)
    {
        foreach (var (_, field) in changes)
            Log(FormattableString.Invariant($"{logPrefix}-value property={field.Name} stock={field.Base:F3} applied={field.Value:F3}"));
    }

    private static void RestoreAbilityValues(ReadOnlySpan<AbilityValueChange> changes)
    {
        for (var index = changes.Length - 1; index >= 0; index--)
            WriteAbilityNumber(changes[index].Address, changes[index].Field.Base);
    }

    private static bool AbilityValuesRestored(AbilityValueChange[] changes) =>
        changes.All(change => ReadAbilityNumber(change.Address) == change.Field.Base);

    private static float ReadAbilityNumber(nint address) => BitConverter.Int32BitsToSingle(Marshal.ReadInt32(address));
    private static void WriteAbilityNumber(nint address, float value) => Marshal.WriteInt32(address, BitConverter.SingleToInt32Bits(value));
}
