// Direct between browser engines. Safari's engine is what the iPad app runs.
import { directRate, eventsOf, pair, playing, start, wait } from './harness.mjs'
const port = Number(process.argv[2] ?? 18800)
await Promise.all([['webkit', 'chromium'], ['chromium', 'webkit'], ['webkit', 'webkit']].map(async ([nurseryEngine, parentEngine], i) => {
  const kit = await start(port + i * 20)
  const name = `${nurseryEngine} to ${parentEngine}`
  try {
    const { nursery, parent } = await pair(kit, 'engines', { relay: '1', video: '1', hold: '1000' }, { nurseryEngine, parentEngine })
    await playing(parent, 'direct', 25_000)
    await wait(3000)
    console.log(name, JSON.stringify(await directRate(parent, 4)), JSON.stringify(await parent.evaluate(() => window.demo.first)))
  } catch (error) { console.log(name, 'FAILED', error.message.split('\n')[0]) } finally { await kit.stop() }
}))
