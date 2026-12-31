import type { KeyObject } from 'node:crypto'
import { logUniform, seedKey, unit } from './random.ts'
import { compareId, type CompensationRule, type Field, type Link, type Roll, type Rules, type Value } from './schema.ts'

import { boost, issue, limits, primaryValue, utility, valid } from './numeric.ts'

const EPSILON = 1e-10

function validateRules(rules: Rules, fields: ReadonlyMap<string, Field>): void {
  const range = rules.sharedFactorRange
  if (rules.compensateSharedScope && !rules.sharedScopeFactor ||
      range && (!rules.sharedScopeFactor || !(range[0] > 0 && range[0] <= 1 && range[1] >= 1 && Number.isFinite(range[1]))))
    throw new Error('Invalid shared multiplier range')
  if (!(rules.weakThreshold > 0 && rules.weakThreshold < 1) ||
      !Number.isInteger(rules.maxAttempts) || rules.maxAttempts < 1 || rules.maxAttempts > 1000) {
    throw new Error('Invalid weak threshold or maximum attempt count')
  }
  const seen = new Set<string>()
  for (const rule of rules.compensation) {
    const weak = fields.get(rule.weak)
    if (!weak || seen.has(rule.weak) || !rule.metric ||
        rule.candidates.length < 1 || rule.candidates.length > 3 ||
        new Set(rule.candidates).size !== rule.candidates.length ||
        rule.candidates.some(id => id === rule.weak || fields.get(id)?.scope !== weak.scope)) {
      throw new Error('Invalid compensation profile for ' + rule.weak)
    }
    const weights = rule.weights
    const validSum = rule.basis === 'weighted-sum' && rule.candidates.length === 1 && weights &&
      weights.weak > 0 && weights.candidate > 0 && Math.abs(weights.weak + weights.candidate - 1) <= EPSILON
    const validHeuristic = rule.basis === 'heuristic' && Number.isFinite(rule.minimumUtility) && rule.minimumUtility! > 1
    if (rule.basis !== 'product' && !validHeuristic && !validSum) {
      throw new Error('Invalid compensation metric for ' + rule.weak)
    }
    seen.add(rule.weak)
  }
}

function applyRule(
  rule: CompensationRule, weak: Value, options: readonly string[],
  available: ReadonlyMap<string, Field>, values: Map<string, Value>,
  allowBoost: boolean,
): Link | undefined {
  const weights = rule.basis === 'weighted-sum' ? rule.weights! : undefined
  const target = rule.basis === 'heuristic' ? Math.max(rule.minimumUtility!, 1 / Math.sqrt(weak.utility)) : 1
  let achieved = weights ? weights.weak * weak.utility : rule.basis === 'product' ? weak.utility : 1
  const sources: Link['sources'] = []
  for (const id of options) {
    const field = available.get(id)!
    const candidate = values.get(id)!
    const required = weights ? (target - achieved) / weights.candidate : rule.basis === 'product' ? target / achieved : target
    const amount = allowBoost ? boost(field, candidate, required) : candidate.value
    const strength = utility(field, amount)
    if (!(strength > 1) || !valid(field, amount)) continue
    if (rule.basis === 'heuristic' && strength + EPSILON < required) continue
    const raised = candidate.value !== amount
    values.set(id, { ...candidate, value: amount, utility: strength })
    sources.push({ id, utility: strength, raised })
    achieved = weights ? achieved + weights.candidate * strength : rule.basis === 'product' ? achieved * strength : strength
    if (achieved + EPSILON >= target) {
      return { weak: weak.id, weakUtility: weak.utility, basis: rule.basis, metric: rule.metric, target, achieved, sources }
    }
  }
}

function prepareGroups(catalog: Map<string, Field>, rules: Rules, preview: boolean) {
  const membersByGroup = new Map<string, Field[]>()
  const groupedFields = new Set<string>()
  const groupStats: Field[] = []
  for (const group of rules.orderedGroups ?? []) {
    if (!group || typeof group.id !== 'string' || !group.id || catalog.has(group.id) ||
        membersByGroup.has(group.id) || !Array.isArray(group.members) || group.members.length < 2) {
      throw new Error('Invalid ordered group: ' + group?.id)
    }
    const members: Field[] = []
    for (const id of group.members) {
      const field = catalog.get(id)
      if (!field || groupedFields.has(id) || (field.kind !== 'float' || field.sign === 'negative')) {
        throw new Error('Invalid ordered group member: ' + id)
      }
      groupedFields.add(id)
      members.push(field)
    }
    const first = members[0]
    if (members.some(field => field.scope !== first.scope || field.direction !== first.direction)) {
      throw new Error('Ordered group members must share scope and utility direction: ' + group.id)
    }
    const usable = members.every(field => !issue(field, preview))
    if (usable && members.some((field, i) => i > 0 && field.base <= members[i - 1].base)) {
      throw new Error('Ordered group base values must be strictly increasing: ' + group.id)
    }
    const bounds: [number, number] = usable ? [
      Math.max(...members.map(field => limits(field)[0] / field.base)),
      Math.min(...members.map(field => limits(field)[1] / field.base)),
    ] : [1, 1]
    groupStats.push({ id: group.id, scope: first.scope, direction: first.direction, kind: 'float',
      status: usable ? 'VERIFIED' : 'EXCLUDED', base: 1, bounds })
    membersByGroup.set(group.id, members)
  }
  const stats = [...catalog.values()].filter(field => !groupedFields.has(field.id)).concat(groupStats)
  return { stats, membersByGroup }
}

