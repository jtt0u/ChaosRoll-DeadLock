import { createHmac } from 'node:crypto'

export function diagnosticRoll(seed: string): { health: number; cooldown: number } {
  if (!/^[\da-f]{32}$/i.test(seed)) throw new Error('Expected a 128-bit hexadecimal seed.')
  function draw(key: string, min: number, max: number): number {
    const sample = createHmac('sha256', Buffer.from(seed, 'hex')).update(`stage0/v1/${key}`).digest().readUInt32BE()
    return min + Math.floor((sample / 2 ** 32) * (max - min + 1))
  }
  return {
    health: draw('hero_priest/EMaxHealth', 850, 950),
    cooldown: draw('ability_warden_crowd_control/AbilityCooldown', 7000, 10000) / 1000,
  }
}
