import { readFile } from 'node:fs/promises'
import { generate } from '../src/core/generation.ts'
import type { Field } from '../src/core/schema.ts'
import { readCatalog } from './catalog.ts'
import { game6913, readPinnedVData, sha256 } from './check-game.ts'
import { numericVDataPaths } from './vdata.ts'

const item = 'upgrade_health'
const stockPrice = 800

export function readTierPrices(source: string): number[] {
  const entries = /^\tm_nItemPricePerTier =\s*\[([^\]]+)\]/m.exec(source)?.[1]
  if (!entries || !/^\s*(?:\d+\s*,\s*)+$/.test(entries)) throw new Error('Missing or invalid m_nItemPricePerTier.')
  return entries.trim().slice(0, -1).split(',').map(Number)
}

export async function loadItemStatsRoller(target = game6913, wide = false) {
  const [catalog, { bytes: source, hash: baseHash }] = await Promise.all([
    readFile(new URL('../config/stage1.json', import.meta.url)).then(readCatalog),
    readPinnedVData(target, 'abilities.vdata'),
  ])
  if (target.gameVersion === '6913' && baseHash !== catalog.baseDigests['abilities.vdata'])
    throw new Error('Item stats require the pinned abilities.vdata export.')
  if (target.gameVersion !== '6913') {
    const { bytes } = await readPinnedVData(target, 'generic_data.vdata')
    if (readTierPrices(bytes.toString('utf8'))[1] !== stockPrice)
      throw new Error('Unexpected base price for Extra Health.')
  }

  const path = [item, 'm_mapAbilityProperties', 'BonusHealth', 'm_strValue'] as const
  const base = numericVDataPaths(source.toString('utf8'), [path]).get(path.join('/'))!
  const id = `item/${item}/BonusHealth`
  const field: Field = { id, scope: id, base, bounds: wide ? [base * 0.01, base * 50] : [base * 0.5, base * 2],
    kind: 'integer', direction: 'higher', status: 'EXPERIMENTAL' }
  return (seed: string) => rollItemStats(seed, field, baseHash, target.gameBuild)
}

function rollItemStats(seed: string, field: Field, baseHash: string, gameBuild: string) {
  const rules = { weakThreshold: 0.2, maxAttempts: 96, compensation: [] }
  const result = generate(seed, [field], rules, true)
  if (result.status !== 'accepted') throw new Error('Item stats rejected: ' + result.rejected.at(-1))
  const payload = { item, health: { base: field.base, value: result.values[0].value }, stockPrice, baseHash, result }
  return { ...payload, payloadHash: sha256(JSON.stringify({ gameBuild, seed, rules, payload })) }
}

export async function prepareItemStats(seed: string) {
  return (await loadItemStatsRoller())(seed)
}
