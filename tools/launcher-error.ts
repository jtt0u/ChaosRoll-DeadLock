type LauncherErrorCode =
  'DLCR001' | 'DLCR100' | 'DLCR101' | 'DLCR110' | 'DLCR111' | 'DLCR120' | 'DLCR121' | 'DLCR122' | 'DLCR123' |
  'DLCR124' | 'DLCR200' | 'DLCR201' | 'DLCR202' | 'DLCR203' | 'DLCR204' | 'DLCR205' | 'DLCR206' | 'DLCR207' |
  'DLCR208' | 'DLCR210' | 'DLCR211' | 'DLCR212' | 'DLCR213' | 'DLCR999'

export class LauncherError extends Error {
  constructor(code: LauncherErrorCode, message: string, options?: ErrorOptions) {
    super(`[${code}] ${message.trim().replace(/\r?\n\s*/g, ' ')}`, options)
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function withErrorCode(code: LauncherErrorCode, error: unknown): LauncherError {
  return error instanceof LauncherError ? error : new LauncherError(code, errorText(error), { cause: error })
}

export async function launcherStep<T>(code: LauncherErrorCode, action: () => T | Promise<T>): Promise<T> {
  try { return await action() }
  catch (error) { throw withErrorCode(code, error) }
}

export function deadworksExitError(exit: number | null, log: string): LauncherError {
  if (exit === 78) return new LauncherError('DLCR122', `Deadworks rejected the server setup (exit 78). Log: ${log}`)
  if (exit !== null && (exit >>> 0) === 0xc0000005) {
    return new LauncherError('DLCR123', `Deadworks crashed with an access violation (0xC0000005). Log: ${log}`)
  }
  return new LauncherError('DLCR124', `Deadworks неожиданно завершился (код ${exit ?? 'не получен'}). Журнал: ${log}`)
}
