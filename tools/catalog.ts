import { validateNumericProfile } from '../src/core/numeric.ts'
import { compareId, type Field, type Rules } from '../src/core/schema.ts'
import { gameBuild, pakDirectoryHash, sdk, sha256 } from './check-game.ts'
import { valuesDigest } from './vdata.ts'

const inputs = {
  'heroes.vdata': 'FILE_HEROES',
  'abilities.vdata': 'FILE_ABILITIES',
} as const

type Source = keyof typeof inputs

interface CatalogField extends Omit<Field, 'base'> {
  source: Source
  vdataPath: string[]
  definition: { file: string; entry: string; map: 'fields' | 'properties'; key: string }
}

interface Catalog {
  schemaVersion: number
  gameBuild: string
  sdk: string
  expectedValuesHash: string
  baseDigests: Record<Source, string>
  fields: CatalogField[]
  rules: Rules
}

interface Snapshot {
  schemaVersion: number
  gameBuild: string
  sdk: string
  pakDirectoryHash: string
  sourceDigests: Catalog['baseDigests']
  rulesHash?: string
  importHash?: string
  values: Record<string, number>
}

const digest = /^[a-f0-9]{64}$/
const identifier = /^[A-Za-z0-9_]+$/
const definitionPath = /^[A-Za-z0-9_.\[\]/]+$/
const legacyRulesHash = '585044cb85f8ddc17d5ddef42c03dd11292b333a0324261ea846ccf05cee0cc0'
const legacyImportHash = '6b65036efefa9dcd1196e930e63e978b70375f267232e7526fad96d95cfd6fde'

export function importProfileHash(catalog: Catalog): string {
  const paths = [...catalog.fields].sort((a, b) => compareId(a.id, b.id)).map(field => [
    field.id, field.source, field.vdataPath, field.definition.file, field.definition.entry,
    field.definition.map, field.definition.key, field.upgrades?.offsets ?? [],
  ])
  return sha256(JSON.stringify(paths))
}

export function readCatalog(bytes: Buffer): Catalog {
  const config: Catalog = JSON.parse(bytes.toString('utf8'))
  if (!config || config.schemaVersion !== 1 || config.gameBuild !== gameBuild || config.sdk !== sdk) {
    throw new Error('The rules file does not match the game and SDK versions')
  }
  if (!config.baseDigests || Object.keys(config.baseDigests).length !== Object.keys(inputs).length ||
      !Object.keys(inputs).every(source => digest.test(config.baseDigests[source as Source])) ||
      !digest.test(config.expectedValuesHash) || !Array.isArray(config.fields) || config.fields.length === 0 ||
      !Array.isArray(config.rules?.compensation) ||
      (config.rules.orderedGroups !== undefined && !Array.isArray(config.rules.orderedGroups))) {
    throw new Error('Invalid stage 1 catalog')
  }

  const ids = new Set<string>()
  const definitions = new Set<string>()
  for (const field of config.fields) {
    if (!field || typeof field.source !== 'string' || !Object.hasOwn(inputs, field.source) || typeof field.id !== 'string' || !field.id ||
        typeof field.scope !== 'string' || !field.scope ||
        !['VERIFIED', 'EXPERIMENTAL', 'UNSUPPORTED', 'EXCLUDED'].includes(field.status) ||
        (field.exclusion !== undefined && typeof field.exclusion !== 'string')) {
      throw new Error('Invalid catalog field: ' + field?.id)
    }
    validateNumericProfile(field)
    const input = inputs[field.source as Source]
    const spec = field.definition
    if (!spec || spec.file !== input || (spec.map !== 'fields' && spec.map !== 'properties') ||
        (field.source === 'heroes.vdata' && spec.map !== 'fields') ||
        typeof spec.entry !== 'string' || !identifier.test(spec.entry) ||
        typeof spec.key !== 'string' || !definitionPath.test(spec.key) || spec.key === '__proto__' ||
        !Array.isArray(field.vdataPath) || field.vdataPath.length < 2 ||
        field.vdataPath[0] !== spec.entry || !field.vdataPath.every(part => typeof part === 'string' && identifier.test(part))) {
      throw new Error('Invalid VData or Modlock path: ' + field.id)
    }
    if (spec.map === 'properties' && (field.vdataPath.length !== 4 ||
        field.vdataPath[1] !== 'm_mapAbilityProperties' || field.vdataPath[2] !== spec.key ||
        field.vdataPath[3] !== 'm_strValue')) {
      throw new Error('Invalid ability property path: ' + field.id)
    }
    if (field.source === 'abilities.vdata' && spec.map === 'fields') {
      const [, map, slot, stat] = field.vdataPath
      if (field.vdataPath.length !== 4 || map !== 'm_mapWeaponInfos' || !stat.startsWith('m_fl') ||
          spec.key !== 'CitadelAbilityVData.m_mapWeaponInfos[' + slot + ']/CCitadelWeaponInfo.' + stat) {
        throw new Error('Invalid weapon field path: ' + field.id)
      }
    }
    const target = JSON.stringify([spec.file, spec.entry, spec.map, spec.key])
    if (ids.has(field.id) || definitions.has(target)) {
      throw new Error('Duplicate field ID or Modlock path: ' + field.id)
    }
    ids.add(field.id)
    definitions.add(target)
  }
  return config
}

export function readSnapshot(bytes: Buffer, catalog: Catalog, rulesBytes: Buffer): Snapshot {
  const base: Snapshot = JSON.parse(bytes.toString('utf8'))
  const importHash = importProfileHash(catalog)
  const matchingImport = base?.schemaVersion === 2 ? base.importHash === importHash :
    base?.schemaVersion === 1 && (base.rulesHash === sha256(rulesBytes) ||
      (base.rulesHash === legacyRulesHash && importHash === legacyImportHash))
  if (!matchingImport || base.gameBuild !== gameBuild || base.sdk !== sdk || base.pakDirectoryHash !== pakDirectoryHash ||
      !base.sourceDigests || !Object.keys(inputs).every(name => {
        const source = name as Source
        return base.sourceDigests[source] === catalog.baseDigests[source]
      }) || !base.values || Object.keys(base.values).length !== catalog.fields.length ||
      catalog.fields.some(field => !Object.hasOwn(base.values, field.id) || !Number.isFinite(base.values[field.id])) ||
      valuesDigest(base.values) !== catalog.expectedValuesHash) {
    throw new Error('Pinned build, rules or VData mismatch. Regenerate the VData snapshot.')
  }
  return base
}
