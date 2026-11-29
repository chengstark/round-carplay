import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const WIFI_SCAN_HELPER = '/usr/local/sbin/round-carplay-scan-wifi'
const WIFI_CONNECT_HELPER = '/usr/local/sbin/round-carplay-connect-wifi'
const PI_NETWORK_HELPER = '/usr/local/sbin/round-carplay-network'

export type WifiNetwork = {
  ssid: string
  signal: number
  security: string
  connected: boolean
  saved?: boolean
}

export type IpAddress = {
  interface: string
  address: string
}

export type NetworkSnapshot = {
  available: boolean
  networks: WifiNetwork[]
  ipAddresses: IpAddress[]
  error?: string
}

export type WifiConnectResult = {
  ok: boolean
  message: string
  ipAddresses: IpAddress[]
}

export type WifiMode = 'carplay' | 'internet'
export type WifiModeStatus = {
  available: boolean
  mode: WifiMode
  connected: boolean
  switching?: boolean
  carSsid?: string
  internetSsid?: string
  message?: string
  ipAddresses?: IpAddress[]
}
export type WifiModeResult = WifiModeStatus & { ok: boolean }

/** NetworkManager bridge for the on-display Wi-Fi picker. */
export class NetworkService {
  async getWifiMode(): Promise<WifiModeStatus> {
    if (process.platform !== 'linux' || process.env.ROUND_CARPLAY_DEPLOYMENT !== 'playport-pi' || !existsSync(PI_NETWORK_HELPER)) {
      return { available: false, mode: 'internet', connected: false, message: 'Wi-Fi modes are available on the Raspberry Pi.' }
    }
    try {
      const { stdout } = await execFileAsync('sudo', ['-n', PI_NETWORK_HELPER, 'status'], { timeout: 15_000, maxBuffer: 32 * 1024 })
      return JSON.parse(stdout) as WifiModeStatus
    } catch {
      return { available: false, mode: 'internet', connected: false, message: 'Install the updated Pi network helper to enable Wi-Fi modes.' }
    }
  }

  async setWifiMode(mode: string): Promise<WifiModeResult> {
    if (mode !== 'carplay' && mode !== 'internet') throw new Error('Choose CarPlay or Internet mode')
    if (process.platform !== 'linux' || process.env.ROUND_CARPLAY_DEPLOYMENT !== 'playport-pi') {
      throw new Error('Wi-Fi modes are available on the Raspberry Pi')
    }
    return new Promise((resolve, reject) => {
      const child = execFile('sudo', ['-n', PI_NETWORK_HELPER, 'mode'], { timeout: 120_000, maxBuffer: 32 * 1024 }, (error, stdout) => {
        if (error) { reject(new Error('Could not change Wi-Fi mode. Check the connection and try again.')); return }
        try { resolve(JSON.parse(stdout) as WifiModeResult) } catch { reject(new Error('Invalid Wi-Fi mode response')) }
      })
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(JSON.stringify({ mode }))
    })
  }

  async scanWifi(): Promise<NetworkSnapshot> {
    if (process.platform !== 'linux') {
      return {
        available: false,
        networks: [],
        ipAddresses: this.getIpAddresses(),
        error: 'Wi-Fi selection is available on Raspberry Pi OS'
      }
    }

    try {
      if (process.env.ROUND_CARPLAY_DEPLOYMENT === 'playport-pi' && existsSync(PI_NETWORK_HELPER)) {
        const { stdout } = await execFileAsync('sudo', ['-n', PI_NETWORK_HELPER, 'scan'], {
          timeout: 75_000, maxBuffer: 512 * 1024
        })
        return JSON.parse(stdout) as NetworkSnapshot
      }
      if (!existsSync(WIFI_SCAN_HELPER)) {
        throw new Error('Full Wi-Fi scan helper is not installed; rerun the kiosk installer')
      }
      const { stdout } = await execFileAsync('sudo', ['-n', WIFI_SCAN_HELPER], {
        encoding: 'utf8',
        timeout: 70_000,
        maxBuffer: 512 * 1024,
        env: { ...process.env, LC_ALL: 'C' }
      })

      return {
        available: true,
        networks: parseWifiList(stdout),
        ipAddresses: this.getIpAddresses()
      }
    } catch (error) {
      return {
        available: false,
        networks: [],
        ipAddresses: this.getIpAddresses(),
        error: commandErrorMessage(error)
      }
    }
  }

