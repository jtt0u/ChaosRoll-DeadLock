import { MIN_FACTOR, MAX_FACTOR, logUniform, seedKey, unit } from '../src/core/random.ts'
import { compareId } from '../src/core/schema.ts'
import { definitions, readAbilityRoster, type RosterVersion } from './ability-catalog.ts'
import { readPinnedVData, sha256, type GameTarget } from './check-game.ts'
import { readTierPrices } from './item-stats.ts'
import { RollRejectedError } from './stage1-roll.ts'

const bonuses = new Set(['BonusHealth', 'TechPower', 'WeaponPower', 'BaseAttackDamagePercent', 'BonusFireRate',
  'BonusHealthRegen', 'OutOfCombatHealthRegen', 'BonusClipSize', 'BonusClipSizePercent', 'BonusMeleeDamagePercent',
  'BonusBulletSpeedPercent', 'BonusAbilityDurationPercent', 'CombatBarrier', 'Damage', 'HealAmount',
  'BonusSpirit', 'SpiritPower', 'BuffDuration', 'DebuffDuration', 'TetherDuration', 'StunDuration', 'DazeDuration',
  'SlowDuration', 'SilenceDuration', 'WeaponPowerPerStack', 'LongRangeBonusWeaponPower', 'CloseRangeBonusWeaponPower',
  'SpiritDamage', 'ProcBonusMagicDamage', 'DamagePerChain', 'HealOnKill', 'HealOnActivate', 'HealPerStack',
  'MinHeal', 'TotalHealthRegen', 'HealPercentAmount', 'BlastDamage', 'MinimumDamage', 'ImbuedTechPower', 'FireRateBonus',
  'TechRangeMultiplier', 'TechRadiusMultiplier', 'HealthPctDamage', 'DotHealthPercent', 'DPS',
  'BuffFrequency', 'WeaponDamagePerStack', 'BonusSpiritForChargedAbilities', 'AirBonusDamageGiven',
  'CasterBuffDuration', 'SlowPercent', 'FireRateSlow', 'TechResist', 'BulletResist', 'CooldownReduction',
  'CooldownReductionOnChargedAbilities', 'StaminaCooldownReduction', 'Stamina', 'SkipFrames'])

const percentageCaps = new Set(['TechResist', 'BulletResist', 'SlowPercent', 'FireRateSlow', 'CooldownReduction',
  'CooldownReductionOnChargedAbilities', 'StaminaCooldownReduction', 'HealPercentAmount'])
const integerBonuses = new Set(['Stamina', 'SkipFrames'])

export type ArsenalVersion = 1 | 2 | 3 | 4 | 5 | 6
const rangeFields = ['m_flDamageFalloffStartRange', 'm_flDamageFalloffEndRange', 'm_flRange'] as const
export type WeaponRoll = {
  weapon: string; hero?: string; base: number; value: number
  bulletDamage?: { base: number; value: number }
  ranges?: { name: typeof rangeFields[number]; base: number; value: number }[]
}

