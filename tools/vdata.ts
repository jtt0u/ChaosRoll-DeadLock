import { compareId } from '../src/core/schema.ts'
import { sha256 } from './check-game.ts'

export function valuesDigest(values: Record<string, number>): string {
  return sha256(JSON.stringify(Object.entries(values).sort(([a], [b]) => compareId(a, b))))
}

// Read scalar paths in the tab-indented KV3 text emitted by Source 2 Viewer 21.2.
// The importer pins the input byte hashes. A format or content change needs review.
export function numericVDataPaths(source: string, wanted: readonly (readonly string[])[]): Map<string, number> {
  const keys = new Set(wanted.map(parts => parts.join('/')))
  const result = new Map<string, number>()
  const parents: string[] = []
  for (const line of source.split(/\r?\n/)) {
    const field = /^(\t+)([A-Za-z0-9_]+) =\s*(.*?)\s*$/.exec(line)
    if (!field) continue
    const [, indent, name, raw] = field
    const depth = indent.length
    if (depth > parents.length + 1) continue
    parents.length = depth - 1
    const id = [...parents, name].join('/')
    parents.push(name)
    if (!keys.has(id)) continue
    const numeric = /^(?:"(-?\d+(?:\.\d+)?)"|(-?\d+(?:\.\d+)?))$/.exec(raw)
    if (!numeric || result.has(id)) throw new Error('Ambiguous or non-numeric VData path: ' + id)
    result.set(id, Number(numeric[1] ?? numeric[2]))
  }
  for (const id of keys) {
    if (!result.has(id)) throw new Error('Missing VData path: ' + id)
  }
  return result
}


// The pinned dump stores numeric additive upgrades as property records inside each tier.
export function additiveUpgradeOffsets(source: string, entry: string, property: string): number[] {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => line.trimEnd() === '\t' + entry + ' =')
  if (start < 0) throw new Error('Missing ability for upgrade audit: ' + entry)
  const end = lines.findIndex((line, index) => index > start && /^\t\S+\s*=/.test(line))
  const definition = lines.slice(start + 1, end < 0 ? undefined : end).join('\n')
  const upgrades = /^\t{2}m_vecAbilityUpgrades =[ \t]*\n\t{2}\[\n([\s\S]*?)^\t{2}\]/m.exec(definition)
  if (!upgrades) throw new Error('Missing ability upgrade tiers: ' + entry)

  const offsets: number[] = []
  let cumulative = 0
  for (const [, tier] of upgrades[1].matchAll(/^\t{3}\{\n([\s\S]*?)^\t{3}\}/gm)) {
    const properties = /^\t{4}m_vecPropertyUpgrades =[ \t]*\n\t{4}\[\n([\s\S]*?)^\t{4}\]/m.exec(tier)
    if (!properties) continue
    const records = [...properties[1].matchAll(/^\t{5}\{\n([\s\S]*?)^\t{5}\}/gm)]
      .map(([, record]) => record)
      .filter(record => /^\t{6}m_strPropertyName = "([^"]+)"\s*$/m.exec(record)?.[1] === property)
    if (records.length === 0) continue
    const [record] = records
    const bonus = /^\t{6}m_strBonus = "(?<amount>-?\d+(?:\.\d+)?)"\s*$/m.exec(record)?.groups?.amount
    if (records.length !== 1 || bonus === undefined || !Number.isFinite(Number(bonus)) || record.trim().split('\n').length !== 2) {
      throw new Error('Unsupported or ambiguous upgrade for ' + entry + '/' + property)
    }
    cumulative += Number(bonus)
    offsets.push(cumulative)
  }
  return offsets
}
