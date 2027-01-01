import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { debug } from './launcher-debug.ts'

export const gameBuild = '27334807'
// Provenance of the offline stage 1 definitions preview and existing snapshots.
export const sdk = '0.1.154'
export const gameVersion = '6913'
export const sourceRevision = '11337474'
export const pakDirectoryHash = 'aea602d7c77e3565e2334a44d29be499c25e43fed0c1fff4b5a3dcbfe6c66223'
export const gameServerDllHash = '283a9509a1457f7a4ce31bc5f60a4cb10a6598505b59476773ae04159f004a16'

type VDataFile = 'heroes.vdata' | 'abilities.vdata' | 'npc_units.vdata' | 'generic_data.vdata'

export interface GameTarget {
  gameBuild: string
  gameVersion: '6913' | '6965' | '6968'
  sourceRevision: string
  pakDirectoryHash: string
  gameServerDllHash: string
  deadworksVersion: string
  deadworksFileHashes: Readonly<Record<string, string>>
  vdataHashes: Readonly<Partial<Record<VDataFile, string>>>
}

export const game6913: GameTarget = {
  gameBuild, gameVersion, sourceRevision, pakDirectoryHash, gameServerDllHash,
  deadworksVersion: '0.6.8',
  deadworksFileHashes: {
    'bin/win64/deadworks.exe': '90e0e3f6e0618add83d7318d591378b18a16b1e699965dab2f73c31641cd8fd5',
    'bin/win64/managed/DeadworksManaged.Api.dll': 'f8834867e74bc2da0f07920a7932f219936b1334af993fdafcb5e5d9550f5357',
    'bin/win64/managed/DeadworksManaged.Game.dll': '6b180e2f136dfffa31fde874d15cac716228ed18d5d029669a5db502664452c8',
    'citadel/cfg/deadworks_mem.jsonc': '3275c7b17baa09521ad85a9a334946f2cce31e95c26adebaa7f5eac0880d491c',
  },
  vdataHashes: {
    'heroes.vdata': 'f3fb8c6c42bb14555e22f9bf268eb863324e2b825246c4c4213e6abb43865b90',
    'abilities.vdata': 'db66b1dd5b11b1a008c2123ade1281c5399348081b45595de82f9e86b8a165dd',
    'npc_units.vdata': '947457990c420148dfe15683f81a3059835f648787025965f6a3ce79e39df44c',
    'generic_data.vdata': '4db746c41d0a8d938e6ddf842ab07e94ff85c3566c4ca1abd2fabd12e506b37b',
  },
}

const game6965: GameTarget = {
  gameBuild: '27678042',
  gameVersion: '6965',
  sourceRevision: '11368517',
  pakDirectoryHash: '9175f319163175cfc15a3ceecfcdc4775cd2f7f370e92cf0d10386ff4db139a1',
  gameServerDllHash: 'ca17da04420939b6a752098b6c7ec4cffda152d620c510a1ba6cc426d82b6bbd',
  deadworksVersion: '0.6.10',
  deadworksFileHashes: {
    'bin/win64/deadworks.exe': '810a510686cd8dab49a50864961b02fe952528a6add9dbe86ca69641e7714916',
    'bin/win64/managed/DeadworksManaged.Api.dll': '8e853fcb268222fc3f8223473b075b1bfff2a586826e5542b7416ab60a63195a',
    'bin/win64/managed/DeadworksManaged.Game.dll': 'e9e3cbadbbd55a76db092a28bbb8b92d037de8e25f25d7afb766adc578336dab',
    'citadel/cfg/deadworks_mem.jsonc': '6c2a1fb4f71183e2a5b29057565f1c9c36ff0832c084138f68e49105983333f3',
  },
  vdataHashes: {
    'heroes.vdata': 'f3fb8c6c42bb14555e22f9bf268eb863324e2b825246c4c4213e6abb43865b90',
    'abilities.vdata': '19665666e36564e93692a05e09121704e1a87cdae485a22fbfb209c65f263740',
    'npc_units.vdata': 'b2150f20cc49a2d8edf0a88578fae0d66e41aec8339875f85b3e79d7b64a3246',
    'generic_data.vdata': '53e7b9ccee7ee2c0d37880a46cdd9b135867f60eb3dad970737a5064df21c9d3',
  },
}

