import { execFile, spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { LauncherError } from './launcher-error.ts'
import { powershell, powershellCommand } from './server-process.ts'

const exec = promisify(execFile)

// Keep an exclusive Windows handle open until the launcher closes the helper's input.
// The OS then removes the marker even if the launcher exits before its cleanup runs.
const script = `
$ErrorActionPreference = 'Stop'
$server = Get-CimInstance Win32_Process -Filter "Name='deadworks.exe'" |
  Where-Object { $_.ExecutablePath -eq $env:DLCR_LEASE_SERVER } | Select-Object -First 1
if ($server) {
  [Console]::WriteLine($server.ProcessId)
  exit 3
}
try {
  $lock = [IO.FileStream]::new($env:DLCR_LEASE_PATH, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite,
    [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
} catch {
  $code = $_.Exception.GetBaseException().HResult -band 65535
  if ($code -in 32, 33) { exit 2 }
  throw
}
try {
  [Console]::WriteLine('ready')
  [void][Console]::OpenStandardInput().ReadByte()
} finally {
  $lock.Dispose()
}
`

export async function acquireServerLease(bin: string): Promise<() => Promise<void>> {
  const lockPath = join(bin, '.chaos-roll.lock')
  const helper = spawn(powershell, powershellCommand(script), {
    windowsHide: true,
    env: { ...process.env, DLCR_LEASE_PATH: lockPath, DLCR_LEASE_SERVER: join(bin, 'deadworks.exe') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  helper.stdin.on('error', () => {})
  let output = ''
  let details = ''
  helper.stderr.setEncoding('utf8').on('data', (chunk: string) => { details += chunk })
  const exited = new Promise<number | null>((resolve, reject) => {
    helper.once('error', reject)
    helper.once('close', resolve)
  })
  const ready = new Promise<void>(resolve => {
    helper.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.includes('ready\r\n') || output.includes('ready\n')) resolve()
    })
  })
  const timeout = setTimeout(() => helper.kill(), 15_000)
  try {
    await Promise.race([ready, exited.then(code => {
      if (code === 2) throw new LauncherError('DLCR100', 'A match already owns this server directory.')
      if (code === 3) throw new LauncherError('DLCR100', `Deadworks is already running (PID ${output.trim()}).`)
      throw new LauncherError('DLCR101', `Could not lock the Deadworks directory: ${details.trim() || lockPath}`)
    })])
  } finally {
    clearTimeout(timeout)
  }
  return async () => {
    helper.stdin.end()
    await exited
  }
}

const findServer = `
$ErrorActionPreference = 'Stop'
Get-Process -Name deadworks -ErrorAction SilentlyContinue | Where-Object {
  (!$env:DLCR_RECOVERY_PID -or $_.Id -eq [int]$env:DLCR_RECOVERY_PID) -and $_.Path -eq $env:DLCR_RECOVERY_BINARY
} | Select-Object -First 1 | ForEach-Object {
  [Console]::WriteLine("$($_.Id) $($_.StartTime.ToUniversalTime().Ticks)")
}
exit 0
`

const endServer = `
$ErrorActionPreference = 'Stop'
$server = Get-Process -Id ([int]$env:DLCR_RECOVERY_PID) -ErrorAction SilentlyContinue
if (!$server) { exit 0 }
try {
  # Hold the process handle while verifying the identity selected before confirmation.
  [void]$server.Handle
  if ($server.HasExited) { exit 0 }
  if ($server.ProcessName -ine 'deadworks' -or $server.Path -ine $env:DLCR_RECOVERY_BINARY -or
      $server.StartTime.ToUniversalTime().Ticks -ne [long]$env:DLCR_RECOVERY_STARTED) {
    throw 'The selected Deadworks process changed.'
  }
  $server.Kill()
  if (!$server.WaitForExit(5000)) { throw 'Deadworks did not exit.' }
} finally {
  $server.Dispose()
}
exit 0
`

type RunningServer = { binary: string; pid: string; started: string }

export async function findRunningServer(serverRoot: string, pid?: string): Promise<RunningServer | undefined> {
  const binary = await realpath(join(serverRoot, 'game', 'bin', 'win64', 'deadworks.exe')).catch(() => undefined)
  if (!binary) return
  const { stdout } = await exec(powershell, powershellCommand(findServer), {
    windowsHide: true, timeout: 8000, env: { ...process.env, DLCR_RECOVERY_BINARY: binary, DLCR_RECOVERY_PID: pid ?? '' },
  })
  const identity = /^(\d+) (\d+)$/.exec(stdout.trim())
  if (identity) return { binary, pid: identity[1], started: identity[2] }
}

export async function endRunningServer(server: RunningServer) {
  await exec(powershell, powershellCommand(endServer), {
    windowsHide: true, timeout: 8000,
    env: { ...process.env, DLCR_RECOVERY_BINARY: server.binary, DLCR_RECOVERY_PID: server.pid,
      DLCR_RECOVERY_STARTED: server.started },
  })
}
