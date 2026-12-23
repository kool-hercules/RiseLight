import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkGrant, createSigner, fingerprintOf } from './grant.mjs'
import { ALARM_MS, MicTruth, PathChooser, PathEvidence, SoundAlarm } from './soundRule.mjs'

const feed = (evidence, from, to, { packets = 5, real = 4800 } = {}) => {
  for (let now = from; now <= to; now += 100) {
    const { packets: p = 0, realSamples: r = 0 } = evidence.previous ?? {}
    evidence.sample(now, { packets: p + packets, realSamples: r + real })
  }
}

test('packets without decoded sound, and made-up sound without packets, are not evidence', () => {
  const noDecode = new PathEvidence(); feed(noDecode, 0, 2000, { real: 0 })
  const concealed = new PathEvidence(); feed(concealed, 0, 2000, { packets: 0 })
  assert.equal(noDecode.fresh(2000), false)
  assert.equal(concealed.fresh(2000), false)
})

test('a path is stale 400 ms after its last audio, and a gap restarts its steady run', () => {
  const path = new PathEvidence(); feed(path, 0, 5000)
  assert.equal(path.fresh(5400), true)
  assert.equal(path.fresh(5401), false)
  feed(path, 6000, 7000)
  assert.ok(path.steadyFor(7000) <= 1000)
})

test('leaves direct at once, returns only when steady, and waits longer after each failure', () => {
  const chooser = new PathChooser({ hold: 5000 })
  const up = steady => ({ fresh: () => true, steadyFor: () => steady })
  const down = { fresh: () => false, steadyFor: () => 0 }
  assert.deepEqual(chooser.update(0, up(0), down), { from: null, to: 'direct' })
  assert.deepEqual(chooser.update(100, down, up(0)), { from: 'direct', to: 'livekit' })
  assert.equal(chooser.update(200, up(14_999), up(100)), null)
  assert.deepEqual(chooser.update(300, up(15_000), up(100)), { from: 'livekit', to: 'direct' })
  chooser.update(400, down, up(100))
  assert.equal(chooser.hold, 45_000)
  assert.equal(chooser.update(500, down, down), null)
})

test('a quiet room never alarms; digital zero does, though packets keep arriving', () => {
  for (const [level, expected] of [[-85, null], [-160, 'alarm']]) {
    const mic = new MicTruth(); const alarm = new SoundAlarm(); let event = null
    mic.beat(0, { level: -50, live: true })
    for (let now = 0; now <= 60_000; now += 1000) {
      mic.beat(now, { level, live: true })
      event ??= alarm.update(now, { arriving: true, micOk: mic.ok(now), playing: true })
    }
    assert.equal(event, expected)
  }
})

test('a nursery that stops reporting is not trusted, one that never reported is', () => {
  const silent = new MicTruth(); silent.beat(0, { level: -60, live: true })
  assert.equal(silent.ok(10_001), false)
  assert.equal(new MicTruth().ok(10_001), true)
})

test('alarms after 30 s without sound, also if none ever came, and clears when it returns', () => {
  const alarm = new SoundAlarm(); const lost = { arriving: false, micOk: true, playing: true }
  assert.equal(alarm.update(0, lost), null)
  alarm.arm(0)
  assert.equal(alarm.update(ALARM_MS - 1, lost), null)
  assert.equal(alarm.update(ALARM_MS, lost), 'alarm')
  assert.equal(alarm.update(ALARM_MS + 1, { arriving: true, micOk: true, playing: false }), null)
  assert.equal(alarm.update(ALARM_MS + 2, { arriving: true, micOk: true, playing: true }), 'cleared')
})

test('a grant opens one nursery, for one phone and certificate, until it ends', async () => {
  const signer = await createSigner(); const other = await createSigner()
  const sdp = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n'
  const claims = { nurseryId: 'n', deviceId: 'd', fingerprint: 'AA:BB', expiresAt: 1000 }
  const grant = await signer.sign(claims)
  const right = { publicKey: signer.publicKey, nurseryId: 'n', deviceId: 'd', sdp, now: 999 }
  assert.deepEqual(await checkGrant(grant, right), claims)
  await assert.rejects(checkGrant(await other.sign(claims), right), /signature/)
  await assert.rejects(checkGrant('junk', right), /signature/)
  await assert.rejects(checkGrant(grant, { ...right, nurseryId: 'x' }), /another nursery/)
  await assert.rejects(checkGrant(grant, { ...right, deviceId: 'x' }), /another phone/)
  await assert.rejects(checkGrant(grant, { ...right, now: 1000 }), /expired/)
  await assert.rejects(checkGrant(grant, { ...right, sdp: sdp.replace('AA', 'CC') }), /certificate/)
  assert.throws(() => fingerprintOf(`${sdp}a=fingerprint:sha-256 CC:DD\r\n`), /one certificate/)
})
