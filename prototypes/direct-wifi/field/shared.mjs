export const $ = id => document.getElementById(id)
export const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
export const show = (text, look = '') => { $('state').textContent = text; $('state').className = look }

/** Talks to the Mac with plain requests: Safari won't open a WebSocket to a certificate it doesn't know. */
export const connectToMac = async (code, role, onMessage) => {
  const boot = crypto.randomUUID()
  const call = async (path, body = {}, timeout = 4000, abort) => {
    const signals = [AbortSignal.timeout(timeout), ...abort ? [abort] : []]
    const response = await fetch(`/${path}`, { method: 'POST', body: JSON.stringify({ code, role, boot, ...body }), signal: AbortSignal.any ? AbortSignal.any(signals) : signals.at(-1) })
    if (!response.ok) throw Object.assign(new Error('The Mac refused'), { status: response.status })
    return response.json()
  }
  const hello = await call('hello')
  // Both devices' notes share the Mac's clock.
  const skew = hello.serverTime - Date.now()
  let notes = []
  const note = (name, detail = {}) => { notes.push({ at: Date.now() + skew, name, ...detail }); if (notes.length > 20_000) notes.shift() }
  const flush = async () => {
    const sending = notes.slice(0, 2000)
    if (!sending.length) return
    try { await call('events', { events: sending }); notes = notes.filter(item => !sending.includes(item)) } catch { /* kept for later */ }
  }
  void (async () => { for (;;) { await flush(); await wait(1000) } })()

  let after = hello.after
  let poll = new AbortController()
  let replaced = false
  void (async () => {
    while (!replaced) {
      poll = new AbortController()
      try {
        const answer = await call('poll', { after }, 20_000, poll.signal)
        if (answer.replaced) { replaced = true; show('This page was opened again somewhere else. Close this one.', 'bad'); break }
        for (const message of answer.messages) { after = message.seq; onMessage(message) }
      } catch (error) {
        if (error.status === 401) { replaced = true; show('This page is from an earlier test. Close it and scan the code again.', 'bad'); break }
        await wait(300)
      }
    }
  })()
  return { hello, note, flush, call, send: message => call('send', { message }), wakePoll: () => poll.abort(), waitingNotes: () => notes.length }
}

export const gathered = async peer => {
  if (peer.iceGatheringState !== 'complete') {
    await Promise.race([wait(1000), new Promise(resolve => peer.addEventListener('icegatheringstatechange', () => peer.iceGatheringState === 'complete' && resolve()))])
  }
  return peer.localDescription.sdp
}

/** Which road the packets take. Addresses are reduced to what matters. */
export const route = (stats, mac) => {
  const all = [...stats.values()]
  const transport = all.find(stat => stat.type === 'transport' && stat.selectedCandidatePairId)
  const pair = transport ? stats.get(transport.selectedCandidatePairId) : all.find(stat => stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded')
  if (!pair) return null
  const [local, remote] = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)]
  const address = remote?.address ?? remote?.ip ?? null
  return {
    local: local?.candidateType, remote: remote?.candidateType, protocol: remote?.protocol, networkType: local?.networkType,
    sameWifi: address ? address.split('.').slice(0, 3).join('.') === mac.split('.').slice(0, 3).join('.') : null,
    viaMac: address ? address === mac : null, rttMs: pair.currentRoundTripTime === undefined ? null : Math.round(pair.currentRoundTripTime * 1000)
  }
}

export const keepAwake = note => {
  const ask = async () => { try { await navigator.wakeLock.request('screen'); note('awake-lock') } catch (error) { note('awake-lock-failed', { message: error.message }) } }
  void ask()
  document.addEventListener('visibilitychange', () => { note('page', { visible: !document.hidden }); if (!document.hidden) void ask() })
}
