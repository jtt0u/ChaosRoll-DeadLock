import { readFile } from 'node:fs/promises'
import type { Field, Rules } from '../src/core/schema.ts'
import { balanceAbilityFields, duelAbilityRange, type AbilityBalanceVersion } from './ability-balance.ts'
import { readCatalog } from './catalog.ts'
import { game6913, readPinnedVData, sha256 } from './check-game.ts'
import { rollScope } from './stage1-roll.ts'
import { additiveUpgradeOffsets, numericVDataPaths, valuesDigest } from './vdata.ts'

const grenade = 'ability/ability_ice_grenade'
const grenadeFields = ['Damage', 'AbilityCooldown', 'SlowPercent', 'SlowDuration'].map(name => `${grenade}/${name}`)

export function rollKelvinGrenade(seed: string, fields: readonly Field[], rules: Rules) {
  const { values, result } = rollScope(seed, fields, rules, grenade, grenadeFields, true)
  return {
    damage: values.get(grenadeFields[0])!, recharge: values.get(grenadeFields[1])!,
    slowPercent: values.get(grenadeFields[2])!, slowDuration: values.get(grenadeFields[3])!, result,
  }
}

export async function loadKelvinGrenadeRoller(target = game6913, balanceVersion?: AbilityBalanceVersion) {
  const [configBytes, { bytes: vdata, hash: baseHash }] = await Promise.all([
    readFile(new URL('../config/native-ability-stats.json', import.meta.url)),
    readPinnedVData(target, 'abilities.vdata'),
  ])
  const config = readCatalog(configBytes)
  if ((target.gameVersion === '6913' && baseHash !== config.baseDigests['abilities.vdata']) ||
      config.fields.some(field => field.source !== 'abilities.vdata')) {
    throw new Error('Native ability profiles require the pinned abilities.vdata export.')
  }
  const source = vdata.toString('utf8')
  const entries = numericVDataPaths(source, config.fields.map(field => field.vdataPath))
  const fields = config.fields.map(field => ({ ...field, base: entries.get(field.vdataPath.join('/'))! }))
  if (valuesDigest(Object.fromEntries(fields.map(field => [field.id, field.base]))) !== config.expectedValuesHash) {
    throw new Error('Native ability values differ from the pinned catalog.')
  }
  for (const field of fields) {
    const { entry, key } = field.definition
    if (field.upgrades && JSON.stringify(additiveUpgradeOffsets(source, entry, key)) !== JSON.stringify(field.upgrades.offsets)) {
      throw new Error('Native upgrade offsets differ from the pinned profile: ' + field.id)
    }
  }
  const rulesHash = sha256(configBytes)
  const rollFields = balanceVersion
    ? balanceAbilityFields(fields, new Set(['ability_ice_grenade']), balanceVersion) : fields
  return (seed: string, sharedScopeFactor = false) => {
    const { result, ...values } = rollKelvinGrenade(seed, rollFields, { ...config.rules, sharedScopeFactor,
      ...(balanceVersion === 8 ? { sharedFactorRange: duelAbilityRange } : {}) })
    const payloadHash = sha256(JSON.stringify({ gameBuild: target.gameBuild, profile: 'grenade-stats', seed, rulesHash, baseHash, result }))
    return { ...values, rulesHash, baseHash, payloadHash, compensationLinks: result.links.length, result }
  }
}

export async function prepareKelvinGrenadeRoll(seed: string, sharedScopeFactor = false) {
  return (await loadKelvinGrenadeRoller())(seed, sharedScopeFactor)
}