export async function loadArsenalRoller(target: GameTarget, rosterVersion: RosterVersion = 2) {
  const [heroes, abilities, generic] = await Promise.all([
    readPinnedVData(target, 'heroes.vdata'), readPinnedVData(target, 'abilities.vdata'), readPinnedVData(target, 'generic_data.vdata'),
  ])
  const heroSource = heroes.bytes.toString('utf8')
  const abilitySource = abilities.bytes.toString('utf8')
  const heroDefinitions = definitions(heroSource)
  const abilityDefinitions = definitions(abilitySource)
  const tiers = readTierPrices(generic.bytes.toString('utf8'))
  const weaponBases = new Map<string, { base: number; minimum: number; bulletDamage: number; hero: string;
    ranges: Array<{ name: typeof rangeFields[number]; base: number }> }>()
  for (const { id } of readAbilityRoster(heroSource, abilitySource, rosterVersion).heroes) {
    const weapon = /^\t{3}ESlot_Weapon_Primary = "(\w+)"$/m.exec(heroDefinitions.get(id)!)?.[1]
    const body = weapon && abilityDefinitions.get(weapon)
    const primary = body && /^\t{3}primary = *\n\t{3}\{\n([\s\S]*?)^\t{3}\}/m.exec(body)?.[1]
    const stock = primary && /^\t{4}m_iClipSize = (\d+)$/m.exec(primary)?.[1]
    const base = Number(stock)
    if (!weapon || !body || !primary || !Number.isSafeInteger(base) || base < 1)
      throw new Error('Invalid primary magazine for ' + id)
    const minimum = Math.max(1, ...[...body.matchAll(/^\t{4}m_i(?:Charged)?AmmoConsumedPerShot = (\d+)$/gm)]
      .map(([, ammo]) => Number(ammo)).filter(ammo => ammo <= base))
    const bulletDamage = Number(/^\t{4}m_flBulletDamage = (\d+(?:\.\d+)?)$/m.exec(primary)?.[1])
    if (!Number.isFinite(bulletDamage) || bulletDamage <= 0) throw new Error('Invalid primary bullet damage for ' + id)
    const ranges = rangeFields.map(name => ({ name,
      base: Number(new RegExp(`^\\t{4}${name} = (\\d+(?:\\.\\d+)?)$`, 'm').exec(primary ?? '')?.[1]) }))
    weaponBases.set(weapon, { base, minimum, bulletDamage, hero: id,
      ranges: ranges.every(field => field.base > 0 && Number.isFinite(field.base)) ? ranges : [] })
  }

  const itemBases = [...abilityDefinitions].flatMap(([item, body]) => {
    if (!item.startsWith('upgrade_') || !/^\t{2}m_eAbilityType = "EAbilityType_Item"$/m.test(body) ||
        /^\t{2}(?:m_bDisabled = (?:true|1|"true")$|m_eChristmasBrokerTier = )/m.test(body)) return []
    const tier = Number(/^\t{2}m_iItemTier = "EModTier_(\d+)"$/m.exec(body)?.[1])
    if (!tiers[tier] || !/^\t{2}m_eItemSlotType = "EItemSlotType_(?:Armor|WeaponMod|Tech)"$/m.test(body)) return []
    const stockOverride = Number(/^\t{2}m_nShopPriceOverride = (\d+)$/m.exec(body)?.[1] ?? 0)
    const properties = /^\t{2}m_mapAbilityProperties = *\n\t{2}\{\n([\s\S]*?)^\t{2}\}/m.exec(body)?.[1] ?? ''
    const fields = [...properties.matchAll(/^\t{3}(\w+) = *\n\t{3}\{\n([\s\S]*?)^\t{3}\}/gm)].flatMap(([, name, property]) => {
      if (!bonuses.has(name) || (item === 'upgrade_health' && name === 'BonusHealth') ||
          /^\t{4}m_nRequiredUpgradeBits =/m.test(property)) return []
      const base = Number(/^\t{4}m_strValue = "?(\d+(?:\.\d+)?)"?$/m.exec(property)?.[1])
      const disabled = /^\t{4}m_strDisableValue = "?([^"\n]+)"?$/m.exec(property)?.[1]
      if (!Number.isFinite(base) || base <= 0 || (disabled !== undefined && Number(disabled) !== 0) ||
          (percentageCaps.has(name) && base > 85)) return []
      return [{ name, base }]
    })
    return [{ item, tier, stockOverride, priceBase: stockOverride || tiers[tier], fields }]
  }).sort((a, b) => compareId(a.item, b.item))
  if (!itemBases.some(entry => entry.item === 'upgrade_health')) throw new Error('Missing shop catalog.')

  return (seed: string, version: ArsenalVersion = 3) => {
    const key = seedKey(seed)
    const factor = (id: string, low: number, high: number) => low * (high / low) ** unit(key, 'arsenal/v1', id)
    const pricePercent = Math.round(factor('shop-price', 0.65, 1.55) * 100)
    const priceFactor = (pricePercent === 100 ? 101 : pricePercent) / 100
    const items = itemBases.map(({ fields, ...item }) => ({ ...item,
      price: version === 1 ? Math.round(item.priceBase * priceFactor) : item.priceBase,
      fields: fields.map(field => {
        const rolled = field.base * factor(`${item.item}/${field.name}`, version === 5 ? 0.2 : 0.6,
          version === 5 ? MAX_FACTOR : 1.65)
        const value = integerBonuses.has(field.name) ? Math.max(1, Math.round(rolled))
          : percentageCaps.has(field.name) ? Math.min(85, rolled) : rolled
        return { ...field, value: version !== 5 && integerBonuses.has(field.name) && value === field.base ? value + 1 : value }
      }),
    }))
    const weapons = [...weaponBases.entries()].sort(([a], [b]) => compareId(a, b)).map<WeaponRoll>(([weapon, { base, minimum, bulletDamage, hero, ranges }]) => {
      const wide = version === 5
      const lower = Math.max(minimum, Math.ceil(base * (wide ? MIN_FACTOR : 0.5)))
      const upper = Math.floor(base * (wide ? MAX_FACTOR : 2))
      if (version === 4 || version === 6) {
        const rangeFactor = version === 6 && ranges.length ? factor(`${weapon}/ranges`, 0.9, 1.1) : undefined
        return { weapon, hero, base,
          value: Math.max(minimum, Math.ceil(base * 0.8), Math.min(Math.floor(base * 1.2), Math.round(base * factor(weapon, 0.85, 1.15)))),
          bulletDamage: { base: bulletDamage, value: bulletDamage },
          ...(rangeFactor !== undefined ? { ranges: ranges.map(field => ({ ...field, value: field.base * rangeFactor })) } : {}) }
      }
      if (wide) {
        for (let attempt = 0; attempt < 96; attempt++) {
          const magazineFactor = logUniform(unit(key, 'arsenal/v5/magazine', weapon, attempt))
          const damageFactor = logUniform(unit(key, 'arsenal/v5/bullet', weapon, attempt))
          const value = Math.max(lower, Math.min(upper, Math.round(base * magazineFactor)))
          // Either stat can pay for a weak counterpart through damage per magazine.
          if (Math.min(value / base, damageFactor) < 0.2 && value / base * damageFactor < 1) continue
          const rangeFactor = ranges.length ? factor(`${weapon}/ranges`, 0.2, MAX_FACTOR) : undefined
          return { weapon, base, value, bulletDamage: { base: bulletDamage, value: bulletDamage * damageFactor },
            ...(rangeFactor !== undefined ? { ranges: ranges.map(field => ({ ...field, value: field.base * rangeFactor })) } : {}) }
        }
        throw new RollRejectedError(`No compensated weapon stats for ${weapon}.`)
      }
      const value = Math.max(lower, Math.min(upper, Math.round(base * factor(weapon, 0.5, 2))))
      return { weapon, base, value: value === base ? (base < upper ? base + 1 : base - 1) : value,
        ...(version === 3 ? { bulletDamage: { base: bulletDamage, value: bulletDamage * factor(`${weapon}/bullet-damage`, 0.5, 2) } } : {}) }
    })
    const payload = { version, items, weapons }
    return { ...payload, payloadHash: sha256(JSON.stringify({ gameBuild: target.gameBuild, seed, payload })) }
  }
}
