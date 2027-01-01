import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import fs, { copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { checkGame, checkGameFiles, installedGame, launcherGameVersion, selectGameTarget, sha256, type GameTarget } from './check-game.ts'
import { markLauncherDirectory, rememberLauncherArchive } from './launcher-cleanup.ts'
import { debug } from './launcher-debug.ts'
import { LauncherError } from './launcher-error.ts'
import { text } from './launcher-language.ts'

const exec = promisify(execFile)
const archives = {
  viewer: {
    url: 'https://github.com/ValveResourceFormat/ValveResourceFormat/releases/download/21.2/cli-windows-x64.zip',
    hash: 'baf2c34a5d6a7b8424a9f67444823871bdf585f3a3be8d1bd1c2e92974da41ba',
  },
  deadworks: {
    url: 'https://github.com/Deadworks-net/deadworks/releases/download/v0.6.10/deadworks-v0.6.10.zip',
    hash: '87e1f3f0589d1e14661f3302d9c1e54f90d9d9575f3c8195bc02d3133e09ce13',
  },
  runtime: {
    url: 'https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.16/dotnet-runtime-10.0.16-win-x64.zip',
    hash: '49d59abed15d08c1369a9b8b4441dc472ef95a915d38c0c1090d0b2d6b5fa9e430cf4e6a410629afeab54dac4b3b0d102ebcdc07ae3930f5954dcf8fe0c30858',
  },
}

export async function steamLibrary() {
  const base = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Steam', 'steamapps')
  const manifest = 'appmanifest_1422450.acf'
  debug('steam.search', { base })
  if (existsSync(join(base, manifest))) return base
  const libraries = await readFile(join(base, 'libraryfolders.vdf'), 'utf8').catch(() => '')
  for (const match of libraries.matchAll(/"path"\s+"([^"]+)"/g)) {
    const folder = join(match[1].replaceAll('\\\\', '\\'), 'steamapps')
    debug('steam.check-library', { folder })
    if (existsSync(join(folder, manifest))) return folder
  }
  throw new LauncherError('DLCR110', text('steamGameMissing'))
}

export async function preparedHudClient(serverRoot: string) {
  const game = join(resolve(serverRoot), 'game')
  const client = join(game, 'bin', 'win64', 'deadlock.exe')
  const citadel = join(game, 'citadel')
  const resources = ['chaos_roll_ui/panorama/layout/chaos_roll_health.vxml_c',
    'chaos_roll_ui/panorama/scripts/chaos_roll_health.vjs_c',
    'chaos_roll_ui/panorama/scripts/chaos_roll_scoreboard.vjs_c',
    'chaos_roll_ui/panorama/scripts/chaos_roll_match_stats.vjs_c', 'deadworks_mods/pak01_dir.vpk']
  if (!existsSync(client) || resources.some(path => !existsSync(join(citadel, path)))) return

  const gameInfo = await readFile(join(citadel, 'gameinfo.gi'), 'utf8').catch(() => '')
  if (/^[ \t]*(?:Game|"Game")[ \t]+(?:citadel\/chaos_roll_ui|"citadel\/chaos_roll_ui")(?=\s|$)/im.test(gameInfo) &&
      /^[ \t]*(?:Game|"Game")[ \t]+(?:citadel\/deadworks_mods|"citadel\/deadworks_mods")(?=\s|$)/im.test(gameInfo)) return client
}

export async function compatibleGuestClient(gameTarget: GameTarget, archiveRoot?: string, steamapps?: string) {
  if (archiveRoot) {
    const game = join(resolve(archiveRoot), 'game')
    const client = join(game, 'bin', 'win64', 'deadlock.exe')
    if (existsSync(client) && await checkGameFiles(game, gameTarget).then(() => true, () => false)) return client
  }

  const library = steamapps ?? await steamLibrary().catch(() => undefined)
  if (library) {
    const game = await checkGame(library, gameTarget).catch(() => undefined)
    if (game) {
      const client = join(game, 'bin', 'win64', 'deadlock.exe')
      if (existsSync(client)) return client
    }
  }
  throw new LauncherError('DLCR110', text('compatibleGameMissing', gameTarget.gameVersion))
}

async function unpack(name: keyof typeof archives, destination: string, signal: AbortSignal) {
  const { url, hash } = archives[name]
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]) })
  if (!response.ok) throw new Error(`${url} (HTTP ${response.status})`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (createHash(hash.length === 64 ? 'sha256' : 'sha512').update(bytes).digest('hex') !== hash) {
    throw new Error(text('checksumMismatch') + url)
  }
  const file = destination + '.zip'
  await writeFile(file, bytes, { flag: 'wx' })
  await mkdir(destination, { recursive: true })
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  await exec(tar, ['-xf', file, '-C', destination], { windowsHide: true, signal })
}

