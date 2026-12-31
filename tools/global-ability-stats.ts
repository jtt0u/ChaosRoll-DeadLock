import { readFile } from 'node:fs/promises'
import randomStats from '../config/random-stats.json' with { type: 'json' }
import { generate } from '../src/core/generation.ts'
import { compareId, type CompensationRule, type Field } from '../src/core/schema.ts'
import { abilityEffectEntries, applyAbilityBalance, balanceAbilityFields, findPairedOutputs, viktorCoverage,
  duelAbilityRange, type AbilityBalanceVersion } from './ability-balance.ts'
import { definitions, readAbilityRoster, type RosterVersion } from './ability-catalog.ts'
import { readCatalog } from './catalog.ts'
import { game6913, readPinnedVData, sha256 } from './check-game.ts'
import { createExpandedStatsRoller } from './expanded-match-stats.ts'
import { loadKelvinGrenadeRoller } from './native-ability-stats.ts'
import { loadWardenFlaskRoller, RollRejectedError } from './stage1-roll.ts'

const propertyNames = ['AbilityCooldown', 'Damage', 'HealAmount'] as const
const flaskName = 'ability_warden_crowd_control'
const grenadeName = 'ability_ice_grenade'
const detailedProfiles = new Set([flaskName, grenadeName])
export const wideRandomVersion = 9
export const teamBalanceVersion = 10
export type GlobalAbilityStatsVersion = 1 | 2 | 3 | 4 | AbilityBalanceVersion | typeof wideRandomVersion | typeof teamBalanceVersion
const wideRules = randomStats.ability.map(({ pattern, kind }) => ({ pattern: new RegExp(pattern), kind }))
const widePropertyKind = (name: string) => wideRules.find(rule => rule.pattern.test(name))?.kind
const wideScalar = /^\t{4}m_strValue = "?(-?(?:\d+(?:\.\d+)?|\.\d+))(m)?"?$/m

function nativeOffsets(body: string, name: string, wide = false, metres = false): number[] | undefined {
  const upgrades = /^\t{2}m_vecAbilityUpgrades = *\n\t{2}\[\n([\s\S]*?)^\t{2}\]/m.exec(body)?.[1] ?? ''
  const offsets: number[] = []
  let total = 0
  for (const [, record] of upgrades.matchAll(/^\t{5}\{\n([\s\S]*?)^\t{5}\}/gm)) {
    if (!new RegExp(`^\\t{6}m_strPropertyName = "${name}"$`, 'm').test(record)) continue
    const type = /^\t{6}m_eUpgradeType = "(\w+)"$/m.exec(record)?.[1]
    if (type === 'EAddToScale' || type === 'EMultiplyScale') continue
    const raw = wide
      ? /^\t{6}m_strBonus = "?(-?(?:\d+(?:\.\d+)?|\.\d+))(m)?"?$/m.exec(record)
      : /^\t{6}m_strBonus = (?:"(-?\d+(?:\.\d+)?)"|(-?\d+(?:\.\d+)?))$/m.exec(record)
    if (type !== undefined && !(wide && type === 'EAddToBase') || raw === null ||
        wide && Boolean(raw[2]) !== metres) return undefined
    total += Number(wide ? raw[1] : raw[1] ?? raw[2])
    offsets.push(total)
  }
  return offsets
}

