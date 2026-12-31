import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { emitKeypressEvents, type Key } from 'node:readline'
import { stdin, stdout } from 'node:process'
import { promisify, styleText } from 'node:util'
import release from '../package.json' with { type: 'json' }
import { clientHasRecordingHud } from './client-hud.ts'
import { launcherCleanupTargets, scheduleLauncherCleanup } from './launcher-cleanup.ts'
import { debug, debugDirectory, debugEnabled, debugError, debugLogPath, setLauncherDebug } from './launcher-debug.ts'
import { captureDirectory, clientConsoleBaseline, diagnosticCaptureEnabled, diagnosticMarkerCommand, latestCapture,
  setDiagnosticCapture, startClientCapture, type DiagnosticContext } from './launcher-diagnostics.ts'
import { language, languageNames, languageOptions, preferencesDirectory, saveLanguage, text } from './launcher-language.ts'
import { lanAdapters } from './launcher-network.ts'
import { steamArchiveParent } from './launcher-setup.ts'
import { parseConnectionCommand } from './relay/protocol.ts'

export const terminal = !!(stdin.isTTY && stdout.isTTY)
export const launcherTitle = `Chaos Roll v${release.version}`
const accent = (text: string) => styleText(['cyan', 'bold'], text)
const muted = (text: string) => styleText('gray', text)
const write = (value: string) => stdout.write(value)
const clearLine = '\r\x1b[2K'
const divider = '─'.repeat(38)
const exec = promisify(execFile)

export class Back extends Error {}
export class Exit extends Error {}

type MenuOption = string | { label: string; color?: 'red' }

export function screen(title: string) {
  const name = launcherTitle
  const credit = 'by Jttou'
  const padding = Math.max(1, Math.min(divider.length, stdout.columns - 2 || divider.length) - name.length - credit.length)
  write(`\x1b[2J\x1b[H\n  ${accent(name)}${' '.repeat(padding)}${styleText(['gray', 'dim'], credit)}\n  ${muted(divider)}\n\n  ${styleText('bold', title)}\n\n`)
}

export function openTerminal() {
  const raw = stdin.isRaw
  emitKeypressEvents(stdin)
  stdin.setRawMode(true).resume()
  write('\x1b[?25l')
  return () => {
    write('\x1b[?25h')
    stdin.setRawMode(raw).pause()
  }
}

function cancelKey(key: Key) {
  return key.name === 'escape' || (key.ctrl && key.name === 'c')
}

function readKeys<T>(handle: (key: Key) => T | undefined, backspaceGoesBack = () => true): Promise<T> {
  return new Promise((resolve, reject) => {
    function close() {
      stdin.off('keypress', press).off('end', end)
    }
    function end() {
      close()
      reject(new Exit())
    }
    function press(_: string, key: Key) {
      if (cancelKey(key) || (key.name === 'backspace' && backspaceGoesBack())) {
        close()
        reject(new Back())
        return
      }
      const result = handle(key)
      if (result !== undefined) {
        close()
        resolve(result)
      }
    }
    stdin.on('keypress', press).once('end', end)
  })
}

function softRed(row: string) {
  const red = styleText('redBright', row)
  return red !== row && stdout.hasColors?.(16_777_216) ? `\x1b[38;2;232;139;139m${row}\x1b[39m` : red
}

function menuDigit(key: Key, count: number) {
  const digit = key.sequence || key.name || ''
  if (!key.ctrl && !key.meta && /^[1-9]$/.test(digit) && Number(digit) <= count) return Number(digit) - 1
}

export async function choose(title: string, options: readonly MenuOption[], initial = 0) {
  let index = initial
  function draw() {
    screen(title)
    for (const [i, option] of options.entries()) {
      const { label, color } = typeof option === 'string' ? { label: option } : option
      const row = `${i < 9 ? i + 1 : ' '}  ${label}`
      const active = index === i
      const marker = active ? accent('  › ') : '    '
      const styled = color ? softRed(active ? styleText('bold', row) : row) : active ? accent(row) : row
      console.log(marker + styled)
    }
    console.log(muted('\n    ↑ ↓  Enter'))
  }
  draw()
  return readKeys(key => {
    if (key.name === 'return') return index
    if (key.name !== 'up' && key.name !== 'down') return menuDigit(key, options.length)
    index = (index + (key.name === 'up' ? -1 : 1) + options.length) % options.length
    draw()
  })
}

