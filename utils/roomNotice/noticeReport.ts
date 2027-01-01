import type { NoticesHere } from './noticeSign'

// What a nursery iPad says of alerts to the family's phones: in LiveKit as an attribute
// of its own, and while it is out of there behind a bar in the one short word the
// connection service passes on (`capture`, at most 40 characters). Never how loud it is.

/**
 * 'off': turned off on the iPad itself. 'waits': somebody there has to allow the microphone first.
 * 'stopped': it had no answer from our server for too long. 'full': our server passes on no more for now.
 */
const SAID = ['off', 'waits', 'stopped', 'full'] as const
export type NoticesReport = typeof SAID[number] | Pick<NoticesHere, 'hears' | 'sees'>

export const NOTICES_ATTRIBUTE = 'notices'

const WORDS = [['y', true], ['n', false], ['d', 'dark'], ['-', null]] as const
const letter = (value: boolean | 'dark' | null): string => WORDS.find(([, meant]) => meant === value)![0]

export const encodeNotices = (report: NoticesReport): string =>
  typeof report === 'string' ? report : `${letter(report.hears)}${letter(report.sees)}`

export const decodeNotices = (text: unknown): NoticesReport | null => {
  const said = SAID.find(one => one === text)
  if (said) return said
  if (typeof text !== 'string' || text.length !== 2) return null
  const [hears, sees] = [...text].map(one => WORDS.find(([letter]) => letter === one)?.[1])
  return hears === undefined || hears === 'dark' || sees === undefined ? null : { hears, sees }
}

/** For the connection service: only the first part where the family has no alerts, as ever. */
export const withNotices = (capture: string, report: NoticesReport | null): string => report ? `${capture}|${encodeNotices(report)}` : capture
export const apart = (word: string): { capture: string; notices: NoticesReport | null } => {
  const [capture, notices] = word.split('|')
  return { capture: capture!, notices: decodeNotices(notices) }
}
