import dns from 'node:dns/promises'
import { setTimeout as delay } from 'node:timers/promises'

const WAIT_MS = 90_000
const RETRY_MS = 2_000

// Use the system resolver, just as Pi's fetch does. A lookup itself can hang. The deadline also
// bounds that case, and a late answer can never send anything.
export function piDnsReady(signal: AbortSignal): Promise<boolean> {
  const end = Date.now() + WAIT_MS
  const stop = new AbortController()
  const done = AbortSignal.any([signal, stop.signal])
  const deadline = setTimeout(() => {
    stop.abort()
  }, WAIT_MS)
  const interrupted = new Promise<false>((resolve) => {
    done.addEventListener(
      'abort',
      () => {
        resolve(false)
      },
      { once: true },
    )
  })
  async function check(): Promise<boolean> {
    while (!done.aborted && Date.now() < end) {
      try {
        await dns.lookup('chatgpt.com')
        return Date.now() < end
      } catch {
        await delay(RETRY_MS, undefined, { signal: done }).catch(() => undefined)
      }
    }
    return false
  }
  return Promise.race([check(), interrupted]).finally(() => {
    clearTimeout(deadline)
    stop.abort()
  })
}
