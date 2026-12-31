import { createSocket, type Socket } from 'node:dgram'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import release from '../../package.json' with { type: 'json' }
import { debug, debugError } from '../launcher-debug.ts'
import { LauncherError, withErrorCode } from '../launcher-error.ts'
import { codePattern, type Connection, dataBuffer, hostPath, isConnection, MAX_BUFFERED, MAX_CONTROL, MAX_PACKET,
  launcherHeader, MAX_PLAYERS, PLAYER_IDLE_MS } from './protocol.ts'
import { createTunnel, probeInterval, tunnelKeyBytes, tunnelTimeout } from './tunnel.ts'

interface Room extends Connection {
  code: string
}

interface PlayerSocket {
  socket: Socket
  seen: number
  pending: Buffer[]
  connected: boolean
}

// Initial registration is required for hosting by code. Once published, losing
// the external room must not stop Deadworks or disconnect the local player.
export async function maintainRelay(origin: URL, key: string, gamePort: number, password: string,
  signal: AbortSignal, announce: (state: Room | 'reconnecting' | 'offline') => void) {
  const register = () => connectRelay(origin, key, gamePort, password, signal)
  let room = await register()
  while (!signal.aborted) {
    announce(room)
    const reason = await room.closed
    if (signal.aborted) return
    debugError('server.relay-disconnected', reason)
    announce('reconnecting')
    let replacement: typeof room | undefined
    for (const wait of [1000, 3000, 10000]) {
      try {
        await delay(wait, undefined, { signal })
        replacement = await register()
        break
      } catch (error) {
        if (signal.aborted) return
        debugError('server.relay-retry-failed', error)
      }
    }
    if (!replacement) return announce('offline')
    room = replacement
  }
}

