// The monitor API routes (netlify.toml redirects) and the functions behind
// them. public/sw.js never caches these; keep the two patterns in step
// (tests/serviceWorker.test.ts checks both against netlify.toml, and names the
// two routes public/sw.js doesn't list yet).
const MONITOR_API = /^\/(?:\.netlify\/|(?:monitor-bootstrap|pairing-invites|pairing-requests|family-devices|family-invites|media-token|connection-ticket|connection-check|direct-grant|direct-access|room-control|nurseries|nursery-claims|room-notice|notice-settings|account|account-sign-in|sign-in\/callback)(?:\/|$))/

export const isMonitorApiPath = (pathname: string): boolean => MONITOR_API.test(pathname)

/**
 * Deletes every monitor API response from every Cache Storage cache on this
 * origin. Older service workers (riselight-v4 and before) cached them,
 * including the device secret in an approved pairing request, and the Cache
 * API keeps them whatever their cache-control said. The app shell and build
 * files stay, so the bedside light still launches offline.
 *
 * Best effort: no Cache Storage (native webview, insecure context) or a
 * storage error is not a reason to fail leaving a family.
 */
export const purgeCachedMonitorResponses = async (): Promise<void> => {
  const storage = typeof globalThis.caches === 'undefined' ? null : globalThis.caches
  if (!storage) return
  try {
    for (const name of await storage.keys()) {
      const cache = await storage.open(name)
      for (const request of await cache.keys()) {
        if (isMonitorApiPath(new URL(request.url).pathname)) await cache.delete(request)
      }
    }
  } catch {
    // Storage disabled or evicted mid-way; there is nothing more to do.
  }
}
