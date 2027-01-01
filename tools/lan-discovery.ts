import { randomBytes, randomInt } from 'node:crypto'
import { createSocket, type Socket } from 'node:dgram'
import { once } from 'node:events'
import { isIPv4 } from 'node:net'
import { hostname } from 'node:os'
import release from '../package.json' with { type: 'json' }
import { debugError } from './launcher-debug.ts'
import type { LanAdapter } from './launcher-network.ts'
import { codePattern, isConnection, isLauncherVersion, type Connection } from './relay/protocol.ts'

export const lanDiscoveryPort = 27080
const protocol = 'chaos-roll-lan/1'
const noncePattern = /^[a-f0-9]{16}$/
const lookupLimit = 8
const lookupWindowMs = 15_000

export type LanMatch = Connection & { version: '6913' | '6965' | '6968' }
type LanEndpoint = Omit<LanMatch, 'password'> & { launcherVersion?: string }
type LanLobby = LanEndpoint & { name: string }
export type LanOffer = LanEndpoint & { password?: string }
type Request = { type: 'discover' } | { type: 'lookup'; code: string } | { type: 'join'; gamePort?: number }
type SearchOptions = { address?: string; port?: number; timeout?: number }

const lobbyNamePattern = /^[\p{L}\p{N}_. -]{1,63}$/u

function isGamePort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535
}

export function isLanHostAddress(address: string) {
  return isIPv4(address) && /^(?:127\.|26\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)
}

function ipv4Number(address: string) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0)
}

function sameSubnet(address: string, adapter: LanAdapter) {
  if (!isLanHostAddress(address) || !isIPv4(adapter.netmask) || adapter.netmask === '0.0.0.0') return false
  const mask = ipv4Number(adapter.netmask)
  return (ipv4Number(address) & mask) === (ipv4Number(adapter.address) & mask)
}

export function lanBroadcastAddress(adapter: LanAdapter) {
  const address = ipv4Number(adapter.address)
  const mask = ipv4Number(adapter.netmask)
  const broadcast = (address | ~mask) >>> 0
  return [24, 16, 8, 0].map(shift => (broadcast >>> shift) & 255).join('.')
}

function readPacket(bytes: Buffer): Record<string, unknown> | undefined {
  if (bytes.length > 512) return
  try {
    const packet: unknown = JSON.parse(bytes.toString('utf8'))
    if (packet && typeof packet === 'object' && 'protocol' in packet && packet.protocol === protocol)
      return packet as Record<string, unknown>
  } catch { /* Ignore unrelated datagrams. */ }
}

function closeSocket(socket: Socket) {
  try { socket.close() }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ERR_SOCKET_DGRAM_NOT_RUNNING') throw error }
}

async function bindSocket(socket: Socket, port: number, address: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const listening = once(socket, 'listening', { signal })
  socket.bind(port, address)
  await listening
}

export async function advertiseLanMatch(adapter: LanAdapter, match: LanMatch, signal: AbortSignal, port = lanDiscoveryPort) {
  if (adapter.address !== match.address) throw new Error('LAN match must use its selected adapter address.')
  const code = String(randomInt(10000)).padStart(4, '0')
  const { address, port: gamePort, version } = match
  const name = hostname()
  const lobby = { address, port: gamePort, version, name: lobbyNamePattern.test(name) ? name : 'Chaos Roll' }
  const socket = createSocket('udp4')
  const stop = () => closeSocket(socket)
  socket.on('error', error => debugError('lan.host.socket-error', error))
  try {
    await bindSocket(socket, port, '0.0.0.0', signal)
    signal.throwIfAborted()
  } catch (error) {
    stop()
    throw error
  }
  signal.addEventListener('abort', stop, { once: true })
  socket.once('close', () => signal.removeEventListener('abort', stop))

  const attempts = new Map<string, Map<string, string>>()
  let resetAt = Date.now() + lookupWindowMs
  socket.on('message', (data, remote) => {
    if (!sameSubnet(remote.address, adapter)) return
    const packet = readPacket(data)
    if (!packet || typeof packet.nonce !== 'string' || !noncePattern.test(packet.nonce)) return
    let request: string
    switch (packet.type) {
      case 'discover': request = 'discover'; break
      case 'lookup':
        if (typeof packet.code !== 'string' || !codePattern.test(packet.code)) return
        request = packet.code
        break
      case 'join':
        if (packet.address !== address || (packet.gamePort !== undefined && packet.gamePort !== gamePort)) return
        request = 'join'
        break
      default: return
    }

    if (Date.now() >= resetAt) {
      attempts.clear()
      resetAt = Date.now() + lookupWindowMs
    }
    let nonces = attempts.get(remote.address)
    if (!nonces) {
      if (attempts.size >= 128) return
      nonces = new Map()
      attempts.set(remote.address, nonces)
    }
    const previous = nonces.get(packet.nonce)
    if (previous === undefined ? nonces.size >= lookupLimit : previous !== request) return
    nonces.set(packet.nonce, request)
    if (packet.type === 'lookup' && packet.code !== code) return

    const response = packet.type === 'discover' ? { type: 'lobby', ...lobby }
      : packet.launcherVersion !== release.version ? { type: 'incompatible', address, port: gamePort, version }
      : { type: 'match', ...match }
    socket.send(JSON.stringify({ protocol, nonce: packet.nonce, ...response, launcherVersion: release.version }), remote.port, remote.address, error => {
      if (error && !signal.aborted) debugError('lan.host.offer-failed', error)
    })
  })
  return { code, port: socket.address().port }
}

