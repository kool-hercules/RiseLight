// How much data a picture from LiveKit takes on the page and in the small window,
// what the iPad sends LiveKit meanwhile, and the longest time without a new picture
// when the size changes. Containers of its own, with a made-up camera and a LiveKit
// of its own. Needs Docker and `npm ci`; takes about 6 minutes.
//
//   node lab/windowSize.mjs
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const SECRET = 'lab-secret-lab-secret-lab-secret-lab'
const PORT = 7880

const inside = async tokens => {
  const { chromium } = await import('playwright-core')
  // Textured light, a camera's noise, and something small that moves.
  const [width, height] = [1280, 720]
  const still = new Uint8Array(width * height)
  const grain = Array.from({ length: 5 }, (_, level) => { const step = 2 ** (level + 1), columns = Math.ceil(width / step) + 2; return { step, columns, weight: 5 + level * 5, values: Float32Array.from({ length: columns * (Math.ceil(height / step) + 2) }, Math.random) } })
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let value = 70
    for (const { step, columns, weight, values } of grain) value += weight * values[Math.floor(y / step) * columns + Math.floor(x / step)]
    still[y * width + x] = value
  }
  const frames = [Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`)]
  for (let frame = 0; frame < 30; frame++) {
    const luma = Buffer.alloc(width * height)
    for (let at = 0; at < luma.length; at++) luma[at] = still[at] + (Math.random() + Math.random() - 1) * 24
    const left = 500 + Math.round(60 * Math.sin(frame / 30 * 2 * Math.PI))
    for (let y = 400; y < 520; y++) for (let x = left; x < left + 150; x++) luma[y * width + x] = 190 - (y + x) % 30
    frames.push(Buffer.from('FRAME\n'), luma, Buffer.alloc(width * height / 2, 128))
  }
  writeFileSync('/tmp/room.y4m', Buffer.concat(frames))
  const url = `ws://127.0.0.1:${PORT}`
  const site = createServer((_, answer) => { answer.setHeader('content-type', 'text/html'); answer.end('<!doctype html><body></body>') }).listen(8080, '127.0.0.1')
  for (const [name, simulcast, others] of [['one phone', true, 0], ['another phone on the page', true, 1], ['an iPad that sends one size only', false, 0]]) {
    const browser = await chromium.launch({ channel: 'chromium', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=/tmp/room.y4m', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] })
    const open = async who => {
      const page = await (await browser.newContext({ permissions: ['camera', 'microphone'] })).newPage()
      page.on('pageerror', cause => console.error(who, cause.message))
      await page.goto('http://127.0.0.1:8080/')
      await page.addScriptTag({ path: '/lab/windowSizePage.js' })
      return page
    }
    const nursery = await open('nursery')
    await nursery.evaluate(([url, token, simulcast]) => startNursery(url, token, simulcast), [url, tokens.nursery, simulcast])
    const phones = []
    for (let at = 0; at <= others; at++) {
      const phone = await open('phone')
      await phone.evaluate(([url, token]) => startPhone(url, token), [url, tokens.phones[at]])
      phones.push(phone)
    }
    const [phone] = phones
    await phone.waitForTimeout(25_000)
    for (const [where, small] of [['page', false], ['window', true], ['page again', false]]) {
      await phone.evaluate(small => { look(); setSmall(small) }, small)
      // The change itself, then a steady half minute.
      await phone.waitForTimeout(10_000)
      const change = await phone.evaluate(() => look())
      const sent = await nursery.evaluate(() => sentBytes())
      await phone.waitForTimeout(30_000)
      const steady = await phone.evaluate(() => look())
      const seconds = (steady.at - change.at) / 1000
      const kbps = (steady.bytes - change.bytes) * 8 / seconds / 1000
      console.log(JSON.stringify({
        case: name, where, size: steady.size, fps: +((steady.frames - change.frames) / seconds).toFixed(1), kbps: Math.round(kbps), gbPerHour: +(kbps * 3600 / 8 / 1e6).toFixed(2),
        iPadSendsKbps: Math.round((await nursery.evaluate(() => sentBytes()) - sent) * 8 / seconds / 1000), longestGapAtChangeMs: change.longest, longestGapAfterMs: steady.longest
      }))
    }
    await browser.close()
  }
  site.close()
}

if (process.argv[2] === 'inside') await inside(JSON.parse(process.argv[3]))
else {
  const { build } = await import('esbuild')
  const { AccessToken } = await import('livekit-server-sdk')
  const tokenFor = async (identity, canPublish) => {
    const token = new AccessToken('lab', SECRET, { identity })
    token.addGrant({ roomJoin: true, room: 'lab', canPublish, canSubscribe: true })
    return token.toJwt()
  }
  const tokens = { nursery: await tokenFor('nursery', true), phones: [await tokenFor('one', false), await tokenFor('two', false)] }
  mkdirSync(`${root}lab/results`, { recursive: true })
  await build({ entryPoints: [`${root}lab/windowSizePage.ts`], bundle: true, format: 'iife', outfile: `${root}lab/results/windowSizePage.js`, logLevel: 'error' })
  const { version } = JSON.parse(readFileSync(`${root}node_modules/playwright-core/package.json`))
  const liveKit = `riselight-window-size-${process.pid}`
  execFileSync('docker', ['run', '--rm', '-d', '--name', liveKit, 'livekit/livekit-server:v1.14.1', '--config-body', JSON.stringify({
    port: PORT, bind_addresses: ['0.0.0.0'], keys: { lab: SECRET }, logging: { level: 'error' }, rtc: { port_range_start: 52000, port_range_end: 52100, use_external_ip: false }
  })], { stdio: 'ignore' })
  let status = 1
  try {
    ({ status } = spawnSync('docker', ['run', '--rm', '--network', `container:${liveKit}`, '--cpus=6', '--memory=3g', '--shm-size=1g',
      '-v', `${root}node_modules/playwright-core/:/lab/node_modules/playwright-core:ro`, '-v', `${root}lab/windowSize.mjs:/lab/windowSize.mjs:ro`, '-v', `${root}lab/results/windowSizePage.js:/lab/windowSizePage.js:ro`,
      `mcr.microsoft.com/playwright:v${version}-noble`, 'node', '/lab/windowSize.mjs', 'inside', JSON.stringify(tokens)], { stdio: 'inherit' }))
  } finally {
    execFileSync('docker', ['rm', '-f', liveKit], { stdio: 'ignore' })
  }
  process.exit(status ?? 1)
}
