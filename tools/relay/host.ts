import { createSocket, type Socket } from 'node:dgram'
import { WebSocket } from 'ws'
import { LauncherError, withErrorCode } from '../launcher-error.ts'
import { codePattern, type Connection, dataBuffer, hostPath, isConnection, MAX_BUFFERED, MAX_CONTROL, MAX_PACKET,
  MAX_PLAYERS } from './protocol.ts'
import { createTunnel, probeInterval, tunnelKeyBytes, tunnelTimeout } from './tunnel.ts'

interface Room extends Connection {
  code: string
}

interface PlayerSocket {
  socket: Socket
  pending: Buffer[]
  connected: boolean
}

export async function connectRelay(origin: URL, key: string, gamePort: number, password: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const url = new URL(hostPath, origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const ws = new WebSocket(url, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    handshakeTimeout: 8000, maxPayload: MAX_CONTROL, perMessageDeflate: false,
  })
  const players = new Map<number, PlayerSocket>()
  const stop = () => ws.terminate()
  signal.addEventListener('abort', stop, { once: true })
  let detail: Error | undefined
  let room: Room | undefined
  let endpoint: Connection | undefined
  let udp: Socket | undefined
  let tunnel: ReturnType<typeof createTunnel> | undefined
  let probe: NodeJS.Timeout | undefined
  let lastAck = 0
  const closed = new Promise<Error>(resolve => {
    ws.on('error', error => { detail ??= withErrorCode('DLCR203', error) })
    ws.once('close', (code, reason) => {
      clearTimeout(deadline)
      clearInterval(probe)
      udp?.close()
      signal.removeEventListener('abort', stop)
      for (const id of players.keys()) removePlayer(id)
      resolve(detail ?? new LauncherError('DLCR203', `Relay disconnected (${code}${reason.length ? `: ${reason}` : ''}).`))
    })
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
      if (existing.connected) {
        if (existing.socket.getSendQueueSize() < MAX_BUFFERED) existing.socket.send(packet, () => {})
      } else if (existing.pending.length < 8) existing.pending.push(packet)
      return
    }
    if (players.size >= MAX_PLAYERS) return
    const socket = createSocket('udp4')
    const player: PlayerSocket = { socket, pending: [packet], connected: false }
    players.set(id, player)
    socket.on('error', () => removePlayer(id))
    socket.on('message', response => {
      if (response.length > 0 && response.length <= MAX_PACKET && ws.readyState === WebSocket.OPEN &&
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
      if (ws.readyState !== WebSocket.OPEN) return
      const message = channel.open(data)
      if (!message) return
      if (message.player) return forward(message.player, message.payload)
      if (!lastAck) ws.send('ready')
      lastAck = Date.now()
    })
    function ping() {
      if (ws.readyState !== WebSocket.OPEN) return
      if (lastAck && Date.now() - lastAck > tunnelTimeout) {
        detail = new LauncherError('DLCR203', 'UDP relay stopped responding.')
        return stop()
      }
      socket.send(channel.seal(0), () => {})
      probe = setTimeout(ping, lastAck ? probeInterval : 500)
    }
    socket.connect(target.port, target.address, ping)
  }

  ws.once('open', () => ws.send(password))
  const ready = new Promise<Room>(resolve => {
    ws.on('message', (data, binary) => {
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
            if (!room && endpoint && lastAck && 'code' in value && typeof value.code === 'string' && codePattern.test(value.code)) {
              room = { ...endpoint, code: value.code }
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
