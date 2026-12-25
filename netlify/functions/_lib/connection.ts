import {
  CHECK_PASS_LIFETIME_MS, importSigningKey, publicKeyOf, readStatement, SERVER_CALL_LIFETIME_MS, signStatement,
  TICKET_LIFETIME_MS, type NurseryStatus
} from '../../../utils/connectionProtocol'

// Our side of the connection service (services/connection), which a nursery
// iPad stays connected to while it is out of LiveKit. Off unless both variables
// below are set and the family is listed in CONNECTION_HOUSEHOLDS. Nothing here
// may ever keep a phone from its media token.

const CALL_LIMIT_MS = 2_000
const ATTEMPTS = 2

interface Service { url: string; signingKey: string }

/** The service, if it is set up and on for this family. */
export const connectionService = (householdId: string): Service | null => {
  const { CONNECTION_SERVICE_URL: url, CONNECTION_SIGNING_KEY: signingKey, CONNECTION_HOUSEHOLDS: households } = process.env
  if (!url || !signingKey || !households) return null
  const on = households.toLowerCase().split(/[\s,]+/).includes(householdId.toLowerCase())
  return on ? { url: new URL(url).origin, signingKey } : null
}

const nurseryPath = (nurseryId: string): string => `/v1/nurseries/${nurseryId.toLowerCase()}`

/**
 * What an iPad needs to connect. `at` is when the request arrived, before its
 * access was checked: if that access ends in between, the ticket is older than
 * the change, and the service refuses it.
 */
export const connectionTicket = async (
  { url, signingKey }: Service, { householdId, nurseryId, deviceId, at }: { householdId: string; nurseryId: string; deviceId: string; at: number }
): Promise<{ url: string; ticket: string; pass: string }> => {
  const key = await importSigningKey(signingKey)
  const nursery = nurseryId.toLowerCase()
  const [ticket, pass] = await Promise.all([
    signStatement(key, { aud: 'device', kind: 'nursery', nursery, device: deviceId, at, exp: at + TICKET_LIFETIME_MS }),
    signStatement(key, { aud: 'check', household: householdId, nursery, at, exp: at + CHECK_PASS_LIFETIME_MS })
  ])
  return { url: `${url.replace(/^http/, 'ws')}${nurseryPath(nurseryId)}/socket`, ticket, pass }
}

/** Calls the service, twice at most and two seconds in all. Every call may safely arrive twice. Null if it failed. */
const call = async ({ url, signingKey }: Service, nurseryId: string, action: 'wake' | 'check'): Promise<NurseryStatus | null> => {
  const path = `${nurseryPath(nurseryId)}/${action}`
  let failure: unknown
  try {
    const key = await importSigningKey(signingKey)
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      try {
        const now = Date.now()
        const statement = await signStatement(key, { aud: 'server', method: 'POST', path, at: now, exp: now + SERVER_CALL_LIFETIME_MS })
        const response = await fetch(`${url}${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${statement}` },
          signal: AbortSignal.timeout(CALL_LIMIT_MS / ATTEMPTS)
        })
        if (response.ok) return await response.json() as NurseryStatus
        failure = new Error(`Answered ${response.status}`)
      } catch (error) {
        failure = error
      }
    }
  } catch (error) {
    failure = error
  }
  // Not the address: it names the nursery.
  console.error(`Connection service: ${action} failed`, failure instanceof Error ? failure.message : 'Unknown error')
  return null
}

/** Calls the family's iPad back to LiveKit, if it left. Takes two seconds at most and never throws. */
export const wakeNursery = async (householdId: string, nurseryId: string): Promise<void> => {
  try {
    const service = connectionService(householdId)
    if (service) await call(service, nurseryId, 'wake')
  } catch (error) {
    console.error('Connection service: wake failed', error instanceof Error ? error.message : 'Unknown error')
  }
}

/**
 * Sends word to the iPad the way a wake would go, so that hearing it proves the
 * whole path. False if it can't have arrived, or the family is switched off;
 * null for a pass we didn't sign or that ran out.
 */
export const checkNursery = async (pass: string): Promise<boolean | null> => {
  const { CONNECTION_SIGNING_KEY } = process.env
  if (!CONNECTION_SIGNING_KEY) return false
  const statement = await readStatement(await publicKeyOf(await importSigningKey(CONNECTION_SIGNING_KEY)), pass, 'check')
  if (!statement) return null
  const service = connectionService(statement.household)
  return service ? Boolean((await call(service, statement.nursery, 'check'))?.connectedDevice) : false
}
