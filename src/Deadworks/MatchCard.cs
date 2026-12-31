using DeadworksManaged.Api;
using DeadworksManaged.Api.UI;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string MatchCardPanel = "chaos_roll_match_card";
    private readonly Dictionary<int, IHandle> _matchCardTimers = [];
    private sealed record CardRow(string Text, string? Badge = null, bool IsDecrease = false);

    [Command("chaoscard", Description = "Show rolled ability, item or objective values for the active profile", SuppressChat = true)]
    public void ShowMatchCard(Caller caller, string target = "")
    {
        if (caller.Player is not { IsBot: false } owner) return;
        if (_session is { ObjectiveStats: { } objectives } &&
            (_session.Profile == "objective-stats" || _session.IsCombinedStats && target.Equals("objectives", StringComparison.OrdinalIgnoreCase)))
        {
            if (!_mapStarted)
            {
                caller.PrintToConsole("Chaos Roll · Objective roll is pending / Ролл построек ещё не применён.");
                return;
            }
            var objectiveRows = new List<CardRow>();
            if (objectives.Guardian is { } guardian)
                objectiveRows.Add(FormatCardValue("Guardian · HP", guardian.Base, guardian.Health));
            if (objectives.GuardianPrimaryBullet is { } bullet)
                objectiveRows.Add(FormatCardValue("Guardian · Урон пули / Bullet damage", bullet.Base, bullet.Damage));
            objectiveRows.Add(FormatCardValue("Walker · HP", objectives.Walker.Base, objectives.Walker.Health));
            PresentMatchCard(caller, owner, "Постройки линий / Lane objectives", objectiveRows);
            return;
        }
        if (_session is { ItemStats: { } item } &&
            (_session.Profile == "item-stats" || _session.IsCombinedStats &&
                (target.Equals("item", StringComparison.OrdinalIgnoreCase) || target.Equals(item.Item, StringComparison.OrdinalIgnoreCase))))
        {
            if (_itemChanges.Length == 0)
            {
                caller.PrintToConsole("Chaos Roll · Item roll is pending / Ролл предмета ещё не применён.");
                return;
            }
            var shopItem = _session.Arsenal?.Items.Single(entry => entry.Item == item.Item);
            var itemRows = new List<CardRow>
            {
                FormatCardValue("Бонус HP / Bonus HP", item.Health.Base, item.Health.Value),
                new($"Цена / Price   {shopItem?.PriceBase ?? item.StockPrice}"),
            };
            if (shopItem is not null)
                itemRows.AddRange(shopItem.Fields.Select(field => FormatCardValue(field.Name, field.Base, field.Value)));
            PresentMatchCard(caller, owner, "Extra Health", itemRows);
            return;
        }
        if (_session?.Arsenal is { } arsenal && _arsenalApplied)
        {
            if (target.Equals("items", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var shopItem in arsenal.Items)
                    caller.PrintToConsole($"{shopItem.Item} · {shopItem.PriceBase}");
                return;
            }
            if (arsenal.Items.SingleOrDefault(entry => entry.Item.Equals(target, StringComparison.OrdinalIgnoreCase)) is { } shopRoll)
            {
                PresentMatchCard(caller, owner, shopRoll.Item, [new($"Цена / Price   {shopRoll.PriceBase}"),
                    ..shopRoll.Fields.Select(field => FormatCardValue(field.Name, field.Base, field.Value))]);
                return;
            }
        }
        if (_session is not { GlobalStats: not null })
        {
            caller.PrintToConsole("Chaos Roll · No match card in this profile / В этом профиле нет карточки матча.");
            return;
        }

        var slot = 1;
        if (target.Length > 0 && (!int.TryParse(target, out slot) || slot < 1 || slot > SignatureSlots.Length))
        {
            caller.PrintToConsole(_session.IsCombinedStats ? "Chaos Roll · dw_chaoscard 1–4 | item | items | <item id> | objectives" : "Chaos Roll · dw_chaoscard 1–4");
            return;
        }
        if (owner.GetHeroPawn() is not { IsValid: true } pawn ||
            !_shownAbilityStats.TryGetValue(owner.Slot, out var shown) || shown != (pawn.EntityHandle, pawn.HeroID) ||
            !_globalRoster.TryGetValue(pawn.HeroID, out var hero))
        {
            caller.PrintToConsole("Chaos Roll · dw_chaoscard 1–4 · Choose a hero first / Сначала выберите героя.");
            return;
        }
        var name = hero.Slots[slot - 1];
        if (!_globalDefinitions.TryGetValue(name, out var rolled))
        {
            caller.PrintToConsole("Chaos Roll · Slot has no rolled stats / Для слота нет изменённых чисел.");
            return;
        }

        var title = name switch { WardenAbility => "Alchemical Flask", KelvinGrenade => "Ice Grenade", _ => name };
        var rows = rolled.Fields.Select(field => FormatCardValue(CardFieldName(name, field.Name), field.Base, field.Value)).ToList();
        if (_globalCompensations.TryGetValue(name, out var compensations))
            rows.AddRange(compensations.Select(link => new CardRow($"Компенсация / Compensation   {link}")));
        if (rolled.Multiplier is float multiplier)
            rows.Insert(0, new(FormattableString.Invariant($"Множитель базы / Base multiplier   ×{multiplier:0.###}")));
        var ability = pawn.AbilityComponent.GetAbilityBySlot(SignatureSlots[slot - 1]);
        if (ability is { IsValid: true } && ReadHudAbilityStats(ability) is { } live)
        {
            foreach (var field in live.Fields)
                rows.Add(new(FormattableString.Invariant($"{CardFieldName(name, field.Name)} · Сейчас / Live   {field.Current:0.###}")));
        }
        if (_expandedAbilities.TryGetValue(name, out var expanded))
        {
            foreach (var field in expanded.Spirit)
                rows.Add(FormatCardValue($"{CardFieldName(name, field.Name)} · Spirit", field.Base, field.Value));
            foreach (var field in expanded.Boons)
                rows.Add(FormatCardValue($"{CardFieldName(name, field.Name)} · Boons", field.Base, field.Value));
            foreach (var field in expanded.Summons)
                rows.Add(FormatCardValue(CardFieldName(name, field.Name), field.Base, field.Value));
            var upgrades = ability?.UpgradeBits ?? 0;
            foreach (var field in expanded.Upgrades)
            {
                var purchased = (upgrades & (2 << field.Tier)) != 0 ? " ✓" : "";
                rows.Add(FormatCardValue($"T{field.Tier + 1} {CardFieldName(name, field.Name)}{purchased}", field.Base, field.Value));
            }
        }
        if (ability?.AbilityName == name && ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() is { } definition)
        {
            if (definition.m_bTooltipShowAsMovementAbility) rows.Add(new("Перемещение / Movement"));
            if (definition.m_bTooltipShowEnemyMovementAbilities || definition.m_bTooltipShowEnemyFlyingAbilities)
                rows.Add(new("Затронутые способности в HUD / Affected abilities in HUD"));
        }
        PresentMatchCard(caller, owner, $"{slot}. {title}", rows);
    }

    private static string CardFieldName(string ability, string field) => field switch
    {
        "Damage" => "Урон / Damage",
        "HealAmount" => "Лечение / Healing",
        "AbilityCooldown" when ability == KelvinGrenade => "Восстановление заряда / Recharge (s)",
        "AbilityCooldown" => "Кулдаун / Cooldown (s)",
        "DebuffDuration" => "Длительность / Duration (s)",
        "WeaponPowerDebuff" => "Сила оружия / Weapon power (%)",
        "SlowPercent" => "Замедление / Slow (%)",
        "SlowDuration" => "Замедление / Slow (s)",
        "Radius" or "ImpactRadius" or "VacuumRadius" or "ExplosionRadius" => "Радиус / Radius (m)",
        "HealRadius" => "Радиус лечения / Healing radius (m)",
        "ChainRadius" => "Радиус цепи / Chain radius (m)",
        "AbilityCastRange" => "Дальность применения / Cast range (m)",
        "AbilityDuration" => "Длительность / Duration (s)",
        "GroundFlameDuration" => "Длительность огня / Fire duration (s)",
        "PuddleDuration" => "Длительность лужи / Puddle duration (s)",
        "StunDuration" => "Длительность оглушения / Stun duration (s)",
        "HalfHeight" => "Полувысота зоны / Blast half-height (m)",
        "SummonCount" => "Призывы / Summons",
        "SummonBurstCount" => "Первый призыв / First burst",
        "SummonHealth" => "HP призывов / Summon HP",
        "TurretBaseHealth" => "HP турели / Turret HP",
        _ => field,
    };

    private static CardRow FormatCardValue(string label, float stock, float rolled)
    {
        var text = FormattableString.Invariant($"{label}   {stock:0.###} → {rolled:0.###}");
        if (stock == rolled) return new(text);
        var delta = (double)rolled - stock;
        var badge = stock == 0
            ? FormattableString.Invariant($"{delta:+0.###;−0.###}")
            : FormattableString.Invariant($"{delta / Math.Abs(stock):+0.0%;−0.0%;0.0%}");
        return new(text, badge, delta < 0);
    }

    private void PresentMatchCard(Caller caller, CCitadelPlayerController owner, string title, IReadOnlyList<CardRow> rows)
    {
        if (!UI.HasClientBootstrap(owner.Slot))
        {
            caller.PrintToConsole($"Chaos Roll · {title} · База → Матч / Stock → Match");
            foreach (var row in rows)
                caller.PrintToConsole(row.Badge is null ? row.Text : $"{row.Text}   [{row.Badge}]");
            return;
        }

        var layout = UI.Vertical().WithStyles(("horizontal-align", "right"), ("vertical-align", "top"),
            ("margin-top", "148px"), ("margin-right", "24px"), ("width", "400px"), ("padding", "14px"),
            ("background-color", "#14242bee"), ("border-left", "3px solid #78ddd0"));
        layout.Add(UI.Label("title", title).WithStyles(("color", "#e7fffb"), ("font-size", "19px"), ("font-weight", "bold")));
        layout.Add(UI.Label("heading", "CHAOS ROLL · База → Матч / Stock → Match")
            .WithStyles(("color", "#99c6c3"), ("font-size", "12px"), ("margin-bottom", "8px")));
        for (var index = 0; index < rows.Count; index++)
        {
            var row = rows[index];
            var line = UI.Horizontal($"line{index}").WithStyles(("margin-bottom", "4px"));
            line.Add(UI.Label($"row{index}", row.Text).WithStyles(("color", "#e2eef0"), ("font-size", "14px")));
            if (row.Badge is { } badge)
            {
                line.Add(UI.Label($"badge{index}", badge).WithStyles(("margin-left", "8px"), ("padding", "1px 5px"),
                    ("font-size", "12px"), ("color", row.IsDecrease ? "#ffd29a" : "#a4eee4"),
                    ("background-color", row.IsDecrease ? "#4a3529" : "#264844")));
            }
            layout.Add(line);
        }

        var slot = owner.Slot;
        ForgetMatchCard(slot);
        var panel = UI.Panel(MatchCardPanel);
        panel.BuildLayout(owner.Recipients, layout);
        _matchCardTimers[slot] = Timer.Once(TimeSpan.FromSeconds(10), () =>
        {
            _matchCardTimers.Remove(slot);
            if (owner.IsValid) panel.DestroyLayout(owner.Recipients);
        }).CancelOnMapChange();
    }

    private void ForgetMatchCard(int slot)
    {
        if (_matchCardTimers.Remove(slot, out var timer)) timer.Cancel();
    }
}
