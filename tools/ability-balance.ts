import config from '../config/ability-balance.json' with { type: 'json' }
import { compareId, type Field, type Link, type Value } from '../src/core/schema.ts'

export const longCooldownFactor = config.longCooldownFactor
export const extendedCooldownSeconds = config.extendedCooldownSeconds
export const maxCooldownSeconds = config.maxCooldownSeconds
const lowOutputFactor = 0.5
const minimumCycleFactor = 1 / 3
const cooldownName = 'AbilityCooldown'
const outputNames: ReadonlySet<string> = new Set(['Damage', 'HealAmount'])

export const viktorCoverage = {
  ability: 'ability_frank_revive',
  cooldown: 1000,
  fields: { Radius: 18, HalfHeight: 15 },
  factor: 50,
  metric: 'Viktor ultimate map coverage',
} as const

export type AbilityBalanceVersion = 5 | 6 | 7 | 8
export const duelAbilityRange = [0.9, 1.1] as const
type Effect = { name: string; kind: 'area' | 'range' | 'duration'; since?: AbilityBalanceVersion }
type NumberChange = { name: string; base: number; value: number }
type AbilityDefinition = { ability: string; fields: NumberChange[] }
const effects = new Map(Object.entries(config.effects as Record<string, Effect[]>))

export function abilityEffectEntries(version: AbilityBalanceVersion) {
  return [...effects.keys()].flatMap(ability => abilityEffects(ability, version).map(effect => [ability, effect] as const))
}

export function abilityEffects(ability: string, version: AbilityBalanceVersion) {
  return effects.get(ability)?.filter(effect => (effect.since ?? 5) <= version) ?? []
}

function isOutput(field: { name: string }) { return outputNames.has(field.name) }

export function balanceAbilityFields(fields: readonly Field[], pairedOutputs: ReadonlySet<string>, version: AbilityBalanceVersion) {
  const outputCount = new Map<string, number>()
  for (const { id } of fields) {
    const [, ability, name] = id.split('/')
    if (outputNames.has(name)) outputCount.set(ability, (outputCount.get(ability) ?? 0) + 1)
  }
  return fields.map(field => {
    const [, ability, name] = field.id.split('/')
    const hasOutput = pairedOutputs.has(ability)
    if (name !== cooldownName && !outputNames.has(name)) return field
    const shortest = name === cooldownName || (hasOutput && outputCount.get(ability) === 1)
      ? minimumCycleFactor : lowOutputFactor
    const lower = Math.max(field.bounds[0], field.base * shortest)
    if (name !== cooldownName) return { ...field, bounds: [lower, field.bounds[1]] as const }

    const profile = abilityEffects(ability, version)
    const legacyCoverage = version === 5 && ability === viktorCoverage.ability
    const longest = legacyCoverage ? 5 : profile.some(effect => effect.kind !== 'duration') ? 4 :
      profile.length ? 2.5 : hasOutput ? 3 : longCooldownFactor
    const timeLimit = legacyCoverage ? Infinity :
      version >= 6 && !profile.length ? extendedCooldownSeconds : maxCooldownSeconds
    const upper = Math.min(field.bounds[1], field.base * longest, timeLimit)
    // Bounds constrain the draw. Existing AP offsets and their engine limits still apply.
    return { ...field, bounds: [lower, upper] as const }
  })
}

export function findPairedOutputs(fields: readonly Field[], definitions: ReadonlyMap<string, string>) {
  const cooldowns = new Set<string>()
  const outputs = new Set<string>()
  for (const { id } of fields) {
    const [, ability, name] = id.split('/')
    if (name === cooldownName) cooldowns.add(ability)
    if (name === 'HealAmount' || (name === 'Damage' &&
      /^\t{3}Damage = *\n\t{3}\{(?:(?!^\t{3}\}).)*?^\t{4}m_bIsAbilityDamageProperty = true$/ms.test(definitions.get(ability) ?? '')))
      outputs.add(ability)
  }
  return new Set([...outputs].filter(ability => cooldowns.has(ability)))
}

export function applyAbilityBalance(definitions: readonly AbilityDefinition[], pairedOutputs: ReadonlySet<string>,
  effectBases: ReadonlyMap<string, number>, version: AbilityBalanceVersion) {
  const values: Value[] = []
  const links: Link[] = []
  for (const { ability, fields } of definitions) {
    const cooldown = fields.find(field => field.name === cooldownName)
    if (!cooldown) continue
    const scope = `ability/${ability}`
    const factor = cooldown.value / cooldown.base
    const output = fields.filter(isOutput)
    const profile = abilityEffects(ability, version)
    const longCycle = Math.fround(factor) > longCooldownFactor
    const extendedCooldown = version >= 6 && Math.fround(cooldown.value) > extendedCooldownSeconds

    const addEffect = (name: string, base: number, strength: number) => {
      const id = `${scope}/${name}`
      const value = base * strength
      fields.push({ name, base, value })
      values.push({ id, base, primaryFactor: 1, initial: base, value, utility: strength })
      return { id, utility: strength, raised: true }
    }

    if (version === 5 && ability === viktorCoverage.ability && Math.fround(cooldown.value) >= viktorCoverage.cooldown) {
      const sources = Object.entries(viktorCoverage.fields).map(([name, base]) => addEffect(name, base, viktorCoverage.factor))
      links.push({ weak: `${scope}/${cooldownName}`, weakUtility: 1 / factor, basis: 'heuristic',
        metric: viktorCoverage.metric, target: viktorCoverage.factor, achieved: viktorCoverage.factor, sources })
    } else if ((longCycle || extendedCooldown) && profile.length) {
      // When both radius and duration grow, split the increase in affected area × time between them.
      const joint = profile.length === 2
      const budget = joint ? Math.sqrt(factor) : factor
      const sources = profile.map(effect => addEffect(effect.name, effectBases.get(`${ability}/${effect.name}`)!,
        effect.kind === 'duration' ? budget : Math.sqrt(budget)))
      const kind = joint ? 'area and duration' : profile[0].kind
      const strength = joint ? factor : sources[0].utility
      links.push({ weak: `${scope}/${cooldownName}`, weakUtility: 1 / factor, basis: 'heuristic',
        metric: `Ability ${kind} with long cooldown`, target: strength, achieved: strength, sources })
    } else if (longCycle && pairedOutputs.has(ability)) {
      const useful = output.find(field => field.name === 'HealAmount') ?? output[0]
      links.push(cycleLink(scope, cooldown, useful, 1 / factor, useful.value / useful.base))
    } else if (pairedOutputs.has(ability) && output.length === 1 && output[0].value / output[0].base < lowOutputFactor) {
      // One faster cycle compensates one output. Multi-output abilities use a higher floor at the draw.
      links.push(cycleLink(scope, output[0], cooldown, output[0].value / output[0].base, 1 / factor))
    }
  }
  values.sort((a, b) => compareId(a.id, b.id))
  links.sort((a, b) => compareId(a.weak, b.weak))
  return { status: 'accepted' as const, values, links }
}

function cycleLink(scope: string, weak: NumberChange, source: NumberChange, weakUtility: number, utility: number): Link {
  const effect = weak.name === cooldownName ? source.name : weak.name
  return { weak: `${scope}/${weak.name}`, weakUtility, basis: 'product',
    metric: `${effect} per cooldown cycle`, target: 1, achieved: weakUtility * utility,
    sources: [{ id: `${scope}/${source.name}`, utility, raised: false }] }
}
