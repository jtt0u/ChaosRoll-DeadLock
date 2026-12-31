import { abilitySlots, type AbilityConflict, type AbilityPair, type ActiveHero } from '../src/core/ability-roll.ts'
import { compareId } from '../src/core/schema.ts'
import { gameBuild } from './check-game.ts'

// Source 2 Viewer 21.2 emits one tab per level for these two pinned KV3 files.
export function definitions(source: string) {
  const entries = new Map<string, string>()
  for (const [, id, body] of source.replaceAll('\r\n', '\n').matchAll(/^\t(\w+) = *\n\t\{\n([\s\S]*?)^\t\}/gm)) {
    if (entries.has(id)) throw new Error('Duplicate VData definition: ' + id)
    entries.set(id, body)
  }
  if (entries.size === 0) throw new Error('No VData definitions found')
  return entries
}

// Older sessions and the transfer pool excluded development heroes. In local games
// the picker also offers Release heroes marked InDevelopment (Artist and Baba).
export type RosterVersion = 1 | 2

export function readAbilityRoster(heroSource: string, abilitySource: string, rosterVersion: RosterVersion = 1) {
  const heroes: ActiveHero[] = []
  const excluded = new Set<string>()
  const abilities = definitions(abilitySource)
  for (const [id, hero] of definitions(heroSource)) {
    if (!/^\t{2}m_eHeroDevelopmentState = "EHeroDevState_Release"\s*$/m.test(hero) ||
        (rosterVersion === 1 && !/^\t{2}m_bInDevelopment = false$/m.test(hero)) ||
        !['Disabled', 'NeedsTesting', 'LimitedTesting'].every(
          flag => new RegExp(`^\\t{2}m_b${flag} = false$`, 'm').test(hero),
        )) continue

    const map = /^\t{2}m_mapBoundAbilities = *\n\t{2}\{\n([\s\S]*?)^\t{2}\}/m.exec(hero)?.[1] ?? ''
    const slots = abilitySlots.map(slot => {
      const entries = [...map.matchAll(new RegExp(`^\\t{3}ESlot_Signature_${slot} = "(\\w+)"$`, 'gm'))]
      if (entries.length !== 1) throw new Error(`Missing or ambiguous slot ${slot} for ${id}`)
      const [, ability] = entries[0]
      const definition = abilities.get(ability) ?? ''
      const type = /^\t{2}m_eAbilityType = "EAbilityType_(\w+)"$/m.exec(definition)?.[1]
      if (type !== (slot === 4 ? 'Ultimate' : 'Signature')) {
        throw new Error(`Unexpected ability class for ${id} slot ${slot}: ${ability}`)
      }
      if (/^\t{2}m_bForceHideHUDPanel = (?:true|1)$/m.test(definition)) excluded.add(ability)
      return ability
    })
    const [first, second, third, ultimate] = slots
    heroes.push({ id, abilities: [first, second, third, ultimate] })
  }
  return { heroes, excluded: new Set([...excluded].sort(compareId)) }
}

interface Compatibility {
  schemaVersion: number
  gameBuild: string
  abilityResources?: Record<string, string[]>
  pairs: AbilityPair[]
  conflicts: AbilityConflict[]
}

export function readCompatibility(bytes: Buffer): Compatibility {
  const registry: Compatibility = JSON.parse(bytes.toString('utf8'))
  if (registry?.schemaVersion !== 1 || registry.gameBuild !== gameBuild ||
      !Array.isArray(registry.pairs) || !Array.isArray(registry.conflicts) ||
      registry.pairs.some(pair => !pair || typeof pair !== 'object') ||
      registry.conflicts.some(conflict => !conflict || !Array.isArray(conflict.abilities))) {
    throw new Error('Invalid ability compatibility registry or game build')
  }
  const resources = registry.abilityResources
  if (resources !== undefined && (!resources || typeof resources !== 'object' || Array.isArray(resources) ||
      Object.entries(resources).some(([ability, paths]) =>
        !/^\w+$/.test(ability) || !Array.isArray(paths) || paths.length === 0 ||
        new Set(paths).size !== paths.length ||
        paths.some(path => typeof path !== 'string' || !/^particles\/(?:[\w-]+\/)*[\w-]+\.vpcf$/.test(path))))) {
    throw new Error('Invalid ability resource list')
  }
  return registry
}
