using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private sealed class ShopPayout(uint pawn)
    {
        public uint Pawn { get; } = pawn;
        public int Purchase { get; set; }
        public int Sale { get; set; }
    }

    private enum ShopStep { Acquire, Measure, VerifySale }
    private sealed record ShopCase(string Name, bool RolledHealth, int? PriceOverride = null, bool WaitPastRefundWindow = false);

    private static readonly bool IsItemShopProbe = Environment.GetEnvironmentVariable("CHAOS_ROLL_ITEM_PROBE") == "1";
    private AbilityValueChange[] _itemChanges = [];
    private ShopPayout? _shopPayout;

    private void InitializeItemStats(ItemStats stats)
    {
        if (Bots.Add(Heroes.Priest, 2, Vector3.Zero, assignLane: false) is null)
        {
            Fail("Could not spawn the item definition probe bot.");
            return;
        }

        var deadline = GlobalVars.CurTime + 8;
        Timer.Sequence(step =>
        {
            try
            {
                if (GlobalVars.CurTime >= deadline) throw new InvalidOperationException("The item definition probe bot did not initialize.");
                if (FindReadyBot(Heroes.Priest) is not { IsValid: true, Controller: { } owner } bot)
                    return step.Wait(TimeSpan.FromMilliseconds(125));
                if (IsItemShopProbe && _session?.IsCombinedStats == true) VerifyCombinedHero(bot);

                // Item instances require a real owner. Resolve VData through the native inventory lifecycle.
                var entity = bot.AddItem(stats.Item) ?? throw new InvalidOperationException($"Could not grant {stats.Item} for VData validation.");
                var subclass = entity.SubclassVData;
                var stockOverride = _session?.Arsenal?.Items.Single(item => item.Item == stats.Item).StockOverride ?? 0;
                if (subclass?.Name != stats.Item || subclass.AsSchema<Schema.CitadelItemVData>() is not { } definition ||
                    definition.m_iItemTier != Schema.EModTier_t.EModTier_1 ||
                    Math.Max(0, definition.m_nShopPriceOverride) != stockOverride)
                    throw new InvalidOperationException($"Unexpected shop definition for {stats.Item}.");
                _itemChanges = PlanItemHealth(definition, stats);
                if (!bot.RemoveItem(stats.Item))
                    throw new InvalidOperationException($"Could not clear the validation copy of {stats.Item}.");
                ApplyNumberChanges(_itemChanges, stats.Item);
                if (IsItemShopProbe) ObserveItemShop(stats, definition);
                else Server.Kick(owner.Slot);
                MarkItemStatsReady();
            }
            catch (Exception exception) { Fail(exception.Message); }
            return step.Done();
        }).CancelOnMapChange();
    }

    private static AbilityValueChange[] PlanItemHealth(Schema.CitadelItemVData definition, ItemStats stats) =>
        PlanAbilityValues(definition, [new AbilityValue("BonusHealth", stats.Health.Base, stats.Health.Value)], stats.Item);

    private void MarkItemStatsReady()
    {
        Log("item-stats-session-ready");
        if (_session?.IsCombinedStats == true) Log("match-stats-session-ready");
    }

    private void CaptureShopPayout(ModifyCurrencyEvent change)
    {
        if (_shopPayout is not { } payout || payout.Pawn != change.Pawn.EntityHandle || change.CurrencyType != ECurrencyType.EGold) return;
        if (change.Source == ECurrencySource.EItemPurchase) payout.Purchase -= change.Amount;
        if (change.Source == ECurrencySource.EItemSale) payout.Sale += change.Amount;
    }

    private void ObserveItemShop(ItemStats stats, Schema.CitadelItemVData definition)
    {
        var refundWindow = ConVar.Find("citadel_ability_upgrade_sell_time")?.GetFloat() ?? -1f;
        var saleRatio = ConVar.Find("citadel_item_sell_price_ratio")?.GetFloat() ?? -1f;
        if (!float.IsFinite(refundWindow) || refundWindow <= 0 || !float.IsFinite(saleRatio) || saleRatio <= 0 || saleRatio >= 1)
            throw new InvalidOperationException($"Unexpected shop settings: refund-window={refundWindow}, sale-ratio={saleRatio}.");
        const int probePrice = 1000;
        ShopCase[] cases = [new("stock", false), new("rolled", true), new("override-immediate", true, probePrice),
            new("override-after-window", true, probePrice, WaitPastRefundWindow: true), new("restored", true)];
        var originalOverride = definition.m_nShopPriceOverride;
        var matchPrice = originalOverride > 0 ? originalOverride : stats.StockPrice;
        var deadline = GlobalVars.CurTime + refundWindow + 15;
        var stage = ShopStep.Acquire;
        var caseIndex = 0;
        var equipped = 0;
        var walletDelta = 0;
        var stockGain = 0;
        var movedToShop = false;
        var grantedAt = 0f;
        Log(FormattableString.Invariant($"shop-rules refund-window={refundWindow} sale-ratio={saleRatio} stock-price={stats.StockPrice} probe-price={probePrice}"));
        Timer.Sequence(step =>
        {
            try
            {
                var now = GlobalVars.CurTime;
                if (now >= deadline) throw new InvalidOperationException($"Item shop probe timed out at {stage}.");
                if (FindReadyBot(Heroes.Priest) is not { IsValid: true } bot)
                    return step.Wait(TimeSpan.FromMilliseconds(125));
                var pawn = bot.AsSchema<Schema.CCitadelPlayerPawn>();
                var test = cases[caseIndex];
                var price = test.PriceOverride ?? matchPrice;

                switch (stage)
                {
                    case ShopStep.Acquire:
                        if (bot.AbilityComponent.FindAbilityByName(stats.Item) is { IsValid: true })
                            return step.Wait(TimeSpan.FromMilliseconds(125));
                        var inShop = pawn.m_bInItemShopZone;
                        if (!inShop && !movedToShop && Entities.ByDesignerName(EntityNames.trigger_item_shop)
                            .OrderBy(shop => Vector3.DistanceSquared(shop.Position, bot.Position)).FirstOrDefault() is { } shop)
                        {
                            movedToShop = true;
                            bot.Teleport(shop.Position + Vector3.UnitZ * 12, velocity: Vector3.Zero);
                            return step.Wait(TimeSpan.FromMilliseconds(375));
                        }
                        if (!inShop) throw new InvalidOperationException("The item probe bot did not enter the native shop zone.");
                        if (caseIndex == 0) RestoreAbilityValues(_itemChanges);
                        else if (!cases[caseIndex - 1].RolledHealth) ApplyNumberChanges(_itemChanges, stats.Item);
                        var priceOverride = test.PriceOverride ?? originalOverride;
                        definition.m_nShopPriceOverride = priceOverride;
                        if (definition.m_nShopPriceOverride != priceOverride)
                            throw new InvalidOperationException($"Price override write failed for {stats.Item}.");
                        _shopPayout = new ShopPayout(bot.EntityHandle);
                        if (bot.AddItem(stats.Item) is null) throw new InvalidOperationException($"Could not grant {stats.Item} for the item probe.");
                        grantedAt = now;
                        stage = ShopStep.Measure;
                        return step.Wait(test.WaitPastRefundWindow ? TimeSpan.FromSeconds(refundWindow + 0.5) : TimeSpan.FromMilliseconds(125));

                    case ShopStep.Measure:
                        if (bot.AbilityComponent.FindAbilityByName(stats.Item) is not { IsValid: true })
                            return step.Wait(TimeSpan.FromMilliseconds(125));
                        equipped = bot.GetMaxHealth();
                        var before = bot.GetCurrency(ECurrencyType.EGold);
                        if (!bot.SellItem(stats.Item))
                            throw new InvalidOperationException($"Native item sale failed for {stats.Item}.");
                        walletDelta = bot.GetCurrency(ECurrencyType.EGold) - before;
                        stage = ShopStep.VerifySale;
                        return step.Wait(TimeSpan.FromMilliseconds(125));

                    case ShopStep.VerifySale:
                        var payout = _shopPayout!;
                        var afterSale = bot.GetMaxHealth();
                        var gain = equipped - afterSale;
                        // SDK grants remain eligible for a full payout after the normal purchase refund window.
                        Log(FormattableString.Invariant($"shop-item-probe item={stats.Item} phase={test.Name} acquisition=grant age={now - grantedAt:0.000} equipped-hp={equipped} sold-hp={afterSale} hp-gain={gain} debit={payout.Purchase} payout={payout.Sale} wallet-delta={walletDelta} price={price}"));
                        if (bot.AbilityComponent.FindAbilityByName(stats.Item) is { IsValid: true } || gain <= 0 ||
                            payout.Purchase != 0 || payout.Sale != price || walletDelta != payout.Sale)
                            throw new InvalidOperationException($"Unexpected grant sale for {test.Name}: equipped HP={equipped}, after sale={afterSale}, debit={payout.Purchase}, payout={payout.Sale}/{price}, wallet change={walletDelta}.");
                        _shopPayout = null;
                        if (!test.RolledHealth) stockGain = gain;
                        else if (gain - stockGain != stats.Health.Value - stats.Health.Base)
                            throw new InvalidOperationException($"Item bonus disagrees with the roll for {stats.Item}.");
                        if (++caseIndex < cases.Length)
                        {
                            stage = ShopStep.Acquire;
                            return step.Wait(TimeSpan.FromMilliseconds(125));
                        }
                        ReleaseCombinedProbeBot(bot);
                        CompleteStatsProbe("item-stats");
                        break;
                }
            }
            catch (Exception exception)
            {
                _shopPayout = null;
                definition.m_nShopPriceOverride = originalOverride;
                Fail(exception.Message);
            }
            return step.Done();
        }).CancelOnMapChange();
    }
}
