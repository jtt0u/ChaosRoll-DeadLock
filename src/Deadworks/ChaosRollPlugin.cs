using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Api.UI;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin : DeadworksPluginBase
{
    private const string SoulContainerModel = "models/props_gameplay/soul_container/soul_container.vmdl";
    private const string Map = "dl_midtown";
    private const string WardenAbility = "ability_warden_crowd_control";
    private const EAbilitySlot FirstSlot = EAbilitySlot.Signature1;
    private MatchSession? _session;
    private bool _mapStarted;
    private bool _resourceManifestPrepared;
    private bool _resourceManifestReloadRequested;
    private bool _resourceManifestReloadStarted;
    private bool _probeScheduled;
    private int _wardenCastSlot = -1;
    private int _priestCastSlot = -1;

    public override string Name => "Chaos Roll";

    public override void OnLoad(bool isReload)
    {
        if (isReload) throw new InvalidOperationException("Start a fresh process for each Chaos Roll session.");
        try
        {
            _session = MatchSession.Load();
            if (_session.GlobalStats is { } globalStats) LoadGlobalStats(globalStats);
            if (_session.Abilities is { } abilities)
            {
                LoadAbilitySession(abilities);
                UI.Panel(TrainingPanelId).On("train", TrainReplacedAbility);
                UI.ClientResync += ForgetTrainingPanel;
            }
            if (_session.Profile == "objectives")
                ReadObjectiveClientRequirement();
            if (_session.IsCombinedStats)
                ConfigureMatchLobby();
            Log($"session-loaded match={_session.MatchId} profile={_session.Profile} seed={_session.Seed ?? "none"}");
        }
        catch (Exception exception)
        {
            _session = null;
            Log($"diagnostic-failed loading session: {exception.Message}");
            throw;
        }
    }

    public override void OnStartupServer()
    {
        if (_session is null) return;
        // Deadworks drops retained layouts on a map change, but replays them on UI resync.
        _healthHudStates.Clear();
        if (_mapStarted || Server.MapName != Map)
        {
            Fail("Session requires a fresh process and dl_midtown.");
            return;
        }
        if (NeedsResourceManifest && !_resourceManifestPrepared)
        {
            _resourceManifestReloadStarted = _resourceManifestReloadRequested;
            // Definitions survive changelevel. Only the initial plugin startup has
            // an entity system ready for the VData probes before map entities spawn.
            if (_session.IsCombinedStats && !_resourceManifestReloadStarted)
                ApplyMapDefinitions(_session);
            return;
        }
        MarkMapReady(_session);
    }

    private bool _definitionsApplied;
    private bool ApplyMapDefinitions(MatchSession session)
    {
        if (_definitionsApplied) return true;
        try
        {
            // Validate server.dll during map loading, before the first live HUD update.
            if (session.GlobalStats is not null) _ = _nativeAbilityReadout.Value;
            ApplyExpandedHeroStats();
            if (session.Troopers is { } troopers) ApplyTrooperStats(troopers);
            if (session.Neutral is { } neutral) ApplyNeutralStats(neutral);
            if (session.ObjectiveStats is { } objectives) ApplyObjectiveStats(objectives);
        }
        catch (Exception exception) { Fail(exception.Message); return false; }
        _definitionsApplied = true;
        return true;
    }

    private void MarkMapReady(MatchSession session)
    {
        if (!ApplyMapDefinitions(session)) return;
        if (_resourceManifestReloadRequested && _waitingForFullMatch) UpdateMatchLobby();
        _mapStarted = true;
        if (session.GlobalStats?.RollVersion is 4 or 5 && _globalDefinitions.TryGetValue(ViktorUltimate, out var viktor) &&
            viktor.Fields.Any(field => field.Name == "HalfHeight"))
            Timer.Every(TimeSpan.FromMilliseconds(125), ObserveViktorRevives).CancelOnMapChange();
        Log($"map-started map={Server.MapName}");
        if (session.Troopers is not null || session.Neutral is not null || session.ObjectiveStats is not null)
            Log("npc-stats-session-ready");
        if (HasNativeAbilityStats(session) && !IsNativeAbilityBotProbe)
        {
            Timer.Every(TimeSpan.FromMilliseconds(250), ObserveNativeAbilityPlayers).CancelOnMapChange();
            if (session.GlobalStats is not null)
                Timer.Every(TimeSpan.FromMilliseconds(100), ObserveMatchHud).CancelOnMapChange();
            Log("native-ability-session-ready");
            return;
        }
        if (session.Priest is { } priestStats)
        {
            _probeScheduled = true;
            Timer.Once(TimeSpan.FromSeconds(2), () => StartPriestRollProbe(priestStats)).CancelOnMapChange();
        }
        if (session.Abilities is not null)
        {
            if (!IsAbilityBotProbe)
                Timer.Every(TimeSpan.FromMilliseconds(250), ObserveAbilityPlayers).CancelOnMapChange();
            Log("ability-session-ready");
        }
    }

    public override void OnPrecacheResources()
    {
        if (_session?.IsCombinedStats == true)
        {
            Precache.AddResource(SoulContainerModel);
            _resourceManifestPrepared = true;
            Log($"match-precache model={SoulContainerModel}");
        }
        if (_session?.Profile == "swap") Precache.AddHero(Heroes.Warden);
        if (_session?.Abilities is { } abilities)
        {
            foreach (var donor in abilities.Precache) Precache.AddHero(donor);
            foreach (var resource in abilities.Resources) Precache.AddResource(resource);
            _resourceManifestPrepared = true;
            Log($"ability-precache donors={abilities.Precache.Length} resources={abilities.Resources.Length}");
        }
    }

    public override void OnGameStateChanged(EGameState state)
    {
        if (_session is null) return;
        Log($"state={state}");
        if (NeedsResourceManifest && !_mapStarted)
        {
            // Deadworks may build the first manifest before loading managed plugins.
            // A private lobby cannot reach GameInProgress before the invite is published.
            var bootstrapState = _waitingForFullMatch ? EGameState.WaitingForPlayersToJoin : EGameState.GameInProgress;
            if (state != bootstrapState) return;
            if (_resourceManifestPrepared)
            {
                MarkMapReady(_session);
            }
            else if (!_resourceManifestReloadRequested)
            {
                _resourceManifestReloadRequested = true;
                Log(_session.IsCombinedStats ? "match-precache-bootstrap" : "ability-precache-bootstrap");
                Timer.Once(TimeSpan.FromSeconds(1), () => Server.ExecuteCommand($"changelevel {Map}")).CancelOnMapChange();
                return;
            }
            else
            {
                if (_resourceManifestReloadStarted) Fail("Required resources were not registered on the second map load.");
                return;
            }
        }
        if (_session.IsCombinedStats)
        {
            if (state == EGameState.GameInProgress && !StartMatchLobby()) return;
            PublishMatchResult(state);
            if (IsNpcStatsProbe) ObserveObjectiveOutcome(state);
            var startProfile = _waitingForFullMatch ? EGameState.WaitingForPlayersToJoin : EGameState.GameInProgress;
            if (_mapStarted && !_probeScheduled && state == startProfile)
            {
                _probeScheduled = true;
                StartCombinedStats(_session);
            }
            return;
        }
        if (_session.Abilities is not null && !IsAbilityBotProbe) return;
        if (HasNativeAbilityStats(_session) && !IsNativeAbilityBotProbe) return;
        var probeObjectives = _session.Profile == "objectives" || (_session.ObjectiveStats is not null && IsNpcStatsProbe);
        if (probeObjectives) ObserveObjectiveOutcome(state);
        if (!_mapStarted || _probeScheduled || state != EGameState.GameInProgress) return;
        _probeScheduled = true;
        if (_session.Troopers is { } troopers)
        {
            if (IsNpcStatsProbe) ObserveTrooperWaves(troopers);
            return;
        }
        if (_session.Neutral is { } neutral)
        {
            if (IsNpcStatsProbe) ObserveNeutralCamp(neutral);
            return;
        }
        if (_session.ItemStats is { } item)
        {
            InitializeItemStats(item);
            return;
        }
        if (probeObjectives)
        {
            ScheduleObjectiveProbe();
            return;
        }
        if (_session.ObjectiveStats is not null) return;
        if (_session.Profile == "baseline")
        {
            Timer.Once(TimeSpan.FromSeconds(40), () =>
            {
                RecordBaselineEntities(40);
                Log("diagnostic-complete profile=baseline");
            }).CancelOnMapChange();
            Timer.Once(TimeSpan.FromSeconds(150), () => RecordBaselineEntities(150)).CancelOnMapChange();
            return;
        }
        if (_session.Profile == "ability-stats")
        {
            var combinedSession = _session;
            Timer.Once(TimeSpan.FromSeconds(2), () => StartCombinedAbilityProbe(combinedSession)).CancelOnMapChange();
            return;
        }
        if (_session.Profile == "global-ability-stats")
        {
            Timer.Once(TimeSpan.FromSeconds(2), () => StartGlobalStatsProbe()).CancelOnMapChange();
            return;
        }
        if (IsAbilityBotProbe && _session.Abilities?.Candidate != "hero_priest/ability_warden_crowd_control/1")
            Timer.Once(TimeSpan.FromSeconds(2), StartAbilitySlotProbe).CancelOnMapChange();
        else
            Timer.Once(TimeSpan.FromSeconds(2), SpawnProbeBots).CancelOnMapChange();
    }

    private static void RecordBaselineEntities(int elapsedSeconds)
    {
        var waves = Entities.ByClass<CNPC_Trooper>()
            .Where(trooper => trooper is { IsDormant: false, IsAlive: true, TeamNum: 2 or 3 })
            .GroupBy(trooper => (trooper.TeamNum, trooper.Lane))
            .OrderBy(group => group.Key.TeamNum).ThenBy(group => group.Key.Lane)
            .Select(group => $"{group.Key.TeamNum}/{group.Key.Lane}:{group.Count()}");
        var neutrals = new[] {
            GameEntities.OfType<Schema.CNPC_TrooperNeutral>().Count(unit => unit.Entity is { IsAlive: true }),
            GameEntities.OfType<Schema.CNPC_Neutral_Bug>().Count(unit => unit.Entity is { IsAlive: true }),
            GameEntities.OfType<Schema.CNPC_Neutral_SinnersSacrifice>().Count(unit => unit.Entity is { IsAlive: true }),
        };
        var walkers = GameEntities.OfType<Schema.CNPC_Boss_Tier2>().Count();
        var patrons = GameEntities.OfType<Schema.CNPC_Boss_Tier3>().Count();
        Log($"baseline-entities elapsed={elapsedSeconds} waves={string.Join(',', waves)} neutral-troopers={neutrals[0]} neutral-bugs={neutrals[1]} sinners={neutrals[2]} walkers={walkers} patrons={patrons}");
    }

    public override void OnClientFullConnect(ClientFullConnectEvent client)
    {
        TrackMatchClient(client.Controller, client.Slot);
        if (_session is { } session && HasNativeAbilityStats(session) && client.Controller is not { IsBot: true })
        {
            _nativeConnectedClients.Add(client.Slot);
            Log($"native-ability-client-connected slot={client.Slot}");
            if (_mapStarted && client.Controller?.GetHeroPawn() is { IsValid: true } pawnWithStats)
                ApplyInteractiveAbilityStats(pawnWithStats);
        }
        if (_mapStarted && _session?.Abilities is not null && client.Controller is { IsBot: false } player)
        {
            Log($"ability-client-connected slot={client.Slot}");
            if (player.GetHeroPawn() is { IsValid: true } pawn) ApplyAbilityLoadout(pawn, announce: true);
            if (IsTrainingProbe)
                Timer.Once(TimeSpan.FromSeconds(2), () =>
                {
                    if (!player.IsValid || (player.GetHeroPawn() is { IsValid: true } current &&
                        _abilityLoadouts.ContainsKey(current.HeroID))) return;
                    if (player.TeamNum is not (2 or 3)) player.ChangeTeam(2, keepHero: false);
                    player.SelectHero(_abilityLoadouts.Keys.Single());
                }).CancelOnMapChange();
        }
        if (_session?.Profile is not ("baseline" or "objectives") || client.Controller is not { IsBot: false }) return;
        _objectiveClientSlots.Add(client.Slot);
        Log($"client-connected slot={client.Slot} humans={_objectiveClientSlots.Count}");
    }

    public override void OnClientDisconnect(ClientDisconnectedEvent client)
    {
        RecordMatchDisconnect(client.Slot);
        ForgetTrainingPanel(client.Slot);
        ForgetHealthHud(client.Slot);
        ForgetMatchCard(client.Slot);
        _nativeConnectedClients.Remove(client.Slot);
        _shownAbilityStats.Remove(client.Slot);
        _pendingGlobalAbilities.Remove(client.Slot);
        if (_objectiveClientSlots.Remove(client.Slot))
            Log($"client-disconnected slot={client.Slot} humans={_objectiveClientSlots.Count}");
    }

    public override void OnUnload()
    {
        UI.ClientResync -= ForgetTrainingPanel;
    }

    public override void OnClientDisconnecting(ClientDisconnectedEvent client)
    {
        CaptureMatchDeparture(client);
        if (_session is { } session && HasNativeAbilityStats(session) && client.Controller is { IsBot: false })
            Log($"native-ability-client-disconnecting slot={client.Slot}");
        if (_session?.Abilities is not null && client.Controller?.GetHeroPawn() is { IsValid: true } pawn)
        {
            ObserveAbilityProgress(pawn);
            Log($"ability-client-disconnecting slot={client.Slot}");
        }
    }

    public override void OnPawnHeroInitialized(CCitadelPlayerPawn pawn)
    {
        if (_mapStarted) ApplyInteractiveAbilityStats(pawn);
        if (_mapStarted && _session?.Abilities is not null) ApplyAbilityLoadout(pawn, announce: true);
        if (_session?.Profile is "baseline" or "objectives" && pawn.Controller is { IsBot: false } controller)
            Log($"client-hero slot={controller.Slot} team={pawn.TeamNum} hero={pawn.HeroID}");
    }

    public override HookResult OnModifyCurrency(ModifyCurrencyEvent change)
    {
        CaptureNeutralBounty(change);
        CaptureLaneBounty(change);
        CaptureShopPayout(change);
        if (_session?.Profile is "baseline" or "ability-probe" or "flask-stats" or "grenade-stats" or "ability-stats" or "global-ability-stats" or
            "trooper-stats" or "neutral-stats" or "item-stats" or "match-stats" &&
            change.Amount != 0 && change.Pawn.Controller is { IsBot: false } controller &&
            change.Source is ECurrencySource.EItemPurchase or ECurrencySource.EItemSale or ECurrencySource.EAbilityPurchase or
                ECurrencySource.ELaneTrooperKill or ECurrencySource.EOrbLaneTrooper or ECurrencySource.ENeutralTrooperKill or ECurrencySource.EOrbNeutralTrooper)
            Log($"client-currency slot={controller.Slot} type={change.CurrencyType} source={change.Source} amount={change.Amount}");
        return HookResult.Continue;
    }

    private void SpawnProbeBots()
    {
        var priest = Bots.Add(Heroes.Priest, 2, Vector3.Zero);
        var casterHero = _session?.Grenade is null ? Heroes.Warden : Heroes.Kelvin;
        var warden = Bots.Add(casterHero, 3, Vector3.Zero);
        if (priest is null || warden is null)
        {
            Fail("Probe bot creation failed.");
            return;
        }

        // The native create call returns before the hero pawn finishes initializing.
        var attempts = 0;
        IHandle? retry = null;
        retry = Timer.Every(TimeSpan.FromMilliseconds(250), () =>
        {
            try
            {
                if (TryRunProbes() || ++attempts >= 32)
                {
                    retry?.Cancel();
                    if (attempts >= 32) Fail("Probe bots did not finish loading.");
                }
            }
            catch (Exception exception)
            {
                retry?.Cancel();
                Fail(exception.Message);
            }
        }).CancelOnMapChange();
    }

    private bool TryRunProbes()
    {
        var priest = FindReadyBot(Heroes.Priest);
        var warden = FindReadyBot(_session?.Grenade is null ? Heroes.Warden : Heroes.Kelvin);
        if (priest is null || warden is null) return false;
        if (_session!.Weapon is { } range)
        {
            StartWeaponProbe(priest, warden, range);
            return true;
        }
        var native = warden.AbilityComponent.GetAbilityBySlot(FirstSlot)!;
        if (_session.Grenade is { } grenade)
        {
            if (native.AbilityName != KelvinGrenade) throw new InvalidOperationException("Unexpected Kelvin slot 1.");
            StartGrenadeProbe(priest, warden, native, grenade);
            return true;
        }
        if (native.AbilityName != WardenAbility) throw new InvalidOperationException("Unexpected Warden slot 1.");

        if (_session.Flask is { } flask)
            StartFlaskProbe(priest, warden, native, flask);
        else if (_session.Expected is { } expected)
        {
            ProbeHealthModifier(priest, expected.Health, () =>
            {
                if (_session.Profile == "numbers")
                    ProbeHealthModifier(priest, 650, () => ProbeRegenModifier(priest, 8,
                        () => ProbeCooldown(warden, native, expected.Cooldown)));
                else ProbeCooldown(warden, native, expected.Cooldown);
            });
        }
        else if (IsAbilityBotProbe)
        {
            ApplyAbilityLoadout(priest, announce: false);
            var applied = priest.AbilityComponent.GetAbilityBySlot(FirstSlot);
            if (applied is not { IsValid: true, AbilityName: WardenAbility })
                throw new InvalidOperationException("The generated loadout was not applied to Priest.");
            _priestOtherAbilities = ReadOtherAbilities(priest);
            ProbeReplacementCast(priest, applied, warden, native);
        }
        else
        {
            ProbeReplacementCast(priest, SwapAbility(priest), warden, native);
        }
        return true;
    }

    private static CCitadelPlayerPawn? FindReadyBot(Heroes hero)
    {
        foreach (var controller in Players.GetAll())
        {
            if (!controller.IsBot || controller.GetHeroPawn() is not { IsValid: true, Health: > 0 } pawn ||
                pawn.HeroID != hero) continue;
            if (pawn.AbilityComponent.GetAbilityBySlot(FirstSlot) is { IsValid: true, AbilityName.Length: > 0 })
                return pawn;
        }
        return null;
    }

    public override void OnAbilityAttempt(AbilityAttemptEvent input)
    {
        if (input.PlayerSlot == _summonProbeSlot)
        {
            _summonProbeSlot = -1;
            input.Force(InputButton.Ability4);
            return;
        }
        if (input.PlayerSlot == _grenadeConfirmSlot)
        {
            _grenadeConfirmSlot = -1;
            input.Force(InputButton.Attack);
            return;
        }
        if (input.PlayerSlot == _wardenCastSlot) _wardenCastSlot = -1;
        else if (input.PlayerSlot == _priestCastSlot) _priestCastSlot = -1;
        else return;
        input.Force(InputButton.Ability1);
        Log($"cast-input slot={input.PlayerSlot}");
    }

    [GameEventHandler("player_used_ability")]
    public HookResult OnPlayerUsedAbility(GameEvent gameEvent)
    {
        var abilityName = gameEvent.GetString("abilityname");
        if ((_session?.Profile is "swap" or "numbers" or "roll" or "ability-probe" or "flask-stats" or "ability-stats" &&
            abilityName == WardenAbility) || (_session?.Grenade is not null && abilityName == KelvinGrenade) ||
            (_session?.GlobalStats is not null && !IsNativeAbilityBotProbe && _globalDefinitions.ContainsKey(abilityName)))
            Log($"cast-event ability={abilityName}");
        return HookResult.Continue;
    }

    private static void Log(string message) => Console.WriteLine($"[ChaosRoll] {message}");

    private bool IsAbilityBotProbe => _session?.Profile == "ability-probe" &&
        Environment.GetEnvironmentVariable("CHAOS_ROLL_ABILITY_BOT") == "1";

    private bool NeedsResourceManifest => _session?.IsCombinedStats == true ||
        _session?.Abilities is { } abilities && (abilities.Precache.Length > 0 || abilities.Resources.Length > 0);

    private static void Fail(string message)
    {
        Log($"diagnostic-failed {message}");
        Server.ExecuteCommand("quit");
    }
}
