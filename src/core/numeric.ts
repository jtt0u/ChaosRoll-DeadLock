import { MAX_FACTOR, MIN_FACTOR } from './random.ts'
import type { Field, Value } from './schema.ts'

function sign(field: Field): 1 | -1 {
  return field.sign === 'negative' ? -1 : 1
}

function validBounds(bounds: readonly [number, number]): boolean {
  return Array.isArray(bounds) && bounds.length === 2 &&
    bounds.every(Number.isFinite) && bounds[0] > 0 && bounds[0] <= bounds[1]
}

export function validateNumericProfile(field: Omit<Field, 'base'>): void {
  if ((field.direction !== 'higher' && field.direction !== 'lower') ||
      (field.kind !== 'integer' && field.kind !== 'float') ||
      (field.sign !== undefined && field.sign !== 'negative') || !validBounds(field.bounds)) {
    throw new Error('Invalid numeric profile: ' + field.id)
  }
  if (field.sentinels !== undefined && (!Array.isArray(field.sentinels) || !field.sentinels.every(Number.isFinite))) {
    throw new Error('Invalid sentinel values: ' + field.id)
  }
  const upgrades = field.upgrades
  if (upgrades !== undefined && (!upgrades || !Array.isArray(upgrades.offsets) || !upgrades.offsets.length ||
      !upgrades.offsets.every(Number.isFinite) || !validBounds(upgrades.bounds))) {
    throw new Error('Invalid upgrade profile: ' + field.id)
  }
}

export function limits(field: Field): [number, number] {
  const magnitude = Math.abs(field.base)
  let min = Math.max(field.bounds[0], magnitude * MIN_FACTOR)
  let max = Math.min(field.bounds[1], magnitude * MAX_FACTOR)
  if (field.upgrades) {
    for (const offset of field.upgrades.offsets) {
      min = Math.max(min, field.upgrades.bounds[0] - sign(field) * offset)
      max = Math.min(max, field.upgrades.bounds[1] - sign(field) * offset)
    }
  }
  return field.kind === 'integer' ? [Math.ceil(min), Math.floor(max)] : [min, max]
}

export function valid(field: Field, amount: number): boolean {
  const [min, max] = limits(field)
  const magnitude = amount * sign(field)
  if (!Number.isFinite(amount) || magnitude <= 0 || magnitude < min || magnitude > max ||
      (field.kind === 'integer' && !Number.isSafeInteger(amount)) || field.sentinels?.includes(amount)) return false
  const upgrades = field.upgrades
  return upgrades?.offsets.every(offset => {
    const upgraded = amount + offset
    const upgradedMagnitude = upgraded * sign(field)
    const [stageMin, stageMax] = upgrades.bounds
    return upgradedMagnitude >= stageMin && upgradedMagnitude <= stageMax && !field.sentinels?.includes(upgraded)
  }) ?? true
}

export function utility(field: Field, amount: number): number {
  const factor = amount / field.base
  return field.direction === 'higher' ? factor : 1 / factor
}

export function issue(field: Field, preview: boolean): string | undefined {
  if (field.status !== 'VERIFIED' && !(preview && field.status === 'EXPERIMENTAL')) {
    return field.status + (field.exclusion ? ':' + field.exclusion : '')
  }
  validateNumericProfile(field)
  if (!Number.isFinite(field.base) || field.base === 0) return 'zero-or-non-finite-base'
  if (field.sentinels?.includes(field.base)) return 'sentinel-base'
  if (field.base * sign(field) <= 0) return 'unapproved-base-sign'
  if (!valid(field, field.base)) return 'base-outside-field-profile'
}

export function primaryValue(field: Field, factor: number): number {
  const magnitude = Math.abs(field.base) * factor
  return sign(field) * (field.kind === 'integer' ? Math.round(magnitude) : magnitude)
}

export function boost(field: Field, value: Value, required: number): number {
  if (value.utility >= required) return value.value
  const [min, max] = limits(field)
  const base = Math.abs(field.base)
  if (field.direction === 'higher') {
    const target = base * required
    return sign(field) * Math.min(max, field.kind === 'integer' ? Math.ceil(target) : target)
  }
  const target = base / required
  return sign(field) * Math.max(min, field.kind === 'integer' ? Math.floor(target) : target)
}
