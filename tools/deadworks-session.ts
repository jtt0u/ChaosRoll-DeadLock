import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { diagnosticRoll } from '../src/core/diagnostic-roll.ts'
import { seedKey } from '../src/core/random.ts'
import { game6913, selectSessionTarget, sha256, type GameTarget } from './check-game.ts'
import { preparePriestRoll, preparePriestWeaponRoll, prepareWardenFlaskRoll, RollRejectedError } from './stage1-roll.ts'
import { defaultAbilityVData, prepareAbilityRoll } from './stage2-roll.ts'
import { prepareKelvinGrenadeRoll } from './native-ability-stats.ts'
import { loadGlobalAbilityStatsRoller, matchRosterVersion, teamBalanceVersion, wideRandomVersion, type GlobalAbilityStatsVersion } from './global-ability-stats.ts'
import type { RosterVersion } from './ability-catalog.ts'
import { loadTrooperStatsRoller, prepareTrooperStats } from './trooper-stats.ts'
import { loadNeutralStatsRoller, prepareNeutralStats } from './neutral-stats.ts'
import { loadItemStatsRoller, prepareItemStats } from './item-stats.ts'
import { loadObjectiveStatsRoller, prepareObjectiveStats } from './objective-stats.ts'
import { loadArsenalRoller, type ArsenalVersion } from './arsenal-stats.ts'
import { balanceTeams } from './team-balance.ts'

export const deadworksVersion = game6913.deadworksVersion

export function checkPlayableProfile(profile: string): void {
  if (profile === 'swap' || profile === 'abilities' || profile === 'ability-probe') {
    throw new Error('Ability replacement profiles are retired. Use global-ability-stats to modify native ability numbers.')
  }
}

export function isNativeAbilityProfile(profile: string): boolean {
  return profile === 'flask-stats' || profile === 'grenade-stats' || profile === 'ability-stats' ||
    profile === 'global-ability-stats' || profile === 'match-stats'
}

function teamArsenal(version?: GlobalAbilityStatsVersion) {
  return version === teamBalanceVersion ? 6 : version === 8 ? 4 : undefined
}

function isArsenalVersion(version: unknown): version is ArsenalVersion {
  return version === 1 || version === 2 || version === 3 || version === 4 || version === 5 || version === 6
}

export async function loadMatchStatsRoller(target = game6913, globalStatsVersion: Exclude<GlobalAbilityStatsVersion, 1 | 2> = wideRandomVersion,
  rosterVersion = matchRosterVersion(globalStatsVersion)) {
  const wide = globalStatsVersion === wideRandomVersion
  const [rollAbilities, rollTroopers, rollNeutral, rollItem, rollObjectives] = await Promise.all([
    loadGlobalAbilityStatsRoller(globalStatsVersion, target, rosterVersion), loadTrooperStatsRoller(3, target, wide), loadNeutralStatsRoller(target, wide),
    loadItemStatsRoller(target, wide), loadObjectiveStatsRoller(3, target, wide),
  ])
  const arsenalVersion = teamArsenal(globalStatsVersion)
  const equipment = arsenalVersion ? await loadArsenalRoller(target, rosterVersion) : undefined
  return (seed: string) => {
    const globalStats = rollAbilities(seed)
    const arsenal = equipment?.(seed, arsenalVersion)
    if (arsenal) balanceTeams(globalStats, arsenal, seed, target.gameBuild)
    return { globalStats, troopers: rollTroopers(seed), neutral: rollNeutral(seed),
      itemStats: rollItem(seed), objectiveStats: rollObjectives(seed), ...(arsenal ? { arsenal } : {}) }
  }
}

