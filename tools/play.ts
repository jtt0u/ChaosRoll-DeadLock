import { execFile, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify, styleText } from 'node:util'
import release from '../package.json' with { type: 'json' }
import { launcherGameVersion, selectGameTarget, sha256 } from './check-game.ts'
import { prepareHudClient } from './client-hud.ts'
import { advertiseLanMatch, connectToLanMatch, discoverLanMatches, isLanHostAddress, lanDiscoveryPort, listLanMatches, type LanMatch, type LanOffer } from './lan-discovery.ts'
import { debug, debugEnabled, debugError, debugLogPath, loadLauncherDebug } from './launcher-debug.ts'
import { LauncherError, launcherStep, withErrorCode } from './launcher-error.ts'
import { loadLanguage, text } from './launcher-language.ts'
import { lanAdapterLabel, lanAdapters, serverAddress, type LanAdapter } from './launcher-network.ts'
import { defaultArchiveOnSteamVolume, setupPlan, steamLibrary } from './launcher-setup.ts'
import { ask, Back, backToMenu, choose, chooseRules, confirmEndDeadworks, Exit, launcherTitle, openTerminal, operation, screen, settings, terminal, type FindClient } from './launcher-ui.ts'
import { connectionCommand, isConnection, isLauncherVersion, launcherHeader, normalizeCode, parseConnectionCommand, relayUrl } from './relay/protocol.ts'
import { endRunningServer, findRunningServer } from './server-lease.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const exec = promisify(execFile)
const hostModes = ['host', 'local', 'lan'] as const
const guestModes = ['join', 'join-lan'] as const
const modes = [...guestModes, ...hostModes] as const
const labels = {
  join: 'joinByCode',
  'join-lan': 'joinLan',
  local: 'solo',
  host: 'hostByCode',
} as const
type Mode = typeof modes[number]
type Operation = ReturnType<typeof operation>

