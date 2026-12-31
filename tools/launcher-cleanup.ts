import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { selectGameTarget, sha256 } from './check-game.ts'
import { debugError } from './launcher-debug.ts'
import { preferencesDirectory } from './launcher-language.ts'
import { powershell, powershellCommand } from './server-process.ts'

const marker = '.chaos-roll-owned'
const markerValue = 'Chaos Roll launcher\n'
const serverName = 'ChaosRoll-6965'
const hudName = /^ChaosRoll-HUD-(?:6913|6965)-[a-f0-9]{12}$/i
const stagingName = /^\.chaos-roll-(?:setup|hud)-[a-z0-9]{6}$/i
const registryName = 'launcher-archives.txt'
const serverProof = 'game/bin/win64/deadworks.exe'
const hudProof = 'game/citadel/deadworks_mods/pak01_dir.vpk'
const hudLayout = 'game/citadel/chaos_roll_ui/panorama/layout/chaos_roll_health.vxml_c'

export async function markLauncherDirectory(path: string) {
  await writeFile(join(path, marker), markerValue, { flag: 'wx' })
}

export async function rememberLauncherArchive(path: string) {
  try {
    const directory = preferencesDirectory()
    const resolved = await realpath(path)
    await mkdir(directory, { recursive: true })
    await appendFile(join(directory, registryName), resolved + '\n')
  } catch (error) { debugError('cleanup.remember-failed', error) }
}

type Target = { path: string; proof?: string }

async function directChild(path: string) {
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) return
    const parent = await realpath(dirname(path))
    const child = await realpath(path)
    if (join(parent, basename(path)).toLowerCase() === child.toLowerCase()) return child
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function launcherCleanupTargets(currentSteamParent?: string): Promise<Target[]> {
  const data = preferencesDirectory()
  const recorded = (await readFile(join(data, registryName), 'utf8').catch(() => '')).split(/\r?\n/)
  const candidates = new Map<string, boolean>()
  for (const path of recorded) if (isAbsolute(path)) candidates.set(path, false)
  for (const parent of new Set([dirname(data), currentSteamParent])) {
    if (!parent) continue
    for (const name of await readdir(parent).catch(() => [])) candidates.set(join(parent, name), true)
  }

  const targets = new Map<string, Target>()
  for (const [candidate, allowLegacy] of candidates) {
    const name = basename(candidate)
    if (name.toLowerCase() !== serverName.toLowerCase() && !hudName.test(name) && !stagingName.test(name)) continue
    const path = await directChild(candidate)
    if (!path) continue
    let proof: string | undefined
    if (await readFile(join(path, marker), 'utf8').catch(() => '') === markerValue) proof = marker
    else if (allowLegacy && name.toLowerCase() === serverName.toLowerCase()) {
      const binary = await readFile(join(path, serverProof)).catch(() => undefined)
      if (binary && sha256(binary) === selectGameTarget('6965').deadworksFileHashes['bin/win64/deadworks.exe']) proof = serverProof
    } else if (allowLegacy && hudName.test(name)) {
      const [bootstrap, layout] = await Promise.all([lstat(join(path, hudProof)).catch(() => undefined),
        lstat(join(path, hudLayout)).catch(() => undefined)])
      if (bootstrap?.isFile() && layout?.isFile()) proof = hudProof
    }
    if (proof) targets.set(path.toLowerCase(), { path, proof })
  }
  const ownData = await directChild(data)
  if (ownData) targets.set(ownData.toLowerCase(), { path: ownData })
  return [...targets.values()]
}

export async function scheduleLauncherCleanup(targets: Target[]) {
  const report = join(tmpdir(), `chaos-roll-cleanup-${randomUUID()}.txt`)
  const plan = JSON.stringify({ targets, report })
  const request = process.env.DLCR_CLEANUP_REQUEST
  if (request && Number(process.env.DLCR_LAUNCHER_PARENT_PID) === process.ppid) {
    await writeFile(request, plan, { flag: 'wx' })
    return report
  }
  const script = await readFile(new URL('./ServerLauncher/Cleanup.ps1', import.meta.url), 'utf8')
  const processInfo = spawn(powershell, powershellCommand(script), {
    windowsHide: true, stdio: 'ignore', env: { ...process.env, DLCR_CLEANUP_PLAN: plan },
  })
  const [status] = await once(processInfo, 'close')
  if (status !== 0) throw new Error(`Cleanup failed. Report: ${report}`)
  return report
}