export async function createSession(profile: string, seed?: string, matchId: string = randomUUID(),
  options: { vdata?: string; candidate?: string; target?: GameTarget; globalStatsVersion?: GlobalAbilityStatsVersion;
    trooperStatsVersion?: 1 | 2 | 3; objectiveStatsVersion?: 1 | 2 | 3; includeArsenal?: boolean;
    arsenalVersion?: ArsenalVersion; rosterVersion?: RosterVersion } = {}) {
  const target = options.target ?? game6913
  if (target.gameVersion !== '6913' && profile !== 'match-stats')
    throw new Error(`Deadlock ${target.gameVersion} requires the match-stats profile.`)
  const abilityProfile = profile === 'abilities' || profile === 'ability-probe'
  const numericProfile = isNumericProfile(profile)
  if (profile !== 'baseline' && profile !== 'numbers' && profile !== 'swap' && profile !== 'roll' &&
      profile !== 'objectives' && !numericProfile && !abilityProfile) {
    throw new Error('Unknown profile: ' + profile)
  }
  if ((profile === 'ability-probe') !== (options.candidate !== undefined) || (!abilityProfile && options.vdata)) {
    throw new Error('--candidate is required for ability-probe. --vdata is accepted by the ability profiles.')
  }
  const seeded = profile === 'roll' || numericProfile || abilityProfile
  if (seed !== undefined && !seeded) {
    throw new Error('--seed requires --profile roll, priest-stats, weapon-stats, flask-stats, grenade-stats, ability-stats, global-ability-stats, trooper-stats, neutral-stats, item-stats, objective-stats or match-stats.')
  }
  if (seed !== undefined) seedKey(seed)
  const matchSeed = seeded ? (seed ?? randomBytes(16).toString('hex')).toLowerCase() : null
  const session = { schemaVersion: 1, matchId, gameBuild: target.gameBuild, deadworksVersion: target.deadworksVersion,
    profile, seed: matchSeed }
  if (abilityProfile) {
    const roll = await prepareAbilityRoll(matchSeed!, options.vdata ?? defaultAbilityVData, options.candidate)
    const { candidate, compatibilityHash, loadouts, precache, resources } = roll
    const abilities = { candidate, compatibilityHash, loadouts, precache, resources, payloadHash: sha256(JSON.stringify(roll)) }
    return { ...session, expected: null, abilities }
  }
  if (profile === 'priest-stats') return { ...session, expected: null, priest: await preparePriestRoll(matchSeed!) }
  if (profile === 'weapon-stats') return { ...session, expected: null, weapon: await preparePriestWeaponRoll(matchSeed!) }
  if (profile === 'flask-stats') return { ...session, expected: null, flask: await prepareWardenFlaskRoll(matchSeed!) }
  if (profile === 'grenade-stats') return { ...session, expected: null, grenade: await prepareKelvinGrenadeRoll(matchSeed!) }
  if (profile === 'trooper-stats') return { ...session, expected: null, troopers: await prepareTrooperStats(matchSeed!, options.trooperStatsVersion) }
  if (profile === 'neutral-stats') return { ...session, expected: null, neutral: await prepareNeutralStats(matchSeed!) }
  if (profile === 'item-stats') return { ...session, expected: null, itemStats: await prepareItemStats(matchSeed!) }
  if (profile === 'objective-stats') return { ...session, expected: null, objectiveStats: await prepareObjectiveStats(matchSeed!, options.objectiveStatsVersion) }
  if (profile === 'global-ability-stats' || profile === 'match-stats') {
    const balanced = teamArsenal(options.globalStatsVersion)
    const wide = profile === 'match-stats' && (options.globalStatsVersion === wideRandomVersion ||
      options.globalStatsVersion === undefined || options.globalStatsVersion <= 2)
    if (balanced && (profile !== 'match-stats' || options.includeArsenal === false ||
        (options.arsenalVersion !== undefined && options.arsenalVersion !== balanced)) ||
        !balanced && (options.arsenalVersion === 4 || options.arsenalVersion === 6))
      throw new Error('Team stats and arsenal must be used together.')
    if (options.arsenalVersion === 5 && !wide) throw new Error('Arsenal v5 requires Random v9.')
    const rosterVersion = options.rosterVersion ?? matchRosterVersion(options.globalStatsVersion)
    const arsenal = !balanced && profile === 'match-stats' && options.includeArsenal !== false ? await loadArsenalRoller(target, rosterVersion) : undefined
    const roll = profile === 'match-stats'
      ? await loadMatchStatsRoller(target, options.globalStatsVersion === 1 || options.globalStatsVersion === 2
        ? undefined : options.globalStatsVersion, rosterVersion)
      : await loadGlobalAbilityStatsRoller(options.globalStatsVersion).then(rollAbilities =>
        (seed: string) => ({ globalStats: rollAbilities(seed) }))
    let selectedSeed = matchSeed!
    for (let attempt = 0; ; attempt++) {
      try {
        return { ...session, seed: selectedSeed, expected: null, ...roll(selectedSeed),
          ...(arsenal ? { arsenal: arsenal(selectedSeed, options.arsenalVersion ?? (wide ? 5 : undefined)) } : {}) }
      } catch (error) {
        if (seed !== undefined || !(error instanceof RollRejectedError) || attempt === 7) throw error
        selectedSeed = randomBytes(16).toString('hex')
      }
    }
  }
  if (profile === 'ability-stats') {
    const [flask, grenade] = await Promise.all([prepareWardenFlaskRoll(matchSeed!), prepareKelvinGrenadeRoll(matchSeed!)])
    return { ...session, expected: null, flask, grenade }
  }
  const expected = matchSeed !== null ? diagnosticRoll(matchSeed) : profile === 'numbers' ? { health: 900, cooldown: 8 } : null
  return { ...session, expected }
}