// In the Windows EXE, losing the owner closes the pipe to start-match even
// when Windows does not deliver a console signal to this Node process.
const launcherPid = Number(process.env.DLCR_LAUNCHER_PARENT_PID)
if (process.platform === 'win32' && launcherPid > 0 && launcherPid === process.ppid) {
  setInterval(() => {
    try { process.kill(launcherPid, 0) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') process.exit(0) }
  }, 500).unref()
}

function modeLabel(mode: Mode) {
  return mode === 'lan' ? 'LAN' : text(labels[mode])
}

function parse() {
  return parseArgs({ options: {
    help: { type: 'boolean' }, mode: { type: 'string' }, code: { type: 'string' }, 'relay-url': { type: 'string' },
    'server-root': { type: 'string' }, 'game-version': { type: 'string', default: launcherGameVersion }, match: { type: 'string' },
    'wait-clients': { type: 'string' }, steamapps: { type: 'string' }, port: { type: 'string' }, bind: { type: 'string' },
    'archived-build': { type: 'boolean' }, setup: { type: 'boolean' },
  } }).values
}
type Args = ReturnType<typeof parse>

function defaultServerRoot(version: string) {
  if (version === '6913') return join(root, '.modlock', 'deadworks-check', 'objectives-6913')
  const local = process.env.LOCALAPPDATA
  if ((version === '6965' || version === launcherGameVersion) && local) return join(local, 'ChaosRoll-' + version)
}

async function relayOrigin(args: Args) {
  let origin = args['relay-url'] ?? process.env.DLCR_RELAY_URL
  if (!origin) {
    origin = (await readFile(join(root, 'config', 'relay-url.txt'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })).trim()
    if (!origin && terminal) origin = await ask(text('relayUrl'), /^[\x21-\x7e]$/, 256)
  }
  if (!origin) throw new LauncherError('DLCR200', text('relayUrlRequired'))
  return launcherStep('DLCR200', () => relayUrl(origin))
}

function matchCode(code: string) {
  try { return normalizeCode(code) }
  catch { throw new LauncherError('DLCR201', text('matchCodeInvalid')) }
}

function requireSameLauncher(hostVersion: unknown) {
  if (hostVersion === release.version) return
  throw new LauncherError('DLCR208', isLauncherVersion(hostVersion)
    ? text('launcherMismatch', release.version, hostVersion) : text('launcherUnknown', release.version))
}

async function joinRoom(relay: URL, code: string, op: Operation) {
  const normalized = matchCode(code)
  op.pending(text('findingMatch'))
  debug('relay.lookup', { origin: relay.origin })
  const response = await fetch(new URL('/v1/join', relay), {
    method: 'POST', headers: { 'Content-Type': 'application/json', [launcherHeader]: release.version },
    body: JSON.stringify({ code: normalized }), redirect: 'error',
    signal: AbortSignal.any([op.signal, AbortSignal.timeout(8000)]),
  }).catch(error => {
    throw new LauncherError('DLCR203', text('relayUnreachable'), { cause: error })
  })
  debug('relay.response', { status: response.status })
  if (response.status === 404) throw new LauncherError('DLCR202', text('relayMatchMissing'))
  if (response.status === 429) throw new LauncherError('DLCR206', text('tooManyAttempts'))
  if (response.status === 409) {
    const conflict = await launcherStep('DLCR205', () => response.json())
    if (conflict?.error === 'DLCR208') requireSameLauncher(conflict.launcherVersion)
  }
  if (!response.ok) throw new LauncherError('DLCR203', text('relayError') + ` (HTTP ${response.status}).`)
  const info: unknown = await launcherStep('DLCR205', () => response.json())
  if (!isConnection(info)) throw new LauncherError('DLCR205', text('relayInvalidResponse'))
  requireSameLauncher('launcherVersion' in info ? info.launcherVersion : undefined)
  op.clear()
  return connectionCommand(info)
}

async function joinLan(args: Args) {
  const missing = text('lanCodeMissing')
  const back = text('back')
  const enterCode = text('enterLanCode')
  const adapters = lanAdapters()

  async function search<T>(title: string, query: (signal: AbortSignal) => Promise<T>) {
    const op = operation()
    try {
      op.pending(title)
      return await query(op.signal)
    } catch (error) {
      if (op.signal.aborted) throw new Back()
      throw error
    } finally { op.close() }
  }

  function connected(match: LanOffer) {
    requireSameLauncher(match.launcherVersion)
    if (!isConnection(match)) throw new LauncherError('DLCR207', missing)
    if (match.version !== args['game-version']) {
      throw new LauncherError('DLCR110', text('hostVersion', match.version))
    }
    debug('lan.guest.found', { address: match.address, port: match.port })
    if (terminal) screen(text('matchFound'))
    const command = connectionCommand(match)
    if (!terminal) console.log(command)
    return command
  }

  function findByCode(code: string, address?: string) {
    debug('lan.guest.search-code', { address, port: lanDiscoveryPort })
    return search(text('findingLanCode'),
      signal => discoverLanMatches(code, adapters, signal, { address }))
  }

  async function selectByCode(matches: LanOffer[]) {
    if (matches.length <= 1) return matches[0]
    if (!terminal) throw new LauncherError('DLCR207', 'Several LAN matches share this code.')
    const index = await choose(text('chooseHostAddress'),
      [...matches.map(match => `${match.address}:${match.port}`), back])
    if (index === matches.length) throw new Back()
    return matches[index]
  }

  let code: string | undefined
  let reason = text('lanGamesMissing')
  if (args.code !== undefined || !terminal) {
    const manual = terminal && parseConnectionCommand(args.code ?? '')
    if (manual) return connectionCommand(manual)
    code = matchCode(args.code ?? '')
    const match = await selectByCode(await findByCode(code))
    if (match) return connected(match)
    if (!terminal) throw new LauncherError('DLCR207', missing + '.')
    reason = missing
  } else {
    debug('lan.guest.browse', { port: lanDiscoveryPort })
    const matches = await search(text('findingLanGames'),
      signal => listLanMatches(adapters, signal))
    matches.sort((first, second) => first.name.localeCompare(second.name) || first.address.localeCompare(second.address))
    if (matches.length) {
      const selected = await choose(text('lanGames'),
        [...matches.map(match => `${match.name}  ${match.address}:${match.port}  ·  ${match.version}`), enterCode, back])
      if (selected === matches.length + 1) throw new Back()
      const lobby = matches[selected]
      if (lobby) {
        requireSameLauncher(lobby.launcherVersion)
        screen(modeLabel('join-lan'))
        const match = await search(text('requestingMatch'),
          signal => connectToLanMatch(lobby.address, adapters, signal, { gamePort: lobby.port }))
        if (match) return connected(match)
        reason = text('lanGameUnresponsive')
      } else {
        reason = enterCode
      }
    }

    while (true) {
      screen(reason)
      console.log(text('skipCodeForIp'))
      const input = await ask(text('codeFromHost'), /^\d$/, 4)
      if (!input) break
      if (input.length !== 4) {
        reason = text('lanCodeFourDigits')
        continue
      }
      code = input
      const match = await selectByCode(await findByCode(code))
      if (match) return connected(match)
      reason = missing
      break
    }
  }

  while (true) {
    screen(reason)
    console.log(text('skipIpForF7'))
    const address = await ask(text('hostIpv4'), /^[0-9.]$/, 15)
    if (!address) break
    if (!isLanHostAddress(address)) {
      reason = text('localIpv4Required')
      continue
    }
    debug('lan.guest.direct', { address, port: lanDiscoveryPort })
    const match = await search(text('findingHostIp'),
      signal => connectToLanMatch(address, adapters, signal))
    if (match) return connected(match)
    if (code) {
      const legacy = (await findByCode(code, address))[0]
      if (legacy) return connected(legacy)
    }
    reason = text('hostIpUnresponsive')
  }
  screen(text('manualLanConnection'))
  const command = await ask(text('f7Command'), /^[\x20-\x7e]$/, 96, '', true)
  const target = parseConnectionCommand(command)
  if (!target) throw new LauncherError('DLCR001', text('f7FullCommandRequired'))
  return connectionCommand(target)
}

type ServerControls = { relay: boolean; lan?: LanAdapter; version: LanMatch['version']; findClient: FindClient; drawHeader: () => void }

async function runServer(argv: string[], env: NodeJS.ProcessEnv, op: Operation,
  { relay, lan, version, findClient, drawHeader }: ServerControls) {
  op.signal.throwIfAborted()
  op.pending(text('startingDeadworks'))
  const child = spawn(process.execPath, ['tools/start-match.ts', ...argv, '--stop-on-stdin-end', '--quiet'],
    { cwd: root, env, stdio: 'pipe', windowsHide: true })
  debug('host.server-process', { pid: child.pid, relay })
  const discovery = new AbortController()
  const stop = () => { discovery.abort(); child.stdin.end() }
  child.stdin.on('error', () => {})
  op.signal.addEventListener('abort', stop, { once: true })
  let command: string | undefined
  let ready = false
  let details = ''
  function announce(code?: string, warning?: string) {
    if (!command || op.signal.aborted || discovery.signal.aborted) return
    op.clear()
    ready = true
    if (!terminal && code) console.log(`Code: ${code}`)
    if (!terminal && warning) console.warn(warning)
    op.ready(command, findClient, () => {
      drawHeader()
      if (code) console.log('  ' + text('matchCode') + '  ' + styleText(['bold', 'cyan'], code) + '\n')
      if (warning) console.log('  ' + warning + '\n')
    }, { gameVersion: version, route: relay ? 'relay' : lan?.radmin ? 'radmin' : lan ? 'lan' : 'local' })
  }
  child.stderr.setEncoding('utf8').on('data', chunk => { details = (details + chunk).slice(-4096) })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    if (op.signal.aborted) return
    if (line.startsWith('password ')) {
      command = line
      if (!terminal) console.log(line)
      if (relay) {
        op.pending(text('gettingMatchCode'))
        return
      }
      const target = lan && parseConnectionCommand(command)
      if (lan && target) {
        op.pending(text('preparingLanDiscovery'))
        void advertiseLanMatch(lan, { ...target, version }, discovery.signal).then(result => announce(result.code), error => {
          if (discovery.signal.aborted) return
          debugError('lan.host.discovery-failed', error)
          announce(undefined, text('lanDiscoveryUnavailable', lanDiscoveryPort))
        })
      } else announce()
    } else if (relay && line.startsWith('Code: ')) {
      announce(line.slice(6), ready ? text('relayRestored') : undefined)
    } else if (relay && ready && line === 'Relay: reconnecting') {
      announce(undefined, '[DLCR203] ' + text('relayReconnecting'))
    } else if (relay && ready && line === 'Relay: offline') {
      announce(undefined, '[DLCR203] ' + text('relayOffline'))
    }
  })
  try {
    const status = await new Promise<number | null>((accept, reject) => {
      child.once('error', reject)
      child.once('close', accept)
    })
    debug('host.server-closed', { status, ready, cancelled: op.signal.aborted })
    op.clear()
    if (!op.signal.aborted && (status !== 0 || !ready)) {
      const reason = details.trim() || text('serverExited', status)
      if (/^\[DLCR\d{3}\] /.test(reason)) throw new Error(reason)
      throw new LauncherError('DLCR124', reason)
    }
    if (details.trim() && !op.signal.aborted) console.error(details.trim())
    if (terminal) console.log('\n  ' + text('serverStopped'))
  } finally {
    discovery.abort()
    op.signal.removeEventListener('abort', stop)
    child.stdin.destroy()
    lines.close()
  }
}

