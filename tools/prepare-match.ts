import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkGame, checkGameFiles, selectGameTarget } from './check-game.ts'
import { checkPlayableProfile, createSession, writeSession } from './deadworks-session.ts'
import { teamBalanceVersion } from './global-ability-stats.ts'
import { debug, debugError, loadLauncherDebug } from './launcher-debug.ts'
import { LauncherError, launcherStep, withErrorCode } from './launcher-error.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
loadLauncherDebug('match-preparation')
try {
  const args = parseArgs({ options: { profile: { type: 'string', default: 'baseline' },
    steamapps: { type: 'string' }, seed: { type: 'string' }, 'server-root': { type: 'string' }, 'team-balance': { type: 'boolean' },
    'game-version': { type: 'string', default: '6913' }, quiet: { type: 'boolean' } } }).values
  const target = await launcherStep('DLCR110', () => selectGameTarget(args['game-version']))
  debug('match.prepare', { profile: args.profile, version: target.gameVersion })
  await launcherStep('DLCR111', () => checkPlayableProfile(args.profile))
  if (args['server-root'] && args.steamapps) throw new LauncherError('DLCR001', 'Choose --server-root or --steamapps.')
  await launcherStep('DLCR110', async () => {
    if (args['server-root']) await checkGameFiles(join(args['server-root'], 'game'), target)
    else await checkGame(args.steamapps, target)
  })
  const { destination } = await launcherStep('DLCR111', async () => {
    if (args['team-balance'] && args.profile !== 'match-stats') throw new Error('--team-balance requires match-stats.')
    const session = await createSession(args.profile, args.seed, undefined, { target, globalStatsVersion: args['team-balance'] ? teamBalanceVersion : undefined })
    return writeSession(join(root, 'data', 'generated'), session)
  })
  debug('match.prepared', { destination })
  console.log(destination)
} catch (error) {
  debugError('match.prepare-failed', error)
  if (!process.argv.includes('--quiet')) throw error
  console.error(withErrorCode('DLCR001', error).message)
  process.exitCode = 1
}
