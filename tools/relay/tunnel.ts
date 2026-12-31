import { createCipheriv, createDecipheriv } from 'node:crypto'
import { MAX_PACKET } from './protocol.ts'

// Each registration gets two independent AES-256-GCM keys via the private WSS
// control channel. The public join response never contains this material.
const magic = Buffer.from('DLU2')
const nonceBytes = 12
const headerBytes = nonceBytes + 4
const tagBytes = 16
export const tunnelKeyBytes = 64
export const maxDatagram = headerBytes + MAX_PACKET + tagBytes
export const probeInterval = 5000
export const tunnelTimeout = 30000

export function isTunnelPacket(packet: Buffer) {
  return packet.subarray(0, magic.length).equals(magic)
}

export function createTunnel(keys: Buffer, role: 'host' | 'relay') {
  if (keys.length !== tunnelKeyBytes) throw new Error('Invalid UDP session keys')
  const outbound = role === 'host' ? keys.subarray(0, 32) : keys.subarray(32)
  const inbound = role === 'host' ? keys.subarray(32) : keys.subarray(0, 32)
  let sequence = 0n
  let highest = 0n
  // Accept reordering without holding packets for a missing sequence number.
  const recent = new BigUint64Array(1024)

  function seal(player: number, payload: Buffer = Buffer.alloc(0)) {
    const header = Buffer.allocUnsafe(headerBytes)
    magic.copy(header)
    header.writeBigUInt64BE(++sequence, 4)
    header.writeUInt32BE(player, nonceBytes)
    const cipher = createCipheriv('aes-256-gcm', outbound, header.subarray(0, nonceBytes))
    cipher.setAAD(header)
    return Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag()])
  }

  function open(packet: Buffer) {
    if (packet.length < headerBytes + tagBytes || packet.length > maxDatagram || !isTunnelPacket(packet)) return
    const seq = packet.readBigUInt64BE(4)
    const slot = Number(seq % BigInt(recent.length))
    if (!seq || seq + BigInt(recent.length) <= highest || recent[slot] === seq) return
    const player = packet.readUInt32BE(nonceBytes)
    if ((player === 0) !== (packet.length === headerBytes + tagBytes)) return
    const cipher = createDecipheriv('aes-256-gcm', inbound, packet.subarray(0, nonceBytes))
    cipher.setAAD(packet.subarray(0, headerBytes))
    cipher.setAuthTag(packet.subarray(-tagBytes))
    let payload: Buffer
    try {
      payload = Buffer.concat([cipher.update(packet.subarray(headerBytes, -tagBytes)), cipher.final()])
    } catch { return }
    recent[slot] = seq
    if (seq > highest) highest = seq
    return { player, payload, seq }
  }

  return { seal, open }
}
