import { readFile } from 'node:fs/promises'
import { generate } from '../src/core/generation.ts'
import type { Field, Roll, Rules } from '../src/core/schema.ts'
import { balanceAbilityFields, duelAbilityRange, type AbilityBalanceVersion } from './ability-balance.ts'
import { readCatalog, readSnapshot } from './catalog.ts'
import { game6913, gameBuild, readPinnedVData, sha256, vdataInput, type GameTarget } from './check-game.ts'
import { additiveUpgradeOffsets, numericVDataPaths, valuesDigest } from './vdata.ts'

const priest = 'hero/hero_priest'
const weapon = 'weapon/citadel_weapon_priest_set'
const flask = 'ability/ability_warden_crowd_control'
const priestFields = [priest + '/EMaxHealth', priest + '/EBaseHealthRegen'] as const
const weaponFields = [weapon + '/m_flDamageFalloffStartRange', weapon + '/m_flDamageFalloffEndRange', weapon + '/m_flRange'] as const
const flaskFields = [flask + '/Damage', flask + '/AbilityCooldown', flask + '/WeaponPowerDebuff', flask + '/DebuffDuration'] as const
export const stage1Generator = 'stage1.4'
export class RollRejectedError extends Error {}

export function rollScope(seed: string, fields: readonly Field[], rules: Rules, scope: string, expected: readonly string[], preview: boolean) {
  const scoped = fields.filter(field => field.scope === scope && field.status !== 'EXCLUDED')
  const ids = new Set(scoped.map(field => field.id))
  if (scoped.length !== expected.length || expected.some(id => !ids.has(id))) {
    throw new Error('The diagnostic requires a complete field scope: ' + scope)
  }
  const orderedGroups = rules.orderedGroups?.filter(group => group.members.some(id => ids.has(id)))
  const logical = new Set([...ids, ...(orderedGroups ?? []).map(group => group.id)])
  const compensation = rules.compensation.filter(rule => logical.has(rule.weak) || rule.candidates.some(id => logical.has(id)))
  if (compensation.some(rule => !logical.has(rule.weak) || rule.candidates.some(id => !logical.has(id))) ||
      orderedGroups?.some(group => group.members.some(id => !ids.has(id)))) {
    throw new Error('Cannot apply a partial group with dependencies outside the scope: ' + scope)
  }
  const result = generate(seed, scoped, { ...rules, compensation, orderedGroups }, preview)
  if (result.status !== 'accepted') throw new RollRejectedError(`Roll rejected for ${scope}: ${result.rejected.at(-1)}`)
  const values = new Map(result.values.map(entry => [entry.id, entry.value]))
  if (values.size !== expected.length || expected.some(id => !values.has(id))) throw new Error('Incomplete roll: ' + scope)
  return { values, result }
}

export function rollPriest(seed: string, fields: readonly Field[], rules: Rules) {
  const { values, result } = rollScope(seed, fields, rules, priest, priestFields, false)
  return { health: values.get(priestFields[0])!, regen: values.get(priestFields[1])!, result }
}

export function rollPriestWeapon(seed: string, fields: readonly Field[], rules: Rules) {
  const { values, result } = rollScope(seed, fields, rules, weapon, weaponFields, true)
  return {
    falloffStart: values.get(weaponFields[0])!, falloffEnd: values.get(weaponFields[1])!, maxRange: values.get(weaponFields[2])!, result,
  }
}

export function rollWardenFlask(seed: string, fields: readonly Field[], rules: Rules) {
  const { values, result } = rollScope(seed, fields, rules, flask, flaskFields, true)
  return {
    damage: values.get(flaskFields[0])!, cooldown: values.get(flaskFields[1])!,
    weaponPowerDebuff: values.get(flaskFields[2])!, debuffDuration: values.get(flaskFields[3])!, result,
  }
}

async function loadScopeRoller<T extends object>(
  profile: string,
  roll: (seed: string, fields: readonly Field[], rules: Rules) => T & { result: Extract<Roll, { status: 'accepted' }> },
  target = game6913, balanceVersion?: AbilityBalanceVersion,
) {
  const configBytes = await readFile(new URL('../config/stage1.json', import.meta.url))
  const catalog = readCatalog(configBytes)
  let baseBytes: Buffer
  let base: { values: Record<string, number> }
  if (target.gameVersion === '6913') {
    baseBytes = await readFile(vdataInput(target, `vdata-${gameBuild}.json`))
    base = readSnapshot(baseBytes, catalog, configBytes)
  } else {
    const stock: Record<string, number> = Object.create(null)
    const hashes: Record<string, string> = {}
    for (const name of ['heroes.vdata', 'abilities.vdata'] as const) {
      const { bytes, hash } = await readPinnedVData(target, name)
      const text = bytes.toString('utf8')
      const fields = catalog.fields.filter(field => field.source === name)
      const values = numericVDataPaths(text, fields.map(field => field.vdataPath))
      for (const field of fields) {
        stock[field.id] = values.get(field.vdataPath.join('/'))!
        if (field.upgrades && JSON.stringify(additiveUpgradeOffsets(text, field.definition.entry, field.definition.key)) !==
            JSON.stringify(field.upgrades.offsets)) throw new Error('Native upgrade offsets differ for ' + field.id)
      }
      hashes[name] = hash
    }
    if (valuesDigest(stock) !== catalog.expectedValuesHash)
      throw new Error('Specialized values differ from the calibrated catalog for ' + target.gameVersion)
    base = { values: stock }
    baseBytes = Buffer.from(JSON.stringify({ gameBuild: target.gameBuild, hashes, values: stock }))
  }
  const stockFields = catalog.fields.map(field => ({ ...field, base: base.values[field.id] }))
  const fields = balanceVersion
    ? balanceAbilityFields(stockFields, new Set(['ability_warden_crowd_control']), balanceVersion) : stockFields
  const rulesHash = sha256(configBytes)
  const baseHash = sha256(baseBytes)
  return (seed: string, sharedScopeFactor = false) => {
    const { result, ...values } = roll(seed, fields, { ...catalog.rules, sharedScopeFactor,
      ...(balanceVersion === 8 ? { sharedFactorRange: duelAbilityRange } : {}) })
    const payloadHash = sha256(JSON.stringify({ generatorVersion: stage1Generator, gameBuild: target.gameBuild, seed, profile, rulesHash, baseHash, result }))
    return { ...values, rulesHash, baseHash, payloadHash, compensationLinks: result.links.length, result }
  }
}

export const loadWardenFlaskRoller = (target: GameTarget = game6913, balanceVersion?: AbilityBalanceVersion) =>
  loadScopeRoller('flask-stats', rollWardenFlask, target, balanceVersion)
export const preparePriestRoll = async (seed: string) => (await loadScopeRoller('priest-stats', rollPriest))(seed)
export const preparePriestWeaponRoll = async (seed: string) => (await loadScopeRoller('weapon-stats', rollPriestWeapon))(seed)
export const prepareWardenFlaskRoll = async (seed: string, sharedScopeFactor = false) =>
  (await loadWardenFlaskRoller())(seed, sharedScopeFactor)
