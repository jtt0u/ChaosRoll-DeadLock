import { randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { lanAdapters } from './launcher-network.ts'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { checkGame, checkGameFiles, installedGame, selectSessionTarget, sha256 } from './check-game.ts'
import { checkPlayableProfile, isNativeAbilityProfile, readSession } from './deadworks-session.ts'
import { debug, debugError, loadLauncherDebug } from './launcher-debug.ts'
import { startServerCapture } from './launcher-diagnostics.ts'
import { LauncherError, deadworksExitError, launcherStep, withErrorCode } from './launcher-error.ts'
import { openMatchReport } from './match-report.ts'
import { hostKeyPattern, relayUrl } from './relay/protocol.ts'
import { acquireServerLease } from './server-lease.ts'
import { spawnServer } from './server-process.ts'

function contains(parent: string, path: string): boolean {
  const difference = relative(parent, path)
  return difference === '' || (!isAbsolute(difference) && difference !== '..' && !difference.startsWith('..\\'))
}

const quiet = process.argv.includes('--quiet')
loadLauncherDebug('deadworks-launcher')
let releaseLock: (() => Promise<void>) | undefined
try {
  const args = await launcherStep('DLCR001', () => parseArgs({ options: { match: { type: 'string' }, 'server-root': { type: 'string' },
    steamapps: { type: 'string' }, port: { type: 'string', default: '27079' },
    bind: { type: 'string', default: '127.0.0.1' },
    'wait-clients': { type: 'string' },
    'session-sha256': { type: 'string' },
    'archived-build': { type: 'boolean' }, 'relay-url': { type: 'string' },
    'stop-on-stdin-end': { type: 'boolean' }, quiet: { type: 'boolean' },
    'probe-summons': { type: 'boolean' },
    'probe-roster': { type: 'boolean' },
    'exit-after-probe': { type: 'boolean' } } }).values)
  if (process.platform !== 'win32') throw new LauncherError('DLCR001', 'Hosting requires Windows.')
  if (!args.match || !args['server-root']) throw new LauncherError('DLCR001', 'Missing --match or --server-root.')
  if (!/^\d{1,5}$/.test(args.port) || Number(args.port) < 1024 || Number(args.port) > 65535) {
    throw new LauncherError('DLCR001', 'Invalid UDP port.')
  }
  const address = args.bind
  const relayOrigin = await launcherStep('DLCR200', () => args['relay-url'] === undefined ? undefined : relayUrl(args['relay-url']))
  const relayKey = process.env.DLCR_RELAY_HOST_KEY ?? ''
  if (relayOrigin && (address !== '127.0.0.1' || (relayKey && !hostKeyPattern.test(relayKey)))) {
    throw new LauncherError('DLCR200', 'Relay hosting requires a loopback bind and, when provided, a 64-digit hex DLCR_RELAY_HOST_KEY.')
  }
  const adapter = lanAdapters().find(item => item.address === address)
  const radmin = adapter?.radmin
  if (address !== '127.0.0.1' && !adapter) {
    throw new LauncherError('DLCR001', 'Use loopback, a private IPv4 assigned to this server, or the local Radmin VPN IPv4.')
  }

  const sessionPath = resolve(args.match, 'session.json')
  const { sessionBytes, session, target } = await launcherStep('DLCR111', async () => {
    const sessionBytes = await readFile(sessionPath)
    if (args['session-sha256'] !== undefined && sha256(sessionBytes) !== args['session-sha256'])
      throw new Error('The session changed while preparing client prediction.')
    const session = await readSession(sessionBytes)
    checkPlayableProfile(session.profile)
    const target = selectSessionTarget(session.gameBuild)
    if (session.deadworksVersion !== target.deadworksVersion)
      throw new Error(`Prepare a new session for Deadworks ${target.deadworksVersion}.`)
    return { sessionBytes, session, target }
  })
  const serverRoot = args['server-root']
  const { game, bin, managed } = await launcherStep('DLCR110', async () => {
    const steamGame = args['archived-build'] ? (await installedGame(args.steamapps)).game : await checkGame(args.steamapps, target)
    const installed = await realpath(steamGame)
    const game = await realpath(join(serverRoot, 'game'))
    if (contains(installed, game) || contains(game, installed)) throw new Error('Use an isolated copy outside the Steam game folder.')
    await checkGameFiles(game, target)
    const bin = await realpath(join(game, 'bin', 'win64'))
    const managed = await realpath(join(bin, 'managed'))
    if (!contains(game, bin) || !contains(bin, managed)) throw new Error('Unexpected symlink in the server installation.')
    for (const [file, hash] of Object.entries(target.deadworksFileHashes)) {
      if (sha256(await readFile(join(game, file))) !== hash) throw new Error(`Unexpected Deadworks binary or config: ${file}`)
    }
    return { game, bin, managed }
  })
  const nativeAbilityProfile = isNativeAbilityProfile(session.profile)
  const matchProfile = session.profile === 'match-stats'
  const summonProbe = args['probe-summons'] === true
  const rosterProbe = args['probe-roster'] === true
  if (summonProbe && (!matchProfile || !args['exit-after-probe']))
    throw new LauncherError('DLCR001', '--probe-summons requires a match-stats session and --exit-after-probe.')
  if (rosterProbe && (!matchProfile || !args['exit-after-probe'] || summonProbe))
    throw new LauncherError('DLCR001', '--probe-roster requires a match-stats session and --exit-after-probe, without --probe-summons.')
  const privateMatch = matchProfile && !args['exit-after-probe']
  if (relayOrigin && !privateMatch) throw new LauncherError('DLCR001', 'Relay hosting requires an interactive match-stats session.')
  const trooperProfile = session.profile === 'trooper-stats'
  const neutralProfile = session.profile === 'neutral-stats'
  const itemProfile = session.profile === 'item-stats' || matchProfile
  const nativeNpcProfile = trooperProfile || neutralProfile || session.profile === 'objective-stats' || matchProfile
  const readyMarker = matchProfile ? 'match-stats-session-ready' : nativeAbilityProfile ? 'native-ability-session-ready' :
    nativeNpcProfile ? 'npc-stats-session-ready' : itemProfile ? 'item-stats-session-ready' : null
  const waitForInteractiveReadiness = readyMarker !== null && !args['exit-after-probe']
  if (args['archived-build'] && address !== '127.0.0.1' && !privateMatch) {
    throw new LauncherError('DLCR001', 'Archived LAN access requires an interactive match-stats session.')
  }
  if (args['archived-build'] && !args['exit-after-probe'] && !waitForInteractiveReadiness) {
    throw new LauncherError('DLCR001', 'Use a native ability, NPC or item stats profile for an interactive archived client or add --exit-after-probe.')
  }
  if ((session.profile === 'priest-stats' || session.profile === 'weapon-stats') && address !== '127.0.0.1') {
    throw new LauncherError('DLCR001', 'Stage 1 bot diagnostics use loopback only.')
  }
  if ((nativeAbilityProfile || nativeNpcProfile || itemProfile) && address !== '127.0.0.1' && !privateMatch) {
    throw new LauncherError('DLCR001', 'Experimental native ability, NPC and item stats profiles use loopback only.')
  }
  if (nativeAbilityProfile || nativeNpcProfile || itemProfile) {
    const binary = await launcherStep('DLCR110', () => readFile(join(game, 'citadel/bin/win64/server.dll')))
    if (sha256(binary) !== target.gameServerDllHash)
      throw new LauncherError('DLCR110', `Native profiles require the pinned server binary from build ${target.gameVersion}.`)
  }
  const waitClients = args['wait-clients']
  const waitForObjectives = session.profile === 'objectives' && /^[12]$/.test(waitClients ?? '')
  const matchClients = privateMatch ? waitClients ?? '1' : '0'
  if (waitClients !== undefined && (args['exit-after-probe'] ||
      (!waitForObjectives && !(privateMatch && /^(?:[1-9]|1[0-2])$/.test(matchClients))))) {
    throw new LauncherError('DLCR001', '--wait-clients accepts 1–12 for interactive match-stats or 1–2 for interactive objectives.')
  }
  const pluginOutput = target.gameVersion === '6913' ? 'Release/net10.0' : target.gameVersion + '/net10.0'
  const plugin = fileURLToPath(new URL(`../src/Deadworks/bin/${pluginOutput}/ChaosRoll.dll`, import.meta.url))
  const plugins = join(managed, 'plugins')
  releaseLock = await launcherStep('DLCR101', () => acquireServerLease(bin))
  await launcherStep('DLCR110', async () => {
    await mkdir(plugins, { recursive: true })
    if (!contains(managed, await realpath(plugins))) throw new Error('Plugin directory points outside the server copy.')
    const conflicting = (await readdir(plugins)).find(name => /\.dll$/i.test(name) && name !== 'ChaosRoll.dll')
    if (conflicting) throw new Error(`Remove ${conflicting} from the isolated plugin directory before launching.`)
    const stagedPlugin = join(plugins, `ChaosRoll-${randomUUID()}.tmp`)
    try {
      await copyFile(plugin, stagedPlugin)
      await rename(stagedPlugin, join(plugins, 'ChaosRoll.dll'))
    } finally {
      await rm(stagedPlugin, { force: true })
    }
  })

  const password = randomBytes(12).toString('hex')
  const runId = randomUUID()
  const digest = sha256(sessionBytes)
  const folder = dirname(sessionPath)
  const log = join(folder, `server-${runId}.log`)
  debug('server.log', { path: log, matchId: session.matchId, address, port: args.port, relay: !!relayOrigin })
  const logFile = await open(log, 'wx')
  const report = matchProfile && !summonProbe ? await openMatchReport(join(folder, `report-${runId}.json`), session, digest).catch(async error => {
    await logFile.close()
    throw error
  }) : undefined
  const output = logFile.createWriteStream()
  const relayStop = new AbortController()
  const gameEnv = { ...process.env }
  delete gameEnv.DLCR_RELAY_HOST_KEY
  const capture = privateMatch ? await startServerCapture({
    gameVersion: target.gameVersion,
    route: relayOrigin ? 'relay' : radmin ? 'radmin' : address === '127.0.0.1' ? 'local' : 'lan',
  }, session.matchId) : undefined
  const child = spawnServer(join(bin, 'deadworks.exe'), ['-dedicated', '-console', '-nomaster',
    '-allow_no_lobby_connect', '-ip', address, '+sv_lan', radmin || relayOrigin ? '0' : '1', '+sv_matchmaking_enabled', '0',
    '+sv_password', password, '+hostport', args.port, '+sv_hibernate_when_empty', '0',
    '+tv_citadel_auto_record', '0', '+spec_replay_enable', '0', '+tv_enable', '0',
    '+citadel_upload_replay_enabled', '0', '+map', 'dl_midtown'], {
    ...gameEnv, CHAOS_ROLL_SESSION: sessionPath, CHAOS_ROLL_SESSION_SHA256: digest,
    CHAOS_ROLL_CAPTURE: capture ? '1' : '0',
    CHAOS_ROLL_OBJECTIVE_CLIENTS: waitForObjectives ? waitClients : '0',
    CHAOS_ROLL_WAIT_CLIENTS: matchClients,
    CHAOS_ROLL_SUMMON_PROBE: summonProbe ? '1' : '0',
    CHAOS_ROLL_ROSTER_PROBE: rosterProbe ? '1' : '0',
    CHAOS_ROLL_NPC_PROBE: !rosterProbe && nativeNpcProfile && args['exit-after-probe'] ? '1' : '0',
    CHAOS_ROLL_ITEM_PROBE: !rosterProbe && itemProfile && args['exit-after-probe'] ? '1' : '0',
    CHAOS_ROLL_NATIVE_ABILITY_BOT: nativeAbilityProfile && args['exit-after-probe'] ? '1' : '0',
  })
  const childClosed = new Promise<number | null>((accept, reject) => {
    child.once('error', reject)
    child.once('close', accept)
  })
  let logError: Error | undefined
  const outputClosed = finished(output).catch(cause => {
    logError = new LauncherError('DLCR124', `Could not write ${log}.`, { cause })
    if (child.exitCode === null && child.signalCode === null) child.kill()
  })
  child.stderr.pipe(output, { end: false })
  child.stdout.pipe(output, { end: false })
  let matched = false
  let completed = false
  let passed = false
  let failed = false
  let interrupted = false
  let pending = ''
  let error: Error | undefined
  const deadlineSeconds = args['exit-after-probe'] && matchProfile ? 240 : neutralProfile && args['exit-after-probe'] ? 180 : 90
  const bootDeadline = setTimeout(() => {
    error = new LauncherError('DLCR121', `Deadworks timed out after ${deadlineSeconds} seconds. Log: ${log}`)
    child.kill()
  }, deadlineSeconds * 1000)
  const interrupt = () => {
    interrupted = true
    child.kill()
  }
  const printClientAddress = () => console.log(`${args.quiet ? '' : 'Client: '}password ${password}; connect ${address}:${args.port}`)
  async function publishRelay(origin: URL): Promise<void> {
    debug('server.relay-register', { origin: origin.origin })
    const { maintainRelay } = await import('./relay/host.ts')
    await maintainRelay(origin, relayKey, Number(args.port), password, relayStop.signal, state => {
      if (typeof state === 'string') {
        debug('server.relay-' + state)
        console.log('Relay: ' + state)
      } else {
        debug('server.relay-ready', { port: state.port })
        console.log(`Code: ${state.code}`)
      }
    })
  }
  process.once('SIGINT', interrupt)
  process.once('SIGHUP', interrupt)
  if (args['stop-on-stdin-end']) process.stdin.once('end', interrupt).resume()
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      capture?.observe(line)
      const actualPort = /Network socket 'server' opened on port (\d+)/.exec(line)?.[1]
      if (actualPort && Number(actualPort) !== Number(args.port)) {
        error ??= new LauncherError('DLCR124', `UDP-порт ${args.port} недоступен. Выберите другой через --port. Журнал: ${log}`)
        child.kill()
        return
      }
      const marker = line.indexOf('[ChaosRoll] ')
      if (marker === -1) continue
      const message = line.slice(marker).trimEnd()
      const diagnosticFailed = message.includes('diagnostic-failed')
      if (!quiet) console.log(message)
      if (message.includes(`session-loaded match=${session.matchId} `)) matched = true
      if (diagnosticFailed || message.startsWith('[ChaosRoll] state=')) debug('server.event', { message })
      if (matched) report?.observe(message)
      if (matched && message.startsWith(`[ChaosRoll] match-result match=${session.matchId} `)) completed = true
      if (diagnosticFailed) {
        failed = true
        error ??= new LauncherError('DLCR124', `Deadworks diagnostic failed. Log: ${log}`)
        child.kill()
        continue
      }
      if (matched && privateMatch && message === '[ChaosRoll] state=Abandoned') {
        error ??= new LauncherError('DLCR120', `Match abandoned. Log: ${log}`)
        child.kill()
        continue
      }
      if (matched && waitForObjectives && message.endsWith(`objective-awaiting-clients required=${waitClients}`)) clearTimeout(bootDeadline)
      if (matched && (message.endsWith(`diagnostic-complete profile=${session.profile}`) ||
          (waitForInteractiveReadiness && message.endsWith(readyMarker)))) {
        if (waitForInteractiveReadiness && !passed) {
          debug('server.ready', { matchId: session.matchId })
          printClientAddress()
          if (relayOrigin) {
            void publishRelay(relayOrigin).catch(cause => {
              if (relayStop.signal.aborted || interrupted) return
              error ??= withErrorCode('DLCR203', cause)
              child.kill()
            })
          }
        }
        passed = true
        clearTimeout(bootDeadline)
        if (args['exit-after-probe']) child.kill()
      }
    }
  })
  if (!args.quiet) console.log(`Server log ${log}`)
  if (!args['exit-after-probe'] && !waitForInteractiveReadiness) printClientAddress()
  let code: number | null
  try {
    code = await childClosed
    if (privateMatch && passed && !completed && !interrupted && code === 0)
      error ??= new LauncherError('DLCR124', `Deadworks завершился без результата матча (код 0). Журнал: ${log}`)
  } catch (cause) {
    failed = true
    throw withErrorCode('DLCR124', cause)
  } finally {
    debug('server.exit', { code: child.exitCode, signal: child.signalCode, ready: passed, interrupted })
    relayStop.abort()
    clearTimeout(bootDeadline)
    process.off('SIGINT', interrupt)
    process.off('SIGHUP', interrupt)
    if (args['stop-on-stdin-end']) process.stdin.off('end', interrupt).pause()
    output.end()
    await outputClosed
    const outcome = { code: child.exitCode, signal: child.signalCode,
      failed: failed || !!error || !!logError || (!interrupted && (!passed || (!args['exit-after-probe'] && child.exitCode !== 0))) }
    await report?.finish(outcome)
    await capture?.finish(outcome)
  }
  if (logError) throw logError
  if (error) throw error
  if (failed || (!interrupted && (!passed || (!args['exit-after-probe'] && code !== 0)))) {
    throw deadworksExitError(code, log)
  }
} catch (cause) {
  debugError('server.failed', cause)
  if (!quiet) throw cause
  console.error(withErrorCode('DLCR999', cause).message)
  process.exitCode = 1
} finally {
  await releaseLock?.()
}
