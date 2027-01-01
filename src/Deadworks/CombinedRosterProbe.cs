using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private bool _combinedRosterVerified;

    private void VerifyCombinedRoster(CCitadelPlayerPawn attacker, CCitadelPlayerPawn defender, Action onVerified)
    {
        var heroes = _globalRoster.Keys.Where(hero => hero != attacker.HeroID && hero != defender.HeroID).Take(10).ToArray();
        if (heroes.Length != 10) throw new InvalidOperationException("The combined roster requires ten additional heroes.");
        var index = 0;
        float? deadline = null;
        Timer.Sequence(step =>
        {
            try
            {
                if (index == heroes.Length)
                {
                    var bots = Players.GetAll().Where(player => player.IsBot).ToArray();
                    var roster = bots.Select(player => player.GetHeroPawn())
                        .Where(pawn => pawn is { IsValid: true, IsAlive: true, TeamNum: 2 or 3 }).ToArray();
                    var amber = roster.Count(pawn => pawn!.TeamNum == AttackingTeam);
                    var sapphire = roster.Count(pawn => pawn!.TeamNum == DefendingTeam);
                    if (amber != 6 || sapphire != 6 || roster.Select(pawn => pawn!.HeroID).Distinct().Count() != 12)
                    {
                        var observed = string.Join(',', bots.Select(player => player.GetHeroPawn()).OfType<CCitadelPlayerPawn>()
                            .Select(pawn => $"{pawn.HeroID}/{pawn.TeamNum}/{pawn.Health}"));
                        throw new InvalidOperationException($"Expected a living bot roster of 6 vs 6. Found {amber} vs {sapphire}: {observed}.");
                    }
                    if (_pickBudgets.Count > 0)
                    {
                        var picks = roster.Select(p => (Team: (int)p!.TeamNum, Hero: p.HeroID)).ToArray();
                        AllocateTeamDamage(picks);
                        AllocateTeamDamage(picks.Reverse().ToArray());
                        foreach (var side in picks.GroupBy(p => p.Team))
                        {
                            var total = TeamTotals(side.Select(p => p.Hero).ToArray());
                            if (Math.Abs(total.Bonus - 120) > 0.001 || Math.Abs(total.Penalty - 90) > 0.001)
                                throw new InvalidOperationException("The six-player team roll exceeded its budget.");
                            Log($"team-budget-verified team={side.Key} bonus={total.Bonus:F2} penalty={total.Penalty:F2}");
                        }
                        ReadScoreboard(bots);
                        if (System.Text.Json.JsonSerializer.Deserialize<int[]>(_scoreHealth)?.Length != 24)
                            throw new InvalidOperationException("Incomplete HP snapshot for the combined roster.");
                    }
                    _combinedRosterVerified = true;
                    Log($"combined-roster-verified source=bots amber={amber} sapphire={sapphire} slots={roster.Length * SignatureSlots.Length}");
                    onVerified();
                    return step.Done();
                }

                var hero = heroes[index];
                var team = index % 2 == 0 ? AttackingTeam : DefendingTeam;
                if (deadline is null)
                {
                    if (Bots.Add(hero, team, Vector3.Zero, assignLane: false) is null)
                        throw new InvalidOperationException($"Could not spawn {hero} for the combined roster.");
                    deadline = GlobalVars.CurTime + 4;
                }
                else if (FindReadyBot(hero) is { IsAlive: true } pawn && pawn.TeamNum == team)
                {
                    VerifyCombinedHero(pawn);
                    index++;
                    deadline = null;
                }
                else if (GlobalVars.CurTime >= deadline)
                    throw new InvalidOperationException($"The combined roster could not load {hero} on team {team}.");
                return step.Wait(TimeSpan.FromMilliseconds(125));
            }
            catch (Exception exception) { Fail(exception.Message); return step.Done(); }
        }).CancelOnMapChange();
    }
}