function expandGroups(values: Iterable<Value>, membersByGroup: ReadonlyMap<string, Field[]>): Value[] | string {
  const expanded: Value[] = []
  for (const value of values) {
    const members = membersByGroup.get(value.id)
    if (!members) {
      expanded.push(value)
      continue
    }

    let previousInitial = 0
    let previousValue = 0
    for (const field of members) {
      const initial = field.base * value.initial
      const amount = field.base * value.value
      if (!valid(field, initial) || !valid(field, amount) || initial <= previousInitial || amount <= previousValue) {
        return 'invalid-ordered-group:' + value.id
      }
      expanded.push({ ...value, id: field.id, base: field.base, group: value.id, initial, value: amount })
      previousInitial = initial
      previousValue = amount
    }
  }
  return expanded.sort((a, b) => compareId(a.id, b.id))
}

function generateScope(
  key: KeyObject, scope: string, available: ReadonlyMap<string, Field>, rules: Rules,
  rulesByField: ReadonlyMap<string, CompensationRule>, membersByGroup: ReadonlyMap<string, Field[]>,
) {
  const rejected: string[] = []
  const shared = rules.sharedScopeFactor && !rules.independentScopes?.includes(scope)
  for (let attempt = 0; attempt < rules.maxAttempts; attempt++) {
    const range = shared ? rules.sharedFactorRange : undefined
    const sharedFactor = range
      ? range[0] * (range[1] / range[0]) ** unit(key, 'scope-primary', attempt, scope)
      : shared ? logUniform(unit(key, 'scope-primary', attempt, scope)) : undefined
    const values = new Map<string, Value>()
    for (const field of available.values()) {
      const primaryFactor = sharedFactor ?? logUniform(unit(key, 'primary', attempt, field.id))
      const amount = primaryValue(field, primaryFactor)
      if (!valid(field, amount)) {
        rejected.push('invalid-primary:' + field.id)
        break
      }
      values.set(field.id, { id: field.id, base: field.base, primaryFactor, initial: amount,
        value: amount, utility: utility(field, amount) })
    }
    if (values.size !== available.size) continue

    const links: Link[] = []
    const reserved = new Set<string>()
    const weakValues = [...values.values()].filter(value => value.utility < rules.weakThreshold)
    const weakIds = new Set(weakValues.map(value => value.id))
    let blocked = false
    for (const value of rules.compensateSharedScope ? weakValues.slice(0, 1) : weakValues) {
      const rule = rulesByField.get(value.id)
      const candidates = (rule?.candidates ?? [])
        .filter(id => values.has(id) && !weakIds.has(id) && !reserved.has(id))
        .map(id => ({ id, rank: unit(key, 'compensator', attempt, value.id, id) }))
        .sort((a, b) => a.rank - b.rank || compareId(a.id, b.id))
      // A shared multiplier can credit existing strengths, but cannot boost a field independently.
      const link = rule && applyRule(rule, value, candidates.map(candidate => candidate.id), available, values, !shared)
      if (!link) {
        rejected.push('uncompensated:' + value.id)
        blocked = true
        break
      }
      links.push(link)
      for (const source of link.sources) reserved.add(source.id)
    }
    if (blocked) continue
    const expanded = expandGroups(values.values(), membersByGroup)
    if (typeof expanded === 'string') {
      rejected.push(expanded)
      continue
    }
    return { attempts: attempt + 1, rejected, values: expanded, links }
  }
  return { attempts: rules.maxAttempts, rejected }
}

export function generate(seed: string, fields: readonly Field[], rules: Rules, preview = false): Roll {
  const key = seedKey(seed)
  const catalog = new Map(fields.map(field => [field.id, field]))
  if (catalog.size !== fields.length || fields.some(field => !field.id || !field.scope)) {
    throw new Error('Missing or duplicate field ID or missing scope')
  }
  const { stats, membersByGroup } = prepareGroups(catalog, rules, preview)
  validateRules(rules, new Map(stats.map(field => [field.id, field])))
  const rulesByField = new Map(rules.compensation.map(rule => [rule.weak, rule]))
  const available = new Map<string, Field>()
  const excluded: Array<{ id: string; reason: string }> = []
  for (const field of stats.sort((a, b) => compareId(a.id, b.id))) {
    const reason = issue(field, preview)
    if (!reason) {
      available.set(field.id, field)
      continue
    }
    const members = membersByGroup.get(field.id)
    if (!members) excluded.push({ id: field.id, reason })
    else for (const member of members) {
      excluded.push({ id: member.id, reason: issue(member, preview) ?? 'ordered-group-unavailable:' + field.id })
    }
  }

  excluded.sort((a, b) => compareId(a.id, b.id))
  const rejected: string[] = []
  const scopeAttempts: Array<{ scope: string; attempts: number }> = []
  if (available.size === 0) return { status: 'rejected', rejected: ['no-eligible-fields'], excluded, scopeAttempts }

  const scopes = new Map<string, Map<string, Field>>()
  for (const field of available.values()) {
    const scope = scopes.get(field.scope) ?? new Map<string, Field>()
    scope.set(field.id, field)
    scopes.set(field.scope, scope)
  }

  const values: Value[] = []
  const links: Link[] = []
  let attempt = 0
  for (const [scope, stats] of [...scopes].sort(([a], [b]) => compareId(a, b))) {
    const result = generateScope(key, scope, stats, rules, rulesByField, membersByGroup)
    rejected.push(...result.rejected)
    scopeAttempts.push({ scope, attempts: result.attempts })
    if (!result.values) return { status: 'rejected', rejected, excluded, scopeAttempts }
    attempt = Math.max(attempt, result.attempts - 1)
    values.push(...result.values)
    links.push(...result.links)
  }
  values.sort((a, b) => compareId(a.id, b.id))
  links.sort((a, b) => compareId(a.weak, b.weak))
  return { status: 'accepted', attempt, rejected, excluded, values, links, scopeAttempts }
}
