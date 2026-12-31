import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, open, readdir, writeFile } from 'node:fs/promises'
import { arch, cpus, freemem, release as osRelease, totalmem } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import release from '../package.json' with { type: 'json' }
import { debugError, debugDirectory } from './launcher-debug.ts'
import { preferencesDirectory } from './launcher-language.ts'

export type DiagnosticRoute = 'local' | 'lan' | 'radmin' | 'relay'

export interface DiagnosticContext {
  route: DiagnosticRoute
  gameVersion: string
}

interface ClientCapture extends DiagnosticContext {
  pid: number
  consolePath: string
  baseline?: { ino: number; size: number; prefix: string }
  recordingHud: boolean
}

const incidentReport = 'engine_frametime_print_report; cl_net_printsummary'
export const diagnosticMarkerCommand = 'echo DLCR_DIAG_MARK; ' + incidentReport
const captureFolderName = /^(client|server)-\d{8}T\d{9}Z-[a-f0-9]{8}$/
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const matchMarker = new RegExp('\\[DLCR_DIAG\\] match=(' + uuid + ')(?:\\s|$)', 'i')
const exec = promisify(execFile)
const MiB = 1024 * 1024

function settingPath() {
  return join(preferencesDirectory(), 'launcher-capture.txt')
}

export function diagnosticCaptureEnabled() {
  try { return readFileSync(settingPath(), 'utf8').trim() === 'on' }
  catch { return false }
}

export async function setDiagnosticCapture(enabled: boolean) {
  await mkdir(preferencesDirectory(), { recursive: true })
  await writeFile(settingPath(), enabled ? 'on\n' : 'off\n')
}

export function captureDirectory() {
  return join(debugDirectory(), 'captures')
}

export async function latestCapture() {
  const entries = await readdir(captureDirectory(), { withFileTypes: true }).catch(() => [])
  const names = entries.filter(entry => entry.isDirectory() && captureFolderName.test(entry.name)).map(entry => entry.name)
  names.sort((first, second) => second.slice(7).localeCompare(first.slice(7)))
  return names[0] && join(captureDirectory(), names[0])
}

async function openCapture(role: 'client' | 'server', context: DiagnosticContext) {
  const timestamp = new Date().toISOString().replace(/[-:.]/g, '')
  const folder = join(captureDirectory(), `${role}-${timestamp}-${randomUUID().slice(0, 8)}`)
  await mkdir(folder, { recursive: true })
  const path = join(folder, role + '.jsonl')
  let written = 0
  async function log(event: string, fields: Record<string, unknown> = {}) {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n'
    if (written >= 8 * MiB && event !== 'capture.end') return
    written += Buffer.byteLength(line)
    await appendFile(path, line)
  }
  await log('capture.start', { schemaVersion: 1, release: release.version, role, ...context })
  return log
}

function systemSample() {
  let idle = 0
  let total = 0
  for (const { times } of cpus()) {
    idle += times.idle
    total += times.idle + times.irq + times.nice + times.sys + times.user
  }
  return { idle, total, freeRamMiB: Math.round(freemem() / MiB) }
}

async function gpuModels() {
  if (process.platform !== 'win32') return []
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const { stdout } = await exec(exe, ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion | ConvertTo-Json -Compress'],
  { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 })
  const rows: unknown = JSON.parse(stdout || '[]')
  return (Array.isArray(rows) ? rows : [rows]).flatMap(row => {
    if (typeof row?.Name !== 'string' || typeof row?.DriverVersion !== 'string') return []
    return [{ model: row.Name.slice(0, 120), driver: row.DriverVersion.slice(0, 40) }]
  }).slice(0, 8)
}

function systemInfo() {
  const cores = cpus()
  return { platform: process.platform, osRelease: osRelease(), arch: arch(),
    cpu: cores[0]?.model, logicalCores: cores.length, ramMiB: Math.round(totalmem() / MiB) }
}

type DiagnosticRecord = { event: string; fields?: Record<string, unknown> }

const enginePrefix = /^\s*(?:\d\d\/\d\d \d\d:\d\d:\d\d\s+)?(?:\[[\w ]+\]\s+)*/
const metricNames = /^(FrameTotal|Client Rendering|PanoramaUI|Javascript|Prediction|Networking|Network ping|Misdelivered(?: lifetime)?|Misdelivery rate|Missed|Jitter(?:, 1-sec max)?|Receive margin|Msg processing time|Packet loss|Ping)\b/i

