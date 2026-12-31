import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rollAbilities } from '../src/core/ability-roll.ts'
import type { AbilitySet, AbilitySlot } from '../src/core/ability-roll.ts'
import { compareId } from '../src/core/schema.ts'
import { readAbilityRoster, readCompatibility } from './ability-catalog.ts'
import { readCatalog } from './catalog.ts'
import { gameBuild, pakDirectoryHash, sha256 } from './check-game.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
export const defaultAbilityVData = join(root, 'data', 'base', 'dump', 'scripts')

export async function prepareAbilityRoll(seed: string, vdata: string, candidate?: string) {
  const [heroBytes, abilityBytes, registryBytes, catalogBytes] = await Promise.all([
    readFile(join(vdata, 'heroes.vdata')),
    readFile(join(vdata, 'abilities.vdata')),
    readFile(join(root, 'config', 'stage2.json')),
    readFile(join(root, 'config', 'stage1.json')),
  ])
  const sourceDigests = { 'heroes.vdata': sha256(heroBytes), 'abilities.vdata': sha256(abilityBytes) }
  const pinned = readCatalog(catalogBytes).baseDigests
  for (const name of Object.keys(sourceDigests) as Array<keyof typeof sourceDigests>) {
    if (sourceDigests[name] !== pinned[name]) throw new Error('Unexpected VData SHA-256: ' + name)
  }
  const { heroes, excluded } = readAbilityRoster(heroBytes.toString('utf8'), abilityBytes.toString('utf8'))
  const registry = readCompatibility(registryBytes)
  const result = rollAbilities(seed, heroes, registry.pairs, registry.conflicts, excluded)
  const heroById = new Map(heroes.map(hero => [hero.id, hero]))
  let probe: { hero: string; ability: string; slot: AbilitySlot } | undefined
  if (candidate !== undefined) {
    const parts = /^(\w+)\/(\w+)\/([1-4])$/.exec(candidate)
    if (!parts) throw new Error('Use hero/ability/slot with slot 1–4')
    const [, hero, ability, rawSlot] = parts
    const slot = Number(rawSlot) as AbilitySlot
    const pool = slot === 4 ? result.pools.ultimate : result.pools.normal
    const native = heroById.get(hero)?.abilities
    if (!native || native.includes(ability) || !pool.includes(ability)) {
      throw new Error('Choose a transfer from the allowed pool for that slot')
    }
    if (registry.pairs.some(pair =>
      pair.hero === hero && pair.ability === ability && pair.slot === slot && pair.status === 'BLOCKED')) {
      throw new Error('The transfer is BLOCKED in the compatibility registry')
    }
    probe = { hero, ability, slot }
  }

  const donors = new Set<string>()
  const resources = new Set<string>()
  const loadouts = result.mapping.map(entry => {
    const native = heroById.get(entry.hero)!.abilities
    let abilities: AbilitySet = probe ? native : entry.abilities
    if (probe?.hero === entry.hero) {
      const [a, b, c, d] = native.map((ability, index) => index === probe.slot - 1 ? probe.ability : ability)
      abilities = [a, b, c, d]
      if (new Set(abilities).size !== 4 || registry.conflicts.some(conflict =>
        conflict.hero === entry.hero && conflict.abilities.every(ability => abilities.includes(ability)))) {
        throw new Error('The diagnostic candidate conflicts with the rest of the stock loadout')
      }
    }
    for (const [index, ability] of abilities.entries()) {
      if (ability === native[index]) continue
      const donor = heroes.find(hero => hero.abilities.includes(ability))
      if (!donor) throw new Error('Missing ability donor: ' + ability)
      donors.add(donor.id)
      for (const resource of registry.abilityResources?.[ability] ?? []) resources.add(resource)
    }
    return { hero: entry.hero, native, abilities }
  })

  return {
    schemaVersion: 1, generatorVersion: 'stage2.3', gameBuild, seed, pakDirectoryHash, sourceDigests,
    compatibilityHash: sha256(registryBytes), candidate: candidate ?? null,
    excluded: [...excluded].map(ability => ({ ability, reason: 'hidden-hud' })),
    ...result,
    loadouts,
    precache: [...donors].sort(compareId),
    resources: [...resources].sort(compareId),
  }
}
