// What a phone on the home Wi-Fi gets of the picture and the sound, before and
// after the sharper picture, on good and on poor connections. Both ends run
// their real code in a browser in a container of its own, with a made-up camera
// and a line of a set speed. Needs Docker and `npm ci`; takes about 15 minutes.
//
//   node lab/picture.mjs            all of it
//   node lab/picture.mjs 1mbit      one line only
//   node lab/picture.mjs all sharp  one way only
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const LINES = { free: null, '3mbit': 'rate 3mbit burst 16kb latency 150ms', '1mbit': 'rate 1mbit burst 16kb latency 150ms', '400kbit': 'rate 400kbit burst 16kb latency 150ms' }
const WAYS = { before: [false, false], usual: [true, false], sharp: [true, true] }
const root = fileURLToPath(new URL('..', import.meta.url))

const inside = async (only, onlyWay) => {
  const { chromium } = await import('playwright-core')
  // A cot in textured light, something small that moves, and a camera's noise.
  const [width, height] = [1920, 1080]
  const still = new Uint8Array(width * height)
  const grain = Array.from({ length: 5 }, (_, level) => { const step = 2 ** (level + 1), columns = Math.ceil(width / step) + 2; return { step, columns, weight: 5 + level * 5, values: Float32Array.from({ length: columns * (Math.ceil(height / step) + 2) }, Math.random) } })
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let value = 70
    for (const { step, columns, weight, values } of grain) value += weight * values[Math.floor(y / step) * columns + Math.floor(x / step)]
    if (x % 120 < 14 && y > 380) value += 60
    still[y * width + x] = value
  }
  const frames = [Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`)]
  const chroma = Buffer.alloc(width * height / 2, 128)
  for (let frame = 0; frame < 30; frame++) {
    const luma = Buffer.alloc(width * height)
    for (let at = 0; at < luma.length; at++) luma[at] = still[at] + (Math.random() + Math.random() - 1) * 6
    const left = 800 + Math.round(60 * Math.sin(frame / 30 * 2 * Math.PI))
    for (let y = 600; y < 760; y++) for (let x = left; x < left + 200; x++) luma[y * width + x] = 190 - (y + x) % 30
    frames.push(Buffer.from('FRAME\n'), luma, chroma)
  }
  writeFileSync('/tmp/room.y4m', Buffer.concat(frames))

  const run = command => { const { status, stderr } = spawnSync('sh', ['-c', command]); if (status) throw new Error(String(stderr)) }
  const rows = []
  for (const [line, speed] of Object.entries(LINES)) {
    if (only && only !== 'all' && line !== only) continue
    for (const [way, [sharper, detail]] of Object.entries(WAYS)) {
      if (onlyWay && way !== onlyWay) continue
      const browser = await chromium.launch({ channel: 'chromium', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=/tmp/room.y4m', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns', '--mute-audio'] })
      const pages = []
      for (const name of ['nursery', 'phone']) {
        const page = await (await browser.newContext({ permissions: ['camera', 'microphone'] })).newPage()
        page.on('pageerror', cause => console.error(name, cause.message))
        page.on('console', message => console.error(name, message.text()))
        await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }))
        await page.goto('https://lab.test/')
        pages.push(page)
      }
      const [nursery, phone] = pages
      await nursery.exposeFunction('relay', message => phone.evaluate(said => hear(said), message))
      await phone.exposeFunction('relay', message => nursery.evaluate(said => hear(said), message))
      for (const page of pages) await page.addScriptTag({ path: '/lab/picturePage.js' })
      if (speed) run(`tc qdisc add dev lo root tbf ${speed}`)
      const keys = await nursery.evaluate(() => window.keys())
      await nursery.evaluate(([keys, sharper]) => startNursery(keys, sharper), [keys, sharper])
      await phone.evaluate(([keys, detail]) => startPhone(keys, detail), [keys, detail])
      const look = async () => ({ out: await nursery.evaluate(() => measure()), in: await phone.evaluate(() => measure()) })
      await phone.waitForTimeout(6_000)
      let from = await look()
      // Sharp only after 20 seconds on the usual picture.
      for (const until of [30, 60]) {
        await phone.waitForTimeout(until === 30 ? 24_000 : 30_000)
        const to = await look()
        const seconds = (to.in.at - from.in.at) / 1000
        const by = key => key.split('.').reduce((value, part) => value?.[part], to) - key.split('.').reduce((value, part) => value?.[part], from)
        rows.push({
          line, way, until, size: `${to.in.picture.frameWidth}x${to.in.picture.frameHeight}`,
          fps: +(by('in.picture.framesDecoded') / seconds).toFixed(1), pictureKbps: Math.round(by('in.picture.bytesReceived') * 8 / seconds / 1000),
          encodeMsPerS: Math.round(by('out.sent.totalEncodeTime') * 1000 / seconds),
          soundMissing: `${(100 * by('in.sound.concealedSamples') / by('in.sound.totalSamplesReceived')).toFixed(2)}%`,
          soundLost: by('in.sound.packetsLost'), soundDelayMs: Math.round(1000 * by('in.sound.jitterBufferDelay') / by('in.sound.jitterBufferEmittedCount')),
          roundTripMs: Math.round((to.out.roundTrip ?? 0) * 1000), availableKbps: Math.round((to.out.available ?? 0) / 1000)
        })
        console.log(JSON.stringify(rows.at(-1)))
        from = to
      }
      await browser.close()
      if (speed) run('tc qdisc del dev lo root')
    }
  }
}

if (process.argv[2] === 'inside') await inside(process.argv[3], process.argv[4])
else {
  const { build } = await import('esbuild')
  mkdirSync(`${root}lab/results`, { recursive: true })
  await build({ entryPoints: [`${root}lab/picturePage.ts`], bundle: true, format: 'iife', outfile: `${root}lab/results/picturePage.js`, logLevel: 'error' })
  const { version } = JSON.parse(readFileSync(`${root}node_modules/playwright-core/package.json`))
  const { status } = spawnSync('docker', ['run', '--rm', '--cap-add=NET_ADMIN', '--cpus=6', '--memory=3g', '--shm-size=1g',
    '-v', `${root}node_modules/playwright-core:/lab/node_modules/playwright-core:ro`, '-v', `${root}lab/picture.mjs:/lab/picture.mjs:ro`, '-v', `${root}lab/results/picturePage.js:/lab/picturePage.js:ro`,
    `mcr.microsoft.com/playwright:v${version}-noble`, 'sh', '-c', `(apt-get update && apt-get install -y iproute2) >/dev/null 2>&1 && node /lab/picture.mjs inside ${process.argv.slice(2).join(' ')}`], { stdio: 'inherit' })
  process.exit(status ?? 1)
}