async function recoverBusyServer(error: unknown, serverRoot: string) {
  if (!terminal || !(error instanceof Error) || !error.message.startsWith('[DLCR100] ')) throw error
  const pid = /\(PID (\d+)\)/.exec(error.message)?.[1]
  const server = await findRunningServer(serverRoot, pid)
  if (!server) throw error
  showError(pid ? error : new LauncherError('DLCR100', `${text('deadworksAlreadyRunning')} (PID ${server.pid}).`))
  if (!await confirmEndDeadworks()) throw new Back()
  try {
    await endRunningServer(server)
  } catch (cause) {
    throw new LauncherError('DLCR100', text('deadworksStopFailed'), { cause })
  }
}

async function host(args: Args, mode: Mode, relay?: URL) {
  if (process.platform !== 'win32') throw new LauncherError('DLCR001', 'Hosting requires Windows.')
  const version = args['game-version']
  const portable = process.env.DLCR_PORTABLE === '1'
  if (portable && version !== launcherGameVersion && !(version === '6965' && args['archived-build']))
    throw new LauncherError('DLCR110', text('supportedServerBuild', launcherGameVersion))
  if (version !== '6913' && version !== '6965' && version !== launcherGameVersion) throw new LauncherError('DLCR110', 'Supported game versions: 6913, 6965 and 6968.')
  const local = process.env.LOCALAPPDATA
  const defaultServer = defaultServerRoot(version)
  const requestedServer = args['server-root'] ?? process.env.DLCR_SERVER_ROOT
  const initialServer = requestedServer ?? defaultServer
  if (!initialServer) throw new LauncherError('DLCR110', 'Missing --server-root.')
  let bind = args.bind
  const adapters = mode === 'lan' ? lanAdapters() : undefined
  if (adapters && !bind && terminal) {
    if (adapters.length) {
      const title = text('playerNetwork')
      const index = await choose(title, adapters.map(a => lanAdapterLabel(a.name) + '  ·  ' + a.address))
      bind = adapters[index].address
      screen(modeLabel(mode))
    }
  }
  const address = serverAddress(mode, bind, adapters)
  const players = mode === 'local' ? '1' : '2'
  const wait = args['wait-clients'] ?? (terminal && !args.mode && mode !== 'local'
    ? await ask(text('playerCountPrompt'), /^\d$/, 2, players) : players)
  if (!/^(?:[1-9]|1[0-2])$/.test(wait))
    throw new LauncherError('DLCR001', text('playerCountInvalid'))
  if (args.port !== undefined && (!/^\d{1,5}$/.test(args.port) || +args.port < 1024 || +args.port > 65535))
    throw new LauncherError('DLCR001', text('portInvalid'))
  const defaultRules = Number(wait) >= 2 ? 'Balance' : 'Random'
  const rules = args.match ? undefined : terminal ? await chooseRules(defaultRules) : defaultRules
  if (terminal && rules) screen(modeLabel(mode))
  const library = args.steamapps ? resolve(args.steamapps) : await steamLibrary()
  const target = selectGameTarget(version)
  const setup = version !== '6913' && (portable || args.setup)
  const serverRoot = setup && !requestedServer
    ? await launcherStep('DLCR110', () => defaultArchiveOnSteamVolume(initialServer, library)) : initialServer
  const plan = setup && local
    ? await setupPlan(resolve(serverRoot), join(local, 'ChaosRoll'), !requestedServer || serverRoot === defaultServer, target) : undefined
  debug('host.configuration', { mode, version, library, serverRoot, address, wait, rules, port: args.port ?? '27079' })
  if (plan?.steps.length && !args.setup) {
    const steps = plan.steps.join('\n  • ')
    if (!terminal) throw new LauncherError('DLCR110', text('setupFlagRequired') + ' ' + steps)
    const title = text('serverSetup') + '\n\n  • ' + steps
    if (await choose(title, [text('continue'), text('back')], 1)) throw new Back()
    screen(modeLabel(mode))
  }
  const op = operation()
  const showPlayers = () => console.log(styleText('gray', `  ${text('players')}: ${wait}${rules ? '  ·  ' + rules : ''}\n`))
  const drawHeader = () => {
    screen(modeLabel(mode))
    showPlayers()
  }
  try {
    if (terminal) showPlayers()
    const env = plan?.env ?? process.env
    await launcherStep('DLCR110', () => plan?.install(library, op.signal, op.pending))
    const archivedBuild = args['archived-build']
    let match = args.match
    if (!match) {
      op.pending(text('preparingMatch'))
      const generated = await exec(process.execPath, [
        'tools/prepare-match.ts', '--profile', 'match-stats', '--game-version', version,
        ...(rules === 'Balance' ? ['--team-balance'] : []),
        '--server-root', resolve(serverRoot), '--quiet',
      ], { cwd: root, env, signal: op.signal, windowsHide: true }).catch(error => {
        const message = error.stderr?.trim()
        if (/^\[DLCR\d{3}\] /.test(message)) throw new Error(message)
        throw new LauncherError('DLCR111', message || error.message)
      })
      match = generated.stdout.trim()
      if (!isAbsolute(match)) throw new LauncherError('DLCR111', 'Invalid session path.')
    }
    // The server validates this exact session against the seed before enabling G.
    const prediction = portable && plan ? await launcherStep('DLCR111', async () => {
      const session = await readFile(join(resolve(match), 'session.json'))
      if (![9, 10].includes(JSON.parse(session.toString('utf8')).globalStats?.rollVersion)) return
      return { session, runtime: plan.env.DOTNET_ROOT }
    }) : undefined
    const serverArgs = [
      '--server-root', resolve(serverRoot), '--match', resolve(match), '--bind', address,
      ...(prediction ? ['--session-sha256', sha256(prediction.session)] : []),
      '--wait-clients', wait, '--steamapps', library,
      ...(args.port ? ['--port', args.port] : []),
      ...(archivedBuild ? ['--archived-build'] : []),
      ...(relay ? ['--relay-url', relay.href] : []),
    ]
    const controls: ServerControls = { relay: !!relay, lan: adapters?.find(adapter => adapter.address === address),
      version, drawHeader, findClient: signal => prepareHudClient(target,
        { archive: serverRoot, steamapps: library, archivedBuild, prediction }, signal) }
    try {
      await runServer(serverArgs, env, op, controls)
    } catch (error) {
      op.signal.throwIfAborted()
      await recoverBusyServer(error, serverRoot)
      await runServer(serverArgs, env, op, controls)
    }
  } catch (error) {
    if (!op.signal.aborted) throw error
  } finally {
    op.close()
  }
  if (op.signal.aborted) throw new Back()
}

