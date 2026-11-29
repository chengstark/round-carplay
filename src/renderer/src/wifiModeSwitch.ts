import type { CarplayApi } from '../../shared/carplayApiTypes'
import type { WifiMode, WifiModeResult } from '../../main/network/NetworkService'

type NetworkApi = Pick<CarplayApi['network'], 'getWifiMode' | 'setWifiMode'>

/** Chromium can reconnect its local socket when the Wi-Fi role changes,
 * losing the original acknowledgement even though the Pi completed the job. */
export async function switchWifiModeConfirmed(network: NetworkApi, mode: WifiMode,
  { pollMs = 1000, timeoutMs = 125_000 } = {}): Promise<WifiModeResult> {
  let stopped = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  const confirmed = new Promise<WifiModeResult>((resolve, reject) => {
    const check = async () => {
      try {
        const status = await network.getWifiMode()
        if (stopped) return
        if (status.available && status.connected && !status.switching && status.mode === mode) {
          resolve({ ...status, ok: true, message: mode === 'carplay'
            ? 'Pi hotspot active. Your iPhone can reconnect to CarPlay.'
            : 'Internet Wi-Fi connected. CarPlay is paused.' })
          return
        }
      } catch { /* A socket reconnect can also interrupt an individual poll. */ }
      if (!stopped) pollTimer = setTimeout(check, pollMs)
    }
    pollTimer = setTimeout(check, pollMs)
    deadline = setTimeout(() => reject(new Error('Wi-Fi mode is not confirmed yet. Reopen Settings to check its current state.')), timeoutMs)
  })
  try {
    return await Promise.race([Promise.resolve().then(() => network.setWifiMode(mode)), confirmed])
  } finally {
    stopped = true
    clearTimeout(pollTimer)
    clearTimeout(deadline)
  }
}