export async function defaultArchiveOnSteamVolume(archive: string, steamapps: string) {
  if (existsSync(archive)) return archive
  return archiveOnGameVolume(archive, (await installedGame(steamapps)).game)
}

export async function archiveOnGameVolume(archive: string, gameRoot: string) {
  if (existsSync(archive)) return archive
  const game = await realpath(gameRoot)
  const [source, destination] = await Promise.all([stat(game), stat(dirname(archive))])
  debug('setup.storage', { game, archive, sameVolume: source.dev === destination.dev })
  return source.dev === destination.dev ? archive : join(dirname(dirname(game)), basename(archive))
}

export async function steamArchiveParent(steamapps?: string) {
  const game = await realpath((await installedGame(steamapps ?? await steamLibrary())).game)
  return dirname(dirname(game))
}

const excludedGameEntry = /^(?:addons.*|deadworks.*|chaos_roll_ui|\.chaos-roll\.lock|managed|replays|save|shadercache|autoexec\.cfg)$|\.(?:log|mdmp|bak|soc|stats|dem|partial)$/i
const sharedAsset = /\.(?:vpk|dll|exe|webm|ttf|otf|png|bmp|gif|jpe?g|tga|xcf)$/i

// The destination is a fresh staging tree with the Deadworks files already present.
// Exclusive writes leave those files intact and never write through a hard link.
export async function populateLinkedGame(game: string, destination: string, signal: AbortSignal) {
  async function populate(source: string, output: string, path: string): Promise<void> {
    signal.throwIfAborted()
    await mkdir(output, { recursive: true })
    for (const entry of await readdir(source, { withFileTypes: true })) {
      signal.throwIfAborted()
      if (excludedGameEntry.test(entry.name)) continue
      const from = join(source, entry.name)
      const to = join(output, entry.name)
      const relative = path + '/' + entry.name
      if (entry.isDirectory()) {
        await populate(from, to, relative)
      } else if (entry.isFile()) {
        const share = !/\/cfg\//i.test(relative) && (sharedAsset.test(entry.name) ||
          (/\/resource\/localization\//i.test(relative) && /\.txt$/i.test(entry.name)))
        try {
          if (share) await link(from, to)
          else await copyFile(from, to, constants.COPYFILE_EXCL)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
    }
  }
  await populate(game, destination, '')
}

async function hasRuntime(root: string) {
  try {
    const executable = join(root, 'dotnet.exe')
    const header = await readFile(executable)
    if (header.length < 64 || header.toString('ascii', 0, 2) !== 'MZ') return false
    const pe = header.readUInt32LE(60)
    if (pe + 6 > header.length || header.readUInt32LE(pe) !== 0x4550 || header.readUInt16LE(pe + 4) !== 0x8664) return false
    const result = await exec(executable, ['--list-runtimes'], { windowsHide: true, timeout: 5000,
      env: { ...process.env, DOTNET_ROOT: root, DOTNET_ROOT_X64: root } })
    return /^Microsoft\.NETCore\.App 10\.0\.\d+ \[.+\]\r?$/m.test(result.stdout)
  } catch { return false }
}

export async function findWindowsRuntime(cached: string) {
  const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files'
  const candidates = new Set([process.env.DOTNET_ROOT_X64, process.env.DOTNET_ROOT, join(programFiles, 'dotnet'),
    join(homedir(), '.dotnet'), ...(process.env.PATH ?? '').split(delimiter), cached].filter(path => path && isAbsolute(path)))
  for (const root of candidates) {
    if (root && await hasRuntime(root)) return root
  }
  try {
    const registry = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
    const result = await exec(registry, ['query', 'HKLM\\SOFTWARE\\dotnet\\Setup\\InstalledVersions\\x64', '/v', 'InstallLocation', '/reg:64'],
      { windowsHide: true, timeout: 3000 })
    const installed = /^[ \t]*InstallLocation[ \t]+REG_SZ[ \t]+(.+?)\r?$/m.exec(result.stdout)?.[1]?.trim()
    if (installed && isAbsolute(installed) && await hasRuntime(installed)) return installed
  } catch { /* The x64 runtime may not be registered when installed manually. */ }
}

// Windows can briefly lock newly extracted binaries or linked Steam assets.
// Retry only the atomic rename so the verified tree stays intact and private.
export async function publishDirectory(staged: string, destination: string, signal: AbortSignal,
  alreadyReady?: () => Promise<boolean>) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      await fs.rename(staged, destination)
      return
    } catch (error) {
      if (await alreadyReady?.()) return
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
      if (attempt === 10) {
        const message = text('publishDirectoryFailed', destination, code)
        throw new LauncherError('DLCR110', message, { cause: error })
      }
      debug('setup.publish-retry', { destination, attempt: attempt + 1, code })
      await delay(300, undefined, { signal })
    }
  }
}

