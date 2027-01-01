/** Said where a new phone or nursery device can't do something yet (TOO_NEW in types/monitor.ts), with the day it can. */
export const waitText = (until: string): string => {
  const when = new Date(until).toLocaleString(undefined, { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  return `This device is new in your family. It can do this from ${when}. Until then, use a phone or iPad that has been in your family longer.`
}