export async function chooseRules(initial: 'Random' | 'Balance') {
  const rules = ['Balance', 'Random'] as const
  let selected = rules.indexOf(initial)
  function draw() {
    screen(text('rulesPrompt'))
    const buttons = rules.map((name, i) => {
      const label = `${i + 1}  ${name}`
      return i === selected
        ? accent('› [ ') + styleText('bold', label) + accent(' ]')
        : `    ${label}  `
    })
    console.log('  ' + buttons.join('    ') + '\n')
    console.log('  ' + text(rules[selected] === 'Balance' ? 'balancedRules' : 'randomRules'))
    console.log(muted(`\n  ← →  Enter    ·    1 / 2    ·    Esc  ${text('back')}`))
  }
  draw()
  return readKeys(key => {
    if (key.name === 'return') return rules[selected]
    const digit = menuDigit(key, rules.length)
    if (digit !== undefined) return rules[digit]
    const next = key.name === 'left' ? 0 : key.name === 'right' ? 1 : selected
    if (next === selected) return
    selected = next
    draw()
  })
}

export async function ask(label: string, pattern: RegExp, limit: number, fallback = '', hidden = false) {
  let value = ''
  const displayed = (value: string) => hidden ? '•'.repeat(Math.min(24, value.length)) : value
  const draw = () => write(clearLine + '  ' + label + '  ' + accent(displayed(value)) + muted('▏'))
  draw()
  const answer = await readKeys(key => {
    if (key.name === 'return') return value || fallback
    if (key.name === 'backspace') value = value.slice(0, -1)
    else if (value.length < limit && key.sequence && pattern.test(key.sequence)) value += key.sequence
    else return
    draw()
  }, () => value === '')
  write(clearLine + '  ' + label + '  ' + accent(displayed(answer)) + '\n\n')
  return answer
}

const canCopy = process.platform === 'win32'

function copyCommand(command: string) {
  const clip = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'clip.exe')
  const result = spawnSync(clip, [], { input: command, timeout: 2000, windowsHide: true })
  const resultLabel = result.status === 0 ? text('commandCopied')
    : text('copyCommandManually')
  write(clearLine + muted('  ' + resultLabel))
}

export type FindClient = (signal: AbortSignal) => Promise<string>

function connectionKeys(command: string, findClient?: FindClient, redrawHeader?: () => void, diagnostics?: DiagnosticContext) {
  const gameHint = text('startGameHint')
  const controller = new AbortController()
  const startingHint = accent(text('startingDeadlock'))
  let starting = false
  let revealed = false
  function refresh(header?: () => void) {
    redrawHeader = header
    revealed = false
    redrawHeader?.()
    console.log()
    if (findClient) console.log(gameHint + '\n')
    console.log(muted(canCopy ? text('showAndCopyCommand') : text('showCommand')))
    if (redrawHeader) console.log(muted(`  Esc / Ctrl+C  ${text('stopServer')}`))
    if (starting) console.log('\n' + startingHint)
  }
  refresh(redrawHeader)
  function handle(key: Key) {
    if (key.ctrl) return
    const sequence = key.sequence ?? ''
    if (findClient && /^[gп]$/i.test(sequence)) {
      if (starting) return
      starting = true
      debug('client.launch-requested')
      console.log('\n' + startingHint)
      void openGame(findClient, command, controller.signal, diagnostics).catch(error => {
        if (!controller.signal.aborted) {
          debugError('client.launch-failed', error)
          console.error(error instanceof Error ? error.message : error)
          if (debugEnabled()) console.log(`  ${text('debugLog')}  ${debugLogPath()}`)
        }
      }).finally(() => { starting = false })
    } else if (/^[cс]$/i.test(sequence)) {
      const redraw = !revealed && redrawHeader !== undefined
      if (!revealed) {
        if (redrawHeader) {
          redrawHeader()
          if (findClient) console.log('\n' + gameHint + '\n  ' + muted(divider))
        }
        console.log('\n  ' + command)
        revealed = true
      }
      if (canCopy) copyCommand(command)
      if (redraw && starting) console.log('\n' + startingHint)
    }
  }
  return { command, handle, refresh, close: () => controller.abort() }
}

export async function backToMenu({ command, findClient, label = text('returnToMenu'), diagnostics }: {
  command?: string; findClient?: FindClient; label?: string; diagnostics?: DiagnosticContext
} = {}) {
  const connection = command ? connectionKeys(command, findClient, undefined, diagnostics) : undefined
  if (!command) console.log()
  console.log(muted(`  Enter  ${label}`))
  try {
    await readKeys(key => {
      connection?.handle(key)
      if (key.name === 'return') return true
    })
  } finally {
    connection?.close()
  }
}

export function confirmEndDeadworks() {
  console.log('\n  ' + text('confirmStop'))
  return readKeys(key => {
    if (key.ctrl) return
    if (/^[yн]$/i.test(key.sequence ?? '')) return true
    if (key.name === 'return' || /^[nт]$/i.test(key.sequence ?? '')) return false
  })
}

