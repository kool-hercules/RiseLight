// From opening the parent page to the first nursery sound. node measure/startup.mjs [port]
import { median, start, wait } from './harness.mjs'

const kit = await start(Number(process.argv[2] ?? 18900))
const ways = {
  'LiveKit only': { direct: '0' },
  'direct, set up through LiveKit': {},
  'direct, set up through our own socket, no LiveKit': { signal: 'socket', standby: 'cold' }
}
try {
  const phones = await kit.browser()
  for (const [index, [name, options]] of Object.entries(ways).entries()) {
    const id = `start${index}`
    await kit.open(await kit.browser(), 'nursery', await kit.device(`${id}-ipad`, 'nursery', id), options)
    await wait(2500)
    const path = index ? 'direct' : 'livekit'
    const times = []
    for (let i = 0; i < 5; i++) {
      const phone = await kit.open(phones, 'parent', await kit.device(`${id}-${i}`, 'parent', id), options)
      times.push(await phone.waitForFunction(p => window.demo.first[p], path, { timeout: 20_000 }).then(found => found.jsonValue()))
      await phone.context().close()
    }
    console.log(name, JSON.stringify({ medianMs: median(times), allMs: times }))
  }
} finally { await kit.stop() }