export function discoverGlobalAbilityFields(heroSource: string, abilitySource: string, wide = false, rosterVersion: RosterVersion = wide ? 2 : 1) {
  const { heroes, excluded: hidden } = readAbilityRoster(heroSource, abilitySource, rosterVersion)
  const abilities = definitions(abilitySource)
  const fields: Field[] = []
  const excluded: { id: string; reason: string }[] = []
  for (const ability of [...new Set(heroes.flatMap(hero => hero.abilities))].sort(compareId)) {
    if (!wide && detailedProfiles.has(ability)) continue
    const scope = `ability/${ability}`
    if (!wide && hidden.has(ability)) {
      excluded.push({ id: scope, reason: 'hidden-native-slot' })
      continue
    }
    const body = abilities.get(ability)!
    const properties = /^\t{2}m_mapAbilityProperties = *\n\t{2}\{\n([\s\S]*?)^\t{2}\}/m.exec(body)?.[1] ?? ''
    if (wide) {
      for (const [, name, property] of properties.matchAll(/^\t{3}(\w+) = *\n\t{3}\{\n([\s\S]*?)^\t{3}\}/gm)) {
        const id = `${scope}/${name}`
        const kind = widePropertyKind(name)
        const raw = wideScalar.exec(property)
        const base = Number(raw?.[1])
        if (!kind) {
          if (raw && base !== 0) excluded.push({ id, reason: 'unclassified-native-scalar' })
          continue
        }
        const percent = kind === 'percent'
        const backwards = name.startsWith('AbilityCooldown') || name === 'AbilityCastDelay'
        const sign = base < 0 && name === 'WeaponPowerDebuff' ? 'negative' : undefined
        const magnitude = sign ? -base : base
        const floor = name.startsWith('AbilityCooldown') ? 0.125 : magnitude * 0.01
        const ceiling = percent ? Math.min(magnitude * 50, name === 'SlowPercent' && ability === grenadeName ? 90 : 85) : magnitude * 50
        const offsets = raw ? nativeOffsets(body, name, true, Boolean(raw[2])) : undefined
        const disabled = /^\t{4}m_strDisableValue = "?(-?[\d.]+)m?"?$/m.exec(property)
        if (!(magnitude > 0 && magnitude >= floor && magnitude <= ceiling) || base === Number(disabled?.[1]) ||
            !offsets || /^\t{4}m_nRequiredUpgradeBits = /m.test(property) ||
            Boolean(raw?.[2]) && kind !== 'distance' ||
            offsets.some(offset => {
              const upgraded = magnitude + (sign ? -offset : offset)
              return upgraded < floor || percent && upgraded > (name === 'SlowPercent' && ability === grenadeName ? 90 : 85)
            })) {
          excluded.push({ id, reason: 'unit-disabled-or-native-upgrade-constraint' })
          continue
        }
        const upgradeCeiling = percent ? (name === 'SlowPercent' && ability === grenadeName ? 90 : 85)
          : ceiling + Math.max(0, ...offsets.map(offset => sign ? -offset : offset))
        fields.push({ id, scope: percent ? id : scope, base, direction: backwards ? 'lower' : 'higher', kind: 'float',
          ...(sign ? { sign } : {}), status: 'EXPERIMENTAL', bounds: [floor, ceiling],
          ...(offsets.length ? { upgrades: { offsets, bounds: [floor, upgradeCeiling] as const } } : {}) })
      }
      continue
    }
    let found = false
    for (const name of propertyNames) {
      const property = new RegExp(`^\\t{3}${name} = *\\n\\t{3}\\{\\n([\\s\\S]*?)^\\t{3}\\}`, 'm').exec(properties)?.[1]
      if (property === undefined) continue
      found = true
      const id = `${scope}/${name}`
      const raw = /^\t{4}m_strValue = (?:"([\d.]+)"|([\d.]+))$/m.exec(property)
      const base = Number(raw?.[1] ?? raw?.[2])
      const isCooldown = name === 'AbilityCooldown'
      const floor = isCooldown ? 0.125 : 0.01
      const offsets = nativeOffsets(body, name)
      const disabled = /^\t{4}m_strDisableValue = "(-?\d+(?:\.\d+)?)"$/m.exec(property)?.[1]
      if (!(base >= floor) || !Number.isFinite(base) || base === Number(disabled) || offsets === undefined ||
          /^\t{4}m_nRequiredUpgradeBits = /m.test(property) || offsets.some(offset => base + offset < floor)) {
        excluded.push({ id, reason: 'non-scalar-disabled-or-unsupported-upgrade' })
        continue
      }
      const max = base * 50
      fields.push({ id, scope, base, direction: isCooldown ? 'lower' : 'higher', kind: 'float',
        status: 'EXPERIMENTAL', bounds: [floor, max],
        ...(offsets.length ? { upgrades: { offsets, bounds: [floor, max + Math.max(...offsets, 0)] as const } } : {}) })
    }
    if (!found) excluded.push({ id: scope, reason: 'no-supported-property' })
  }
  return { heroes: heroes.sort((a, b) => compareId(a.id, b.id)), fields, excluded }
}

function wideCompensation(fields: readonly Field[]): CompensationRule[] {
  const scopes = new Map<string, Field[]>()
  for (const field of fields) {
    const scope = scopes.get(field.scope) ?? []
    scope.push(field)
    scopes.set(field.scope, scope)
  }
  return fields.flatMap(field => {
    const options = scopes.get(field.scope)!.filter(candidate => candidate.direction !== field.direction)
    const candidates = options.filter(candidate => {
      const name = (field.direction === 'higher' ? field : candidate).id.split('/')[2]
      return widePropertyKind(name) === 'amount' || /(?:Radius|Range|Duration|ChannelTime)$/.test(name)
    }).slice(0, 3).map(candidate => candidate.id)
    return candidates.length ? [{ weak: field.id, candidates, basis: 'product' as const,
      metric: 'Shared ability effect and cast interval' }] : []
  })
}

