// What the `direct` checks need beside LiveKit: the real connection service, as
// `wrangler dev` runs it, and our server's answers about direct streaming, signed
// with a key made for the occasion.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { kill, origin, publicPoint, start, statement } from '../../services/connection/test/local.mjs'

const HOURS_12 = 12 * 60 * 60_000

/** `app`: the family is listed in DIRECT_APP_HOUSEHOLDS too, not only for the browser. */
export const openDirect = async ({ app }) => {
  await start()
  const bundle = await build({
    // IPAD: the same file in a checkout of an earlier version, for an iPad that still runs that.
    entryPoints: [process.env.IPAD ?? fileURLToPath(new URL('direct-nursery.ts', import.meta.url))], bundle: true, write: false, format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  const state = { app }
  return {
    state,
    port: Number(new URL(origin).port),
    script: bundle.outputFiles[0].text,
    close: kill,
    /** As the functions of the same names answer. Null for any other path. */
    answer(path, headers, body) {
      const device = /^Device ([^.]+)\./.exec(headers.authorization ?? '')?.[1]
      if (!device) return null
      const iPad = /^ipad-(.+)$/.exec(device)?.[1]
      const nursery = iPad ?? body.nurseryId
      const kind = iPad ? 'nursery' : 'member'
      const held = !iPad && /^riselight-ios/.test(headers['x-riselight-client'] ?? '') && !state.app
      const grant = () => body.fingerprint && {
        grant: statement({ aud: 'stream', kind, nursery, device, fingerprint: body.fingerprint, exp: Date.now() + HOURS_12 }), publicKey: publicPoint
      }
      if (path === '/direct-access') return { devices: ['phone'] }
      if (path === '/direct-grant') return held ? { enabled: false } : { enabled: true, ...grant() }
      if (path !== '/connection-ticket') return null
      if (held) return { enabled: false }
      return {
        enabled: true, url: `${origin.replace(/^http/, 'ws')}/v1/nurseries/${nursery}/socket`,
        ticket: statement({ aud: 'device', kind, nursery, device, ...(!iPad && { purpose: body.purpose ?? 'video' }) }),
        ...grant(), ...(iPad && { devices: ['phone'] })
      }
    }
  }
}