async function run(args: Args, mode: Mode) {
  debug('launcher.action', { mode, version: args['game-version'] })
  if (terminal) screen(modeLabel(mode))
  if (mode === 'join-lan') return joinLan(args)
  if (mode !== 'join') {
    await host(args, mode, mode === 'host' ? await relayOrigin(args) : undefined)
    return
  }
  if (args.bind) throw new LauncherError('DLCR001', text('bindHostOnly'))
  const relay = await relayOrigin(args)
  const code = args.code ?? (terminal ? await ask(text('matchCode'), /^\d$/, 5) : '')
  const op = operation()
  try {
    const command = await joinRoom(relay, code, op)
    if (!terminal) console.log(command)
    return command
  } catch (error) {
    if (op.signal.aborted) throw new Back()
    throw error
  } finally {
    op.close()
  }
}

function showError(error: unknown) {
  debugError('launcher.action-failed', error)
  const message = error instanceof Error && /^\[DLCR\d{3}\] /.test(error.message) ? error.message : withErrorCode('DLCR999', error).message
  if (terminal) {
    console.error('\n  ' + styleText('red', text('error')) + '  ' + message)
    if (debugEnabled()) console.error(`  ${text('debugLog')}  ${debugLogPath()}`)
  }
  else console.error(message)
}

