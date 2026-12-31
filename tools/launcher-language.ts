import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import catalog from './launcher-messages.json' with { type: 'json' }

export const languageNames = catalog.languages
type Language = keyof typeof languageNames
type Message = keyof typeof catalog.messages
export const languageOptions = Object.keys(languageNames) as Language[]

export let language: Language = 'en'

export function preferencesDirectory() {
  const config = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(config, 'ChaosRoll')
}

export function text(key: Message, value?: string | number | null, detail?: string) {
  return catalog.messages[key][language].replace(/\{(value|detail)\}/g,
    (placeholder, field) => field === 'value' ? String(value ?? placeholder) : detail ?? placeholder)
}

export async function loadLanguage() {
  const stored = (await readFile(join(preferencesDirectory(), 'launcher-language.txt'), 'utf8').catch(() => '')).trim()
  language = Object.hasOwn(languageNames, stored) ? stored as Language : 'en'
}

export async function saveLanguage(next: Language) {
  const directory = preferencesDirectory()
  await mkdir(directory, { recursive: true })
  const pending = join(directory, `launcher-language-${randomUUID()}.tmp`)
  try {
    await writeFile(pending, next + '\n', { flag: 'wx' })
    await rename(pending, join(directory, 'launcher-language.txt'))
  } finally {
    await rm(pending, { force: true })
  }
  language = next
}