// Keep only known events and numeric fields out of Source 2's unrestricted console output.
export function diagnosticConsoleEvent(line: string): DiagnosticRecord | undefined {
  const at = /^\d\d\/\d\d \d\d:\d\d:\d\d/.exec(line)?.[0]
  const fields: Record<string, unknown> = at ? { engineLocalTime: at } : {}
  const engine = line.replace(/^\d\d\/\d\d \d\d:\d\d:\d\d\s+/, '')
  const correction = /^C_BasePlayerPawn::OnPostPredictionError\(\s*\) (visual )?prediction distance (\d{1,9}(?:\.\d{1,6})?) - teleporting\s*$/.exec(engine)
  if (correction) return { event: 'prediction.position', fields: { ...fields,
    visual: !!correction[1], distance: Number(correction[2]) } }
  const spike = /^FrameTotal:\s+(\d{1,7}(?:\.\d+)?)ms, tolerance:\s+[\d.]+ms\s*$/.exec(engine)
  if (spike) return { event: 'engine.frame-spike', fields: { ...fields, elapsedMs: Number(spike[1]) } }
  const heartbeat = /^\[PanoramaScript\] \[DW_BOOTSTRAP\] no heartbeat for (\d{1,7})ms\b/.exec(engine)
  if (heartbeat) return { event: 'hud.heartbeat-timeout', fields: { ...fields, timeoutMs: Number(heartbeat[1]) } }
  const uiGap = /^\[PanoramaScript\] \[DW_BOOTSTRAP\] UI stalled (\d{1,7})ms\b/.exec(engine)
  if (uiGap) return { event: 'hud.bootstrap-delay', fields: { ...fields, elapsedMs: Number(uiGap[1]) } }
  const prediction = /^\[Client\] server acknowledged to slot (\d{1,5}) client only predicted into (\d{1,5}) slots, full repredict will occur\s*$/.exec(engine)
  if (prediction) return { event: 'prediction.replay', fields: { ...fields,
    acknowledged: Number(prediction[1]), predicted: Number(prediction[2]) } }
  const drift = /^\[Client\] Slamming client tick to server tick\.\s+abs\( server tick \d+ - client tick \d+ = (-?\d{1,6}) \)/.exec(engine)
  if (drift) return { event: 'prediction.tick-correction', fields: { ...fields, ticks: Number(drift[1]) } }
  const matchId = matchMarker.exec(line)?.[1]
  if (matchId) return { event: 'match.id', fields: { ...fields, matchId } }
  const stall = /\[DLCR_DIAG\] ui_stall_ms=(\d{1,7})\s*$/.exec(line)?.[1]
  if (stall) return { event: 'hud.callback-delay', fields: { ...fields, elapsedMs: Number(stall) } }
  const sample = /\[DLCR_DIAG\] ui_sample count=(\d{1,2}) elapsed_ms=(\d{1,7}) max_gap_ms=(\d{1,7})\s*$/.exec(line)
  if (sample) return { event: 'hud.scheduler-sample', fields: { ...fields,
    count: Number(sample[1]), elapsedMs: Number(sample[2]), maxGapMs: Number(sample[3]) } }
  if (/\[DLCR_DIAG\] report\s*$/.test(line)) return { event: 'engine.report-request', fields }
  if (/\[DLCR_DIAG\] report_unavailable\s*$/.test(line)) return { event: 'engine.report-unavailable', fields }
  if (/\bDLCR_DIAG_MARK\s*$/.test(line)) return { event: 'incident.mark', fields }
  if (/\bPerformance report\b/i.test(line)) return { event: 'engine.frame-report', fields }
  if (/\bSource2 engine networking summary\b/i.test(line)) return { event: 'engine.network-report', fields }
  const disconnect = /\b(?:Disconnecting from server|Disconnect reason):\s*(NETWORK_DISCONNECT_[A-Z0-9_]+)/.exec(line)?.[1]
  if (disconnect) return { event: 'game.disconnected', fields: { ...fields, reason: disconnect } }
  if (/\bCGameClientConnectPrerequisite connection succeeded\b/.test(line)) return { event: 'game.connected', fields }
  if (/\bConnecting to (?:public|private|loopback)\b/.test(line)) return { event: 'game.connecting', fields }
  const stage = /\bSign-on state: \d+ \((SIGNONSTATE_[A-Z_]+)\)/.exec(line)?.[1]
  if (stage) return { event: 'game.signon', fields: { ...fields, stage } }
  const content = line.replace(enginePrefix, '')
  const fps = /^FPS:\s*Avg\s*=\s*([\d.]+)(?:[,\s]+P1\s*=\s*([\d.]+))?/i.exec(content)
  if (fps) return { event: 'engine.fps', fields: { ...fields, average: Number(fps[1]),
    percentile1: fps[2] ? Number(fps[2]) : undefined } }
  // Network metric rows can contain peer addresses. Reject those lines before extracting numbers.
  if (/\b\d{1,3}(?:\.\d{1,3}){3}\b|\b\d{17,}\b|\b[\da-f]*:[\da-f]+:[\da-f:]*\b|\bpassword\b/i.test(content)) return
  const metric = metricNames.exec(content)
  if (!metric) return
  const row = content.slice(metric[0].length).replace(/^\s*(?:\(ms\))?(?:\s*\.)*\s*/, '')
  if (!/^(?:[:=]|\d|\|)/.test(row)) return
  const statistics = Object.fromEntries([...row.matchAll(/\b(P\d{1,2}|Avg|Max|Min)\s*:\s*(-?\d+(?:\.\d+)?%?)/gi)]
    .map(([, name, value]) => [name, value]))
  if (Object.keys(statistics).length) return { event: 'engine.metric', fields: { ...fields, metric: metric[0], statistics } }
  const values = row.match(/-?\d+(?:\.\d+)?%?/g)?.slice(0, 16)
  if (values?.length) return { event: 'engine.metric', fields: { ...fields, metric: metric[0], values } }
}

