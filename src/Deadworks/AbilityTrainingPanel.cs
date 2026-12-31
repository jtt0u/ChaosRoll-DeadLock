using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using DeadworksManaged.Api;
using DeadworksManaged.Api.UI;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string TrainingPanelId = "chaos_roll_training";
    private const string TrainingLayout = "s2r://panorama/layout/chaos_roll_training.vxml_c";
    private const string TrainingServerHash = "283A9509A1457F7A4CE31BC5F60A4CB10A6598505B59476773AE04159F004A16";
    private const int TrainOrUpgradeRva = 0x878a30;
    private readonly Dictionary<int, string> _trainingPanelState = [];
    private readonly Lazy<TrainOrUpgrade?> _trainOrUpgrade = new(ResolveTraining);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate void TrainOrUpgrade(nint pawn, nint ability);

    private bool IsTrainingProbe => _session?.Profile == "ability-probe" &&
        Environment.GetEnvironmentVariable("CHAOS_ROLL_PROBE_TRAINING") == "1";

    private bool IsTrainingAudit => IsTrainingProbe &&
        Environment.GetEnvironmentVariable("CHAOS_ROLL_PROBE_HUD_AUDIT") == "1";

    private void ForgetTrainingPanel(int slot) => _trainingPanelState.Remove(slot);

    private static TrainOrUpgrade? ResolveTraining()
    {
        // The build 6913 implementation takes the live ability directly. The stock command
        // first resolves the hero's original ability and cannot find a replaced entity.
        using var process = Process.GetCurrentProcess();
        var module = process.Modules.Cast<ProcessModule>().FirstOrDefault(candidate =>
            string.Equals(candidate.ModuleName, "server.dll", StringComparison.OrdinalIgnoreCase));
        if (module is not null && module.ModuleMemorySize > TrainOrUpgradeRva)
        {
            using var file = File.OpenRead(module.FileName);
            if (Convert.ToHexString(SHA256.HashData(file)) == TrainingServerHash)
                return Marshal.GetDelegateForFunctionPointer<TrainOrUpgrade>(module.BaseAddress + TrainOrUpgradeRva);
        }
        Log("ability-training-unavailable: unrecognized server module");
        return null;
    }

    private static CCitadelBaseAbility? GetTrainingAbility(CCitadelPlayerPawn pawn, HeroLoadout loadout, int index)
    {
        if (loadout.Native[index] == loadout.Abilities[index] ||
            pawn.AbilityComponent.GetAbilityBySlot(SignatureSlots[index]) is not { IsValid: true } ability ||
            ability.AbilityName != loadout.Abilities[index]) return null;
        return ability;
    }

    private void TrainReplacedAbility(UIEvent request)
    {
        var owner = request.Caller;
        if (!owner.IsValid || owner.IsBot || !_trainingPanelState.ContainsKey(owner.Slot) ||
            !int.TryParse(request.ArgAt(0), NumberStyles.None, CultureInfo.InvariantCulture, out var slot) ||
            slot < 1 || slot > SignatureSlots.Length ||
            !int.TryParse(request.ArgAt(2), NumberStyles.None, CultureInfo.InvariantCulture, out var expectedBits) ||
            owner.GetHeroPawn() is not { IsValid: true } pawn ||
            !_abilityLoadouts.TryGetValue(pawn.HeroID, out var loadout) ||
            GetTrainingAbility(pawn, loadout, slot - 1) is not { } ability ||
            ability.AbilityName != request.ArgAt(1) || ability.UpgradeBits != expectedBits ||
            _trainOrUpgrade.Value is not { } train) return;

        var currency = ability.IsUnlocked ? ECurrencyType.EAbilityPoints : ECurrencyType.EAbilityUnlocks;
        var before = pawn.GetCurrency(currency);
        train(pawn.Handle, ability.Handle);
        if (_session?.Profile == "ability-probe" && ability.IsValid && ability.UpgradeBits != expectedBits)
        {
            var cost = before - pawn.GetCurrency(currency);
            Log($"ability-training-purchased slot={slot} ability={ability.AbilityName}" +
                $" bits={expectedBits}->{ability.UpgradeBits} currency={currency} spent={cost}");
            if (IsTrainingAudit && expectedBits == 1 && ability.UpgradeBits == 3 && cost == 1)
                Log($"ability-training-audit-passed slot={slot} ability={ability.AbilityName} bits=3");
        }
    }

    private void UpdateAbilityTrainingPanel(CCitadelPlayerController owner, CCitadelPlayerPawn? pawn)
    {
        var slot = owner.Slot;
        if (!UI.HasClientBootstrap(slot))
        {
            ForgetTrainingPanel(slot);
            return;
        }

        var panel = UI.Panel(TrainingPanelId);
        if (pawn is not { IsValid: true } ||
            !_abilityLoadouts.TryGetValue(pawn.HeroID, out var loadout) ||
            pawn.AsSchema<Schema.CCitadelPlayerPawn>() is not { } schema || _trainOrUpgrade.Value is null)
        {
            if (_trainingPanelState.Remove(slot)) panel.DestroyLayout(owner.Recipients);
            return;
        }

        var unlocks = pawn.GetCurrency(ECurrencyType.EAbilityUnlocks);
        var points = pawn.GetCurrency(ECurrencyType.EAbilityPoints);
        var actions = new string[SignatureSlots.Length];
        for (var index = 0; index < SignatureSlots.Length; index++)
        {
            if (GetTrainingAbility(pawn, loadout, index) is not { } ability ||
                ability.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>() is not { } definition) continue;

            var upgrades = Math.Min(3, definition.m_vecAbilityUpgrades.Count);
            var full = (1 << (upgrades + 1)) - 1;
            if (ability.IsUnlocked && (ability.UpgradeBits & full) == full) continue;

            var enabled = ability.CanBeUpgraded && !schema.m_arrPreventAbilityLearning[index] &&
                (ability.IsUnlocked ? points > 0 : unlocks >= definition.m_nAbillityUnlocksCost);
            actions[index] = $"{ability.AbilityName}|{ability.UpgradeBits}|{(enabled ? 1 : 0)}";
        }

        var state = string.Join(';', actions);
        if (_trainingPanelState.TryGetValue(slot, out var previous))
        {
            if (previous == state) return;
        }
        else
        {
            panel.LoadXml(owner.Recipients, TrainingLayout);
            if (IsTrainingAudit) panel.Set(owner.Recipients, "audit", 1);
            if (_session?.Profile == "ability-probe") Log($"ability-training-panel slot={slot}");
        }
        _trainingPanelState[slot] = state;
        panel.Set(owner.Recipients, "actions", state);
    }
}