export async function setupPlan(server: string, data: string, allowCreate: boolean, target = selectGameTarget(launcherGameVersion)) {
  const runtime = join(data, 'dotnet-10.0.16')
  const vdata = join(data, 'base-' + target.gameVersion)
  let installed = await findWindowsRuntime(runtime)
  const needsRuntime = !installed
  debug('setup.runtime', { installed, needsRuntime })
  const needsServer = !existsSync(server)
  if (needsServer && !allowCreate) throw new LauncherError('DLCR110', text('serverDirectoryMissing') + server)
  const needsVData = !process.env.DLCR_VDATA_DIR && !existsSync(vdata)
  const steps = [
    ...(needsServer ? [text('serverSetupPlan', server)] : []),
    ...(needsVData ? [text('readerSetupPlan')] : []),
    ...(needsRuntime ? [text('runtimeSetupPlan')] : []),
  ]
  const env = {
    ...process.env, DLCR_VDATA_DIR: resolve(process.env.DLCR_VDATA_DIR || vdata),
    DOTNET_ROOT: installed ?? runtime, DOTNET_ROOT_X64: installed ?? runtime,
  }
  return {
    steps,
    env,
    async install(steamapps: string, signal: AbortSignal, pending: (title: string) => void) {
      if (!steps.length) return
      debug('setup.start', { server, needsServer, needsRuntime, needsVData })
      pending(text('checkingGame', target.gameVersion))
      const game = needsServer ? await checkGame(steamapps, target) : join(server, 'game')
      await checkGameFiles(game, target)
      await mkdir(data, { recursive: true })
      const staging = await mkdtemp(join(data, 'setup-'))
      try {
        if (needsRuntime) {
          installed = await findWindowsRuntime(runtime)
          if (installed) {
            env.DOTNET_ROOT = installed
            env.DOTNET_ROOT_X64 = installed
          } else {
            pending(text('downloadingRuntime'))
            const downloaded = join(staging, 'runtime')
            await unpack('runtime', downloaded, signal).catch(error => {
              signal.throwIfAborted()
              throw new Error(text('runtimeDownloadFailed'), { cause: error })
            })
            if (!await hasRuntime(downloaded)) throw new Error('The downloaded .NET package has no usable .NET 10 x64 runtime.')
            await publishDirectory(downloaded, runtime, signal, () => hasRuntime(runtime))
          }
        }
        if (needsVData) {
          pending(text('downloadingReader'))
          const viewer = join(staging, 'viewer')
          await unpack('viewer', viewer, signal)
          pending(text('readingVpk'))
          const names = Object.keys(target.vdataHashes)
          const dump = join(staging, 'base', 'dump')
          await exec(join(viewer, 'Source2Viewer-CLI.exe'), [
            '-i', join(game, 'citadel', 'pak01_dir.vpk'), '-f', names.map(name => 'scripts/' + name + '_c').join(','),
            '-d', '-o', dump, '-q',
          ], { windowsHide: true, signal, timeout: 120_000 })
          for (const [file, hash] of Object.entries(target.vdataHashes)) {
            if (sha256(await readFile(join(dump, 'scripts', file))) !== hash) throw new Error(text('invalidGameData') + file)
          }
          await publishDirectory(dirname(dump), vdata, signal)
        }
        if (needsServer) {
          const parent = await realpath(dirname(server))
          const temp = await mkdtemp(join(parent, '.chaos-roll-setup-'))
          try {
            await markLauncherDirectory(temp)
            const copy = join(temp, 'server')
            pending(text('installingDeadworks'))
            await unpack('deadworks', copy, signal)
            pending(text('linkingSteamFiles'))
            await populateLinkedGame(game, join(copy, 'game'), signal)
            await checkGameFiles(join(copy, 'game'), target)
            await markLauncherDirectory(copy)
            await publishDirectory(copy, server, signal)
            await rememberLauncherArchive(server)
          } finally {
            await rm(temp, { recursive: true, force: true, maxRetries: 3 })
          }
        }
      } finally {
        await rm(staging, { recursive: true, force: true, maxRetries: 3 })
      }
    },
  }
}