export async function connectRelay(origin: URL, key: string, gamePort: number, password: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const url = new URL(hostPath, origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(url, {
    headers: { [launcherHeader]: release.version, 'X-DLCR-UDP-Lease': '1', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    handshakeTimeout: 8000, maxPayload: MAX_CONTROL, perMessageDeflate: false,
  })
  const players = new Map<number, PlayerSocket>()
  let udpLease = false
  let ended = false
  let lastControl = performance.now()
  let detail: Error | undefined
  let room: Room | undefined
  let endpoint: Connection | undefined
  let udp: Socket | undefined
  let tunnel: ReturnType<typeof createTunnel> | undefined
  let probe: NodeJS.Timeout | undefined
  let lastAck: number | undefined
  let finish!: (error: Error) => void
  const closed = new Promise<Error>(resolve => { finish = resolve })
  function stop() {
    if (ended) return
    ended = true
    clearTimeout(deadline)
    clearTimeout(probe)
    udp?.close()
    signal.removeEventListener('abort', stop)
    for (const id of players.keys()) removePlayer(id)
    if (ws.readyState === WebSocket.OPEN && udpLease) {
      ws.close(1000)
      const force = setTimeout(() => ws.terminate(), 1000).unref()
      ws.once('close', () => clearTimeout(force))
    } else if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
    finish(detail ?? new LauncherError('DLCR203', 'Relay stopped.'))
  }
  signal.addEventListener('abort', stop, { once: true })
  ws.on('ping', () => { lastControl = performance.now() })
  ws.on('error', error => { detail ??= withErrorCode('DLCR203', error) })
  ws.once('close', (code, reason) => {
    if (ended) return
    if (udpLease && code === 1006) {
      debug('relay.control-lost', { code, port: room?.port })
      detail = undefined
      return
    }
    detail ??= new LauncherError('DLCR203', `Relay disconnected (${code}${reason.length ? `: ${reason}` : ''}).`)
    stop()
  })
  const deadline = setTimeout(() => {
    detail = new LauncherError('DLCR203', endpoint ? 'UDP handshake timed out. Check the relay UDP port and firewall.' : 'Timed out waiting for a relay room.')
    stop()
  }, 12_000)
  ws.once('unexpected-response', (_, response) => {
    const status = response.statusCode
    detail = status === 404 ? new LauncherError('DLCR205', 'Update the relay to support UDP hosting (v2).')
      : status === 401 || status === 403
      ? new LauncherError('DLCR204', 'Relay rejected host authentication.')
      : new LauncherError('DLCR203', `Relay error (HTTP ${status}).`)
    response.destroy()
    stop()
  })

  function removePlayer(id: number): void {
    const player = players.get(id)
    if (!player) return
    players.delete(id)
    player.socket.close()
  }

  function forward(id: number, packet: Buffer): void {
    const existing = players.get(id)
    if (existing) {
      existing.seen = performance.now()
      if (existing.connected) {
        if (existing.socket.getSendQueueSize() < MAX_BUFFERED) existing.socket.send(packet, () => {})
      } else if (existing.pending.length < 8) existing.pending.push(packet)
      return
    }
    if (players.size >= MAX_PLAYERS) return
    const socket = createSocket('udp4')
    const player: PlayerSocket = { socket, pending: [packet], connected: false, seen: performance.now() }
    players.set(id, player)
    socket.on('error', () => removePlayer(id))
    socket.on('message', response => {
      if (response.length > 0 && response.length <= MAX_PACKET && !ended &&
          udp && tunnel && udp.getSendQueueSize() < MAX_BUFFERED) udp.send(tunnel.seal(id, response), () => {})
    })
    socket.bind(0, '127.0.0.1', () => {
      if (players.get(id) !== player) return
      socket.connect(gamePort, '127.0.0.1', () => {
        if (players.get(id) !== player) return
        player.connected = true
        for (const waiting of player.pending.splice(0)) socket.send(waiting, () => {})
      })
    })
  }

  function startTunnel(target: Connection, keys: Buffer) {
    endpoint = { address: target.address, port: target.port, password }
    const channel = tunnel = createTunnel(keys, 'host')
    const socket = udp = createSocket('udp4')
    socket.on('error', error => {
      detail ??= withErrorCode('DLCR203', error)
      stop()
    })
    socket.on('message', data => {
      if (ended) return
      const message = channel.open(data)
      if (!message) return
      if (message.player) return forward(message.player, message.payload)
      if (lastAck === undefined) ws.send('ready')
      lastAck = performance.now()
    })
    function ping() {
      if (ended) return
      const now = performance.now()
      // Removal notifications may stop arriving while the UDP route stays up.
      for (const [id, player] of players) {
        if (now - player.seen > PLAYER_IDLE_MS + 15_000) removePlayer(id)
      }
      if (lastAck !== undefined && now - lastAck > tunnelTimeout) {
        debug('relay.udp-timeout', { gapMs: Math.round(now - lastAck), controlGapMs: Math.round(now - lastControl),
          port: target.port, udpLease })
        detail = new LauncherError('DLCR203', 'UDP relay stopped responding.')
        return stop()
      }
      socket.send(channel.seal(0), error => {
        if (error) debug('relay.probe-failed', { error: error.message })
      })
      probe = setTimeout(ping, lastAck === undefined ? 500 : probeInterval)
    }
    socket.connect(target.port, target.address, ping)
  }

  ws.once('open', () => ws.send(password))
  const ready = new Promise<Room>(resolve => {
    ws.on('message', (data, binary) => {
      if (ended) return
      const message = dataBuffer(data)
      if (!binary) {
        try {
          const value: unknown = JSON.parse(message.toString())
          if (!endpoint && isConnection(value) && value.password === password && 'udpKey' in value &&
              typeof value.udpKey === 'string' && value.udpKey.length === tunnelKeyBytes * 2 && /^[a-f0-9]+$/.test(value.udpKey)) {
            return startTunnel(value, Buffer.from(value.udpKey, 'hex'))
          }
          if (value && typeof value === 'object') {
            if (room && 'remove' in value && typeof value.remove === 'number') return removePlayer(value.remove)
            if (!room && endpoint && lastAck !== undefined && 'code' in value && typeof value.code === 'string' && codePattern.test(value.code)) {
              room = { ...endpoint, code: value.code }
              lastControl = performance.now()
              udpLease = 'udpLease' in value && value.udpLease === true
              clearTimeout(deadline)
              return resolve(room)
            }
          }
        } catch { /* Invalid registration reply is handled below. */ }
      }
      detail = new LauncherError('DLCR205', 'Invalid relay response.')
      stop()
    })
  })

  const info = await Promise.race([ready, closed.then(error => { throw error })])
  return { ...info, closed }
}