async function runFromMenu(args: Args, mode: Mode) {
  let command: string | undefined
  try {
    command = await run(args, mode)
  } catch (error) {
    if (error instanceof Back) return
    if (error instanceof Exit) throw error
    showError(error)
  }
  await backToMenu({ command, findClient: joinClientFinder(args, command),
    diagnostics: { gameVersion: args['game-version'], route: mode === 'join' ? 'relay' : 'lan' },
  }).catch(error => { if (!(error instanceof Back)) throw error })
}

function joinClientFinder(args: Args, command?: string) {
  if (!command || process.platform !== 'win32') return
  const version = args['game-version']
  const serverRoot = args['server-root'] ?? process.env.DLCR_SERVER_ROOT ?? defaultServerRoot(version)
  return async (signal: AbortSignal) => {
    const target = await launcherStep('DLCR110', () => selectGameTarget(version))
    return prepareHudClient(target, { archive: serverRoot, steamapps: args.steamapps, guest: true }, signal)
  }
}

async function modeMenu(args: Args, title: string, modes: readonly Mode[]) {
  const options = [...modes.map(modeLabel), text('back')]
  let selected = 0
  while (true) {
    selected = await choose(title, options, selected)
    if (selected === modes.length) return
    await runFromMenu(args, modes[selected])
  }
}

