import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { selectGameTarget, vdataInput } from '../tools/check-game.ts'
import { createSession, readSession } from '../tools/deadworks-session.ts'

const target = selectGameTarget('6968')
const skip = !existsSync(vdataInput(target, 'dump/scripts/heroes.vdata'))
const seed = (suffix: string) => suffix.padStart(32, '0')

for (const globalStatsVersion of [9, 10] as const)
test(`v${globalStatsVersion} rolls all selectable heroes, including Artist and Baba (DLCR124)`, { skip }, async () => {
  const session = await createSession('match-stats', seed('48'), undefined, { target, globalStatsVersion })
  assert('globalStats' in session && 'arsenal' in session)
  const { globalStats: stats, arsenal } = session
  assert(stats?.heroStats && arsenal)
  assert.equal(stats.audit.rosterVersion, 2)
  assert.equal(stats.heroes.length, 44)
  assert.deepEqual(stats.heroes.find(h => h.hero === 'hero_artist')?.slots,
    ['ability_artist_homingbrush', 'ability_artist_rollingprojectile', 'ability_artist_tether', 'ability_artist_bamboogrove'])
  assert(stats.heroes.some(h => h.hero === 'hero_baba'))
  for (const { hero, slots } of stats.heroes) {
    assert(stats.heroStats.find(h => h.hero === hero)?.starting.some(f => f.value !== f.base), hero)
    for (const slot of slots) {
      assert(stats.definitions.find(d => d.ability === slot)?.fields.some(f => f.value !== f.base), slot)
    }
  }
  assert.equal(arsenal.weapons.length, 44)
  for (const name of ['citadel_weapon_artist_set', 'citadel_weapon_baba_set']) {
    const damage = arsenal.weapons.find(g => g.weapon === name)?.bulletDamage
    assert(damage && damage.value !== damage.base, name)
  }
})

test('pre-fix Random sessions replay their original 42-hero roster', { skip }, async () => {
  const session = await createSession('match-stats', seed('48'), undefined, { target, rosterVersion: 1 })
  assert('globalStats' in session && session.globalStats && 'arsenal' in session && session.arsenal)
  assert.equal(session.globalStats.heroes.length, 42)
  assert.equal(session.arsenal.weapons.length, 42)
  assert(!('rosterVersion' in session.globalStats.audit))
  assert.deepEqual(await readSession(Buffer.from(JSON.stringify(session))), session)
})
