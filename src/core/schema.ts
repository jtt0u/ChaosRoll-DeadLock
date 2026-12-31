export type FieldStatus = 'VERIFIED' | 'EXPERIMENTAL' | 'UNSUPPORTED' | 'EXCLUDED'
export type Direction = 'higher' | 'lower'

export interface Field {
  id: string
  scope: string
  status: FieldStatus
  base: number
  direction: Direction
  sign?: 'negative'
  sentinels?: readonly number[]
  exclusion?: string
  // Bounds are magnitudes. Native upgrade offsets are signed additions to the rolled base.
  bounds: readonly [number, number]
  upgrades?: { offsets: readonly number[]; bounds: readonly [number, number] }
  kind: 'integer' | 'float'
}

export interface CompensationRule {
  weak: string
  candidates: readonly string[]
  basis: 'product' | 'heuristic' | 'weighted-sum'
  metric: string
  minimumUtility?: number
  weights?: { weak: number; candidate: number }
}

export interface Rules {
  weakThreshold: number
  maxAttempts: number
  compensation: readonly CompensationRule[]
  sharedScopeFactor?: boolean
  independentScopes?: readonly string[]
  // One link accounts for a shared good/bad multiplier across a whole ability.
  compensateSharedScope?: boolean
  sharedFactorRange?: readonly [number, number]
  orderedGroups?: ReadonlyArray<{ id: string; members: readonly string[] }>
}

export interface Value {
  id: string
  base: number
  group?: string
  primaryFactor: number
  initial: number
  value: number
  utility: number
}

export interface Link {
  weak: string
  weakUtility: number
  basis: CompensationRule['basis']
  metric: string
  target: number
  achieved: number
  sources: Array<{ id: string; utility: number; raised: boolean }>
}

export type Roll = {
  status: 'accepted'
  attempt: number
  rejected: string[]
  scopeAttempts: Array<{ scope: string; attempts: number }>
  excluded: Array<{ id: string; reason: string }>
  values: Value[]
  links: Link[]
} | {
  status: 'rejected'
  rejected: string[]
  scopeAttempts: Array<{ scope: string; attempts: number }>
  excluded: Array<{ id: string; reason: string }>
}

export function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