export async function clientConsoleBaseline(path: string) {
  const handle = await open(path, 'r').catch(() => undefined)
  if (!handle) return
  try {
    const info = await handle.stat()
    if (info.isFile() && info.size > 0) {
      const { ino, size } = info
      return { ino, size, prefix: await consolePrefix(handle, size) }
    }
  } catch { /* An old console file is optional. */ }
  finally { await handle.close() }
}

async function consolePrefix(handle: Awaited<ReturnType<typeof open>>, size: number) {
  const bytes = Buffer.alloc(Math.min(size, 1024))
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
  return createHash('sha256').update(bytes.subarray(0, bytesRead)).digest('hex')
}

export function startClientCapture(details: ClientCapture) {
  const collector = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify(details)], {
    detached: true, stdio: 'ignore', windowsHide: true,
  })
  collector.on('error', error => debugError('capture.client-start-failed', error))
  collector.unref()
}

async function recordClient({ pid, consolePath, baseline, recordingHud, ...context }: ClientCapture) {
  const log = await openCapture('client', context)
  await log('system', { ...systemInfo(), recordingHud })
  const graphics = gpuModels().then(models => log('system.graphics', { models }),
    () => log('system.graphics-unavailable')).catch(() => {})
  let offset = baseline?.size ?? 0
  let inode = baseline?.ino
  let checkBaseline = baseline !== undefined
  let pending = ''
  let rows = 0
  let fpsSamples = 0
  let networkReports = 0
  let matchId: unknown
  let previousSystem = systemSample()
  let nextSystem = Date.now()
  const deadline = Date.now() + 8 * 60 * 60 * 1000
  const buffer = Buffer.alloc(512 * 1024)
  let reason = 'client-exit'
  try {
    while (true) {
      const handle = await open(consolePath, 'r').catch(() => undefined)
      if (handle) {
        try {
          const info = await handle.stat()
          const replaced = checkBaseline && baseline && await consolePrefix(handle, baseline.size) !== baseline.prefix
          if (info.ino !== inode || info.size < offset || replaced) {
            offset = 0
            pending = ''
            inode = info.ino
            checkBaseline = false
          }
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
          if (bytesRead) {
            offset += bytesRead
            const lines = (pending + buffer.toString('utf8', 0, bytesRead)).split('\n')
            pending = (lines.pop() ?? '').slice(-8192)
            for (const line of lines) {
              const record = diagnosticConsoleEvent(line.slice(0, 8192))
              if (!record) continue
              if (record.event === 'match.id') matchId = record.fields?.matchId
              if (record.event === 'engine.fps') fpsSamples++
              if (record.event === 'engine.network-report') networkReports++
              rows++
              await log(record.event, record.fields)
            }
          }
        } finally { await handle.close() }
      }
      const now = Date.now()
      if (now >= nextSystem) {
        const sample = systemSample()
        const elapsed = sample.total - previousSystem.total
        await log('system.sample', { freeRamMiB: sample.freeRamMiB,
          cpuPercent: elapsed > 0 ? Math.round((1 - (sample.idle - previousSystem.idle) / elapsed) * 100) : undefined })
        previousSystem = sample
        nextSystem = now + 5000
      }
      if (now >= deadline) { reason = 'time-limit'; break }
      try { process.kill(pid, 0) }
      catch { break }
      await delay(1000)
    }
  } catch {
    reason = 'capture-error'
  } finally {
    await graphics
    await log('capture.end', { reason, engineEvents: rows, fpsSamples, networkReports, matchId })
  }
}

