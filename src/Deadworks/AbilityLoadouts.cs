using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private static readonly EAbilitySlot[] SignatureSlots =
        [EAbilitySlot.Signature1, EAbilitySlot.Signature2, EAbilitySlot.Signature3, EAbilitySlot.Signature4];

    private readonly Dictionary<Heroes, HeroLoadout> _abilityLoadouts = [];
    private readonly Dictionary<(bool Bot, ulong Owner, Heroes Hero), AbilityProgress[]> _abilityProgress = [];
    private readonly HashSet<ulong> _probeTrainingGranted = [];

    private readonly record struct AbilityProgress(int Upgrades, float CooldownStart, float CooldownEnd,
        int? Charges, GameTime RechargeStart, GameTime RechargeEnd)
    {
        public static AbilityProgress Read(CCitadelBaseAbility ability)
        {
            var schema = ability.MaxCharges > 0 ? ability.AsSchema<Schema.CCitadelBaseAbility>() : null;
            return new(ability.UpgradeBits, ability.CooldownStart, ability.CooldownEnd,
                schema?.m_iRemainingCharges, schema?.m_flChargeRechargeStart ?? default,
                schema?.m_flChargeRechargeEnd ?? default);
        }

        public void Restore(CCitadelBaseAbility ability)
        {
            if (ability.UpgradeBits != Upgrades) ability.UpgradeBits = Upgrades;
            if (CooldownEnd > GlobalVars.CurTime)
            {
                ability.CooldownStart = CooldownStart;
                ability.CooldownEnd = CooldownEnd;
            }
            if (Charges is int charges && ability.AsSchema<Schema.CCitadelBaseAbility>() is { } schema)
            {
                schema.m_iRemainingCharges = Math.Clamp(charges, 0, ability.MaxCharges);
                schema.m_flChargeRechargeStart = RechargeStart;
                schema.m_flChargeRechargeEnd = RechargeEnd;
            }
        }
    }

    private void LoadAbilitySession(AbilityRoll roll)
    {
        var supported = Enum.GetValues<Heroes>().ToDictionary(hero => hero.ToHeroName(), StringComparer.Ordinal);
        foreach (var loadout in roll.Loadouts)
        {
            if (!supported.TryGetValue(loadout.Hero, out var hero))
                throw new InvalidDataException($"Deadworks does not recognize {loadout.Hero}.");
            if (!loadout.Native.SequenceEqual(loadout.Abilities)) _abilityLoadouts.Add(hero, loadout);
        }
        Log($"ability-session hash={roll.PayloadHash} heroes={roll.Loadouts.Length} changed={_abilityLoadouts.Count} candidate={roll.Candidate ?? "none"}");
    }

    private void ApplyAbilityLoadout(CCitadelPlayerPawn pawn, bool announce)
    {
        if (pawn.Controller is not { IsValid: true } owner ||
            !_abilityLoadouts.TryGetValue(pawn.HeroID, out var loadout)) return;
        var current = SignatureSlots.Select(slot => pawn.AbilityComponent.GetAbilityBySlot(slot)).ToArray();
        if (current.Any(ability => ability is not { IsValid: true })) return;

        var before = current.Select(ability => ability!.AbilityName).ToArray();
        if (!before.SequenceEqual(loadout.Abilities))
        {
            if (!before.SequenceEqual(loadout.Native))
            {
                Fail($"Unexpected starting slots for {loadout.Hero}: {string.Join(',', before)}");
                return;
            }

            var changed = Enumerable.Range(0, SignatureSlots.Length)
                .Where(index => loadout.Native[index] != loadout.Abilities[index]).ToArray();
            AbilityProgress[]? saved = null;
            if (ProgressKey(owner, pawn.HeroID) is { } key)
                _abilityProgress.TryGetValue(key, out saved);
            var stockUpgrades = changed.Select(index => current[index]!.UpgradeBits).ToArray();
            foreach (var index in changed)
            {
                if (pawn.RemoveAbility(current[index]!)) continue;
                Fail($"Could not remove {before[index]} from {loadout.Hero} slot {index + 1}.");
                return;
            }
            for (var i = 0; i < changed.Length; i++)
            {
                var index = changed[i];
                var expected = loadout.Abilities[index];
                if (pawn.AddAbility(expected, (ushort)SignatureSlots[index]) is null ||
                    pawn.AbilityComponent.GetAbilityBySlot(SignatureSlots[index]) is not { IsValid: true } added ||
                    added.AbilityName != expected)
                {
                    Fail($"Could not apply {expected} to {loadout.Hero} slot {index + 1}.");
                    return;
                }
                if (saved is not null) saved[index].Restore(added);
                else if (added.UpgradeBits != stockUpgrades[i]) added.UpgradeBits = stockUpgrades[i];
            }
            Log($"ability-loadout-applied slot={owner.Slot} hero={loadout.Hero} restored={saved is not null} abilities={string.Join(',', loadout.Abilities)}");
            announce = true;
        }
        if (announce && !owner.IsBot)
        {
            if (IsTrainingProbe &&
                owner.PlayerSteamId != 0 && _probeTrainingGranted.Add(owner.PlayerSteamId))
            {
                if (pawn.GetCurrency(ECurrencyType.EAbilityUnlocks) == 0)
                    pawn.SetCurrency(ECurrencyType.EAbilityUnlocks, 1);
                if (pawn.GetCurrency(ECurrencyType.EAbilityPoints) == 0)
                    pawn.SetCurrency(ECurrencyType.EAbilityPoints, 1);
                Log($"ability-probe-training-granted slot={owner.Slot}");
            }
        }
        ObserveAbilityProgress(pawn);
    }

    private void ObserveAbilityPlayers()
    {
        if (_abilityLoadouts.Count == 0) return;
        foreach (var owner in Players.GetAll())
        {
            var pawn = owner.GetHeroPawn();
            if (pawn is { IsValid: true }) ApplyAbilityLoadout(pawn, announce: false);
            if (!owner.IsBot) UpdateAbilityTrainingPanel(owner, pawn);
        }
    }

    private void ObserveAbilityProgress(CCitadelPlayerPawn pawn)
    {
        if (pawn.Controller is not { IsValid: true } owner || ProgressKey(owner, pawn.HeroID) is not { } key ||
            !_abilityLoadouts.TryGetValue(pawn.HeroID, out var loadout)) return;

        var state = new AbilityProgress[SignatureSlots.Length];
        for (var i = 0; i < SignatureSlots.Length; i++)
        {
            if (pawn.AbilityComponent.GetAbilityBySlot(SignatureSlots[i]) is not { IsValid: true } ability ||
                ability.AbilityName != loadout.Abilities[i]) return;
            state[i] = AbilityProgress.Read(ability);
        }

        if (_abilityProgress.TryGetValue(key, out var previous) && previous.SequenceEqual(state)) return;
        _abilityProgress[key] = state;
        if (_session?.Profile == "ability-probe")
            Log($"ability-progress slot={owner.Slot} upgrades={string.Join(',', state.Select(progress => progress.Upgrades))}" +
                $" unlocks={pawn.GetCurrency(ECurrencyType.EAbilityUnlocks)} points={pawn.GetCurrency(ECurrencyType.EAbilityPoints)}");
    }

    private (bool Bot, ulong Owner, Heroes Hero)? ProgressKey(CCitadelPlayerController owner, Heroes hero)
    {
        if (owner.IsBot) return IsAbilityBotProbe ? (true, owner.EntityHandle, hero) : null;
        return owner.PlayerSteamId != 0 ? (false, owner.PlayerSteamId, hero) : null;
    }

    private void StartAbilitySlotProbe()
    {
        var (hero, loadout) = _abilityLoadouts.Single();
        if (Bots.Add(hero, team: 2, Vector3.Zero) is null)
        {
            Fail($"Could not spawn a bot for {loadout.Hero}.");
            return;
        }
        Timer.Sequence(step =>
        {
            if (FindReadyBot(hero) is { } pawn)
            {
                VerifySlotRecovery(pawn, loadout);
                return step.Done();
            }
            if (step.Run < 32) return step.Wait(TimeSpan.FromMilliseconds(250));
            Fail($"The probe bot did not initialize for {loadout.Hero}.");
            return step.Done();
        }).CancelOnMapChange();
    }

    private void VerifySlotRecovery(CCitadelPlayerPawn pawn, HeroLoadout loadout)
    {
        ApplyAbilityLoadout(pawn, announce: false);
        var index = Enumerable.Range(0, SignatureSlots.Length)
            .Single(i => loadout.Native[i] != loadout.Abilities[i]);
        var slot = SignatureSlots[index];
        var name = loadout.Abilities[index];
        if (pawn.AbilityComponent.GetAbilityBySlot(slot) is not { IsValid: true } ability || ability.AbilityName != name)
        {
            Fail($"The bot probe did not apply {name}.");
            return;
        }

        // Set a known state to exercise recovery independently of the cast's targeting and effects.
        ability.UpgradeBits |= 1;
        ability.CooldownStart = GlobalVars.CurTime;
        ability.CooldownEnd = GlobalVars.CurTime + 10;
        if (ability.MaxCharges > 0 && ability.AsSchema<Schema.CCitadelBaseAbility>() is { } schema)
        {
            schema.m_iRemainingCharges = ability.MaxCharges - 1;
            schema.m_flChargeRechargeStart = GameTime.Now;
            schema.m_flChargeRechargeEnd = GameTime.FromNow(10);
        }
        var expected = AbilityProgress.Read(ability);
        var oldHandle = ability.EntityHandle;
        ObserveAbilityProgress(pawn);
        pawn.ResetHero();
        if (pawn.AbilityComponent.GetAbilityBySlot(slot) is not { IsValid: true } restored ||
            restored.AbilityName != name || restored.EntityHandle == oldHandle || AbilityProgress.Read(restored) != expected)
        {
            Fail($"Rebuilding {loadout.Hero} did not preserve the synthetic state for {name}.");
            return;
        }
        Log($"ability-slot-recovery hero={loadout.Hero} ability={name} slot={index + 1} charges={expected.Charges?.ToString() ?? "none"}");
        Log("diagnostic-complete profile=ability-probe");
    }
}