export async function settings(gameVersion: string, steamapps?: string) {
  while (true) {
    const languageLabel = text('language')
    const detailsLabel = text('technicalInfo')
    const debugLabel = text('debugAndLogs')
    const options = [
      { action: 'language', label: `${languageLabel}  ·  ${languageNames[language]}` },
      { action: 'details', label: detailsLabel }, { action: 'debug', label: debugLabel },
      ...(process.env.DLCR_PORTABLE === '1' ? [{ action: 'updates', label: text('updates') }] : []),
      ...(process.platform === 'win32' ? [{ action: 'cleanup', label: text('removeLauncherData') }] : []),
      { action: 'back', label: text('back') },
    ]
    const { action } = options[await choose(text('settings'), options)]
    if (action === 'back') return

    try {
      if (action === 'language') {
        const index = await choose(languageLabel, languageOptions.map(option => languageNames[option]), languageOptions.indexOf(language))
        if (languageOptions[index] !== language) await saveLanguage(languageOptions[index])
      } else if (action === 'details') {
        screen(detailsLabel)
        console.log(`  ${text('deadlockBuild')}  ${gameVersion}\n  Node.js  ${process.version}`)
        await backToMenu({ label: text('returnToSettings') })
      } else if (action === 'updates') {
        await updateSettings()
      } else if (action === 'cleanup') {
        await cleanupSettings(steamapps)
      } else {
        await debugSettings(debugLabel)
      }
    } catch (error) {
      if (!(error instanceof Back)) throw error
    }
  }
}

async function updateSettings() {
  const file = join(preferencesDirectory(), 'launcher-auto-update.txt')
  let enabled = (await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return 'on'
  })).trim() === 'on'
  let selected = 0
  while (true) {
    selected = await choose(text('updates'), [
      `${text('autoUpdate')}  ·  ${text(enabled ? 'on' : 'off')}`, text('updateNow'), text('back'),
    ], selected)
    if (selected === 2) return
    if (selected === 1) {
      // Hand off to the native launcher after restoring the console.
      process.exitCode = 42
      throw new Exit()
    }
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, enabled ? 'off\n' : 'on\n')
    enabled = !enabled
  }
}

async function cleanupSettings(steamapps?: string) {
  const targets = await launcherCleanupTargets(await steamArchiveParent(steamapps).catch(() => undefined))
  const title = text('removeLauncherData')
  if (!targets.length) {
    screen(title)
    console.log(text('noLauncherFolders'))
    await backToMenu({ label: text('returnToSettings') })
    return
  }
  const details = text('removeDataDetails')
  const paths = targets.map(({ path }) => '  ' + path).join('\n')
  const confirmation = await choose(`${title}\n\n  ${details}\n${paths}`, [
    { label: text('removeAndClose'), color: 'red' }, text('cancel'),
  ], 1)
  if (confirmation !== 0) return
  const report = await scheduleLauncherCleanup(targets)
  console.log(text('cleanupLogLocation') + `  ${report}`)
  throw new Exit()
}

async function openFolder(path: string) {
  await mkdir(path, { recursive: true })
  if (process.platform !== 'win32') {
    console.log(path)
    await backToMenu({ label: text('returnToSettings') })
    return
  }
  const explorer = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe')
  const window = spawn(explorer, [path], { detached: true, stdio: 'ignore' })
  await once(window, 'spawn')
  window.unref()
}

async function debugSettings(label: string) {
  while (true) {
    const enabled = debugEnabled()
    const capture = diagnosticCaptureEnabled()
    const title = `${label}\n\n  ${text('captureHint')}`
    const options = [
      { action: 'capture', label: `${text('matchCapture')}  ·  ${text(capture ? 'on' : 'off')}` },
      { action: 'debug', label: enabled ? text('disableDebug') : text('enableDebug') },
      { action: 'latest', label: text('openLatestCapture') },
      { action: 'captures', label: text('openCaptures') },
      { action: 'logs', label: text('openLogs') },
      { action: 'marker', label: text('captureMarker') },
      { action: 'back', label: text('back') },
    ] as const
    const { action } = options[await choose(title, options)]
    if (action === 'back') return
    if (action === 'capture') await setDiagnosticCapture(!capture)
    if (action === 'debug') setLauncherDebug(!enabled)
    if (action === 'captures') await openFolder(captureDirectory())
    if (action === 'logs') await openFolder(debugDirectory())
    if (action === 'latest') {
      const path = await latestCapture()
      if (path) await openFolder(path)
      else {
        screen(text('openLatestCapture'))
        console.log('  ' + text('noCaptures'))
        await backToMenu({ label: text('returnToSettings') })
      }
    }
    if (action === 'marker') {
      screen(text('captureMarker'))
      console.log('  ' + text('captureMarkerHint') + '\n\n  ' + diagnosticMarkerCommand + '\n')
      if (canCopy) copyCommand(diagnosticMarkerCommand)
      await backToMenu({ label: text('returnToSettings') })
    }
  }
}