export async function startServerCapture(context: DiagnosticContext, matchId: string) {
  if (!diagnosticCaptureEnabled()) return
  const sink = await openCapture('server', context).catch(error => {
    debugError('capture.server-start-failed', error)
    return undefined
  })
  if (!sink) return
  let pending = sink('match.id', { matchId, ...systemInfo() }).catch(() => {})
  let queued = 0
  const record = (event: string, fields?: Record<string, unknown>) => {
    if (queued >= 128) return
    queued++
    pending = pending.then(() => sink(event, fields)).catch(() => {}).finally(() => { queued-- })
  }
  return {
    observe(line: string) {
      const cast = /\[ChaosRoll\] cast-event ability=(\w{1,100})\s*$/.exec(line)
      if (cast) record('ability.cast', { ability: cast[1] })
      const frame = /^\s*[\d.]+ IN_PROGRESS_LONG_FRAME TOOK (\d{1,7}(?:\.\d+)?)ms DURING GAMEPLAY\.\s*$/.exec(line)
      if (frame) record('server.long-frame', { elapsedMs: Number(frame[1]) })
      const phase = /\[ChaosRoll\] state=([A-Za-z]+)\s*$/.exec(line)?.[1]
      const death = /^Killer: \w+, Dying: (hero_\w+), Number of Assisters: \d+\s*$/.exec(line)
      if (death) record('hero.death', { hero: death[1] })
      const respawn = /^(hero_\w+) respawned\s*$/.exec(line)
      if (respawn) record('hero.respawn', { hero: respawn[1] })
      if (phase) record('match.phase', { phase })
      const players = /\[ChaosRoll\] match-lobby(?:-started)? connected=(\d+)(?: required=(\d+))?/.exec(line)
      if (players) record('match.players', { connected: Number(players[1]), required: players[2] ? Number(players[2]) : undefined })
      const delayed = /SteamNetworkingSockets lock held for ([\d.]+)ms/.exec(line)?.[1]
      if (delayed) record('server.network-lock', { elapsedMs: Number(delayed) })
      const timing = /\[ChaosRoll\] capture-hud-timing interval_max_ms=([\d.]+) work_max_ms=([\d.]+)/.exec(line)
      if (timing) record('server.hud-timer', { intervalMaxMs: Number(timing[1]), workMaxMs: Number(timing[2]) })
      if (line.includes('[ChaosRoll] match-result ')) record('match.result')
      if (line.includes('[ChaosRoll] diagnostic-failed')) record('server.diagnostic-failed')
    },
    async finish(exit: { code: number | null; signal: string | null; failed: boolean }) {
      await pending
      await sink('capture.end', { matchId, ...exit }).catch(() => {})
    },
  }
}

if (import.meta.main) {
  try {
    const details: ClientCapture = JSON.parse(process.argv[2] ?? '')
    if (Number.isSafeInteger(details.pid) && details.pid > 0 && typeof details.consolePath === 'string') {
      await recordClient(details)
    }
  } catch { process.exitCode = 1 }
}
