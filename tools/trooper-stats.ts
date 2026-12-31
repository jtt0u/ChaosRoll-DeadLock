import { generate } from '../src/core/generation.ts'
import type { Field } from '../src/core/schema.ts'
import { game6913, readPinnedVData, sha256 } from './check-game.ts'
import { numericVDataPaths } from './vdata.ts'

const types = ['trooper_medic', 'trooper_normal'] as const
const bountyId = 'economy/lane-trooper-souls'
// Stock citadel_trooper_gold_reward in 6913. The server verifies it before application.
const bountyBase = 100
const rules = { weakThreshold: 0.2, maxAttempts: 96, compensation: [] }

export async function readPinnedNpcData(target = game6913) {
  const { bytes, hash } = await readPinnedVData(target, 'npc_units.vdata')
  return { source: bytes.toString('utf8'), baseHash: hash }
}

export async function loadTrooperStatsRoller(version: 1 | 2 | 3 = 3, target = game6913, wide = false) {
  const { source, baseHash } = await readPinnedNpcData(target)
  const healthPath = (type: typeof types[number]) => [type, 'm_nMaxHealth'] as const
  const damagePath = (type: typeof types[number]) => [type, 'm_mapWeaponInfos', 'primary', 'm_flBulletDamage'] as const
  const paths = types.flatMap(type => version === 1 ? [healthPath(type)] : [healthPath(type), damagePath(type)])
  const values = numericVDataPaths(source, paths)
  const fields: Field[] = paths.map(path => {
    const base = values.get(path.join('/'))!
    const health = path[1] === 'm_nMaxHealth'
    const scope = `npc/${path[0]}`
    const id = `${scope}/${health ? 'health' : 'primary-bullet'}`
    return { id, scope: health ? scope : id, base, bounds: wide ? [base * 0.01, base * 50] : [base * 0.5, base * 2],
      kind: health ? 'integer' : 'float',
      direction: 'higher', status: 'EXPERIMENTAL' }
  })
  if (version === 3) fields.push({ id: bountyId, scope: bountyId, base: bountyBase, bounds: wide ? [1, 5000] : [50, 200],
    kind: 'integer', direction: 'higher', status: 'EXPERIMENTAL' })
  return (seed: string) => rollTrooperStats(seed, version, fields, baseHash, target.gameBuild)
}

function rollTrooperStats(seed: string, version: 1 | 2 | 3, fields: readonly Field[], baseHash: string, gameBuild: string) {
  const result = generate(seed, fields, rules, true)
  if (result.status !== 'accepted') throw new Error('Trooper stats rejected: ' + result.rejected.at(-1))
  const units = types.map(type => {
    const { base, value } = result.values.find(entry => entry.id === `npc/${type}/health`)!
    const attack = result.values.find(entry => entry.id === `npc/${type}/primary-bullet`)
    return { type, base, health: value, ...(attack && { primaryBullet: { base: attack.base, damage: attack.value } }) }
  })
  const bounty = result.values.find(entry => entry.id === bountyId)
  const payload = { ...(version !== 1 && { rollVersion: version }), units,
    ...(bounty && { bounty: { base: bounty.base, value: bounty.value } }), baseHash, result }
  return { ...payload, payloadHash: sha256(JSON.stringify({ gameBuild, seed, rules, payload })) }
}

export async function prepareTrooperStats(seed: string, version: 1 | 2 | 3 = 3) {
  return (await loadTrooperStatsRoller(version))(seed)
}
