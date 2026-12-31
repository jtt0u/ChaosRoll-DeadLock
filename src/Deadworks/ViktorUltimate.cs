using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string ViktorUltimate = "ability_frank_revive";
    private static readonly HashSet<string> ViktorBlastProperties = ["Damage"];
    private readonly Dictionary<uint, HashSet<uint>> _viktorReviveHits = [];

    private void ObserveViktorRevives()
    {
        if (!_appliedAbilityDefinitions.ContainsKey(ViktorUltimate)) return;
        foreach (var pawn in Players.GetAllPawns())
        {
            if (pawn is { IsValid: true, HeroID: Heroes.Frank } &&
                pawn.AbilityComponent.GetAbilityBySlot(SignatureSlots[3]) is { IsValid: true, AbilityName: ViktorUltimate } ability &&
                IsViktorReviving(ability))
                ObserveViktorBlast(pawn.EntityHandle, ability.EntityHandle);
        }
    }

    private void ObserveViktorBlast(uint casterHandle, uint abilityHandle)
    {
        if (_viktorReviveHits.ContainsKey(abilityHandle)) return;
        var hits = new HashSet<uint>();
        _viktorReviveHits.Add(abilityHandle, hits);

        Timer.Sequence(step =>
        {
            var caster = CBaseEntity.FromHandle<CCitadelPlayerPawn>(casterHandle);
            var ability = GetViktorUltimate(caster, abilityHandle);
            if (ability is not null && IsViktorReviving(ability))
                return step.Wait(1.Ticks());
            if (caster is { IsValid: true, IsAlive: true })
            {
                // Native hits from the blast are recorded before filling the missing hero targets.
                Timer.Once(1.Ticks(), () => FinishViktorBlast(casterHandle, abilityHandle, hits)).CancelOnMapChange();
            }
            else _viktorReviveHits.Remove(abilityHandle);
            return step.Done();
        }).CancelOnMapChange();
    }

    private static bool IsViktorReviving(CCitadelBaseAbility ability) =>
        ability.AsSchema<Schema.CCitadel_Ability_Frank_Revive>()?.m_bReviveIsActive == true;

    private static CCitadelBaseAbility? GetViktorUltimate(CCitadelPlayerPawn? caster, uint abilityHandle) =>
        caster is { IsValid: true, HeroID: Heroes.Frank } &&
        caster.AbilityComponent.GetAbilityBySlot(SignatureSlots[3]) is { IsValid: true } ability &&
        ability.EntityHandle == abilityHandle ? ability : null;

    private void CaptureViktorBlastHit(TakeDamageEvent damage)
    {
        if (_viktorReviveHits.Count > 0 && damage.Info.Ability is { } ability &&
            _viktorReviveHits.TryGetValue(ability.EntityHandle, out var hits))
            hits.Add(damage.Entity.EntityHandle);
    }

    private void FinishViktorBlast(uint casterHandle, uint abilityHandle, HashSet<uint> hits)
    {
        _viktorReviveHits.Remove(abilityHandle);
        if (CBaseEntity.FromHandle<CCitadelPlayerPawn>(casterHandle) is not { IsValid: true, IsAlive: true, TeamNum: 2 or 3 } caster ||
            GetViktorUltimate(caster, abilityHandle) is not { IsOnCooldown: true } ability)
            return;
        if (_nativeAbilityReadout.Value?.Read(ability, ViktorBlastProperties) is not { } values ||
            !values.TryGetValue("Damage", out var damage) || damage <= 0)
            return;

        foreach (var target in Players.GetAllPawns())
        {
            if (target is not { IsValid: true, IsAlive: true, TeamNum: 2 or 3 } ||
                target.TeamNum == caster.TeamNum || hits.Contains(target.EntityHandle))
                continue;
            using var info = new CTakeDamageInfo(damage, attacker: caster, inflictor: caster, ability: ability);
            info.CitadelDamageType = ECitadelDamageType.Ability;
            target.ApplyDamage(info);
        }
    }
}