async function play() {
  loadLauncherDebug('launcher')
  process.once('exit', code => debug('launcher.exit', { code }))
  await loadLanguage()
  const args = await launcherStep('DLCR001', parse)
  if (args.help) {
    console.log(`${launcherTitle}
  ChaosRollLauncher.exe                              ${text('menu')}
  ChaosRollLauncher.exe --code 0042                  ${modeLabel('join')}
  ChaosRollLauncher.exe --mode join-lan --code 0042  ${modeLabel('join-lan')}
  ChaosRollLauncher.exe --mode local                 ${modeLabel('local')}
  ChaosRollLauncher.exe --mode lan --bind 192.168.1.5 --wait-clients 2  ${modeLabel('lan')}
  ChaosRollLauncher.exe --mode host                  ${modeLabel('host')}

  ${process.env.DLCR_PORTABLE === '1' ? '--update                ' + text('updateNow') + '\n  ' : ''}--setup                 ${text('setupHelp', launcherGameVersion)}
  --steamapps PATH        ${text('steamLibrary')}
  --server-root PATH      ${text('preparedServerDirectory')}
  --port PORT             ${text('udpPort')} (27079)
  --wait-clients N        ${text('playerCountHelp')}
  --relay-url URL         ${text('relayUrl')}
  --mode join --code CODE ${text('joinCodeHelp')}

  ${text('sourceHelp')}`)
    return
  }
  const mode = args.mode ?? (args.code !== undefined ? 'join' : undefined)
  if ((mode !== undefined && !modes.includes(mode as Mode)) || (!mode && !terminal))
    throw new LauncherError('DLCR001', text('modeRequired'))
  const close = terminal ? openTerminal() : undefined
  try {
    if (mode) {
      const command = await run(args, mode as Mode)
      if (terminal && command)
        await backToMenu({ command, findClient: joinClientFinder(args, command), label: text('closeLauncher'),
          diagnostics: { gameVersion: args['game-version'], route: mode === 'join' ? 'relay' : 'lan' } })
      return
    }
    let selected = 0
    while (true) {
      const options = [
        { action: 'joinMenu', label: text('join') },
        { action: 'hostMenu', label: text('host') },
        { action: 'settings', label: text('settings') },
        { action: 'exit', label: text('exit'), color: 'red' },
      ] as const
      selected = await choose(text('chooseAction'), options, selected)
      const { action, label } = options[selected]
      if (action === 'exit') return
      try {
        if (action === 'settings') await settings(args['game-version'], args.steamapps)
        else await modeMenu(args, label, action === 'joinMenu' ? guestModes : hostModes)
      } catch (error) {
        if (error instanceof Back) continue
        if (error instanceof Exit) return
        showError(error)
        await backToMenu().catch(error => { if (!(error instanceof Back)) throw error })
      }
    }
  } finally {
    close?.()
  }
}

try {
  await play()
} catch (error) {
  if (!(error instanceof Back || error instanceof Exit)) {
    showError(error)
    process.exitCode = 1
  }
}
