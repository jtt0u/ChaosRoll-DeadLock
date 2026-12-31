import { networkInterfaces } from 'node:os'
import { LauncherError } from './launcher-error.ts'
import { language, text } from './launcher-language.ts'

export function lanAdapterLabel(name: string) {
  const english = name
    .replace(/^(?:Беспроводная сеть|Беспроводное сетевое соединение)(\*?(?: \d+)?)$/i, 'Wi-Fi$1')
    .replace(/^Подключение по локальной сети(\*?(?: \d+)?)$/i, 'Local Area Connection$1')
    .replace(/^Сетевое подключение Bluetooth(\*?(?: \d+)?)$/i, 'Bluetooth Network Connection$1')
  return language === 'ru' ? name : english
}

export function lanAdapters(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, entries]) => (entries ?? []).flatMap(info => {
    if (info.internal || info.family !== 'IPv4') return []
    const { address, netmask } = info
    const radmin = address.startsWith('26.') && /^Radmin VPN(?: \d+)?$/i.test(name)
    if (!radmin && !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)) return []
    return [{ name, address, netmask, radmin }]
  }))
}

export type LanAdapter = ReturnType<typeof lanAdapters>[number]

export function serverAddress(mode: string, bind?: string, adapters = lanAdapters()) {
  if (mode === 'lan') {
    if (!bind && adapters.length === 1) return adapters[0].address
    if (adapters.some(item => item.address === bind)) return bind!
    const choices = adapters.map(item => item.address).join(', ')
    throw new LauncherError('DLCR001', choices ? text('bindAddressRequired', choices)
      : text('lanAddressMissing'))
  }
  if (bind && bind !== '127.0.0.1') throw new LauncherError('DLCR001', text('networkBindingMode'))
  return '127.0.0.1'
}
