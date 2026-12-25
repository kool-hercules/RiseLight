import { importPublicKey } from '../../../utils/connectionProtocol'
import type { NurseryConnection } from './nurseryConnection'

export interface Env {
  NURSERIES: DurableObjectNamespace<NurseryConnection>
  /**
   * The public half of our server's key, and of any other in use during a
   * change: every setting whose name starts like this one counts. Set with
   * `wrangler secret put`, so deploying never overwrites them.
   */
  [key: `CONNECTION_PUBLIC_KEY${string}`]: string | undefined
}

/** Every key our server may be signing with. One that can't be read is as good as missing. */
export const publicKeys = async (env: Env): Promise<CryptoKey[]> => {
  const texts = Object.entries(env).filter(([name, value]) => name.startsWith('CONNECTION_PUBLIC_KEY') && typeof value === 'string')
  const keys = await Promise.allSettled(texts.map(async ([, text]) => importPublicKey(text as string)))
  return keys.flatMap(key => key.status === 'fulfilled' ? [key.value] : [])
}