// 6968 changed the game binaries and VPK index, but all four VData exports
// are byte-identical to 6965 and use the same Deadworks release.
export const launcherGameVersion = '6968'
const game6968: GameTarget = {
  ...game6965,
  gameBuild: '27800072',
  gameVersion: launcherGameVersion,
  sourceRevision: '11374821',
  pakDirectoryHash: '89bc9986170be53e3ca902ef825fe8f02fb2f1c4bffb9aff6a858ee290d65d73',
  gameServerDllHash: '3b8164ad23d299afe5ab7cdc76bcf64dac413b688d7b423720317c8a0ee5180d',
}

export function selectGameTarget(version: string): GameTarget {
  if (version === '6913') return game6913
  if (version === '6965') return game6965
  if (version === '6968') return game6968
  throw new Error('Unsupported game version: ' + version)
}

export function selectSessionTarget(build: unknown): GameTarget {
  if (build === game6913.gameBuild) return game6913
  if (build === game6965.gameBuild) return game6965
  if (build === game6968.gameBuild) return game6968
  throw new Error('Unsupported Deadlock session build.')
}

export function vdataInput(target: GameTarget, path: string): URL {
  const directory = process.env.DLCR_VDATA_DIR
  if (directory) return pathToFileURL(resolve(directory, path))
  const folder = target.gameVersion === '6913' ? 'base' : 'base-' + target.gameVersion
  return new URL(`../data/${folder}/${path}`, import.meta.url)
}

export async function readPinnedVData(target: GameTarget, name: VDataFile) {
  const input = vdataInput(target, 'dump/scripts/' + name)
  const bytes = await readFile(input).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    throw new Error(`Export scripts/${name} from the pinned Deadlock ${target.gameVersion} VPK to ${input.pathname}.`)
  })
  const hash = sha256(bytes)
  if (hash !== target.vdataHashes[name]) throw new Error(`Unexpected ${name} for Deadlock ${target.gameVersion}.`)
  return { bytes, hash }
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export async function checkGame(steamapps?: string, target = game6913): Promise<string> {
  const { actualBuild, game } = await installedGame(steamapps)
  debug('steam.build', { game, actualBuild, expectedBuild: target.gameBuild })
  if (actualBuild !== target.gameBuild) throw new Error('Deadlock build ' + (actualBuild ?? 'unknown') + '; expected ' + target.gameBuild)
  await checkGameFiles(game, target)
  return game
}

export async function installedGame(steamapps?: string) {
  const library = steamapps ?? join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Steam', 'steamapps')
  const app = await readFile(join(library, 'appmanifest_1422450.acf'), 'utf8')
  const actualBuild = /^\s*"buildid"\s*"(\d+)"/m.exec(app)?.[1]
  const installDir = /^\s*"installdir"\s*"([^"/\\]+)"/m.exec(app)?.[1]
  if (!installDir || installDir === '.' || installDir === '..') throw new Error('Invalid Deadlock install directory')
  return { actualBuild, game: join(library, 'common', installDir, 'game') }
}

export async function checkGameFiles(game: string, target = game6913): Promise<void> {
  const citadel = join(game, 'citadel')
  debug('game.validate', { game, version: target.gameVersion, sourceRevision: target.sourceRevision })
  const version = (await readFile(join(citadel, 'steam.inf'), 'utf8')).split(/\r?\n/)
  for (const expected of [`ClientVersion=${target.gameVersion}`, `ServerVersion=${target.gameVersion}`, `SourceRevision=${target.sourceRevision}`]) {
    if (!version.includes(expected)) throw new Error('Unexpected steam.inf. Expected ' + expected)
  }
  if (sha256(await readFile(join(citadel, 'pak01_dir.vpk'))) !== target.pakDirectoryHash) {
    throw new Error('Unexpected base VPK directory hash')
  }
  await access(join(citadel, 'maps', 'dl_midtown.vpk'))
  debug('game.validated', { game })
}
