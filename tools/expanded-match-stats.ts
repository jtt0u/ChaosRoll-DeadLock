import randomStats from '../config/random-stats.json' with { type: 'json' }
import { generate } from '../src/core/generation.ts'
import { compareId, type CompensationRule, type Field } from '../src/core/schema.ts'
import { definitions } from './ability-catalog.ts'
import { RollRejectedError } from './stage1-roll.ts'

type NumberChange = { name: string; base: number; value: number }
type UpgradeChange = NumberChange & { tier: number; index: number }
type AbilityDefinition = { ability: string; fields: readonly NumberChange[] }

// Guests predict these locally from the stock hero even when the host uses synced VData.
const predictedMovement = new Set(['EMaxMoveSpeed', 'ESprintSpeed', 'ECrouchSpeed', 'EMoveAcceleration',
  'EGroundDashDistanceInMeters', 'EAirDashDistanceInMeters', 'EGroundDashDuration', 'EAirDashDuration',
  'EStamina', 'EStaminaRegenPerSecond'])

const startingStats = {
  EMaxHealth: [0.35, 4], EBaseHealthRegen: [0.25, 5], EMaxMoveSpeed: [0.6, 1.65],
  ELightMeleeDamage: [0.25, 5], EHeavyMeleeDamage: [0.25, 5], EStamina: [0.5, 2],
} as const
const levelStats = ['MODIFIER_VALUE_BASE_BULLET_DAMAGE_FROM_LEVEL', 'MODIFIER_VALUE_BASE_HEALTH_FROM_LEVEL',
  'MODIFIER_VALUE_BASE_MELEE_DAMAGE_FROM_LEVEL', 'MODIFIER_VALUE_TECH_POWER'] as const
const summonFields: Record<string, readonly [string, number]> = {
  ability_necro_zombiewall: ['SummonCount', 5],
  ability_necro_gravestone: ['SummonBurstCount', 6],
}
const boonFields: Record<string, string> = {
  citadel_ability_shieldedsentry: 'TurretBaseHealth',
  ability_necro_hauntingskull: 'SummonHealth',
  ability_necro_gravestone: 'SummonHealth',
}
const scalar = '(-?(?:\\d+(?:\\.\\d+)?|\\.\\d+))'

function valueIn(source: string, key: string, depth: number): number {
  const raw = new RegExp(`^\\t{${depth}}${key} = (?:"${scalar}"|${scalar})$`, 'm').exec(source)
  return Number(raw?.[1] ?? raw?.[2])
}

function mapBody(body: string, name: string): string {
  return new RegExp(`^\\t{2}${name} = *\\n\\t{2}\\{\\n([\\s\\S]*?)^\\t{2}\\}`, 'm').exec(body)?.[1] ?? ''
}

function propertyIn(body: string, name: string): string {
  return new RegExp(`^\\t{3}${name} = *\\n\\t{3}\\{\\n([\\s\\S]*?)^\\t{3}\\}`, 'm').exec(mapBody(body, 'm_mapAbilityProperties'))?.[1] ?? ''
}

function additiveBonuses(body: string, wide = false): { name: string; base: number; tier: number; index: number }[] {
  const list = /^\t{2}m_vecAbilityUpgrades = *\n\t{2}\[\n([\s\S]*?)^\t{2}\]/m.exec(body)?.[1] ?? ''
  return [...list.matchAll(/^\t{3}\{\n([\s\S]*?)^\t{3}\}/gm)].flatMap(([, tier], tierIndex) => {
    const records = /^\t{4}m_vecPropertyUpgrades = *\n\t{4}\[\n([\s\S]*?)^\t{4}\]/m.exec(tier)?.[1] ?? ''
    return [...records.matchAll(/^\t{5}\{\n([\s\S]*?)^\t{5}\}/gm)].flatMap(([, record], index) => {
      const name = /^\t{6}m_strPropertyName = "(\w+)"$/m.exec(record)?.[1]
      const type = /^\t{6}m_eUpgradeType = "(\w+)"$/m.exec(record)?.[1]
      const metres = wide ? new RegExp(`^\\t{6}m_strBonus = "${scalar}m"$`, 'm').exec(record) : null
      const base = metres ? Number(metres[1]) : valueIn(record, 'm_strBonus', 6)
      return name && Number.isFinite(base) && base !== 0 && (type === undefined || type === 'EAddToBase')
        ? [{ name, base, tier: tierIndex, index }] : []
    })
  })
}

export function prepareExpandedStats(seed: string, heroSource: string, abilitySource: string,
  heroes: readonly { hero: string }[], baseAbilities: readonly AbilityDefinition[]) {
  return createExpandedStatsRoller(heroSource, abilitySource)(seed, heroes, baseAbilities)
}

