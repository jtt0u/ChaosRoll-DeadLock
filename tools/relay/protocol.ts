import { isIPv4 } from 'node:net'
import type { RawData } from 'ws'

export const MAX_PACKET = 4096
export const MAX_CONTROL = 1024
export const hostPath = '/v2/host'
export const launcherHeader = 'x-dlcr-launcher-version'
export function isLauncherVersion(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value)
}
export const MAX_BUFFERED = 128 * 1024
export const MAX_PLAYERS = 24
export const PLAYER_IDLE_MS = 60_000
export const codePattern = /^[0-9]{4}$/
export const gamePasswordPattern = /^[0-9a-f]{24}$/
export const hostKeyPattern = /^[0-9a-f]{64}$/

export interface Connection {
  address: string
  port: number
  password: string
}

export function relayUrl(value: string): URL {
  const url = new URL(value)
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Use an HTTPS relay origin, for example https://relay.example.com.')
  }
  return url
}

export function normalizeCode(value: string): string {
  const code = value.trim()
  if (!codePattern.test(code)) throw new Error('Expected a four-digit match code.')
  return code
}

export function isConnection(value: unknown): value is Connection {
  if (typeof value !== 'object' || value === null) return false
  const info = value as Partial<Connection>
  return typeof info.address === 'string' && isIPv4(info.address) &&
    typeof info.port === 'number' && Number.isInteger(info.port) && info.port >= 1024 && info.port <= 65535 &&
    typeof info.password === 'string' && gamePasswordPattern.test(info.password)
}

export function connectionCommand(info: Connection): string {
  return `password ${info.password}; connect ${info.address}:${info.port}`
}

export function parseConnectionCommand(command: string): Connection | undefined {
  const match = /^password[ \t]+([^\s;]+)[ \t]*;[ \t]*connect[ \t]+([^\s:;]+):(\d{1,5})$/i.exec(command.trim())
  const target = match && { password: match[1], address: match[2], port: Number(match[3]) }
  return isConnection(target) ? target : undefined
}

export function dataBuffer(message: RawData): Buffer {
  if (Buffer.isBuffer(message)) return message
  return Array.isArray(message) ? Buffer.concat(message) : Buffer.from(message)
}
