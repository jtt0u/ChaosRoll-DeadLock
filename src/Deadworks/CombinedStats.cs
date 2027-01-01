using DeadworksManaged.Api;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private readonly HashSet<string> _verifiedCombinedStats = new(StringComparer.Ordinal);

    private Heroes _probeAttacker = Heroes.Warden;
    private Heroes _probeDefender = Heroes.Priest;

    private void StartCombinedStats(MatchSession session)
    {
        var summonProbe = Environment.GetEnvironmentVariable("CHAOS_ROLL_SUMMON_PROBE") == "1";
        var itemStats = session.ItemStats!;
        var directItemStats = session.Arsenal is not null && !summonProbe && !IsItemShopProbe;
        if (session.Arsenal is { } arsenal)
        {
            try { ApplyArsenal(arsenal, directItemStats ? itemStats : null); }
            catch (Exception exception) { Fail(exception.Message); return; }
        }
        if (summonProbe)
        {
            StartGravestoneProbe();
            return;
        }
        if (directItemStats) MarkItemStatsReady();
        if (Environment.GetEnvironmentVariable("CHAOS_ROLL_ROSTER_PROBE") == "1")
        {
            StartGlobalStatsProbe(rosterOnly: true);
            return;
        }
        if (!directItemStats) InitializeItemStats(itemStats);
        if (!IsNpcStatsProbe) return;

        // Random can roll less HP than a single guardian shot. Use durable
        // bots for the damage probes without changing any rolled values.
        if (session.GlobalStats?.RollVersion == 9)
        {
            var targets = _expandedHeroes.OrderByDescending(row =>
                row.Value.Starting.Single(field => field.Name == "EMaxHealth").Value).Take(2).ToArray();
            _probeAttacker = targets[0].Key;
            _probeDefender = targets[1].Key;
        }

        ObserveTrooperWaves(session.Troopers!);
        ObserveNeutralCamp(session.Neutral!);
        Timer.Once(TimeSpan.FromSeconds(2), () =>
        {
            try
            {
                VerifyObjectiveHealth(session.ObjectiveStats!);
                CompleteStatsProbe("objective-health");
            }
            catch (Exception exception) { Fail(exception.Message); }
        }).CancelOnMapChange();
    }

    private void VerifyCombinedHero(CCitadelPlayerPawn pawn)
    {
        var original = SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle).ToArray();
        if (!ApplyGlobalStats(pawn) || original.Any(handle => handle is null) ||
            !original.SequenceEqual(SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)?.EntityHandle)))
            throw new InvalidOperationException($"The combined probe could not apply the native kit for {pawn.HeroID}.");

        var hp = _expandedHeroes[pawn.HeroID].Starting.Single(field => field.Name == "EMaxHealth");
        if (pawn.GetMaxHealth() != hp.Value)
            throw new InvalidOperationException($"Effective starting HP for {pawn.HeroID} differs from the combined roll.");
        Log($"combined-hero-verified hero={pawn.HeroID} team={pawn.TeamNum} slots={original.Length} hp={pawn.GetMaxHealth()}");
    }

    private void CompleteStatsProbe(string profile)
    {
        if (_session?.IsCombinedStats != true)
        {
            Log($"diagnostic-complete profile={profile}");
            return;
        }

        if (!_verifiedCombinedStats.Add(profile)) return;
        Log($"combined-part-verified profile={profile}");
        if (_verifiedCombinedStats.Count == 4) ScheduleObjectiveProbe();
    }

    private void ReleaseCombinedProbeBot(CCitadelPlayerPawn pawn)
    {
        if (_session?.IsCombinedStats == true && pawn.Controller is { IsBot: true } owner) Server.Kick(owner.Slot);
    }
}
