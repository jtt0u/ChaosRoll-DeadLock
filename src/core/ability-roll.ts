import { seedKey, unit } from './random.ts'
import { compareId } from './schema.ts'

export const abilitySlots = [1, 2, 3, 4] as const
export type AbilitySlot = typeof abilitySlots[number]
export type AbilitySet = readonly [string, string, string, string]

export interface ActiveHero {
  id: string
  abilities: AbilitySet
}

export interface AbilityPair {
  hero: string
  ability: string
  slot: AbilitySlot
  status: 'UNTESTED' | 'SAFE' | 'BLOCKED'
  reason: string
}

export interface AbilityConflict {
  hero: string
  abilities: readonly [string, string]
  reason: string
}

function isAbilitySet(abilities: readonly string[]): abilities is AbilitySet {
  return abilities.length === 4 && new Set(abilities).size === 4
}

function abilityPools(heroes: readonly ActiveHero[], excluded: ReadonlySet<string>) {
  const normal = new Set(heroes.flatMap(hero => hero.abilities.slice(0, 3)))
  const ultimate = new Set(heroes.map(hero => hero.abilities[3]))
  if (heroes.length === 0 || heroes.some(hero => !isAbilitySet(hero.abilities)) ||
      new Set(heroes.map(hero => hero.id)).size !== heroes.length ||
      [...ultimate].some(ability => normal.has(ability))) {
    throw new Error('Invalid active hero roster or ambiguous ability class')
  }
  for (const ability of excluded) {
    normal.delete(ability)
    ultimate.delete(ability)
  }
  return { normal, ultimate }
}

export function rollAbilities(
  seed: string,
  heroes: readonly ActiveHero[],
  pairs: readonly AbilityPair[],
  conflicts: readonly AbilityConflict[],
  excluded: ReadonlySet<string> = new Set(),
) {
  const key = seedKey(seed)
  const { normal, ultimate } = abilityPools(heroes, excluded)
  const nativeAbilities = new Set(heroes.flatMap(hero => hero.abilities))
  const roster = new Map(heroes.map(hero => [hero.id, hero]))
  const pairsByHero = new Map<string, AbilityPair[]>()
  const registered = new Set<string>()
  for (const pair of pairs) {
    const hero = roster.get(pair.hero)
    const pool = pair.slot === 4 ? ultimate : normal
    const id = JSON.stringify([pair.hero, pair.slot, pair.ability])
    if (!hero || !abilitySlots.includes(pair.slot) || !pool.has(pair.ability) ||
        hero.abilities[pair.slot - 1] === pair.ability || registered.has(id) ||
        !['UNTESTED', 'SAFE', 'BLOCKED'].includes(pair.status) ||
        typeof pair.reason !== 'string' || !pair.reason.trim()) {
      throw new Error('Invalid or duplicate compatibility entry: ' + id)
    }
    registered.add(id)
    const entries = pairsByHero.get(pair.hero) ?? []
    entries.push(pair)
    pairsByHero.set(pair.hero, entries)
  }

  const conflictsByHero = new Map<string, AbilityConflict[]>()
  const registeredConflicts = new Set<string>()
  for (const conflict of conflicts) {
    const hero = roster.get(conflict.hero)
    const [first, second] = conflict.abilities
    const id = JSON.stringify([conflict.hero, ...[first, second].sort(compareId)])
    if (!hero || conflict.abilities.length !== 2 || first === second ||
        ![first, second].every(ability => nativeAbilities.has(ability)) ||
        [first, second].every(ability => hero.abilities.includes(ability)) ||
        typeof conflict.reason !== 'string' || !conflict.reason.trim() || registeredConflicts.has(id)) {
      throw new Error('Invalid or duplicate ability conflict: ' + id)
    }
    registeredConflicts.add(id)
    const entries = conflictsByHero.get(conflict.hero) ?? []
    entries.push(conflict)
    conflictsByHero.set(conflict.hero, entries)
  }

  const coverage = { SAFE: 0, BLOCKED: 0, UNTESTED: 0, alternatives: 0 }
  const mapping = [...heroes].sort((a, b) => compareId(a.id, b.id)).map(hero => {
    const entries = pairsByHero.get(hero.id) ?? []
    const safe = entries.filter(pair => pair.status === 'SAFE')
    const blocked = entries.filter(pair => pair.status === 'BLOCKED').length
    const nativeChoices = hero.abilities.filter(ability => normal.has(ability) || ultimate.has(ability)).length
    coverage.SAFE += safe.length
    coverage.BLOCKED += blocked
    coverage.UNTESTED += 3 * normal.size + ultimate.size - nativeChoices - safe.length - blocked

    if (safe.length === 0) {
      return { hero: hero.id, abilities: hero.abilities, status: 'DEGRADED', reason: 'no-safe-transfers' } as const
    }
    const options = abilitySlots.map(slot => [
      hero.abilities[slot - 1],
      ...safe.filter(pair => pair.slot === slot).map(pair => pair.ability),
    ].sort(compareId))
    const heroConflicts = conflictsByHero.get(hero.id) ?? []
    for (let attempt = 0; attempt < 96; attempt++) {
      const abilities = options.map((pool, index) => pool[
        Math.floor(unit(key, 'ability-slots', hero.id, abilitySlots[index], attempt) * pool.length)
      ])
      if (!isAbilitySet(abilities) || abilities.every((ability, index) => ability === hero.abilities[index]) ||
          heroConflicts.some(conflict => conflict.abilities.every(ability => abilities.includes(ability)))) continue
      coverage.alternatives++
      return { hero: hero.id, abilities, status: 'ALTERNATIVE' } as const
    }
    return { hero: hero.id, abilities: hero.abilities, status: 'DEGRADED', reason: 'attempt-limit' } as const
  })

  return {
    pools: { normal: [...normal].sort(compareId), ultimate: [...ultimate].sort(compareId) },
    coverage: { heroes: heroes.length, ...coverage },
    mapping,
  }
}
