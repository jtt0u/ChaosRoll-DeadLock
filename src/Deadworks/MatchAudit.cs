using DeadworksManaged.Api;
using DeadworksManaged.Game;
using System.Globalization;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const int FullMatchSize = 12;
    private const int DefaultLobbyWaitSeconds = 600;
    // Bit 0 unlocks the ability. Bits 1 through 4 record purchased upgrade tiers.
    private const int PurchasedUpgradeBits = 0b11110;
    private sealed record PlayerState(int Team, Heroes Hero, int[] Upgrades);

    private sealed class MatchParticipant(int number)
    {
        public int Number { get; } = number;
        public int Connections { get; set; }
        public bool AwaitingReady { get; set; }
        public PlayerState? Ready { get; set; }
        public PlayerState? Departure { get; set; }
    }

    private readonly Dictionary<ulong, MatchParticipant> _matchParticipants = [];
    private readonly Dictionary<int, MatchParticipant> _matchClientSlots = [];
    private (int Amber, int Sapphire) _matchHumanRoster;
    private readonly Dictionary<Heroes, (double Bonus, double Penalty, double Bullet, WeaponRoll Gun)> _pickBudgets = [];
    private readonly Dictionary<Heroes, double> _allocatedDamage = [];
    private string? _teamBudgetSummary;

    private void LoadPickBudgets(GlobalAbilityStats stats)
    {
        if (stats.RollVersion is not (8 or 10)) return;
        var costs = stats.Audit.GetProperty("budgets").EnumerateArray()
            .ToDictionary(row => row.GetProperty("hero").GetString()!, StringComparer.Ordinal);
        foreach (var (id, hero) in _globalRoster)
        {
            var row = costs[hero.Hero];
            var points = row.GetProperty("points").EnumerateObject().Select(p => p.Value.GetDouble()).ToArray();
            var bonus = row.GetProperty("bonus").GetInt32();
            var penalty = row.GetProperty("penalty").GetInt32();
            if (bonus != 20 || penalty != 15 || Math.Abs(points.Sum(p => Math.Max(p, 0)) - bonus) > 1e-6 ||
                Math.Abs(points.Sum(p => Math.Max(-p, 0)) - penalty) > 1e-6)
                throw new InvalidDataException($"Invalid team budget for {hero.Hero}.");
            var gun = _session!.Arsenal!.Weapons.Single(w => w.Hero == hero.Hero);
            var bullet = row.GetProperty("points").GetProperty("bullet").GetDouble();
            if (gun.BulletDamage is not { } damage ||
                Math.Abs(100.0 * (damage.Value / damage.Base - 1) - bullet) > 0.001)
                throw new InvalidDataException($"Invalid weapon budget for {hero.Hero}.");
            _pickBudgets.Add(id, (bonus - Math.Max(bullet, 0), penalty - Math.Max(-bullet, 0), bullet, gun));
            _allocatedDamage.Add(id, bullet);
        }
    }

    // The match seed selects the same sign for all guns. Pool half the remaining
    // points on each side and recompute from the original roll on every repick.
    private void AllocateTeamDamage((int Team, Heroes Hero)[] picks)
    {
        if (!_arsenalApplied || picks.Length < 4 ||
            picks.Select(p => p.Hero).Distinct().Count() != picks.Length ||
            picks.Count(p => p.Team == AttackingTeam) * 2 != picks.Length ||
            picks.Count(p => p.Team == DefendingTeam) * 2 != picks.Length) return;
        var lookup = BindEquipmentLookup();
        var plan = new List<(Heroes Hero, Schema.CCitadelWeaponInfo Primary, float Before, float After, double Points)>();
        foreach (var team in picks.GroupBy(p => p.Team))
        {
            var heroes = team.Select(p => p.Hero).Order().ToArray();
            var average = heroes.Average(id => _pickBudgets[id].Bullet);
            foreach (var id in heroes)
            {
                var pick = _pickBudgets[id];
                var points = (pick.Bullet + average) / 2;
                var primary = ResolveArsenalDefinition<Schema.CitadelAbilityVData>(lookup, pick.Gun.Weapon).m_mapWeaponInfos["primary"]
                    ?? throw new InvalidDataException($"Missing primary weapon for {id}.");
                var next = (float)(pick.Gun.BulletDamage!.Base * (1 + points / 100));
                plan.Add((id, primary, primary.m_flBulletDamage, next, points));
            }
        }
        try
        {
            foreach (var entry in plan)
            {
                entry.Primary.m_flBulletDamage = entry.After;
                if (entry.Primary.m_flBulletDamage != entry.After)
                    throw new InvalidOperationException($"Could not apply team budget for {entry.Hero}.");
            }
        }
        catch
        {
            foreach (var entry in plan) entry.Primary.m_flBulletDamage = entry.Before;
            throw;
        }
        foreach (var entry in plan) _allocatedDamage[entry.Hero] = entry.Points;
    }

    private (double Bonus, double Penalty) TeamTotals(Heroes[] picks) =>
        (picks.Sum(id => _pickBudgets[id].Bonus + Math.Max(0, _allocatedDamage[id])),
         picks.Sum(id => _pickBudgets[id].Penalty + Math.Max(0, -_allocatedDamage[id])));
    private bool _sawFullHumanRoster;
    private int _matchReconnects;
    private int _matchReconnectsWithPreservedUpgrades;
    private string? _matchResult;
    private bool _waitingForFullMatch;
    private uint _requiredMatchClients;

    private void ConfigureMatchLobby()
    {
        var configured = Environment.GetEnvironmentVariable("CHAOS_ROLL_WAIT_CLIENTS");
        if (configured is null)
            _requiredMatchClients = Environment.GetEnvironmentVariable("CHAOS_ROLL_WAIT_FOR_FULL_MATCH") == "1" ? (uint)FullMatchSize : 0;
        else if (!uint.TryParse(configured, out _requiredMatchClients) || _requiredMatchClients > FullMatchSize)
            throw new InvalidDataException("Invalid player count for the match lobby.");
        if (_requiredMatchClients == 0) return;

        var waitSeconds = DefaultLobbyWaitSeconds;
        var wait = Environment.GetEnvironmentVariable("DLCR_LOBBY_WAIT_SECONDS");
        if (!string.IsNullOrEmpty(wait) &&
            (!int.TryParse(wait, NumberStyles.None, CultureInfo.InvariantCulture, out waitSeconds) || waitSeconds is < 60 or > 1800))
            throw new InvalidDataException("DLCR_LOBBY_WAIT_SECONDS must be an integer from 60 to 1800.");
        ConVars.citadel_abandon_pregame_if_not_connected_in_s.Value = waitSeconds;
        ConVars.citadel_abandon_pregame_if_not_connected_in_s_dev.Value = waitSeconds;
        ConVars.citadel_abandon_pregame_if_not_connected_in_s_streaming.Value = waitSeconds;
        ConVars.citadel_abandon_pregame_if_not_connected_in_s_streaming_dev.Value = waitSeconds;
        Log($"match-lobby-timeout seconds={waitSeconds}");

        _waitingForFullMatch = true;
        UpdateMatchLobby();
    }

    private void UpdateMatchLobby()
    {
        if (!_waitingForFullMatch) return;
        var connected = _matchClientSlots.Count;
        GameRules.SetWaitingForPlayersRoster((uint)connected, _requiredMatchClients);
        Log($"match-lobby connected={connected} required={_requiredMatchClients}");
    }

    private bool StartMatchLobby()
    {
        if (!_waitingForFullMatch) return true;
        if (_matchClientSlots.Count < _requiredMatchClients)
        {
            Fail($"The match advanced with {_matchClientSlots.Count}/{_requiredMatchClients} fully connected players.");
            return false;
        }

        _waitingForFullMatch = false;
        GameRules.SetWaitingForPlayersRoster(0, 0);
        GameRules.SetGameStartTime(GlobalVars.CurTime);
        Log($"match-lobby-started connected={_matchClientSlots.Count}");
        return true;
    }

    private MatchParticipant? TrackMatchClient(CCitadelPlayerController? player, int slot)
    {
        if (_session?.IsCombinedStats != true || player is not { IsValid: true, IsBot: false }) return null;
        var account = player.PlayerSteamId;
        if (account == 0) account = Permissions.GetSteamId64(slot);
        if (account == 0) return null;
        if (!_matchParticipants.TryGetValue(account, out var participant))
        {
            participant = new MatchParticipant(_matchParticipants.Count + 1);
            _matchParticipants.Add(account, participant);
        }
        if (_matchClientSlots.TryGetValue(slot, out var current))
        {
            if (current == participant) return participant;
            RecordMatchDisconnect(slot);
            _shownAbilityStats.Remove(slot);
        }
        foreach (var old in _matchClientSlots.Where(entry => entry.Value == participant).Select(entry => entry.Key).ToArray())
            _matchClientSlots.Remove(old);
        participant.Connections++;
        participant.AwaitingReady = true;
        participant.Ready = null;
        _matchClientSlots.Add(slot, participant);
        Log($"match-player-connect player={participant.Number} slot={slot} visit={participant.Connections}");
        UpdateMatchLobby();
        RefreshMatchRoster();
        return participant;
    }

    private bool RecordMatchClientReady(CCitadelPlayerController owner, CCitadelPlayerPawn pawn, IEnumerable<int> upgrades)
    {
        if (TrackMatchClient(owner, owner.Slot) is not { } participant) return false;
        var current = new PlayerState(pawn.TeamNum, pawn.HeroID, upgrades.ToArray());
        var pickChanged = participant.Ready?.Hero != current.Hero || participant.Ready.Team != current.Team;
        participant.Ready = current;
        if (participant.AwaitingReady)
        {
            participant.AwaitingReady = false;
            Log($"match-player-ready player={participant.Number} team={current.Team} hero={current.Hero} visit={participant.Connections}");
            if (participant.Connections > 1) RecordMatchReconnect(participant, current);
            participant.Departure = null;
        }
        if (pickChanged) RefreshMatchRoster(true);
        return true;
    }

    private void RecordMatchReconnect(MatchParticipant participant, PlayerState current)
    {
        _matchReconnects++;
        var previous = participant.Departure;
        var (progression, preservedUpgrades) = CompareMatchProgression(previous, current);
        if (preservedUpgrades) _matchReconnectsWithPreservedUpgrades++;
        var before = previous is null ? "unknown" : string.Join(',', previous.Upgrades);
        Log($"match-player-reconnect player={participant.Number} seed={_session!.Seed} previous-hero={previous?.Hero} hero={current.Hero} upgrades-before={before} upgrades-after={string.Join(',', current.Upgrades)} progression={progression} purchased-upgrade-preserved={preservedUpgrades}");
    }

    private static (string Progression, bool PreservedUpgrades) CompareMatchProgression(PlayerState? previous, PlayerState current)
    {
        if (previous is null || previous.Team != current.Team || previous.Hero != current.Hero)
            return ("unavailable", false);
        if (!previous.Upgrades.SequenceEqual(current.Upgrades)) return ("changed", false);
        return ("same", current.Upgrades.Any(bits => (bits & PurchasedUpgradeBits) != 0));
    }

    private void CaptureMatchDeparture(ClientDisconnectedEvent client)
    {
        if (!_matchClientSlots.TryGetValue(client.Slot, out var participant) ||
            client.Controller?.GetHeroPawn() is not { IsValid: true } pawn ||
            !_globalRoster.TryGetValue(pawn.HeroID, out var hero)) return;
        var abilities = SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)).ToArray();
        if (abilities.Any(ability => ability is not { IsValid: true }) ||
            !abilities.Select(ability => ability!.AbilityName).SequenceEqual(hero.Slots)) return;
        participant.Departure = new PlayerState(pawn.TeamNum, pawn.HeroID, abilities.Select(ability => ability!.UpgradeBits).ToArray());
    }

    private void RecordMatchDisconnect(int slot)
    {
        if (!_matchClientSlots.Remove(slot, out var participant)) return;
        participant.Ready = null;
        Log($"match-player-disconnect player={participant.Number} slot={slot} visit={participant.Connections}");
        UpdateMatchLobby();
        RefreshMatchRoster();
    }

    private void RefreshMatchRoster(bool pickChanged = false)
    {
        var active = _matchClientSlots.Values.Distinct().Where(player => player.Ready is not null).ToArray();
        var roster = (Amber: active.Count(player => player.Ready!.Team == AttackingTeam),
            Sapphire: active.Count(player => player.Ready!.Team == DefendingTeam));
        if (!pickChanged && roster == _matchHumanRoster) return;
        _matchHumanRoster = roster;
        if (_pickBudgets.Count > 0)
        {
            if (active.Length == _requiredMatchClients)
                AllocateTeamDamage(active.Select(p => (p.Ready!.Team, p.Ready.Hero)).ToArray());
            string Total(int team)
            {
                var picks = active.Where(p => p.Ready!.Team == team).Select(p => p.Ready!.Hero).ToArray();
                var total = TeamTotals(picks);
                return $"+{total.Bonus:0.##} / -{total.Penalty:0.##}";
            }
            _teamBudgetSummary = $"Roll points · Amber {Total(AttackingTeam)} · Sapphire {Total(DefendingTeam)}";
            Log("team-balance " + _teamBudgetSummary);
        }
        _sawFullHumanRoster |= roster == (6, 6);
        Log($"match-human-roster amber={roster.Amber} sapphire={roster.Sapphire} ready={roster.Amber + roster.Sapphire}");
    }

    private void PublishMatchResult(EGameState state)
    {
        if (_session is not { IsCombinedStats: true } session || state != EGameState.PostGame || _matchResult is not null) return;
        var winner = GameRules.WinningTeam;
        var roster = _matchHumanRoster;
        var bots = Players.GetAll().Count(player => player.IsBot);
        Log(FormattableString.Invariant($"match-result match={session.MatchId} seed={session.Seed} build={session.GameBuild} deadworks={session.DeadworksVersion} winner={winner} seconds={GameRules.GameClock:F0} amber={roster.Amber} sapphire={roster.Sapphire} full-human-roster={_sawFullHumanRoster} bots={bots} reconnects={_matchReconnects} reconnects-upgrades-preserved={_matchReconnectsWithPreservedUpgrades}"));

        var winningTeam = winner switch { 2 => "Amber", 3 => "Sapphire", _ => "—" };
        _matchResult = $"Chaos Roll · Победитель / Winner: {winningTeam} · seed {session.Seed} · Steam {session.GameBuild} · Deadworks {session.DeadworksVersion}";
    }

    [Command("chaoslobby", Description = "Show the private match roster and readiness", SuppressChat = true)]
    public void ShowMatchLobby(Caller caller)
    {
        if (_session is not { IsCombinedStats: true })
        {
            caller.PrintToConsole("Chaos Roll · Лобби недоступно / Lobby unavailable.");
            return;
        }

        var (amber, sapphire) = _matchHumanRoster;
        caller.PrintToConsole($"Chaos Roll · Загружено / Loaded {_matchClientSlots.Count}/{_requiredMatchClients}");
        caller.PrintToConsole($"Герои готовы / Heroes ready · Amber {amber} · Sapphire {sapphire}");
        if (_teamBudgetSummary is not null) caller.PrintToConsole(_teamBudgetSummary);
    }

    [Command("chaosresult", Description = "Print the result of the completed Chaos Roll match", SuppressChat = true)]
    public void ShowMatchResult(Caller caller)
    {
        if (_matchResult is not { } result)
        {
            caller.PrintToConsole("Chaos Roll · Итог ещё недоступен / Result is unavailable.");
            return;
        }
        caller.PrintToConsole(result);
    }
}