export function createExpandedStatsRoller(heroSource: string, abilitySource: string, duel = false, wide = false) {
  const heroData = definitions(heroSource)
  const abilityData = definitions(abilitySource)
  return (seed: string, heroes: readonly { hero: string }[], baseAbilities: readonly AbilityDefinition[]) =>
    rollExpandedStats(seed, heroData, abilityData, heroes, baseAbilities, duel, wide)
}

function rollExpandedStats(seed: string, heroData: ReadonlyMap<string, string>, abilityData: ReadonlyMap<string, string>,
  heroes: readonly { hero: string }[], baseAbilities: readonly AbilityDefinition[], duel: boolean, wide: boolean) {
  const fields: Field[] = []
  const compensation: CompensationRule[] = []
  const independentScopes: string[] = []
  const heroStarting = wide ? [...randomStats.starting, ...randomStats.startingPercent].map(name => [name, [0.01, 50]] as const)
    : Object.entries(startingStats)
  const heroLevel = wide ? randomStats.level : levelStats
  const [scaleMin, scaleMax] = wide ? [0.01, 50] : [0.25, 4]
  const add = (id: string, base: number, bounds: readonly [number, number], scope = id, kind: Field['kind'] = 'float') => {
    if (!Number.isFinite(base) || base === 0 || Math.abs(base) < bounds[0] || Math.abs(base) > bounds[1]) return false
    fields.push({ id, scope, base, bounds, kind, status: 'EXPERIMENTAL', direction: 'higher',
      ...(base < 0 ? { sign: 'negative' } : {}) })
    return true
  }

  for (const { hero } of heroes) {
    const source = heroData.get(hero)!
    const starting = mapBody(source, 'm_mapStartingStats')
    const level = mapBody(source, 'm_mapStandardLevelUpUpgrades')
    const hp = wide ? valueIn(starting, 'EMaxHealth', 3) : NaN
    const regen = wide ? valueIn(starting, 'EBaseHealthRegen', 3) : NaN
    const survival = !duel && hp > 0 && regen > 0 ? `hero/${hero}/starting/survival` : undefined
    if (survival) {
      independentScopes.push(survival)
      const pool = hp + regen * 60
      const health = `hero/${hero}/starting/EMaxHealth`
      const recovery = `hero/${hero}/starting/EBaseHealthRegen`
      compensation.push(
        { weak: health, candidates: [recovery], basis: 'weighted-sum', metric: 'HP plus 60 seconds of regeneration',
          weights: { weak: hp / pool, candidate: 60 * regen / pool } },
        { weak: recovery, candidates: [health], basis: 'weighted-sum', metric: 'HP plus 60 seconds of regeneration',
          weights: { weak: 60 * regen / pool, candidate: hp / pool } })
    }
    for (const [name, [min, max]] of heroStarting) {
      if (duel && predictedMovement.has(name)) continue
      const base = valueIn(starting, name, 3)
      const percent = wide && randomStats.startingPercent.includes(name)
      if (!(base > 0 || percent && base < 0)) continue
      const id = `hero/${hero}/starting/${name}`
      const scope = name.endsWith('MeleeDamage') ? `hero/${hero}/starting/melee` :
        survival && (name === 'EMaxHealth' || name === 'EBaseHealthRegen') ? survival : id
      const integer = name === 'EStamina' || name === 'EMaxHealth'
      const magnitude = Math.abs(base)
      add(id, base, [Math.max(integer ? 1 : 0.001, magnitude * min), Math.min(magnitude * max, percent ? 85 : Infinity)],
        scope, integer ? 'integer' : 'float')
    }
    for (const name of heroLevel) {
      const base = valueIn(level, name, 3)
      if (base > 0) add(`hero/${hero}/level/${name}`, base, [base * scaleMin, base * scaleMax], duel ? 'duel/level/' + name : undefined)
    }
  }

  for (const { ability, fields: rolled } of baseAbilities) {
    const body = abilityData.get(ability)!
    const bonuses = additiveBonuses(body, wide)
    for (const field of rolled) {
      if (wide || field.name === 'Damage' || field.name === 'HealAmount') {
        const prop = propertyIn(body, field.name)
        const directSpirit = /_class = "scale_function_tech_damage"/.test(prop) ||
          (/_class = "scale_function_single_stat"/.test(prop) && /m_eSpecificStatScaleType = "ETechPower"/.test(prop))
        const base = valueIn(prop, 'm_flStatScale', 5)
        if (directSpirit && base > 0) add(`ability/${ability}/spirit/${field.name}`, base, [base * scaleMin, base * scaleMax])
      }

      // These bonuses have additive, scalar semantics. A cooldown group's negative bonuses may
      // spend only the available seconds above the floor, divided in proportion to stock bonuses.
      const propertyBonuses = bonuses.filter(bonus => bonus.name === field.name)
      const percent = /^(?:SlowPercent|FireRateSlow|BulletResist|TechResist|WeaponPowerDebuff)$/.test(field.name)
      const orderedBound = wide && /^(?:Min|Max)|(?:Min|Max)$/.test(field.name)
      if ((!wide && !['Damage', 'HealAmount', 'AbilityCooldown'].includes(field.name)) || percent ||
          orderedBound || !propertyBonuses.length) continue
      const cooldown = field.name.startsWith('AbilityCooldown') || field.name === 'AbilityCastDelay'
      const negativeCooldown = cooldown && propertyBonuses.every(bonus => bonus.base < 0)
      const positiveEffect = !cooldown && propertyBonuses.every(bonus => bonus.base > 0)
      if (!negativeCooldown && !positiveEffect) continue
      const maxBonus = wide ? 50 : 3
      const floor = wide && field.name === 'AbilityCastDelay' ? field.base * 0.01 : 0.125
      const max = negativeCooldown
        ? Math.min(maxBonus, (field.value - floor) / propertyBonuses.reduce((sum, bonus) => sum - bonus.base, 0))
        : maxBonus
      // The base roll must support every stock tier before any AP bonus can be rolled.
      if (max < 1 && wide) continue
      if (max < 1)
        throw new RollRejectedError(`Base roll cannot support stock additive upgrades for ${ability}/${field.name}.`)
      for (const { tier, index, name, base } of propertyBonuses) {
        add(`ability/${ability}/upgrades/${name}/${tier}/${index}`, base, [Math.abs(base) * scaleMin, Math.abs(base) * max])
      }
    }

    if (Object.hasOwn(summonFields, ability)) {
      const [name, cap] = summonFields[ability]
      const base = valueIn(propertyIn(body, name), 'm_strValue', 4)
      if (Number.isSafeInteger(base) && base > 0) {
        add(`ability/${ability}/summons/${name}`, base, [1, cap], undefined, 'integer')
        if (ability === 'ability_necro_zombiewall') {
          for (const bonus of bonuses.filter(bonus => bonus.name === name && bonus.base === 1)) {
            add(`ability/${ability}/upgrades/${name}/${bonus.tier}/${bonus.index}`, bonus.base, [1, 3], undefined, 'integer')
          }
        }
      }
    }
    if (Object.hasOwn(boonFields, ability)) {
      const name = boonFields[ability]
      const property = propertyIn(body, name)
      const base = valueIn(property, 'm_flStatScale', 5)
      if (base > 0 && /_class = "scale_function_single_stat"/.test(property) &&
          /m_eSpecificStatScaleType = "ELevelUpBoons"/.test(property)) {
        add(`ability/${ability}/boons/${name}`, base, [base * scaleMin, base * scaleMax])
      }
    }
  }

  const result = generate(seed, fields, { weakThreshold: 0.2, maxAttempts: 96, compensation, sharedScopeFactor: true,
    ...(wide ? { independentScopes } : {}),
    ...(duel ? { sharedFactorRange: [0.8, 1.25] as const } : {}) }, true)
  if (result.status !== 'accepted') throw new RollRejectedError(`Expanded stats rejected: ${result.rejected.at(-1)}`)

  const heroStats = new Map(heroes.map(({ hero }) => [hero, { hero, starting: [] as NumberChange[], level: [] as NumberChange[] }]))
  const abilityStats = new Map<string, { ability: string; spirit: NumberChange[]; boons: NumberChange[];
    upgrades: UpgradeChange[]; summons: NumberChange[] }>()
  for (const { id, base, value } of result.values) {
    const [entity, key, group, name, tier, index] = id.split('/')
    const change = { name, base, value }
    if (entity === 'hero') {
      const entry = heroStats.get(key)!
      const values = group === 'starting' ? entry.starting : entry.level
      values.push(change)
      continue
    }
    const entry = abilityStats.get(key) ?? { ability: key, spirit: [], boons: [], upgrades: [], summons: [] }
    if (group === 'upgrades') entry.upgrades.push({ ...change, tier: Number(tier), index: Number(index) })
    else if (group === 'spirit') entry.spirit.push(change)
    else if (group === 'boons') entry.boons.push(change)
    else entry.summons.push(change)
    abilityStats.set(key, entry)
  }
  if ([...heroStats.values()].some(entry => entry.starting.length === 0 || entry.level.length === 0)) {
    throw new Error('Expanded stats require starting and level stats for every active hero.')
  }
  return { heroStats: [...heroStats.values()], abilityStats: [...abilityStats.values()].sort((a, b) => compareId(a.ability, b.ability)), result }
}
