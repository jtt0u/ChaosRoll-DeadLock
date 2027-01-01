using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private sealed class LanePayout(uint pawn)
    {
        public uint Pawn { get; } = pawn;
        public int Kill { get; set; }
        public int Orb { get; set; }
    }

    private LanePayout? _lanePayout;
    private bool _laneBountyVerified;

    private void CaptureLaneBounty(ModifyCurrencyEvent change)
    {
        if (_lanePayout is not { } payout || payout.Pawn != change.Pawn.EntityHandle || change.CurrencyType != ECurrencyType.EGold ||
            change.Source is not (ECurrencySource.ELaneTrooperKill or ECurrencySource.EOrbLaneTrooper)) return;
        if (change.Source == ECurrencySource.ELaneTrooperKill) payout.Kill += change.Amount;
        else payout.Orb += change.Amount;
        Log($"lane-bounty-payment team={change.Pawn.TeamNum} source={change.Source} amount={change.Amount}");
    }

    private void StartLaneBountyProbe(NpcIntegerRoll bounty)
    {
        ProbeLaneBounty(bounty, _probeAttacker, 2, first =>
            ProbeLaneBounty(bounty, _probeDefender, 3, second =>
            {
                if (first.Kill != second.Kill || first.Orb != second.Orb)
                    throw new InvalidOperationException($"Lane bounty was asymmetric: team 2 {first.Kill}+{first.Orb}, team 3 {second.Kill}+{second.Orb}.");
                _laneBountyVerified = true;
            }));
    }

    private void ProbeLaneBounty(NpcIntegerRoll bounty, Heroes hero, int team, Action<LanePayout> complete)
    {
        if (ConVars.citadel_trooper_gold_reward.Value != bounty.Value)
            throw new InvalidOperationException("Lane bounty changed after server startup.");
        if (Bots.Add(hero, team, Vector3.Zero, assignLane: false) is null)
            throw new InvalidOperationException($"Could not spawn the lane bounty probe bot for team {team}.");

        var enemy = team == 2 ? 3 : 2;
        var deadline = GlobalVars.CurTime + 11;
        var oldOrbs = new HashSet<(uint Handle, int Launch)>();
        var origin = Vector3.Zero;
        var minutes = 0f;
        Timer.Sequence(step =>
        {
            try
            {
                var now = GlobalVars.CurTime;
                if (now >= deadline)
                    throw new InvalidOperationException($"Lane bounty timed out for team {team}: kill={_lanePayout?.Kill}, orb={_lanePayout?.Orb}, rolled base={bounty.Value}.");
                if (FindReadyBot(hero) is not { IsValid: true, IsAlive: true } bot) return step.Wait(TimeSpan.FromMilliseconds(125));

                if (_lanePayout is not { } payout)
                {
                    var target = Entities.ByClass<CNPC_Trooper>().FirstOrDefault(unit =>
                        unit is { IsValid: true, IsAlive: true, IsDormant: false } && unit.TeamNum == enemy &&
                        unit.SubclassVData?.Name == "trooper_normal");
                    if (target is null) return step.Wait(TimeSpan.FromMilliseconds(125));
                    foreach (var orb in GameEntities.OfType<Schema.CItemXP>())
                        if (orb.Entity is { } entity) oldOrbs.Add((entity.EntityHandle, orb.m_nLaunchNum));
                    origin = target.Position;
                    minutes = MathF.Max(0, GameRules.GameClock / 60);
                    _lanePayout = new LanePayout(bot.EntityHandle);
                    StrikeWithProbeWeapon(bot, target);
                    if (target.IsValid && target.IsAlive && !target.IsDormant)
                        throw new InvalidOperationException($"Native damage did not kill the lane trooper for team {team}.");
                    return step.Wait(TimeSpan.FromMilliseconds(125));
                }

                if (payout.Orb == 0)
                {
                    foreach (var orb in GameEntities.OfType<Schema.CItemXP>())
                    {
                        if (orb.Entity is not { IsValid: true } entity || oldOrbs.Contains((entity.EntityHandle, orb.m_nLaunchNum)) ||
                            orb.m_flAttackableTime.Value > now || Vector3.DistanceSquared(origin, entity.Position) > 500 * 500) continue;
                        StrikeWithProbeWeapon(bot, entity);
                        break;
                    }
                }
                if (payout.Kill == 0 || payout.Orb == 0) return step.Wait(TimeSpan.FromMilliseconds(125));
                var total = payout.Kill + payout.Orb;
                var growth = ConVars.citadel_trooper_gold_reward_bonus_per_minute.Value;
                var minimum = bounty.Value + (int)MathF.Floor(growth * MathF.Floor(minutes)) - 1;
                var maximum = bounty.Value + (int)MathF.Ceiling(growth * minutes) + 1;
                var fraction = ConVars.citadel_trooper_instant_gold_ratio_laning.Value;
                if (total < minimum || total > maximum || MathF.Abs(total * fraction - payout.Kill) > 1)
                    throw new InvalidOperationException($"Lane bounty for team {team}: kill={payout.Kill}, orb={payout.Orb}, total={total}, expected={minimum}..{maximum}, instant share={fraction}.");
                Log($"lane-bounty-verified team={team} rolled-base={bounty.Value} kill={payout.Kill} orb={payout.Orb} total={total}");
                _lanePayout = null;
                ReleaseCombinedProbeBot(bot);
                complete(payout);
            }
            catch (Exception exception)
            {
                _lanePayout = null;
                Fail(exception.Message);
            }
            return step.Done();
        }).CancelOnMapChange();
    }
}