async function openGame(findClient: FindClient, command: string, signal: AbortSignal, diagnostics?: DiagnosticContext) {
  if (signal.aborted) return
  const target = parseConnectionCommand(command)
  if (!target) {
    debug('client.invalid-connection-command')
    console.log(text('pasteInF7'))
    return
  }
  const tasklist = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe')
  let processes: string
  try {
    const result = await exec(tasklist, ['/FI', 'IMAGENAME eq deadlock.exe', '/FO', 'CSV', '/NH'],
      { windowsHide: true, encoding: 'utf8', timeout: 3000, signal })
    processes = result.stdout
  } catch (error) {
    if (!signal.aborted) debugError('client.process-check-failed', error)
    if (!signal.aborted)
      console.log(text('clientCheckFailed'))
    return
  }
  if (signal.aborted) return
  if (/^"deadlock\.exe",/im.test(processes)) {
    debug('client.already-running')
    console.log(text('clientAlreadyRunning'))
    return
  }
  const client = await findClient(signal)
  if (signal.aborted) return
  const capture = diagnostics && diagnosticCaptureEnabled()
  const consolePath = join(dirname(client), '..', '..', 'citadel', 'console.log')
  const baseline = capture ? await clientConsoleBaseline(consolePath).catch(() => undefined) : undefined
  const recordingHud = capture ? await clientHasRecordingHud(client) : false
  if (signal.aborted) return
  debug('client.spawn', { client, address: target.address, port: target.port })
  try {
    const flags = capture ? ['-condebug'] : []
    const game = spawn(client, [...flags, '+password', target.password, '+connect', `${target.address}:${target.port}`], {
      cwd: dirname(client), detached: true, stdio: 'ignore',
    })
    await once(game, 'spawn')
    debug('client.spawned', { pid: game.pid })
    game.once('exit', (code, signal) => debug('client.exit', { code, signal }))
    if (capture && game.pid) {
      const route = diagnostics.route === 'lan' && target.address.startsWith('26.') &&
        lanAdapters().some(adapter => adapter.radmin) ? 'radmin' : diagnostics.route
      startClientCapture({ ...diagnostics, route, pid: game.pid, consolePath, baseline, recordingHud })
      console.log('\n  ' + text(recordingHud ? 'captureStarted' : 'captureStartedWithoutHud'))
    }
    game.unref()
  } catch (error) {
    if (!signal.aborted) {
      debugError('client.spawn-failed', error)
      console.error(text('clientStartFailed'), error instanceof Error ? error.message : error)
    }
  }
}

export function operation() {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let connection: ReturnType<typeof connectionKeys> | undefined
  function clear() {
    if (!timer) return
    clearInterval(timer)
    timer = undefined
    write(clearLine)
  }
  function pending(title: string) {
    if (!terminal) return
    clear()
    const started = Date.now()
    let frame = 0
    const draw = () => {
      const spinner = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[frame++ % 10]
      const status = title.slice(0, Math.max(8, stdout.columns - 17))
      write(clearLine + `  ${accent(spinner)} ${status}  ${muted(Math.floor((Date.now() - started) / 1000) + text('seconds'))}`)
    }
    draw()
    timer = setInterval(draw, 100)
    timer.unref()
  }
  function stop() {
    if (controller.signal.aborted) return
    connection?.close()
    controller.abort()
    pending(text('stopping'))
  }
  function press(_: string, key: Key) {
    if (cancelKey(key)) stop()
    else if (!controller.signal.aborted) connection?.handle(key)
  }
  if (terminal) stdin.on('keypress', press).once('end', stop)
  process.on('SIGINT', stop)
  process.on('SIGHUP', stop)
  return {
    signal: controller.signal, pending, clear,
    ready(value: string, findClient: FindClient, redrawHeader: () => void, diagnostics?: DiagnosticContext) {
      if (!terminal) return
      // Changing the invite must not abort an in-progress client launch.
      if (connection?.command === value) return connection.refresh(redrawHeader)
      connection?.close()
      connection = connectionKeys(value, findClient, redrawHeader, diagnostics)
    },
    close() {
      connection?.close()
      clear()
      stdin.off('keypress', press).off('end', stop)
      process.off('SIGINT', stop)
      process.off('SIGHUP', stop)
    },
  }
}
