import { randomUUID } from 'node:crypto'
import { rename, rm, writeFile } from 'node:fs/promises'
import release from '../package.json' with { type: 'json' }
import type { createSession } from './deadworks-session.ts'

type Session = Awaited<ReturnType<typeof createSession>>
type ServerExit = { code: number | null; signal: NodeJS.Signals | null; failed: boolean }

export async function openMatchReport(path: string, session: Session, sessionSha256: string, prepareMs?: number) {
  const { matchId, seed, gameBuild, deadworksVersion, profile } = session
  const expected = `[ChaosRoll] match-result match=${matchId} seed=${seed} build=${gameBuild} deadworks=${deadworksVersion} `
  const header = {
    schemaVersion: 1, matchId, seed, gameBuild, deadworksVersion, profile, release: release.version,
    sessionSha256, prepareMs, startedAt: new Date().toISOString(),
  }
  let result: string | undefined
  let reportWrite: Promise<void> | undefined

  async function save(serverExit?: ServerExit) {
    const status = result ? 'completed' : serverExit ? (serverExit.failed ? 'failed' : 'interrupted') : 'running'
    const contents = JSON.stringify({ ...header, status, result, serverExit,
      stoppedAt: serverExit ? new Date().toISOString() : undefined }, null, 2) + '\n'
    const staged = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(staged, contents, { flag: 'wx' })
      await rename(staged, path)
    } finally {
      await rm(staged, { force: true })
    }
  }

  await save()
  return {
    observe(line: string) {
      const marker = line.indexOf('[ChaosRoll] ')
      if (result || marker === -1 || !line.startsWith(expected, marker)) return
      result = line.slice(marker).trimEnd()
      reportWrite = save().catch(error => console.error(`[DLCR] Could not update ${path}:`, error))
    },
    async finish(exit: ServerExit) {
      await reportWrite
      await save(exit).catch(error => console.error(`[DLCR] Could not finalize ${path}:`, error))
    },
  }
}
