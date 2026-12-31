using System.Numerics;
using DeadworksManaged.Api;
using DeadworksManaged.Game;

namespace ChaosRoll;

public sealed partial class ChaosRollPlugin
{
    private const string PriestWeapon = "citadel_weapon_priest_set";
    private sealed class WeaponShot(CCitadelPlayerPawn shooter, CCitadelPlayerPawn target)
    {
        public CCitadelPlayerPawn Shooter { get; } = shooter;
        public CCitadelPlayerPawn Target { get; } = target;
        public bool Firing { get; set; }
        public float? Damage { get; set; }
        public float Distance { get; set; }
    }

    private readonly record struct WeaponRanges(float Start, float End, float Maximum)
    {
        public static WeaponRanges Read(Schema.CCitadelWeaponInfo info) =>
            new(info.m_flDamageFalloffStartRange, info.m_flDamageFalloffEndRange, info.m_flRange);

        public void Apply(Schema.CCitadelWeaponInfo info)
        {
            info.m_flDamageFalloffStartRange = Start;
            info.m_flDamageFalloffEndRange = End;
            info.m_flRange = Maximum;
        }
    }

    private WeaponShot? _weaponShot;

    private void StartWeaponProbe(CCitadelPlayerPawn priest, CCitadelPlayerPawn warden, WeaponRangeRoll roll)
    {
        var weapon = priest.AbilityComponent.GetAbilityBySlot(EAbilitySlot.WeaponPrimary);
        var info = weapon?.SubclassVData?.AsSchema<Schema.CitadelAbilityVData>()?.m_mapWeaponInfos["primary"];
        if (weapon?.AbilityName != PriestWeapon || info is null)
        {
            Fail("Priest's stock primary weapon information was unavailable.");
            return;
        }
        var stock = WeaponRanges.Read(info);
        if (MathF.Abs(stock.Start - 708.661f) > 0.01f || MathF.Abs(stock.End - 1850.394f) > 0.01f || stock.Maximum != 7000)
        {
            Fail($"Priest's stock primary weapon ranges differ from the imported values: {stock}.");
            return;
        }
        var expected = new WeaponRanges(roll.FalloffStart, roll.FalloffEnd, roll.MaxRange);
        ObserveShot(priest, warden, baseline =>
        {
            if (baseline.Damage is null) { Fail("Stock Priest bullet did not reach the control target."); return; }
            expected.Apply(info);
            if (WeaponRanges.Read(info) != expected)
            {
                stock.Apply(info);
                Fail("Weapon scope write did not match the roll.");
                return;
            }
            Log(FormattableString.Invariant($"weapon-range-applied hash={roll.PayloadHash} start={expected.Start:F3} end={expected.End:F3} max={expected.Maximum:F3}"));
            ObserveShot(priest, warden, modified =>
            {
                stock.Apply(info);
                var restored = WeaponRanges.Read(info) == stock;
                Log(FormattableString.Invariant($"weapon-range-readback stock-damage={baseline.Damage:F3} stock-distance={baseline.Distance:F1} rolled-damage={modified.Damage:F3} rolled-distance={modified.Distance:F1} restored={restored}"));
                if (!restored || modified.Damage is null || MathF.Abs(modified.Distance - baseline.Distance) > 32)
                {
                    Fail("Weapon diagnostic could not compare two hits at the same distance.");
                    return;
                }
                if (baseline.Distance < stock.Start && modified.Distance > expected.Start &&
                    modified.Damage.Value >= baseline.Damage.Value - 0.01f)
                {
                    Fail("Weapon damage did not decrease inside the rolled falloff range.");
                    return;
                }
                Log("diagnostic-complete profile=weapon-stats");
            });
        });
    }

    private void ObserveShot(CCitadelPlayerPawn shooter, CCitadelPlayerPawn target, Action<WeaponShot> finish)
    {
        shooter.Teleport(new Vector3(-230, 0, 1004), velocity: Vector3.Zero);
        target.Teleport(new Vector3(230, 0, 1004), velocity: Vector3.Zero);
        target.Heal(target.GetMaxHealth());
        var shot = new WeaponShot(shooter, target);
        _weaponShot = shot;
        Timer.Once(TimeSpan.FromMilliseconds(400), () => shot.Firing = true).CancelOnMapChange();
        Timer.Sequence(step =>
        {
            if (shot.Damage is null && step.Run < 50) return step.Wait(4.Ticks());
            _weaponShot = null;
            finish(shot);
            return step.Done();
        }).CancelOnMapChange();
    }

    private void AimWeaponProbe(ProcessUsercmdsEvent input)
    {
        if (_weaponShot is not { } shot || !shot.Shooter.IsValid || !shot.Target.IsValid ||
            input.PlayerSlot != shot.Shooter.Controller?.Slot) return;
        var caster = shot.Shooter;
        foreach (var command in input.Usercmds)
        {
            Bots.SetMoveInput(command, caster, caster.Position, lookAt: shot.Target.Position + Vector3.UnitZ * 42);
            if (!shot.Firing) continue;
            var buttons = command.Base.ButtonsPb;
            buttons.Buttonstate1 |= (ulong)InputButton.Attack;
            buttons.Buttonstate2 |= (ulong)InputButton.Attack;
        }
    }

    private void CaptureWeaponProbeHit(TakeDamageEvent damage)
    {
        if (_weaponShot is not { Firing: true, Damage: null } shot ||
            damage.Entity.EntityHandle != shot.Target.EntityHandle ||
            damage.Info.Attacker?.EntityHandle != shot.Shooter.EntityHandle ||
            damage.Info.CitadelDamageType != ECitadelDamageType.Bullet || damage.Info.Damage <= 0) return;
        shot.Damage = damage.Info.Damage;
        shot.Distance = Vector3.Distance(shot.Shooter.Position, shot.Target.Position);
        shot.Firing = false;
    }
}
