const day = (until: string): string => new Date(until).toLocaleString(undefined, { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** Said where a new phone or nursery device can't do something yet (TOO_NEW in types/monitor.ts), with the day it can. */
export const waitText = (until: string): string =>
  `This device is new in your family. It can do this from ${day(until)}. Until then, use a phone or iPad that has been in your family longer. If you no longer have one: on your phone, tap •••, Leave this family (or Sign out this phone), then set up an iPad that isn’t linked to your family as a new one.`

/** The same for connecting or disconnecting one's own account, which a browser can and the iPhone app can't. */
export const accountWaitText = (until: string): string =>
  `This phone is new in your family. You can connect or disconnect an account here from ${day(until)}. Watching works already.`
