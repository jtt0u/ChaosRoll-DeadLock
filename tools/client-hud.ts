import { execFile } from 'node:child_process'
import { access, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkGame, checkGameFiles, sha256, type GameTarget } from './check-game.ts'
import { markLauncherDirectory, rememberLauncherArchive } from './launcher-cleanup.ts'
import { debug } from './launcher-debug.ts'
import { diagnosticCaptureEnabled } from './launcher-diagnostics.ts'
import { LauncherError, launcherStep } from './launcher-error.ts'
import { text } from './launcher-language.ts'
import { archiveOnGameVolume, compatibleGuestClient, populateLinkedGame, preparedHudClient, publishDirectory, steamLibrary } from './launcher-setup.ts'

export const bootstrapSha256 = 'd688ba6850c8db4fbe1d9ed36fec56580ea8f831ec32f59fed9b1e0640242c76'
const recordingLayout = 'panorama/layout/chaos_roll_health_recording.vxml_c'
const recordingMarker = 'capture-enabled.txt'
const exec = promisify(execFile)

// Loose scripts/*.vdata_c lose to the stock VPK. Mount both definitions in a
// single archive, replacing it only after the compiler verifies both resources.
export async function installPredictionData(game: string, session: Buffer, runtime: string, compiler: string, signal: AbortSignal) {
  const citadel = join(game, 'citadel')
  const hud = join(citadel, 'chaos_roll_ui')
  const staging = await mkdtemp(join(hud, '.prediction-'))
  try {
    const input = join(staging, 'session.json')
    const output = join(staging, 'pak01_dir.vpk')
    await writeFile(input, session, { flag: 'wx' })
    const { stdout } = await exec(join(runtime, 'dotnet.exe'), [compiler, join(citadel, 'pak01_dir.vpk'), input, output],
      { signal, timeout: 30000, windowsHide: true })
    signal.throwIfAborted()
    await rename(output, join(hud, 'pak01_dir.vpk'))
    debug('client.prediction.ready', { sessionSha256: sha256(session), fields: stdout.trim() })
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function clientHasRecordingHud(client: string) {
  const marker = join(dirname(client), '..', '..', 'citadel', 'chaos_roll_ui', recordingMarker)
  return access(marker).then(() => true, () => false)
}

export function hudSearchPaths(source: string) {
  const block = /^([ \t]*(?:SearchPaths|"SearchPaths")[ \t\r\n]*\{[ \t]*\r?\n)([^}]*)(?=\})/im.exec(source)
  if (!block) throw new Error('Could not locate SearchPaths in gameinfo.gi.')
  const entries = [...block[2].matchAll(/^[ \t]*(?:"(Mod|Write|Game|addonroot)"|(Mod|Write|Game|addonroot))[ \t]+(?:"([^"\r\n]+)"|(\S+))/gim)]
  const values = (key: string) => entries.filter(entry => (entry[1] ?? entry[2]).toLowerCase() === key)
    .map(entry => (entry[3] ?? entry[4]).toLowerCase())
  const addonRoots = values('addonroot')
  if (addonRoots.some(path => path !== 'citadel/deadworks_addons')) {
    throw new Error('A different addonroot is already configured in gameinfo.gi.')
  }
  const gamePaths = values('game')
  const paths = [
    ...(values('mod').length ? [] : ['Mod         citadel']),
    ...(values('write').length ? [] : ['Write       citadel']),
    ...(gamePaths.includes('citadel/chaos_roll_ui') ? [] : ['Game        citadel/chaos_roll_ui']),
    ...(gamePaths.includes('citadel/deadworks_mods') ? [] : ['Game        citadel/deadworks_mods']),
    ...(addonRoots.length ? [] : ['addonroot   citadel/deadworks_addons']),
  ]
  debug('client.hud.search-paths', { added: paths.join(', ') })
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const insertion = block.index + block[1].length
  return source.slice(0, insertion) + paths.map(path => '            ' + path + newline).join('') + source.slice(insertion)
}

export async function prepareHudClient(target: GameTarget,
  { archive, steamapps, archivedBuild, guest, prediction }: {
    archive?: string; steamapps?: string; archivedBuild?: boolean; guest?: boolean
    prediction?: { session: Buffer; runtime: string }
  }, signal: AbortSignal) {
  return launcherStep('DLCR110', async () => {
    debug('client.hud.prepare', { version: target.gameVersion, expectedBuild: target.gameBuild, archive, steamapps })
    signal.throwIfAborted()
    const assets = fileURLToPath(new URL('../client-hud/', import.meta.url))
    const build = await readFile(join(assets, 'build.txt'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    if (!/^[a-f0-9]{64}$/.test(build)) {
      debug('client.hud.bundle-unavailable', { assets })
      if (guest && !build) return compatibleGuestClient(target, archive, steamapps)
      const client = archive && await preparedHudClient(archive)
      if (client && archive) {
        await checkGameFiles(join(archive, 'game'), target)
        return client
      }
      throw new Error(text('portableHudRequired'))
    }

    const local = process.env.LOCALAPPDATA
    if (!local) throw new Error('Missing LOCALAPPDATA.')
    let game: string
    if (archivedBuild && archive) {
      game = join(archive, 'game')
      await checkGameFiles(game, target)
    } else if (guest) {
      const client = await compatibleGuestClient(target, archive, steamapps)
      game = join(dirname(client), '../..')
    } else {
      game = await checkGame(steamapps ?? await steamLibrary(), target)
    }
    signal.throwIfAborted()
    const sourceHud = join(assets, 'chaos_roll_ui')
    const capture = diagnosticCaptureEnabled() &&
      await access(join(sourceHud, recordingLayout)).then(() => true, () => false)
    // Guests and legacy sessions must never inherit the last synced match's VPK.
    const base = capture ? sha256(build + ':recording') : build
    const variant = prediction ? sha256(base + ':prediction') : base
    const clientRoot = await archiveOnGameVolume(join(local, `ChaosRoll-HUD-${target.gameVersion}-${variant.slice(0, 12)}`), game)
    async function ready(client: string) {
      if (prediction) await installPredictionData(join(clientRoot, 'game'), prediction.session, prediction.runtime,
        join(assets, 'compiler', 'ClientVData.dll'), signal)
      return client
    }
    debug('client.hud.destination', { clientRoot })
    const existing = await preparedHudClient(clientRoot)
    if (existing) {
      await checkGameFiles(join(clientRoot, 'game'), target)
      debug('client.hud.reused', { client: existing })
      return ready(existing)
    }

    const bootstrap = join(assets, 'bootstrap.vpk')
    if (sha256(await readFile(bootstrap)) !== bootstrapSha256) throw new Error('Unexpected Deadworks client bootstrap.')
    const parent = await realpath(dirname(clientRoot))
    const staging = await mkdtemp(join(parent, '.chaos-roll-hud-'))
    const stagedClient = join(staging, 'client')
    try {
      await markLauncherDirectory(staging)
      debug('client.hud.link-files', { source: game, destination: stagedClient })
      await populateLinkedGame(game, join(stagedClient, 'game'), signal)
      const citadel = join(stagedClient, 'game', 'citadel')
      const hud = join(citadel, 'chaos_roll_ui')
      await cp(sourceHud, hud, { recursive: true })
      if (prediction) await copyFile(join(hud, 'panorama/scripts/chaos_roll_match_stats_native.vjs_c'),
        join(hud, 'panorama/scripts/chaos_roll_match_stats.vjs_c'))
      if (capture) {
        await copyFile(join(hud, recordingLayout), join(hud, 'panorama/layout/chaos_roll_health.vxml_c'))
        await writeFile(join(hud, recordingMarker), 'on\n')
      }
      await mkdir(join(citadel, 'deadworks_mods'))
      await copyFile(bootstrap, join(citadel, 'deadworks_mods', 'pak01_dir.vpk'))
      const config = join(citadel, 'gameinfo.gi')
      debug('client.hud.configure', { config })
      await writeFile(config, hudSearchPaths(await readFile(config, 'utf8')))
      await checkGameFiles(join(stagedClient, 'game'), target)
      if (!await preparedHudClient(stagedClient)) throw new Error('The prepared client is missing HUD files.')
      await markLauncherDirectory(stagedClient)
      await publishDirectory(stagedClient, clientRoot, signal, async () => !!await preparedHudClient(clientRoot))
      const client = join(clientRoot, 'game', 'bin', 'win64', 'deadlock.exe')
      await rememberLauncherArchive(clientRoot)
      debug('client.hud.ready', { client })
      return await ready(client)
    } finally {
      await rm(staging, { recursive: true, force: true, maxRetries: 3 })
    }
  })
}
