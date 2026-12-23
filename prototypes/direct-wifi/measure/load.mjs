// What each extra phone costs the nursery, direct and through LiveKit.
// node measure/load.mjs [port]
import { cpuOf, directRate, playing, start, wait } from './harness.mjs'

const kit = await start(Number(process.argv[2] ?? 18700))
const nurseryPid = async browser => (await (await browser.newBrowserCDPSession()).send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id
const sent = page => page.evaluate(async () => {
  const seen = []
  for (const { peer } of window.demo.peers.values()) {
    for (const s of (await peer.getStats()).values()) if (s.type === 'outbound-rtp' && s.kind === 'video') seen.push(`${s.frameWidth}x${s.frameHeight}@${s.framesPerSecond} limited by ${s.qualityLimitationReason}`)
  }
  return seen
})
try {
  const phones = await kit.browser()
  for (const mode of ['direct', 'livekit']) {
    const name = `load-${mode}`
    const host = await kit.browser()
    const pid = await nurseryPid(host)
    const nursery = await kit.open(host, 'nursery', await kit.device(`${name}-ipad`, 'nursery', name), {})
    await nursery.waitForFunction(() => window.demo.inLiveKit())
    await wait(1500)
    const row = [{ phones: 0, nurseryCpu: await cpuOf(pid, 3) }]
    for (let count = 1; count <= 3; count++) {
      const phone = await kit.open(phones, 'parent', await kit.device(`${name}-${count}`, 'parent', name), { video: '1', standby: 'warm', hold: '500', ...(mode === 'livekit' ? { direct: '0' } : {}) })
      await playing(phone, mode)
      await wait(8000)
      const [nurseryCpu, rate] = await Promise.all([cpuOf(pid, 4), mode === 'direct' ? directRate(phone, 4) : {}])
      row.push({ phones: count, nurseryCpu, ...rate })
    }
    console.log(mode, JSON.stringify(row), mode === 'direct' ? await sent(nursery) : '')
    await host.close()
  }
} finally { await kit.stop() }