export function matchRosterVersion(version: GlobalAbilityStatsVersion = wideRandomVersion): RosterVersion {
  return version === wideRandomVersion || version === teamBalanceVersion ? 2 : 1
}

export async function loadGlobalAbilityStatsRoller(version: GlobalAbilityStatsVersion = 7, target = game6913,
  rosterVersion = matchRosterVersion(version)) {
  const legacy = version === 1
  const wide = version === wideRandomVersion || version === teamBalanceVersion
  const duel = version === 8 || version === teamBalanceVersion
  const sharedScopeFactor = !legacy
  const balanceVersion = version >= 5 && version <= 8 ? version as AbilityBalanceVersion : undefined
  const [config, heroes, abilities, rollFlask, rollGrenade] = await Promise.all([
    readFile(new URL('../config/stage1.json', import.meta.url)).then(readCatalog),
    readPinnedVData(target, 'heroes.vdata'),
    readPinnedVData(target, 'abilities.vdata'),
    wide ? undefined : loadWardenFlaskRoller(target, balanceVersion), wide ? undefined : loadKelvinGrenadeRoller(target, balanceVersion),
  ])
  const sourceHashes = { 'heroes.vdata': heroes.hash, 'abilities.vdata': abilities.hash }
  if (target.gameVersion === '6913' && (sourceHashes['heroes.vdata'] !== config.baseDigests['heroes.vdata'] ||
      sourceHashes['abilities.vdata'] !== config.baseDigests['abilities.vdata'])) {
    throw new Error('Global ability stats require the pinned heroes and abilities VData exports.')
  }
  const heroSource = heroes.bytes.toString('utf8')
  const abilitySource = abilities.bytes.toString('utf8')
  const catalog = discoverGlobalAbilityFields(heroSource, abilitySource, wide, rosterVersion)
  const rollExpanded = version >= 3 ? createExpandedStatsRoller(heroSource, abilitySource, duel, wide) : undefined
  const abilityData = version >= 4 ? definitions(abilitySource) : new Map<string, string>()
  if (version === 4 || version === 5) {
    const body = abilityData.get(viktorCoverage.ability) ?? ''
    for (const [name, base] of Object.entries(viktorCoverage.fields)) {
      if (!new RegExp(`^\\t{3}${name} = *\\n\\t{3}\\{\\n\\t{4}m_strValue = "${base}m"$`, 'm').test(body)) {
        throw new Error(`Unexpected stock distance for ${viktorCoverage.ability}/${name}.`)
      }
    }
  }
  const pairedOutputs = balanceVersion ? findPairedOutputs(catalog.fields, abilityData) : new Set<string>()
  const primaryFields = balanceVersion ? balanceAbilityFields(catalog.fields, pairedOutputs, balanceVersion) : catalog.fields
  const effectBases = new Map<string, number>()
  if (balanceVersion) {
    pairedOutputs.add(flaskName)
    pairedOutputs.add(grenadeName)
    for (const [ability, { name, kind }] of abilityEffectEntries(balanceVersion)) {
      const body = abilityData.get(ability) ?? ''
      const unit = kind === 'duration' ? '' : 'm'
      const property = new RegExp(`^\\t{3}${name} = *\\n\\t{3}\\{\\n([\\s\\S]*?)^\\t{3}\\}`, 'm').exec(body)?.[1] ?? ''
      const raw = new RegExp(`^\\t{4}m_strValue = "(\\d+(?:\\.\\d+)?)${unit}"$`, 'm').exec(property)
      const base = Number(raw?.[1])
      if (!Number.isFinite(base) || base <= 0 || /^\t{4}m_nRequiredUpgradeBits = /m.test(property) ||
          (!detailedProfiles.has(ability) && !primaryFields.some(field => field.id === `ability/${ability}/AbilityCooldown`))) {
        throw new Error(`Unexpected stock balance property for ${ability}/${name}.`)
      }
      effectBases.set(`${ability}/${name}`, base)
    }
  }
  const rules = { weakThreshold: config.rules.weakThreshold, maxAttempts: config.rules.maxAttempts,
    compensation: wide ? wideCompensation(primaryFields) : [],
    ...(wide ? { compensateSharedScope: true } : {}),
    ...(sharedScopeFactor ? { sharedScopeFactor } : {}), ...(duel ? { sharedFactorRange: duelAbilityRange } : {}) }
  return (seed: string) => {
    const specialized = [rollFlask?.(seed, sharedScopeFactor), rollGrenade?.(seed, sharedScopeFactor)]
      .flatMap((profile, index) => profile ? [{ ability: index === 0 ? flaskName : grenadeName,
        hash: profile.payloadHash, result: profile.result }] : [])
    const result = generate(seed, primaryFields, rules, true)
    if (result.status !== 'accepted') throw new RollRejectedError(`Global ability roll rejected: ${result.rejected.at(-1)}`)

    const byAbility = new Map<string, { ability: string; fields: { name: string; base: number; value: number }[]; multiplier?: number }>()
    for (const entry of [...result.values, ...specialized.flatMap(profile => profile.result.values)]) {
      const [, ability, name] = entry.id.split('/')
      if (legacy && entry.value === entry.base) continue
      const independent = wide && widePropertyKind(name) === 'percent'
      const definition = byAbility.get(ability) ?? { ability, fields: [] }
      if (sharedScopeFactor && !independent) definition.multiplier ??= entry.primaryFactor
      if (!independent && definition.multiplier !== undefined && entry.value !== entry.base * definition.multiplier) {
        throw new Error('Divergent field multiplier for ' + ability)
      }
      definition.fields.push({ name, base: entry.base, value: entry.value })
      byAbility.set(ability, definition)
    }
    const missing = catalog.heroes.filter(hero => !hero.abilities.some(ability => byAbility.has(ability)))
    if (missing.length) throw new RollRejectedError(`No native ability values for: ${missing.map(hero => hero.id).join(', ')}`)

    const roster = catalog.heroes.map(hero => ({ hero: hero.id, slots: [...hero.abilities] }))
    const definitions = [...byAbility.values()].sort((a, b) => compareId(a.ability, b.ability))
    const expanded = rollExpanded?.(seed, roster, definitions)
    const balance = balanceVersion ? applyAbilityBalance(definitions, pairedOutputs, effectBases, balanceVersion) : undefined
    if (version === 4) {
      const ultimate = byAbility.get(viktorCoverage.ability)
      const cooldown = ultimate?.fields.find(field => field.name === 'AbilityCooldown')
      if (ultimate && cooldown && Math.fround(cooldown.value) >= viktorCoverage.cooldown) {
        const scope = `ability/${viktorCoverage.ability}`
        const sources = Object.entries(viktorCoverage.fields).map(([name, base]) => {
          const id = `${scope}/${name}`
          const value = base * viktorCoverage.factor
          ultimate.fields.push({ name, base, value })
          result.values.push({ id, base, primaryFactor: 1, initial: base, value, utility: viktorCoverage.factor })
          return { id, utility: viktorCoverage.factor, raised: true }
        })
        result.values.sort((a, b) => compareId(a.id, b.id))
        result.links.push({
          weak: `${scope}/AbilityCooldown`, weakUtility: cooldown.base / cooldown.value,
          basis: 'heuristic', metric: viktorCoverage.metric,
          target: viktorCoverage.factor, achieved: viktorCoverage.factor, sources,
        })
      }
    }
    if (wide) for (const definition of definitions) definition.multiplier ??= 1
    const payload = {
      ...(legacy ? {} : { rollVersion: version }),
      heroes: roster,
      definitions,
      ...(expanded ? { heroStats: expanded.heroStats, abilityStats: expanded.abilityStats } : {}),
      audit: {
        ...(rosterVersion === 2 ? { rosterVersion } : {}),
        sourceHashes: { ...sourceHashes }, rules, excluded: [...catalog.excluded.map(entry => ({ ...entry })), ...result.excluded], result,
        specialized,
        ...(expanded ? { expanded: expanded.result } : {}),
        ...(balance ? { balance } : {}),
      },
    }
    return { ...payload, payloadHash: sha256(JSON.stringify({ gameBuild: target.gameBuild, version, seed, payload })) }
  }
}

export async function prepareGlobalAbilityStats(seed: string, version: GlobalAbilityStatsVersion = 7) {
  return (await loadGlobalAbilityStatsRoller(version))(seed)
}