function isNumericProfile(profile: string): boolean {
  return profile === 'priest-stats' || profile === 'weapon-stats' || profile === 'trooper-stats' ||
    profile === 'neutral-stats' || profile === 'item-stats' || profile === 'objective-stats' || isNativeAbilityProfile(profile)
}

export async function writeSession(root: string, session: Awaited<ReturnType<typeof createSession>>) {
  const bytes = Buffer.from(JSON.stringify(session, null, 2) + '\n')
  const destination = join(root, session.matchId)
  await mkdir(root, { recursive: true })
  const staging = join(root, '.' + session.matchId)
  await mkdir(staging)
  const file = join(staging, 'session.json')
  try {
    await writeFile(file, bytes, { flag: 'wx' })
    await rename(staging, destination)
  } catch (error) {
    await rm(file, { force: true })
    await rmdir(staging)
    throw error
  }
  return { destination, bytes }
}

export async function readSession(bytes: Buffer, vdata?: string): ReturnType<typeof createSession> {
  const session: unknown = JSON.parse(bytes.toString('utf8'))
  if (!session || typeof session !== 'object' || !('matchId' in session) || typeof session.matchId !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session.matchId) ||
      !('profile' in session) || typeof session.profile !== 'string' ||
      !('gameBuild' in session) || !('deadworksVersion' in session) ||
      !('seed' in session) || (session.seed !== null && typeof session.seed !== 'string')) {
    throw new Error('Invalid Deadworks session metadata.')
  }
  const pinned = selectSessionTarget(session.gameBuild)
  const target = pinned.gameVersion === '6965' && session.deadworksVersion === '0.6.9'
    ? { ...pinned, deadworksVersion: session.deadworksVersion }
    : pinned
  if (session.deadworksVersion !== target.deadworksVersion)
    throw new Error('Deadworks version differs from the pinned game target.')
  const abilityProfile = session.profile === 'abilities' || session.profile === 'ability-probe'
  if ((session.profile === 'roll' || isNumericProfile(session.profile) || abilityProfile) &&
      session.seed === null) {
    throw new Error('Seeded Deadworks session is missing its seed.')
  }
  let candidate: string | undefined
  if (session.profile === 'ability-probe') {
    if (!('abilities' in session) || !session.abilities || typeof session.abilities !== 'object' ||
        !('candidate' in session.abilities) || typeof session.abilities.candidate !== 'string') {
      throw new Error('Missing ability probe candidate.')
    }
    candidate = session.abilities.candidate
  }
  const globalStats = (session as { globalStats?: { rollVersion?: unknown; audit?: { rosterVersion?: unknown } } }).globalStats
  const version = globalStats?.rollVersion
  if (version !== undefined && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== 6 && version !== 7 &&
      version !== 8 && version !== wideRandomVersion && version !== teamBalanceVersion)
    throw new Error('Unsupported global stats version.')
  const globalStatsVersion = session.profile === 'global-ability-stats' ? version ?? 1 :
    session.profile === 'match-stats' ? version : undefined
  const trooperVersion = (session as { troopers?: { rollVersion?: unknown } }).troopers?.rollVersion
  if (trooperVersion !== undefined && trooperVersion !== 2 && trooperVersion !== 3) throw new Error('Unsupported trooper stats version.')
  const trooperStatsVersion = session.profile === 'trooper-stats' ? trooperVersion ?? 1 : undefined
  const objectiveVersion = (session as { objectiveStats?: { rollVersion?: unknown } }).objectiveStats?.rollVersion
  if (objectiveVersion !== undefined && objectiveVersion !== 2 && objectiveVersion !== 3) throw new Error('Unsupported objective stats version.')
  const objectiveStatsVersion = session.profile === 'objective-stats' ? objectiveVersion ?? 1 : undefined
  const arsenalVersion = (session as { arsenal?: { version?: unknown } }).arsenal?.version
  if ((version === 8) !== (arsenalVersion === 4) || (version === teamBalanceVersion) !== (arsenalVersion === 6))
    throw new Error('Team stats and arsenal must be used together.')
  if ('arsenal' in session && !isArsenalVersion(arsenalVersion))
    throw new Error('Unsupported arsenal version.')
  const expected = await createSession(session.profile, session.seed ?? undefined, session.matchId,
    { candidate, vdata, target, globalStatsVersion, trooperStatsVersion, objectiveStatsVersion,
      includeArsenal: 'arsenal' in session,
      rosterVersion: globalStats?.audit?.rosterVersion === undefined ? 1 : undefined,
      arsenalVersion: isArsenalVersion(arsenalVersion) ? arsenalVersion : undefined })
  if (!isDeepStrictEqual(session, expected)) throw new Error('Session differs from its pinned profile and seed.')
  return expected
}
