import { generate } from '../src/core/generation.ts'
import type { Field } from '../src/core/schema.ts'
import { game6913, sha256 } from './check-game.ts'
import { readPinnedNpcData } from './trooper-stats.ts'
import { numericVDataPaths } from './vdata.ts'

const type = 'neutral_drain_creature_weak'
const candidates = { health: 'm_nMaxHealth', reward: 'm_flGoldReward' } as const

export async function loadNeutralStatsRoller(target = game6913, wide = false) {
  const { source, baseHash } = await readPinnedNpcData(target)
  const paths = Object.values(candidates).map(key => [type, key])
  const values = numericVDataPaths(source, paths)
  const fields: Field[] = Object.entries(candidates).map(([field, key]) => {
    const base = values.get(`${type}/${key}`)!
    const id = `npc/${type}/${field}`
    return { id, scope: id, base, bounds: wide ? [base * 0.01, base * 50] : [base * 0.5, base * 2],
      kind: 'integer', direction: 'higher', status: 'EXPERIMENTAL' }
  })
  return (seed: string) => rollNeutralStats(seed, fields, baseHash, target.gameBuild)
}

function rollNeutralStats(seed: string, fields: readonly Field[], baseHash: string, gameBuild: string) {
  const rules = { weakThreshold: 0.2, maxAttempts: 96, compensation: [] }
  const result = generate(seed, fields, rules, true)
  if (result.status !== 'accepted') throw new Error('Neutral stats rejected: ' + result.rejected.at(-1))
  const value = (field: keyof typeof candidates) => {
    const { base, value } = result.values.find(entry => entry.id === `npc/${type}/${field}`)!
    return { base, value }
  }
  const payload = { type, health: value('health'), reward: value('reward'), baseHash, result }
  return { ...payload, payloadHash: sha256(JSON.stringify({ gameBuild, seed, rules, payload })) }
}

export async function prepareNeutralStats(seed: string) {
  return (await loadNeutralStatsRoller())(seed)
}
