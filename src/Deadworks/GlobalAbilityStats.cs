using System.Numerics;
using System.Text.Json;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private readonly Dictionary<Heroes, NativeRosterEntry> _globalRoster = [];
    private readonly Dictionary<string, (AbilityValue[] Fields, float? Multiplier)> _globalDefinitions = new(StringComparer.Ordinal);
    private readonly Dictionary<string, List<string>> _globalCompensations = new(StringComparer.Ordinal);

    private void LoadGlobalStats(GlobalAbilityStats stats)
    {
        var supported = Enum.GetValues<Heroes>().ToDictionary(hero => hero.ToHeroName(), StringComparer.Ordinal);
        foreach (var hero in stats.Heroes)
        {
            if (!supported.TryGetValue(hero.Hero, out var id))
                throw new InvalidDataException($"Deadworks does not recognize {hero.Hero}.");
            _globalRoster.Add(id, hero);
        }
        foreach (var definition in stats.Definitions)
            _globalDefinitions.Add(definition.Ability, (definition.Fields.Select(field =>
                new AbilityValue(field.Name, field.Base, field.Value)).ToArray(), definition.Multiplier));
        LoadPickBudgets(stats);
        LoadAbilityCompensations(stats.Audit);
        LoadExpandedStats(stats);
        Log($"global-ability-table heroes={_globalRoster.Count} definitions={_globalDefinitions.Count} fields={_globalDefinitions.Values.Sum(definition => definition.Fields.Length)} roll-version={stats.RollVersion ?? 1} hash={stats.PayloadHash}");
    }

    private void LoadAbilityCompensations(JsonElement audit)
    {
        var rolls = audit.Deserialize(SessionJson.Default.AbilityRollAudit);
        if (rolls is null) return;
        var links = (rolls.Specialized ?? []).Select(profile => profile.Result).Prepend(rolls.Result).Append(rolls.Balance)
            .OfType<AbilityRollLinks>().Where(result => result.Status == "accepted")
            .SelectMany(result => result.Links ?? []);
        foreach (var link in links)
        {
            if (link.Weak.Split('/') is not ["ability", var ability, var weak] ||
                !_globalDefinitions.TryGetValue(ability, out var definition)) continue;
            // Only report a link when every field belongs to this ability and is present in its roll.
            var prefix = $"ability/{ability}/";
            var knownFields = definition.Fields.Select(field => prefix + field.Name).ToHashSet(StringComparer.Ordinal);
            if (!knownFields.Contains(link.Weak) || link.Sources.Length == 0 ||
                link.Sources.Any(source => !knownFields.Contains(source.Id))) continue;

            var sources = link.Sources.Select(source => CardFieldName(ability, source.Id[prefix.Length..]));
            if (!_globalCompensations.TryGetValue(ability, out var descriptions))
                _globalCompensations.Add(ability, descriptions = []);
            descriptions.Add($"{CardFieldName(ability, weak)} → {string.Join(" + ", sources)}");
        }
    }

    private bool ApplyGlobalStats(CCitadelPlayerPawn pawn)
    {
        if (!_globalRoster.TryGetValue(pawn.HeroID, out var hero)) return false;
        var slots = SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)).ToArray();
        if (slots.Any(ability => ability is not { IsValid: true }) ||
            !slots.Select(ability => ability!.AbilityName).SequenceEqual(hero.Slots)) return false;

        // Validate the entire native kit before writing any property for this hero.
        var definitions = new List<(string Name, Schema.CitadelAbilityVData Definition, AbilityValue[] Values)>();
        foreach (var ability in slots)
        {
            var name = ability!.AbilityName;
            if (!_globalDefinitions.TryGetValue(name, out var rolled)) continue;
            if (ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() is not { } definition)
                throw new InvalidOperationException($"Missing VData for {hero.Hero}/{name}.");
            if (_appliedAbilityDefinitions.TryGetValue(name, out var address) && address != definition.Handle)
                throw new InvalidOperationException($"VData changed for {name}.");
            definitions.Add((name, definition, rolled.Fields));
        }
        var plan = new List<(string Name, nint Address, AbilityValueChange[] Changes)>();
        foreach (var (name, definition, values) in definitions)
        {
            if (_appliedAbilityDefinitions.ContainsKey(name)) continue;
            var changes = PlanAbilityValues(definition, values, name);
            if (_expandedAbilities.TryGetValue(name, out var expanded))
                changes = [..changes, ..PlanExpandedAbility(definition, expanded)];
            plan.Add((name, definition.Handle, changes));
        }
        ApplyNumberChanges(plan.SelectMany(entry => entry.Changes).ToArray(), hero.Hero, logValues: false);
        foreach (var (name, address, changes) in plan)
        {
            _appliedAbilityDefinitions.Add(name, address);
            LogNumberChanges(changes, name);
        }

        if (pawn.Controller is { IsBot: false } owner && _nativeConnectedClients.Contains(owner.Slot))
        {
            if (_session?.IsCombinedStats == true &&
                !RecordMatchClientReady(owner, pawn, slots.Select(ability => ability!.UpgradeBits))) return true;
            _shownAbilityStats[owner.Slot] = (pawn.EntityHandle, pawn.HeroID);
            var upgrades = string.Join(',', slots.Select(ability => ability!.UpgradeBits));
            Log($"global-ability-client-ready slot={owner.Slot} hero={hero.Hero} hp={pawn.GetMaxHealth()} upgrades={upgrades}");
        }
        return true;
    }

    [Command("chaosroll", Description = "Show your match stats, preview a hero, or list heroes", SuppressChat = true)]
    public void ShowChaosRollStats(Caller caller, params string[] heroName)
    {
        if (_session is not { GlobalStats: not null } session)
        {
            caller.PrintToConsole("Chaos Roll · Stats unavailable / Сводка пока недоступна.");
            return;
        }

        if (heroName.Length > 0)
        {
            PrintHeroPreview(caller, session, string.Join(' ', heroName));
            return;
        }

        if (caller.Player is not { IsBot: false } owner ||
            owner.GetHeroPawn() is not { IsValid: true } pawn ||
            !_globalRoster.TryGetValue(pawn.HeroID, out var hero) ||
            !_shownAbilityStats.TryGetValue(owner.Slot, out var shown) || shown != (pawn.EntityHandle, pawn.HeroID))
        {
            caller.PrintToConsole("Chaos Roll · До выбора героя / Before choosing a hero · dw_chaosroll Warden · dw_chaosroll heroes");
            return;
        }

        PrintHeroRoll(caller, session, pawn.HeroID, hero, pawn);
        if (session.IsCombinedStats) PrintSharedMatchRoll(caller, session);
    }

    private void PrintHeroPreview(Caller caller, MatchSession session, string query)
    {
        if (query.Equals("heroes", StringComparison.OrdinalIgnoreCase))
        {
            caller.PrintToConsole("Chaos Roll · Доступные герои / Available heroes");
            foreach (var (id, hero) in _globalRoster.OrderBy(entry => entry.Key.ToDisplayName(), StringComparer.OrdinalIgnoreCase))
                caller.PrintToConsole($"  {id.ToDisplayName()} ({hero.Hero})");
            return;
        }

        foreach (var (id, hero) in _globalRoster)
        {
            if (!query.Equals(hero.Hero, StringComparison.OrdinalIgnoreCase) &&
                !query.Equals(id.ToString(), StringComparison.OrdinalIgnoreCase) &&
                !query.Equals(id.ToDisplayName(), StringComparison.OrdinalIgnoreCase)) continue;
            PrintHeroRoll(caller, session, id, hero, pawn: null);
            return;
        }

        caller.PrintToConsole("Chaos Roll · Герой не найден / Hero unavailable · dw_chaosroll heroes");
    }

    private void PrintHeroRoll(Caller caller, MatchSession session, Heroes id, NativeRosterEntry hero, CCitadelPlayerPawn? pawn)
    {
        var heading = pawn is null ? "Предпросмотр / Preview" : "Характеристики / Stats";
        caller.PrintToConsole($"Chaos Roll · {heading} · {id.ToDisplayName()} ({hero.Hero}) · seed {session.Seed}");
        if (pawn is not null)
        {
            caller.PrintToConsole($"HP сейчас / Current HP   {pawn.Health}/{pawn.GetMaxHealth()}");
            if (pawn.Controller is { } owner && ReadAmmoHud(owner, pawn) is { Maximum: > 0 } ammo)
            {
                caller.PrintToConsole($"Боезапас сейчас / Current ammo   {ammo.Current}/{ammo.Maximum}");
                if (ammo.ReloadSeconds > 0 && float.IsFinite(ammo.ReloadSeconds))
                    caller.PrintToConsole(FormattableString.Invariant($"Перезарядка / Reload   {ammo.ReloadSeconds:0.##} s"));
            }
            var weapon = pawn.AbilityComponent.GetAbilityBySlot(EAbilitySlot.WeaponPrimary)?.AbilityName;
            if (session.Arsenal?.Weapons.SingleOrDefault(entry => entry.Weapon == weapon) is { } magazine)
            {
                caller.PrintToConsole($"Патронов в магазине / Magazine   {magazine.Base} → {magazine.Value}");
                if (magazine.BulletDamage is { } bullet && ReadPrimaryBulletDamage(pawn) is { } applied)
                    Print("Базовый урон пули / Base bullet damage", bullet.Base, applied);
            }
        }
        void Print(string label, float stock, float value) =>
            caller.PrintToConsole(FormattableString.Invariant($"  {label}: {stock:0.###} → {value:0.###}"));

        if (_expandedHeroes.TryGetValue(id, out var heroStats))
        {
            foreach (var field in heroStats.Starting) Print($"Base / База · {field.Name}", field.Base, field.Value);
            foreach (var field in heroStats.Level) Print($"Level / Уровень · {field.Name}", field.Base, field.Value);
        }
        for (var index = 0; index < hero.Slots.Length; index++)
        {
            var name = hero.Slots[index];
            caller.PrintToConsole($"{index + 1}. {name}");
            var ability = pawn?.AbilityComponent.GetAbilityBySlot(SignatureSlots[index]);
            if (ability is { IsValid: true, IsUnlocked: true })
            {
                var charges = ability.MaxCharges;
                if (charges > 0)
                    caller.PrintToConsole($"  Заряды / Charges   {ability.RemainingCharges}/{charges}");
                if (ability.IsOnCooldown)
                    caller.PrintToConsole(FormattableString.Invariant(
                        $"  Осталось до готовности / Cooldown remaining   {ability.CooldownEnd - GlobalVars.CurTime:0.##} s"));
            }
            if (!_globalDefinitions.TryGetValue(name, out var rolled)) continue;
            foreach (var field in rolled.Fields) Print(field.Name, field.Base, field.Value);
            if (_globalCompensations.TryGetValue(name, out var compensations))
                foreach (var link in compensations)
                    caller.PrintToConsole($"  Компенсация / Compensation   {link}");
            if (!_expandedAbilities.TryGetValue(name, out var stats)) continue;
            var bits = ability?.UpgradeBits ?? 0;
            foreach (var field in stats.Spirit) Print($"{field.Name} / Spirit", field.Base, field.Value);
            foreach (var field in stats.Boons) Print($"{field.Name} / Boon", field.Base, field.Value);
            foreach (var field in stats.Summons) Print(field.Name, field.Base, field.Value);
            foreach (var field in stats.Upgrades)
            {
                var purchased = (bits & (2 << field.Tier)) != 0 ? " [✓]" : "";
                Print($"T{field.Tier + 1} {field.Name}{purchased}", field.Base, field.Value);
            }
        }
    }

    private void PrintSharedMatchRoll(Caller caller, MatchSession match)
    {
        void Print(string label, float stock, float value) =>
            caller.PrintToConsole(FormattableString.Invariant($"  {label}: {stock:0.###} → {value:0.###}"));

        var objectives = match.ObjectiveStats!;
        var guardian = objectives.Guardian!;
        var bullet = objectives.GuardianPrimaryBullet!;
        Print("Guardian HP", guardian.Base, guardian.Health);
        Print("Guardian · Урон пули / Bullet damage", bullet.Base, bullet.Damage);
        Print("Walker HP", objectives.Walker.Base, objectives.Walker.Health);
        foreach (var unit in match.Troopers!.Units)
        {
            Print($"{unit.Type} HP", unit.Base, unit.Health);
            Print($"{unit.Type} · Урон пули / Bullet damage", unit.PrimaryBullet!.Base, unit.PrimaryBullet.Damage);
        }
        var laneBounty = match.Troopers.Bounty!;
        Print("Души за крипа линии / Lane bounty", laneBounty.Base, laneBounty.Value);
        var neutral = match.Neutral!;
        Print($"{neutral.Type} HP", neutral.Health.Base, neutral.Health.Value);
        Print($"{neutral.Type} · Души / Bounty", neutral.Reward.Base, neutral.Reward.Value);
        if (_itemChanges.Length > 0)
        {
            var item = match.ItemStats!;
            Print("Extra Health · Бонус HP / Bonus HP", item.Health.Base, item.Health.Value);
            var price = match.Arsenal?.Items.Single(entry => entry.Item == item.Item).PriceBase ?? item.StockPrice;
            caller.PrintToConsole($"Extra Health · Цена / Price: {price}");
        }
    }

    private void StartGlobalStatsProbe(bool rosterOnly = false)
    {
        var roster = _globalRoster.Keys.ToArray();
        var index = 0;
        float? deadline = null;
        Timer.Sequence(step =>
        {
            try
            {
                var repeat = index == roster.Length;
                var hero = repeat ? roster[0] : roster[index];
                if (deadline is null)
                {
                    if (Bots.Add(hero, repeat ? 3 : 2, Vector3.Zero, assignLane: false) is null)
                        throw new InvalidOperationException($"Could not spawn {_globalRoster[hero].Hero} for the global probe.");
                    deadline = GlobalVars.CurTime + 4;
                    return step.Wait(TimeSpan.FromMilliseconds(125));
                }
                var pawn = FindReadyBot(hero);
                var original = pawn is null ? [] : SignatureSlots.Select(slot =>
                    pawn.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle).ToArray();
                if (pawn is null || !ApplyGlobalStats(pawn))
                {
                    if (GlobalVars.CurTime >= deadline)
                        throw new InvalidOperationException($"Native slots did not initialize for {_globalRoster[hero].Hero}.");
                    return step.Wait(TimeSpan.FromMilliseconds(125));
                }
                if (!SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle).SequenceEqual(original))
                    throw new InvalidOperationException($"Applying global stats changed a native slot for {_globalRoster[hero].Hero}.");
                if (_expandedHeroes.TryGetValue(hero, out var heroStats) &&
                    heroStats.Starting.SingleOrDefault(field => field.Name == "EMaxHealth") is { } hp &&
                    pawn.GetMaxHealth() != hp.Value)
                    throw new InvalidOperationException($"Effective starting HP differs for {heroStats.Hero}: {pawn.GetMaxHealth()}/{hp.Value}.");

                if (!repeat)
                {
                    Log($"global-ability-hero-verified hero={_globalRoster[hero].Hero} slots={SignatureSlots.Length}");
                    index++;
                    var owner = pawn.Controller ?? throw new InvalidOperationException("The global probe lost its bot controller.");
                    Server.Kick(owner.Slot);
                    deadline = null;
                    return step.Wait(TimeSpan.FromMilliseconds(250));
                }

                if (_appliedAbilityDefinitions.Count != _globalDefinitions.Count)
                    throw new InvalidOperationException("The global probe did not apply every planned definition.");
                foreach (var slot in SignatureSlots)
                {
                    var ability = pawn.AbilityComponent.GetAbilityBySlot(slot)!;
                    var name = ability.AbilityName;
                    if (!_globalDefinitions.TryGetValue(name, out var rolled)) continue;
                    var definition = ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() ??
                        throw new InvalidOperationException($"Missing VData for a second owner of {name}.");
                    foreach (var field in rolled.Fields)
                    {
                        var property = definition.m_mapAbilityProperties[field.Name];
                        if (property is null ||
                            ReadAbilityNumber(property.Handle + StreetBrawlValue.Offset + IntPtr.Size) != field.Value * AbilityPropertyUnits(property))
                            throw new InvalidOperationException($"A second owner did not inherit the match value for {name}/{field.Name}.");
                    }
                }
                Log($"global-ability-second-owner-verified hero={_globalRoster[hero].Hero}");
                Log($"global-ability-coverage heroes={roster.Length} slots={roster.Length * SignatureSlots.Length} definitions={_appliedAbilityDefinitions.Count}");
                if (rosterOnly) Log("diagnostic-complete profile=match-stats");
                else if (_expandedAbilities.Count == 0) Log("diagnostic-complete profile=global-ability-stats");
                else StartExpandedEffectsProbe();
            }
            catch (Exception exception) { Fail(exception.Message); }
            return step.Done();
        }).CancelOnMapChange();
    }
}
