// The app's own flows against the lab server, with real browsers.
//   node infra/livekit/lab/flows.mjs watch hotel access sitter   (independent, run together)
//   node infra/livekit/lab/flows.mjs crash        (also update, unreachable, down,
//   removedWhileDown: each takes the server away, so one at a time)
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  addPhone, api, APP, browser, closeBrowsers, compose, done, fingerprintOf, joinFamily, latest, LIVEKIT_URL, longestGap,
  newNursery, openNursery, openParent, rate, routes, run, samples, sleep, sql, tmp, until
} from './lab.mjs'

const results = []
const note = (flow, what, value) => {
  results.push({ flow, what, value })
  console.log(`[${flow}] ${what}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
}
const check = (flow, what, passed) => {
  note(flow, what, passed ? 'PASS' : 'FAIL')
  if (!passed) process.exitCode = 1
}
const hears = page => until(page, 'sound', (now, first) => now.audioIn > first.audioIn)
const sees = page => until(page, 'picture', (now, first) => now.frames > first.frames)
const roomOf = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).video.room
const tokenFor = async (device, purpose = 'video') => (await api('/media-token', device, { purpose })).body.token
const inRoom = async nursery => (await sql('select room_name from monitors where id = $1', [nursery.monitorId]))[0].room_name
/** Listens to what the page's audio element was given. */
const loudest = page => page.evaluate(async () => {
  const context = new AudioContext()
  const analyser = context.createAnalyser()
  context.createMediaStreamSource(document.querySelector('audio').srcObject).connect(analyser)
  const wave = new Float32Array(analyser.fftSize)
  let peak = 0
  for (let i = 0; i < 250; i++) {
    await new Promise(next => setTimeout(next, 40))
    analyser.getFloatTimeDomainData(wave)
    peak = Math.max(peak, ...wave.map(Math.abs))
  }
  await context.close()
  return Math.round(20 * Math.log10(peak || 1e-9))
})
/** Hides or shows the page as locking the phone would, as far as the app can tell. */
const visibility = (page, state) => page.evaluate(value => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
  document.dispatchEvent(new Event('visibilitychange'))
}, state)
/** A modified app holding a removed person's tokens. */
const tamperedPhone = async () => {
  const page = await (await (await browser()).newContext()).newPage()
  await page.goto(`${APP}/lab/tampered.html`)
  return page
}
const joinWith = (page, token) => page.evaluate(([url, value]) => window.tampered.join(url, value), [LIVEKIT_URL, token])

const flows = {
  async watch(flow) {
    const first = await newNursery('First room')
    const owner = await addPhone(first, 'owner')
    const second = await newNursery('Second room')
    await joinFamily(second, owner, 'Second room')
    const [firstPage, secondPage] = await Promise.all([openNursery(first), openNursery(second)])
    await Promise.all([until(firstPage, 'nursery connected', now => now.live > 0), until(secondPage, 'nursery connected', now => now.live > 0)])
    await sleep(2000)
    check(flow, 'nursery sends nothing while nobody watches', (await latest(firstPage)).out === 0)

    const started = Date.now()
    const parent = await openParent(owner)
    note(flow, 'page open to first sound, ms', await until(parent, 'sound', now => now.audioIn > 0, 30_000, started))
    note(flow, 'page open to first picture, ms', await until(parent, 'picture', now => now.frames > 0, 30_000, started))
    note(flow, 'route', await routes(parent))
    await sleep(10_000)
    const [up, down, picture] = await Promise.all([rate(firstPage, 'out'), rate(parent, 'audioIn'), rate(parent, 'videoIn')])
    note(flow, 'nursery sends, kbit/s', up)
    note(flow, 'parent receives sound, kbit/s', down)
    note(flow, 'parent receives picture, kbit/s', picture)
    note(flow, 'picture height', (await latest(parent)).height)
    note(flow, 'loudest sound heard in 10 s, dBFS', await loudest(parent))

    await visibility(parent, 'hidden')
    await sleep(6000)
    const [listenUp, listenDown] = await Promise.all([rate(firstPage, 'out', 10), rate(parent, 'audioIn', 10)])
    note(flow, 'listening only: nursery sends, kbit/s', listenUp)
    note(flow, 'listening only: parent receives, kbit/s', listenDown)
    await visibility(parent, 'visible')
    await sees(parent)

    const before = await latest(secondPage)
    const switched = Date.now()
    await parent.getByRole('group', { name: 'Nursery' }).getByRole('button', { name: /Second room/ }).click()
    await until(secondPage, 'Second room starts sending', now => now.out > before.out, 30_000, switched)
    const quiet = await latest(parent)
    note(flow, 'switch rooms to picture, ms', await until(parent, 'Second room picture', now => now.at - switched > 300 && now.frames > 0 && now.live > 0 && now.videoIn !== quiet.videoIn, 30_000, switched))
    await sleep(4000)
    const [firstOut, secondOut] = await Promise.all([rate(firstPage, 'out', 3), rate(secondPage, 'out', 3)])
    check(flow, 'after switching, only the new room sends', firstOut === 0 && secondOut > 0)
    check(flow, 'no security policy errors', ![firstPage, secondPage, parent].some(page => page.errors.some(error => /Content Security/i.test(error))))
  },

  async hotel(flow) {
    const nursery = await newNursery('Nursery')
    const owner = await addPhone(nursery, 'owner')
    await openNursery(nursery)
    const started = Date.now()
    const parent = await openParent(owner, 'hotel')
    await until(parent, 'sound', now => now.audioIn > 0, 60_000, started)
    note(flow, 'only TCP 443 open: page open to first picture, ms', await until(parent, 'picture', now => now.frames > 0, 60_000, started))
    const used = await routes(parent)
    note(flow, 'route', used)
    check(flow, 'media went through TURN over TLS', used.length > 0 && used.every(route => route.startsWith('relay tls')))
    await sleep(5000)
    const [sound, picture] = await Promise.all([rate(parent, 'audioIn', 10), rate(parent, 'videoIn', 10)])
    note(flow, 'receives sound and picture, kbit/s', [sound, picture])
  },

  async access(flow) {
    const nursery = await newNursery('Nursery')
    const owner = await addPhone(nursery, 'owner')
    const removed = await addPhone(nursery, 'caregiver')
    const nurseryPage = await openNursery(nursery)
    const [ownerPage, removedPage] = await Promise.all([openParent(owner), openParent(removed)])
    await Promise.all([hears(ownerPage), hears(removedPage)])

    // The removed person's other connection is a modified app that keeps its tokens.
    const tampered = await tamperedPhone()
    const issued = await tokenFor(removed, 'audio')
    const oldRoom = roomOf(issued)
    check(flow, 'before: the modified app is in the live room', (await joinWith(tampered, issued)).others > 0)
    const renewed = await tampered.evaluate(() => window.tampered.renewed())
    check(flow, 'before: LiveKit renewed its token', Boolean(renewed) && renewed !== issued)

    const at = Date.now()
    const answer = await api(`/family-devices?member=${removed.memberId}`, owner, undefined, 'DELETE')
    check(flow, 'removal says everyone was disconnected', answer.body.disconnected === true)
    await sleep(1500)
    check(flow, 'removed: the modified app was thrown out', (await tampered.evaluate(() => window.tampered.state())).state === 'disconnected')
    check(flow, 'removed: gets no new token (401)', (await api('/media-token', removed, { purpose: 'video' })).status === 401)
    await removedPage.getByText('This device no longer has access to the monitor').waitFor({ timeout: 15_000 })
    check(flow, 'removed: their app says so', true)
    await sleep(6000)
    const ownerGap = longestGap(await samples(ownerPage, at - 1000), 'audioIn')
    note(flow, "everyone else's sound gap, ms", ownerGap)
    check(flow, 'owner hears the nursery again', ownerGap < 15_000 && (await rate(ownerPage, 'audioIn', 2)) > 0)
    const newRoom = await inRoom(nursery)
    check(flow, 'the nursery moved to a new room', newRoom !== oldRoom)

    // Straight to the media server with everything they still hold.
    for (const [name, token] of [['issued', issued], ['renewed', renewed]]) {
      const back = await joinWith(tampered, token)
      note(flow, `rejoin with their ${name} token (${fingerprintOf(token)})`, back)
      check(flow, `${name} token never reaches the nursery`, !back.others)
    }
    await sleep(10_000)
    const waiting = await tampered.evaluate(() => window.tampered.state())
    check(flow, 'waiting in the old room: alone, nothing heard or seen', waiting.others === 0)
    await fetch(`${APP}/lab/expire-sitters?quarter`)
    await sleep(1500)
    check(flow, 'the five-minute sweep empties the old room', (await tampered.evaluate(() => window.tampered.state())).state === 'disconnected')
    check(flow, 'the sweep left the family alone', (await inRoom(nursery)) === newRoom && (await rate(ownerPage, 'audioIn', 2)) > 0)
    void nurseryPage
  },

  async sitter(flow) {
    const nursery = await newNursery('Nursery')
    const owner = await addPhone(nursery, 'owner')
    const ends = new Date(Date.now() + 25_000)
    const sitter = await addPhone(nursery, 'sitter', ends)
    await openNursery(nursery)
    const [ownerPage, sitterPage] = await Promise.all([openParent(owner), openParent(sitter)])
    await Promise.all([hears(ownerPage), hears(sitterPage)])
    const leftover = await tokenFor(sitter, 'audio')
    await sleep(Math.max(0, ends - Date.now()) + 1000)
    check(flow, 'after the window: no new token (401)', (await api('/media-token', sitter, {})).status === 401)
    note(flow, 'after the window, before the sweep: still connected', (await rate(sitterPage, 'audioIn', 2)) > 0)
    const at = Date.now()
    note(flow, 'sweep', await (await fetch(`${APP}/lab/expire-sitters`)).json())
    await sitterPage.getByText('This device no longer has access to the monitor').waitFor({ timeout: 15_000 })
    check(flow, 'the sweep ended the sitter’s view', (await rate(sitterPage, 'audioIn', 2)) === 0)
    await sleep(5000)
    note(flow, "everyone else's sound gap, ms", longestGap(await samples(ownerPage, at - 1000), 'audioIn'))
    check(flow, 'owner still hears', (await rate(ownerPage, 'audioIn', 2)) > 0)
    const back = await joinWith(await tamperedPhone(), leftover)
    check(flow, 'leftover token never reaches the nursery', !back.others)
  },

  // The nursery and a parent stay open while the server goes away.
  crash: flow => outage(flow, () => timed(() => {
    const pid = run('docker', ['inspect', '-f', '{{.State.Pid}}', compose('ps', '-q', 'livekit')])
    // Not `docker kill`, which Docker takes as being told to stay stopped.
    run('docker', ['run', '--rm', '--privileged', '--pid=host', 'alpine', 'kill', '-9', pid])
  })),
  update: flow => outage(flow, () => timed(() => {
    // As update.sh does it.
    compose('kill', '--signal', 'TERM', 'livekit')
    compose('kill', '--signal', 'TERM', 'livekit')
    compose('up', '-d', '--no-deps', '--force-recreate', 'livekit')
  })),
  /** Nothing answers and nothing says goodbye, as when the machine loses its network. */
  unreachable: flow => outage(flow, async () => {
    const from = Date.now()
    compose('pause', 'livekit', 'caddy')
    await sleep(20_000)
    compose('unpause', 'livekit', 'caddy')
    return Date.now() - from
  }),
  /** Long enough for every client to give up resuming and start over with backoff. */
  down: flow => outage(flow, async () => {
    const from = Date.now()
    compose('stop', 'livekit')
    await sleep(75_000)
    compose('start', 'livekit')
    return Date.now() - from
  }),
  /** Someone is removed while the server can't be told. */
  async removedWhileDown(flow) {
    const nursery = await newNursery('Nursery')
    const owner = await addPhone(nursery, 'owner')
    const removed = await addPhone(nursery, 'caregiver')
    await openNursery(nursery)
    const [ownerPage, removedPage] = await Promise.all([openParent(owner), openParent(removed)])
    await Promise.all([hears(ownerPage), hears(removedPage)])
    const oldRoom = await inRoom(nursery)
    compose('stop', 'livekit')
    const answer = await api(`/family-devices?member=${removed.memberId}`, owner, undefined, 'DELETE')
    check(flow, 'the app admits a view may still be open', answer.body.revoked === true && answer.body.disconnected === false)
    compose('start', 'livekit')
    await sleep(15_000)
    note(flow, 'after the server returns, the removed phone still receives', (await rate(removedPage, 'audioIn', 3)) > 0)
    await fetch(`${APP}/lab/expire-sitters?quarter`)
    await sleep(8000)
    check(flow, 'the sweep ends it', (await rate(removedPage, 'audioIn', 3)) === 0)
    check(flow, 'the family is in the new room and hears', (await inRoom(nursery)) !== oldRoom && (await rate(ownerPage, 'audioIn', 3)) > 0)
  }
}

const timed = async act => {
  const from = Date.now()
  await act()
  while (true) {
    if (run('docker', ['inspect', '-f', '{{.State.Health.Status}}', compose('ps', '-aq', 'livekit')]) === 'healthy') return Date.now() - from
    await sleep(200)
  }
}
const outage = async (flow, act) => {
  // Reconnecting has random delays in it, so several families at once.
  const parents = await Promise.all(Array.from({ length: 4 }, async () => {
    const nursery = await newNursery('Nursery')
    const owner = await addPhone(nursery, 'owner')
    await openNursery(nursery)
    const parent = await openParent(owner)
    await sees(parent)
    return parent
  }))
  await sleep(4000)
  const at = Date.now()
  note(flow, 'server away, ms', await act())
  await sleep(40_000)
  const taken = await Promise.all(parents.map(parent => samples(parent, at - 500)))
  note(flow, 'without sound, ms, by family', taken.map(list => longestGap(list, 'audioIn')))
  note(flow, 'without picture, ms, by family', taken.map(list => longestGap(list, 'frames')))
  check(flow, 'everyone hears again', (await Promise.all(parents.map(parent => rate(parent, 'audioIn', 2)))).every(Boolean))
}

const wanted = process.argv.slice(2)
if (!wanted.length || wanted.some(name => !flows[name])) {
  console.error(`Usage: flows.mjs ${Object.keys(flows).join(' | ')}`)
  process.exit(1)
}
await Promise.all(wanted.map(async name => {
  try {
    await flows[name](name)
  } catch (error) {
    check(name, `finished (${error.message.split('\n')[0]})`, false)
  }
}))
const file = join(tmp, 'results.json')
const earlier = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).filter(entry => !wanted.includes(entry.flow)) : []
writeFileSync(file, JSON.stringify([...earlier, ...results], null, 2))
// Closing the remote browsers can hang; nothing is left to wait for.
await Promise.race([closeBrowsers(), sleep(3000)])
await done()
process.exit()
