import { createHmac, createSecretKey, type KeyObject } from 'node:crypto'

export const MIN_FACTOR = 0.01
export const MAX_FACTOR = 50

export function seedKey(seed: string): KeyObject {
  if (!/^[\da-f]{32}$/i.test(seed)) throw new Error('Expected a 128-bit hexadecimal seed')
  // Reuse the imported key for all draws from this seed.
  return createSecretKey(Buffer.from(seed, 'hex'))
}

export function unit(key: KeyObject, domain: string, ...parts: Array<string | number>): number {
  const digest = createHmac('sha256', key).update(JSON.stringify([1, domain, ...parts])).digest()
  // 48 bits are exactly representable and the quotient is strictly below 1.
  return digest.readUIntBE(0, 6) / 2 ** 48
}

export function logUniform(u: number): number {
  if (!Number.isFinite(u) || u < 0 || u >= 1) throw new RangeError('Expected 0 <= u < 1')
  return Math.min(MAX_FACTOR, MIN_FACTOR * (MAX_FACTOR / MIN_FACTOR) ** u)
}
