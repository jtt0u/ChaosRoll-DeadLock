import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { preferencesDirectory } from './launcher-language.ts'

const inheritedSession = process.env.DLCR_DEBUG_SESSION ?? ''
const session = /^launcher-\d{8}-\d{6}-\d+\.log$/.test(inheritedSession) ? inheritedSession
  : `launcher-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${process.pid}.log`
let enabled = false

function settingPath() {
  return join(preferencesDirectory(), 'launcher-debug.txt')
}

export function debugDirectory() {
  return join(preferencesDirectory(), 'logs')
}

export function debugLogPath() {
  return join(debugDirectory(), session)
}

export function debugEnabled() {
  return enabled
}

export function loadLauncherDebug(processName: string) {
  try { enabled = readFileSync(settingPath(), 'utf8').trim() === 'on' }
  catch { enabled = false }
  if (!enabled) return
  process.env.DLCR_DEBUG_SESSION = session
  debug('process.start', { process: processName, pid: process.pid, platform: process.platform, arch: process.arch, node: process.version })
}

export function setLauncherDebug(value: boolean) {
  mkdirSync(preferencesDirectory(), { recursive: true })
  if (value) {
    mkdirSync(debugDirectory(), { recursive: true })
    appendFileSync(debugLogPath(), '')
  }
  writeFileSync(settingPath(), value ? 'on\n' : 'off\n')
  if (!value) debug('debug.disabled')
  enabled = value
  if (enabled) {
    process.env.DLCR_DEBUG_SESSION = session
    debug('debug.enabled', { pid: process.pid, platform: process.platform, arch: process.arch, node: process.version })
  }
}

type DebugFields = Record<string, string | number | boolean | null | undefined>

export function redactDebugText(value: string) {
  const home = homedir()
  const escapedHome = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return value
    .replace(/((?:\+?(?:sv_)?password|authorization|token|key)\b[\s:=]+)(?:bearer\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;,]+)/gi, '$1[redacted]')
    .replace(/\b(?:[a-f0-9]{64}|[a-f0-9]{24})\b/gi, '[redacted]')
    .replace(/\b7656119\d{10}\b/g, '[steam-id]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(new RegExp(escapedHome, 'gi'), '[home]')
}

export function debug(event: string, fields: DebugFields = {}) {
  if (!enabled) return
  const data = Object.fromEntries(Object.entries(fields).map(([key, value]) =>
    [key, typeof value === 'string' ? redactDebugText(value) : value]))
  try {
    mkdirSync(debugDirectory(), { recursive: true })
    appendFileSync(debugLogPath(), `${new Date().toISOString()} ${event} ${JSON.stringify(data)}\n`)
  } catch { /* Logging must not interrupt a launch if the log becomes unwritable. */ }
}

export function debugError(event: string, error: unknown) {
  if (!enabled) return
  const chain: string[] = []
  while (error instanceof Error && chain.length < 8) {
    chain.push(error.stack ?? error.message)
    error = error.cause
  }
  if (error !== undefined && !(error instanceof Error)) chain.push(String(error))
  debug(event, { error: chain.join('\nCaused by: ') })
}