function readLobby(packet: Record<string, unknown>, address: string): LanLobby | undefined {
  if (packet.type !== 'lobby' || !isGamePort(packet.port) || typeof packet.name !== 'string' ||
      !lobbyNamePattern.test(packet.name) || (packet.version !== '6913' && packet.version !== '6965' && packet.version !== '6968')) return
  return { address, port: packet.port, version: packet.version, name: packet.name,
    launcherVersion: isLauncherVersion(packet.launcherVersion) ? packet.launcherVersion : undefined }
}

function readMatch(packet: Record<string, unknown>): LanOffer | undefined {
  if ((packet.type !== 'match' && packet.type !== 'incompatible') || !isGamePort(packet.port) ||
      typeof packet.address !== 'string' || (packet.version !== '6913' && packet.version !== '6965' && packet.version !== '6968')) return
  const endpoint: LanEndpoint = { address: packet.address, port: packet.port, version: packet.version,
    launcherVersion: isLauncherVersion(packet.launcherVersion) ? packet.launcherVersion : undefined }
  if (endpoint.launcherVersion !== release.version) return endpoint
  if (packet.type === 'match' && isConnection(packet)) return { ...endpoint, password: packet.password }
}

export function listLanMatches(adapters: LanAdapter[], signal: AbortSignal, options?: SearchOptions) {
  return searchLan({ type: 'discover' }, readLobby, adapters, signal, options)
}

export function discoverLanMatches(code: string, adapters: LanAdapter[], signal: AbortSignal, options?: SearchOptions) {
  if (!codePattern.test(code)) throw new Error('Expected a four-digit LAN code.')
  return searchLan({ type: 'lookup', code }, readMatch, adapters, signal, options)
}

export async function connectToLanMatch(address: string, adapters: LanAdapter[], signal: AbortSignal,
  { gamePort, ...options }: Omit<SearchOptions, 'address'> & { gamePort?: number } = {}) {
  const matches = await searchLan({ type: 'join', gamePort }, readMatch, adapters, signal, { ...options, address })
  return matches[0]
}

async function searchLan<T extends Omit<LanMatch, 'password'>>(request: Request,
  decode: (packet: Record<string, unknown>, address: string) => T | undefined, adapters: LanAdapter[], signal: AbortSignal,
  { address, port = lanDiscoveryPort, timeout = 2300 }: SearchOptions = {}) {
  if (address && !isLanHostAddress(address)) throw new Error('Expected a LAN or Radmin VPN IPv4 address.')
  signal.throwIfAborted()
  const routes = adapters.filter(adapter => isIPv4(adapter.netmask) && adapter.netmask !== '0.0.0.0' &&
    (!address || sameSubnet(address, adapter)))
  if (!routes.length) return []

  const nonce = randomBytes(8).toString('hex')
  const query = JSON.stringify({ protocol, nonce, launcherVersion: release.version, ...request, ...(request.type === 'join' ? { address } : {}) })
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  const sockets: { socket: Socket; destinations: string[] }[] = []
  const matches = new Map<string, T>()
  let finish = () => {}
  const search = new Promise<void>(resolve => { finish = resolve })
  let resultsWait: NodeJS.Timeout | undefined
  let retry: NodeJS.Timeout | undefined
  const expire = () => finish()
  deadline.addEventListener('abort', expire, { once: true })

  try {
    await Promise.all(routes.map(async adapter => {
      const socket = createSocket('udp4')
      socket.on('error', error => debugError('lan.guest.socket-error', error))
      try {
        await bindSocket(socket, 0, adapter.address, deadline)
        if (!address) socket.setBroadcast(true)
      } catch (error) {
        closeSocket(socket)
        if (!deadline.aborted) debugError('lan.guest.bind-failed', error)
        return
      }
      socket.on('message', (bytes, remote) => {
        if (remote.port !== port || !sameSubnet(remote.address, adapter) || (address && address !== remote.address)) return
        const packet = readPacket(bytes)
        if (!packet || packet.nonce !== nonce || packet.address !== remote.address) return
        const found = decode(packet, remote.address)
        if (!found || (request.type === 'join' && request.gamePort !== undefined && found.port !== request.gamePort)) return
        matches.set(found.address + ':' + found.port, found)
        if (address) finish()
        else if (request.type === 'lookup') resultsWait ??= setTimeout(finish, 250)
      })
      const destinations = address ? [address] : [...new Set([lanBroadcastAddress(adapter), '255.255.255.255'])]
      sockets.push({ socket, destinations })
    }))
    if (!deadline.aborted && sockets.length) {
      const send = () => {
        for (const { socket, destinations } of sockets) {
          for (const destination of destinations) {
            socket.send(query, port, destination, error => { if (error && !deadline.aborted) debugError('lan.guest.send-failed', error) })
          }
        }
      }
      send()
      retry = setInterval(send, 400)
      await search
    }
    signal.throwIfAborted()
    return [...matches.values()]
  } finally {
    clearTimeout(resultsWait)
    clearInterval(retry)
    deadline.removeEventListener('abort', expire)
    for (const { socket } of sockets) closeSocket(socket)
  }
}
