using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private uint? _neutralBountyRecipient;
    private int _neutralBounty;

    private static void ApplyNeutralStats(NeutralStats stats)
    {
        var entity = CBaseEntity.CreateByDesignerName(stats.Type) ??
            throw new InvalidOperationException($"Could not resolve NPC definition {stats.Type}.");
        try
        {
            var subclass = entity.SubclassVData;
            if (subclass?.Name != stats.Type || subclass.AsSchema<Schema.CNPC_TrooperNeutralVData>() is not { } definition ||
                definition.m_nMaxHealth != stats.Health.Base || definition.m_flGoldReward != stats.Reward.Base)
                throw new InvalidOperationException($"Unexpected stock health or reward for {stats.Type}.");
            try
            {
                definition.m_nMaxHealth = stats.Health.Value;
                definition.m_flGoldReward = stats.Reward.Value;
                if (definition.m_nMaxHealth != stats.Health.Value || definition.m_flGoldReward != stats.Reward.Value)
                    throw new InvalidOperationException($"Native health or reward write failed for {stats.Type}.");
            }
            catch
            {
                definition.m_nMaxHealth = stats.Health.Base;
                definition.m_flGoldReward = stats.Reward.Base;
                throw;
            }
            Log($"neutral-vdata type={stats.Type} hp={stats.Health.Base}/{stats.Health.Value} reward={stats.Reward.Base}/{stats.Reward.Value}");
        }
        finally { entity.Remove(); }
    }

    private void CaptureNeutralBounty(ModifyCurrencyEvent change)
    {
        if (_neutralBountyRecipient != change.Pawn.EntityHandle || change.CurrencyType != ECurrencyType.EGold ||
            change.Source is not (ECurrencySource.ENeutralTrooperKill or ECurrencySource.EOrbNeutralTrooper)) return;
        _neutralBounty += change.Amount;
        Log($"neutral-bounty team={change.Pawn.TeamNum} source={change.Source} amount={change.Amount}");
    }

    private void ObserveNeutralCamp(NeutralStats stats)
    {
        var start = GlobalVars.CurTime;
        CBaseEntity? FindNeutral() => GameEntities.OfType<Schema.CNPC_TrooperNeutral>().Select(neutral => neutral.Entity)
            .FirstOrDefault(unit => unit is { IsValid: true, IsAlive: true } && unit.SubclassVData?.Name == stats.Type);

        Timer.Sequence(step =>
        {
            try
            {
                if (GlobalVars.CurTime - start > 155) throw new InvalidOperationException($"No live {stats.Type} neutrals were ready.");
                var target = FindNeutral();
                if (target is null) return step.Wait(TimeSpan.FromSeconds(1));
                ProbeNeutralBounty(stats, target, Heroes.Warden, 2, () =>
                {
                    var second = FindNeutral() ?? throw new InvalidOperationException("No second live neutral is available.");
                    ProbeNeutralBounty(stats, second, Heroes.Priest, 3, () => CompleteStatsProbe("neutral-stats"));
                });
            }
            catch (Exception exception) { Fail(exception.Message); }
            return step.Done();
        }).CancelOnMapChange();
    }

    private void ProbeNeutralBounty(NeutralStats stats, CBaseEntity target, Heroes hero, int team, Action complete)
    {
        var minutes = MathF.Max(0, GameRules.GameClock / 60);
        var healthGrowth = ConVars.citadel_neutral_health_growth_pct_per_min.Value;
        var definition = target.SubclassVData?.AsSchema<Schema.CNPC_TrooperNeutralVData>() ??
            throw new InvalidOperationException($"Missing live VData for {stats.Type}.");
        var rewardGrowth = definition.m_flGoldRewardBonusPercentPerMinute;
        if (Bots.Add(hero, team, Vector3.Zero, assignLane: false) is null)
            throw new InvalidOperationException($"Could not spawn the neutral bounty probe bot for team {team}.");
        var deadline = GlobalVars.CurTime + 10;
        var origin = target.Position;
        var existingOrbs = new HashSet<uint>();
        var struck = false;
        Timer.Sequence(step =>
        {
            try
            {
                if (GlobalVars.CurTime >= deadline)
                    throw new InvalidOperationException($"Neutral bounty probe timed out for team {team}: paid={_neutralBounty}, rolled base={stats.Reward.Value}.");
                if (FindReadyBot(hero) is not { IsValid: true, IsAlive: true } bot) return step.Wait(TimeSpan.FromMilliseconds(125));
                if (!struck)
                {
                    if (!target.IsValid || !target.IsAlive) throw new InvalidOperationException("The neutral probe lost its live target.");
                    var actual = target.GetMaxHealth();
                    var (minimum, maximum) = NeutralProgressionRange(stats.Health.Value, healthGrowth, minutes);
                    if (actual < minimum || actual > maximum)
                        throw new InvalidOperationException(FormattableString.Invariant(
                            $"Effective neutral health={actual}, expected={minimum}..{maximum}, rolled base={stats.Health.Value}, growth={healthGrowth:F3}, minutes={minutes:F3}."));
                    Log($"neutral-camp-health team={team} stock={stats.Health.Base} rolled-base={stats.Health.Value} effective={actual}");
                    foreach (var orb in GameEntities.OfType<Schema.CItemXP>())
                        if (orb.Entity is { } entity) existingOrbs.Add(entity.EntityHandle);
                    _neutralBountyRecipient = bot.EntityHandle;
                    _neutralBounty = 0;
                    struck = true;
                    StrikeWithProbeWeapon(bot, target);
                    return step.Wait(TimeSpan.FromMilliseconds(500));
                }

                if (target.IsValid && target.IsAlive) return step.Wait(TimeSpan.FromMilliseconds(250));
                var (minReward, maxReward) = NeutralProgressionRange(stats.Reward.Value, rewardGrowth, minutes);
                if (_neutralBounty < minReward)
                {
                    var orb = GameEntities.OfType<Schema.CItemXP>().Select(entry => entry.Entity)
                        .FirstOrDefault(entity => entity is { IsValid: true } && !existingOrbs.Contains(entity.EntityHandle) &&
                            Vector3.DistanceSquared(entity.Position, origin) < 500 * 500);
                    if (orb is not null) StrikeWithProbeWeapon(bot, orb);
                    return step.Wait(TimeSpan.FromMilliseconds(250));
                }
                if (_neutralBounty > maxReward)
                    throw new InvalidOperationException($"Neutral bounty {_neutralBounty} exceeds {minReward}..{maxReward} for team {team}.");
                Log($"neutral-camp-verified team={team} rolled-reward={stats.Reward.Value} paid={_neutralBounty}");
                _neutralBountyRecipient = null;
                ReleaseCombinedProbeBot(bot);
                complete();
            }
            catch (Exception exception)
            {
                _neutralBountyRecipient = null;
                Fail(exception.Message);
            }
            return step.Done();
        }).CancelOnMapChange();
    }

    private static (int Minimum, int Maximum) NeutralProgressionRange(int stock, float growthPercent, float minutes)
    {
        var previousMinute = stock * (1 + growthPercent / 100 * MathF.Floor(minutes));
        var current = stock * (1 + growthPercent / 100 * minutes);
        return ((int)MathF.Floor(MathF.Min(previousMinute, current)), (int)MathF.Ceiling(MathF.Max(previousMinute, current)));
    }
}