  async connectWifi(ssid: string, password: string): Promise<WifiConnectResult> {
    if (process.platform !== 'linux') {
      return {
        ok: false,
        message: 'Wi-Fi selection is available on Raspberry Pi OS',
        ipAddresses: this.getIpAddresses()
      }
    }

    const cleanSsid = ssid
    if (!cleanSsid) {
      return { ok: false, message: 'Select a Wi-Fi network', ipAddresses: this.getIpAddresses() }
    }

    try {
      if (process.env.ROUND_CARPLAY_DEPLOYMENT === 'playport-pi' && existsSync(PI_NETWORK_HELPER)) {
        return await runPiConnect(cleanSsid, password)
      }
      if (!existsSync(WIFI_CONNECT_HELPER)) {
        throw new Error('Wi-Fi connection helper is not installed; rerun the kiosk installer')
      }
      await runWifiConnectHelper(cleanSsid, password)
      return {
        ok: true,
        message: `Connected to ${cleanSsid}; password saved for automatic reconnect`,
        ipAddresses: this.getIpAddresses()
      }
    } catch (error) {
      return {
        ok: false,
        message: commandErrorMessage(error),
        ipAddresses: this.getIpAddresses()
      }
    }
  }

  getIpAddresses(): IpAddress[] {
    const addresses: IpAddress[] = []
    const interfaces = networkInterfaces()

    for (const [name, entries] of Object.entries(interfaces)) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal) {
          addresses.push({ interface: name, address: entry.address })
        }
      }
    }

    return addresses.sort((a, b) => {
      const aWifi = /^(wlan|wl)/.test(a.interface) ? 0 : 1
      const bWifi = /^(wlan|wl)/.test(b.interface) ? 0 : 1
      return aWifi - bWifi || a.interface.localeCompare(b.interface)
    })
  }
}

function runPiConnect(ssid: string, password: string): Promise<WifiConnectResult> {
  return new Promise((resolve, reject) => {
    const child = execFile('sudo', ['-n', PI_NETWORK_HELPER, 'connect'], {
      timeout: 150_000, maxBuffer: 512 * 1024
    }, (error, stdout) => {
      if (error) { reject(new Error('Wi-Fi connection failed. Check the network and try again.')); return }
      try { resolve(JSON.parse(stdout) as WifiConnectResult) } catch { reject(new Error('Invalid Wi-Fi response')) }
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(JSON.stringify({ ssid, password }))
  })
}

function runWifiConnectHelper(ssid: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'sudo',
      ['-n', WIFI_CONNECT_HELPER],
      {
        encoding: 'utf8',
        timeout: 35_000,
        maxBuffer: 512 * 1024,
        env: { ...process.env, LC_ALL: 'C' }
      },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve()
          return
        }
        const commandError = error as typeof error & { stderr?: string }
        commandError.stderr = stderr
        reject(commandError)
      }
    )

    child.stdin?.on('error', () => {
      // The callback reports helper startup and early-exit errors.
    })
    child.stdin?.end(
      Buffer.concat([
        Buffer.from(ssid, 'utf8'),
        Buffer.from([0]),
        Buffer.from(password, 'utf8'),
        Buffer.from([0])
      ])
    )
  })
}

export function parseWifiList(output: string): WifiNetwork[] {
  const bySsid = new Map<string, WifiNetwork>()

  for (const line of output.split(/\r?\n/)) {
    if (!line) continue
    const [inUse = '', ssid = '', signalText = '0', securityText = ''] = splitNmcliLine(line)
    if (!ssid) continue

    const signal = Math.min(100, Math.max(0, Number(signalText) || 0))
    const network: WifiNetwork = {
      ssid,
      signal,
      security: securityText === '--' ? '' : securityText,
      connected: inUse === '*'
    }
    const existing = bySsid.get(ssid)
    if (!existing || network.connected || network.signal > existing.signal) {
      bySsid.set(ssid, network)
    }
  }

  return [...bySsid.values()].sort(
    (a, b) => Number(b.connected) - Number(a.connected) || b.signal - a.signal
  )
}

function splitNmcliLine(line: string): string[] {
  const fields = ['']
  let escaped = false

  for (const character of line) {
    if (escaped) {
      fields[fields.length - 1] += character
      escaped = false
    } else if (character === '\\') {
      escaped = true
    } else if (character === ':') {
      fields.push('')
    } else {
      fields[fields.length - 1] += character
    }
  }

  if (escaped) fields[fields.length - 1] += '\\'
  return fields
}

function commandErrorMessage(error: unknown): string {
  if (typeof error === 'object' && error) {
    const candidate = error as { stderr?: string; message?: string }
    const message = candidate.stderr?.trim() || candidate.message?.trim()
    if (message) return message.replace(/^Error:\s*/i, '')
  }
  return String(error)
}
