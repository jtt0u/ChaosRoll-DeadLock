import { generate } from '../src/core/generation.ts'
import type { Field } from '../src/core/schema.ts'
import { game6913, sha256 } from './check-game.ts'
import { readPinnedNpcData } from './trooper-stats.ts'
import { numericVDataPaths } from './vdata.ts'

const walker = { id: 'objective/walker/health', base: 6000,
  variants: ['alt_npc_boss_tier2', 'alt_npc_boss_tier2_weak', 'npc_boss_tier2', 'npc_boss_tier2_weak'] } as const
const guardian = { id: 'objective/guardian/health', base: 5500,
  variants: ['alt_npc_boss_tier1', 'npc_boss_tier1'] } as const
const stockGuardianBullet = 16
const guardianBulletPath = ['m_mapWeaponInfos', 'primary', 'm_flBulletDamage'] as const

export async function loadObjectiveStatsRoller(version: 1 | 2 | 3 = 3, target = game6913, wide = false) {
  const { source, baseHash } = await readPinnedNpcData(target)
  const buildings = version === 1 ? [walker] : [walker, guardian]
  const paths = buildings.flatMap(building => building.variants.map(type => [type, 'm_nMaxHealth'] as const))
  const values = numericVDataPaths(source, paths)
  const fields: Field[] = buildings.map(({ id, base, variants }) => {
    if (variants.some(type => values.get(`${type}/m_nMaxHealth`) !== base)) throw new Error(`Unexpected stock health for ${id}.`)
    return { id, scope: id, base, bounds: wide ? [base * (id === guardian.id ? 0.02 : 0.01), base * 50] : [base * 0.5, base * 2],
      kind: 'integer', direction: 'higher', status: 'EXPERIMENTAL' }
  })
  if (version === 3) {
    const bulletPaths = guardian.variants.map(type => [type, ...guardianBulletPath] as const)
    const stock = numericVDataPaths(source, bulletPaths)
    if (bulletPaths.some(path => stock.get(path.join('/')) !== stockGuardianBullet))
      throw new Error('Unexpected stock Guardian primary bullet damage.')
  }
  return (seed: string) => rollObjectiveStats(seed, version, fields, baseHash, target.gameBuild)
}

function rollObjectiveStats(seed: string, version: 1 | 2 | 3, fields: readonly Field[], baseHash: string, gameBuild: string) {
  const rules = { weakThreshold: 0.2, maxAttempts: 96, compensation: [] }
  const result = generate(seed, fields, rules, true)
  if (result.status !== 'accepted') throw new Error('Objective stats rejected: ' + result.rejected.at(-1))
  const health = ({ variants, base, id }: typeof walker | typeof guardian) =>
    ({ variants, base, health: result.values.find(entry => entry.id === id)!.value })
  const guardianHealth = version === 1 ? undefined : health(guardian)
  let guardianPrimaryBullet: { base: number; damage: number } | undefined
  if (version === 3 && guardianHealth) {
    guardianPrimaryBullet = { base: stockGuardianBullet,
      damage: Math.round(stockGuardianBullet * guardian.base / guardianHealth.health * 1000) / 1000 }
  }
  const payload = { walker: health(walker), baseHash, result,
    ...(guardianHealth ? { rollVersion: version, guardian: guardianHealth } : {}),
    ...(guardianPrimaryBullet ? { guardianPrimaryBullet } : {}) }
  return { ...payload, payloadHash: sha256(JSON.stringify({ gameBuild, seed, rules, payload })) }
}

export async function prepareObjectiveStats(seed: string, version: 1 | 2 | 3 = 3) {
  return (await loadObjectiveStatsRoller(version))(seed)
}
