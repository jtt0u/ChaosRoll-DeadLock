import { teamBalanceVersion, type loadGlobalAbilityStatsRoller } from './global-ability-stats.ts'
import type { loadArsenalRoller } from './arsenal-stats.ts'
import { sha256 } from './check-game.ts'
import { seedKey, unit } from '../src/core/random.ts'

type Stats = ReturnType<Awaited<ReturnType<typeof loadGlobalAbilityStatsRoller>>>
type Arsenal = ReturnType<Awaited<ReturnType<typeof loadArsenalRoller>>>
type Change = { base: number; value: number }
const ratio = (field: Change) => field.value / field.base - 1
const startingWeights: Record<string, number> = {
  EMaxHealth: 100, EBaseHealthRegen: 8, EReloadSpeed: -12, EWeaponPowerScale: 12,
  ETechRange: 12, ETechDuration: 8, EHeroBulletLifestealEffectiveness: 4, EHeroSpiritLifestealEffectiveness: 4,
}
const percentStats = new Set(['ETechArmorDamageReduction', 'EMeleeResist', 'EDebuffResist', 'EBulletLifesteal'])

function startingCost(field: Change & { name: string }) {
  // Use percentage points for signed resistance. Going from -15% to -10% is a buff.
  if (percentStats.has(field.name)) return (field.value - field.base) / 2
  const weight = startingWeights[field.name]
  if (weight === undefined) throw new Error('Unpriced starting stat: ' + field.name)
  return weight * ratio(field)
}

function abilityCost(field: Change & { name: string }) {
  const delay = field.name.startsWith('AbilityCooldown') || field.name === 'AbilityCastDelay'
  return ratio(field) * (delay && field.base > 0 ? -1 : 1)
}

// The server installs definitions before picks. Reserve the unspent points
// in weapon damage until the actual team is known. See AllocateTeamDamage on the server.
export function balanceTeams(stats: Stats, arsenal: Arsenal, seed: string, gameBuild: string) {
  const modern = stats.rollVersion === teamBalanceVersion
  if (!(modern && arsenal.version === 6 || stats.rollVersion === 8 && arsenal.version === 4) ||
      !stats.heroStats || !stats.audit.expanded) throw new Error('Mismatched team stats and arsenal.')
  const expanded = new Map(stats.audit.expanded.values.map(field => [field.id, field]))
  const abilities = new Map(stats.definitions.map(definition => [definition.ability, definition.fields]))
  const extra = new Map(stats.abilityStats?.map(row => [row.ability, row]))
  const rangedBonus = unit(seedKey(seed), 'team-balance/v1', 'ranged') < 0.5
  const budgets = stats.heroStats.map(row => {
    const hero = row.hero
    const gun = arsenal.weapons.find(entry => entry.hero === hero)
    const hp = row.starting.find(field => field.name === 'EMaxHealth')
    const melee = row.starting.filter(field => field.name.endsWith('MeleeDamage'))
    const regen = row.starting.find(field => field.name === 'EBaseHealthRegen')
    const slots = stats.heroes.find(entry => entry.hero === hero)?.slots
    if (!gun?.bulletDamage || !hp || !melee.length || !slots) throw new Error('Incomplete budget for ' + hero)
    const points: Record<string, number> = {}
    function setStarting(field: Change & { name: string }, value: number) {
      field.value = value
      const audit = expanded.get('hero/' + hero + '/starting/' + field.name)!
      audit.value = value
      audit.utility = value / field.base
    }

    // Price actual rounded HP and clip values. Score a cooldown in the opposite
    // direction to damage. A larger negative cooldown upgrade is beneficial.
    if (!modern) {
      setStarting(hp, Math.round(hp.base * (1 + ratio(hp) * (hp.value > hp.base ? 0.4 : 0.25))))
      points.health = 100 * ratio(hp)
    }
    points.clip = 10 * ratio(gun)
    if (modern && gun.ranges?.length) points.range = 8 * ratio(gun.ranges[0])
    if (!modern && regen) points.regen = 8 * ratio(regen)
    for (const field of row.level) points[field.name] = 2 * ratio(field)
    for (const slot of slots) {
      const fields = abilities.get(slot)
      if (!fields) continue
      const modifiers = extra.get(slot)
      const changes = fields.map(field => modern ? abilityCost(field) : ratio(field) * (field.name === 'AbilityCooldown' ? -1 : 1))
      if (modifiers) changes.push(...[...modifiers.spirit, ...modifiers.boons, ...modifiers.summons, ...modifiers.upgrades]
        .map(field => modern ? abilityCost(field) : ratio(field)))
      // More properties in an ability should not by itself increase its weight.
      for (const direction of [1, -1]) {
        const sum = changes.filter(value => value * direction > 0).reduce((a, b) => a + b, 0)
        if (sum) points[slot + (direction > 0 ? '+' : '-')] = 4 * sum / changes.length
      }
    }
    const totals = () => Object.values(points).reduce(([up, down], value) =>
      [up + Math.max(0, value), down + Math.max(0, -value)], [0, 0])
    if (modern) {
      // Price discrete and ability changes first. Fit each side of the starting
      // roll proportionally into its own remainder, rounding HP towards stock.
      const [usedUp, usedDown] = totals()
      const starting = row.starting.filter(field => !melee.includes(field))
      const costs = starting.map(startingCost)
      const up = costs.reduce((sum, p) => sum + Math.max(0, p), 0)
      const down = costs.reduce((sum, p) => sum + Math.max(0, -p), 0)
      const positive = up ? Math.min(1, (20 - usedUp) / up) : 1
      const negative = down ? Math.min(1, (15 - usedDown) / down) : 1
      if (positive < 0 || negative < 0) throw new Error('Fixed costs exceed budget for ' + hero)
      starting.forEach((field, i) => {
        const change = (field.value - field.base) * (costs[i] > 0 ? positive : negative)
        setStarting(field, field.base + (field === hp ? Math.trunc(change) : change))
        points[field === hp ? 'health' : field === regen ? 'regen' : field.name] = startingCost(field)
      })
    }
    const [up, down] = totals()
    // The two continuous fields absorb fractional points left by discrete stats.
    // Both melee attacks are one group, so the penalty applies only once.
    const remainingBonus = Math.max(0, 20 - up)
    const remainingPenalty = Math.min(0, down - 15)
    points.bullet = rangedBonus ? remainingBonus : remainingPenalty
    points.melee = rangedBonus ? remainingPenalty : remainingBonus
    gun.bulletDamage.value = gun.bulletDamage.base * (1 + points.bullet / 100)
    for (const field of melee) setStarting(field, field.base * (1 + points.melee / 80))
    const [bonus, penalty] = totals()
    if (!(Math.abs(bonus - 20) < 1e-8 && Math.abs(penalty - 15) < 1e-8))
      throw new Error('Team budget exceeded for ' + hero)
    return { hero, bonus: Math.round(bonus), penalty: Math.round(penalty), points }
  })
  Object.assign(stats.audit, { budgets })
  const { payloadHash: oldStatsHash, ...payload } = stats
  const { payloadHash: oldArsenalHash, ...equipment } = arsenal
  stats.payloadHash = sha256(JSON.stringify({ gameBuild, version: stats.rollVersion, seed, payload }))
  arsenal.payloadHash = sha256(JSON.stringify({ gameBuild, seed, payload: equipment }))
  return budgets
}
