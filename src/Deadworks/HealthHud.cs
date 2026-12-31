using System.Diagnostics;
using System.Text.Json;
using DeadworksManaged.Api;
using DeadworksManaged.Api.UI;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string HealthHudId = "chaos_roll_health";
    private const string HealthHudLayout = "s2r://panorama/layout/chaos_roll_health.vxml_c";
    private readonly record struct HealthHudState(int Current, int Maximum);
    private readonly record struct AmmoHudState(int Current, int Maximum, float ReloadSeconds);
    private sealed class MatchHudState
    {
        public HealthHudState Health { get; set; }
        public string? ScoreNames { get; set; }
        public string? ScoreHealth { get; set; }
        public string? HeroStats { get; set; }
        public string?[] Abilities { get; } = new string?[SignatureSlots.Length];
    }
    private readonly Dictionary<int, MatchHudState> _healthHudStates = [];
    private int _hudPhase;
    private string _scoreNames = "[]";
    private string _scoreHealth = "[]";

    // Sample all heroes once per update. Keep names out of the frequent numeric payload.
    private void ReadScoreboard(CCitadelPlayerController[] players)
    {
        var names = new List<string>();
        var health = new List<int>();
        foreach (var player in players)
        {
            if (player.TeamNum is not (2 or 3) || player.GetHeroPawn() is not { IsValid: true } pawn) continue;
            var maximum = pawn.GetMaxHealth();
            if (maximum <= 0) continue;
            names.Add(player.PlayerName);
            health.Add(pawn.IsAlive ? Math.Max(0, pawn.Health) : 0);
            health.Add(maximum);
        }
        _scoreNames = JsonSerializer.Serialize(names);
        _scoreHealth = JsonSerializer.Serialize(health);
    }
    private readonly bool _captureHudTiming = Environment.GetEnvironmentVariable("CHAOS_ROLL_CAPTURE") == "1";
    private long _lastHudTick;
    private long _hudTimingLog;
    private double _maxHudGapMs;
    private double _maxHudWorkMs;

    private void ForgetHealthHud(int slot) => _healthHudStates.Remove(slot);

    private void ObserveMatchHud()
    {
        var started = _captureHudTiming ? Stopwatch.GetTimestamp() : 0;
        _hudPhase = (_hudPhase + 1) % 8;
        var players = Players.GetAll().ToArray();
        if (_hudPhase % 2 == 0 && players.Any(p => !p.IsBot && UI.HasClientBootstrap(p.Slot)))
            ReadScoreboard(players);
        foreach (var owner in players)
        {
            // A resync briefly clears the bootstrap ACK. Keep the shadow state:
            // ReplayInto already resends LoadXml and all retained fields.
            if (owner.IsBot || !UI.HasClientBootstrap(owner.Slot)) continue;
            UpdateHealthHud(owner, owner.GetHeroPawn());
        }
        if (_captureHudTiming) RecordHudTiming(started);
    }

    private void RecordHudTiming(long started)
    {
        if (_lastHudTick != 0)
            _maxHudGapMs = Math.Max(_maxHudGapMs, Stopwatch.GetElapsedTime(_lastHudTick, started).TotalMilliseconds);
        _lastHudTick = started;
        _maxHudWorkMs = Math.Max(_maxHudWorkMs, Stopwatch.GetElapsedTime(started).TotalMilliseconds);
        if (_hudTimingLog == 0) _hudTimingLog = started;
        if (Stopwatch.GetElapsedTime(_hudTimingLog, started).TotalSeconds < 5) return;
        Log(FormattableString.Invariant($"capture-hud-timing interval_max_ms={_maxHudGapMs:F1} work_max_ms={_maxHudWorkMs:F1}"));
        _hudTimingLog = started;
        _maxHudGapMs = 0;
        _maxHudWorkMs = 0;
    }

    private void UpdateHealthHud(CCitadelPlayerController owner, CCitadelPlayerPawn? pawn)
    {
        var slot = owner.Slot;
        var health = pawn is { IsValid: true, IsAlive: true }
            ? new HealthHudState(pawn.Health, pawn.GetMaxHealth())
            : default;
        var panel = UI.Panel(HealthHudId);
        if (!_healthHudStates.TryGetValue(slot, out var state))
        {
            if (health.Maximum <= 0) return;
            panel.LoadXml(owner.Recipients, HealthHudLayout);
            if (_session is { } session) panel.Set(owner.Recipients, "matchId", session.MatchId);
            _healthHudStates.Add(slot, state = new());
        }
        else if (UI.Addon(slot, HealthHudId) == AddonState.Failed)
        {
            return;
        }

        if (state.ScoreNames != _scoreNames)
        {
            panel.Set(owner.Recipients, "scoreNames", _scoreNames);
            state.ScoreNames = _scoreNames;
        }
        if (state.ScoreHealth != _scoreHealth)
        {
            panel.Set(owner.Recipients, "scoreHealth", _scoreHealth);
            state.ScoreHealth = _scoreHealth;
        }
        if (state.Health != health)
        {
            panel.Set(owner.Recipients, "health", FormattableString.Invariant($"{health.Current}/{health.Maximum}"));
            state.Health = health;
        }
        // The native HUD already tracks rounds fired. Send capacity and total reload time, not a countdown.
        UpdateMatchStatsHud(owner, pawn, panel, state);
    }

    private AmmoHudState ReadAmmoHud(CCitadelPlayerController owner, CCitadelPlayerPawn pawn)
    {
        var weapon = pawn.AbilityComponent.GetAbilityBySlot(EAbilitySlot.WeaponPrimary);
        if (weapon is not { IsValid: true } ||
            weapon.AsSchema<Schema.CCitadel_Ability_PrimaryWeapon>() is not { } gun ||
            gun.m_iClip < 0) return default;

        var maximum = _nativeAbilityReadout.Value?.ReadMaximumAmmo(gun) ?? 0;
        if (maximum <= 0) maximum = owner.PlayerDataGlobal.MaxAmmo;
        // This definition is the rolled capacity before live modifiers.
        if (maximum <= 0)
            maximum = gun.VData?.m_mapWeaponInfos["primary"]?.m_iClipSize ?? 0;
        var reload = 0f;
        if (_expandedHeroes.TryGetValue(pawn.HeroID, out var hero) &&
            hero.Starting.FirstOrDefault(field => field.Name == "EReloadSpeed") is { } speed &&
            gun.VData?.m_mapWeaponInfos["primary"] is { } primary)
        {
            // Despite the stat name, Source 2 multiplies the duration by EReloadSpeed.
            reload = primary.m_reloadDuration * speed.Value;
            if (gun.m_bInReload && gun.m_eNextAttackDelayReason == Schema.ENextAttackDelayReason_t.EDelayReason_Reload)
            {
                var interval = gun.m_flNextAttackDelayEndTime.Value - gun.m_flNextAttackDelayStartTime.Value;
                if (interval > 0 && float.IsFinite(interval)) reload = interval;
            }
        }
        return new(gun.m_iClip, Math.Max(0, maximum), reload);
    }
}
