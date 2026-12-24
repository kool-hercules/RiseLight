// What a run showed: node prototypes/direct-wifi/field/summary.mjs <run.jsonl>
import { readFileSync } from 'node:fs'

const events = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.at - b.at)
const of = (role, name) => events.filter(event => event.role === role && event.name === name)
const seconds = ms => `${(ms / 1000).toFixed(1)} s`
const stepAt = at => of('parent', 'step').filter(step => step.at <= at).at(-1)?.step ?? 'before'
const print = (title, lines) => console.log(`\n${title}\n${lines.length ? lines.map(line => `  ${line}`).join('\n') : '  none'}`)

print('Devices', [...of('nursery', 'nursery-start'), ...of('parent', 'parent-start')].map(e => `${e.role}: secure ${e.secure}, camera ${e.camera ?? '-'}, ${e.browser}`))
print('Camera', [...of('nursery', 'camera-on'), ...of('nursery', 'camera-refused')].map(e => e.error ? `REFUSED ${e.error} ${e.message}` : `on after ${seconds(e.ms)}, ${e.width}x${e.height}`))
print('Route', of('parent', 'route').map(({ local, remote, sameWifi, viaMac, rttMs, protocol }) => `${local} to ${remote}, ${protocol}, same Wi-Fi ${sameWifi}, via the Mac ${viaMac}, round trip ${rttMs} ms`))
print('The iPad offered to be reached at', [...new Set(of('parent', 'answer').map(e => e.ipadIsAt))])
print('Start: first sound', of('parent', 'first-sound').map(e => `${seconds(e.ms)} (${e.why}, ${stepAt(e.at)})${e.why === 'start' ? `, ${seconds(e.sinceTap)} since the tap` : ''}`))
print('Start: first picture', of('parent', 'first-picture').map(e => `${seconds(e.ms)} (${e.why}, ${stepAt(e.at)})`))
print('Without real sound', of('parent', 'silence-ended').map(e => `${seconds(e.ms)} during ${stepAt(e.at)}`))
print('Page frozen', of('parent', 'page-was-frozen').map(e => `${seconds(e.ms)} during ${stepAt(e.at)}; ${e.soundPackets} of about ${e.expected} sound packets came anyway; connection ${e.connection}`))
// The iPad's side of a locked phone: did the phone keep confirming it got the sound?
print('Phone page in view', of('parent', 'page').map(e => `${e.visible ? 'shown' : 'hidden'} during ${stepAt(e.at)}`))
const confirmed = of('nursery', 'sending').filter((line, i, all) => line.confirmedAt && line.confirmedAt !== all[i - 1]?.confirmedAt)
print('Longest time the iPad heard nothing back', [...new Set(of('parent', 'step').map(e => e.step))].map(step => {
  const gaps = confirmed.map((line, i) => ({ at: line.at, gap: i ? line.at - confirmed[i - 1].at : 0 })).filter(({ at }) => stepAt(at) === step).map(({ gap }) => gap)
  return `${step}: ${gaps.length ? seconds(Math.max(...gaps)) : 'nothing confirmed'}`
}))
print('Alarm', events.filter(e => ['alarm', 'cleared'].includes(e.name)).map(e => `${e.name} during ${stepAt(e.at)}`))
print('Needed a tap', [...of('parent', 'play-refused'), ...of('parent', 'tapped-to-hear')].map(e => `${e.name} during ${stepAt(e.at)}`))
print('iPad trouble', [...of('nursery', 'track'), ...of('nursery', 'failed'), ...of('nursery', 'awake-lock-failed'), ...of('nursery', 'page')].map(e => JSON.stringify(e)))
const lines = of('parent', 'receiving')
if (lines.length) {
  const middle = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
  const good = lines.filter(line => line.fresh)
  print('Whole run', [
    `${seconds(lines.at(-1).at - lines[0].at)} long, real sound in ${Math.round(good.length / lines.length * 100)}% of the seconds measured`,
    `round trip ${middle(good.map(line => line.rttMs ?? 0))} ms (worst ${Math.max(...good.map(line => line.rttMs ?? 0))}), picture ${lines.at(-1).size}`,
    `iPad picture held back by: ${[...new Set(of('nursery', 'sending').map(line => line.limitedBy))].join(', ')}`
  ])
}
print('Answers', of('parent', 'answer-given').map(e => `${e.question}: ${e.answer}`))
