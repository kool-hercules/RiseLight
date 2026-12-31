// Put into the real web app by run.mjs, for the `two-rooms-page` check: opens the
// monitor as a paired phone that watches two rooms, and reports what it shows.
const post = (path, body) => fetch(`SERVER${path}`, { method: 'POST', body: JSON.stringify(body) }).then(response => response.json())
const paired = { deviceId: 'phone', secret: 'secret', role: 'owner', monitorId: 'monitor', householdId: 'household', displayName: 'Phone' }
// An unsigned build has no keychain to keep the credential in.
let keychainFails = false
const native = Capacitor.nativePromise
Capacitor.nativePromise = (plugin, method, options) => {
  if (plugin !== 'SecureStorage') return native.call(Capacitor, plugin, method, options)
  if (keychainFails && method === 'internalRemoveItem') return Promise.reject(new Error('keychain busy'))
  return Promise.resolve(method === 'internalGetItem' && options.prefixedKey.includes('monitor-credential') ? { data: JSON.stringify(paired) } : { data: null, success: true, keys: [] })
}
if (!localStorage.getItem('riselight-monitor-two-rooms-v1')) {
  localStorage.setItem('riselight-monitor-two-rooms-v1', JSON.stringify({ deviceId: 'phone', on: true, rooms: ROOMS }))
}
// The app opens on the rooms of a linked phone; `open` goes on from there.
history.replaceState(null, '', 'START')
const goTo = path => window.useNuxtApp?.().$router?.push(path) ?? setTimeout(goTo, 100, path)
const text = (parent, selector) => parent.querySelector(selector)?.innerText.trim() ?? null
// Warnings of lost sound stand together at the top of the page.
const alertOf = name => [...document.querySelectorAll('[data-testid=room-alert]')].map(alert => alert.innerText.trim()).find(said => said.includes(name)) ?? null
const press = name => [...document.querySelectorAll('button')].find(button => button.innerText.trim() === name || button.ariaLabel === name)?.click()
setInterval(async () => {
  await post('/page', {
    path: location.pathname,
    summary: text(document, '.two-rooms__summary') ?? '',
    rooms: [...document.querySelectorAll('.room-tile')].map(tile => ({
      name: text(tile, '.room-strip__name'), status: text(tile, '.room-strip__status'), sound: text(tile, '.room-strip__label'), alert: alertOf(text(tile, '.room-strip__name')) ?? text(tile, '[role=alert]')
    })),
    offersTwo: document.querySelector('.nursery-switcher__two')?.ariaPressed === 'false',
    ring: { Rings: 'true', Ring: 'false' }[text(document, '[data-testid=ring-line]')?.split(' ')[0]] ?? null,
    alerts: text(document, '[role=dialog]'),
    loudSwitch: document.querySelector('[data-testid=loud-switch]')?.ariaChecked ?? null,
    nobody: text(document, '[data-testid=alerts-nobody]'),
    text: document.body?.innerText.slice(0, 1200) ?? ''
  })
  for (const { method, options } of await post('/commands', {})) {
    if (method === 'failKeychain') keychainFails = options
    else if (method === 'ring') {
      document.querySelector('[data-testid=ring-line]')?.click()
      setTimeout(() => { document.querySelector('[data-testid=ring-switch]')?.click(); press('Done') }, 200)
    }
    else if (method === 'openAlerts') document.querySelector('[data-testid=ring-line]')?.click()
    else if (method === 'loudSwitch') document.querySelector('[data-testid=loud-switch]')?.click()
    else if (method === 'holdWords') {
      const touch = type => document.querySelector('.detector-test')?.dispatchEvent(new PointerEvent(type))
      touch('pointerdown')
      setTimeout(touch, 5500, 'pointerup')
    }
    else if (method === 'forget') localStorage.removeItem('riselight-lost-sound-ring-v1')
    else if (method === 'open') goTo(options)
    else if (method === 'link') Object.assign(document.createElement('a'), { href: options }).click()
    else if (method === 'frame') {
      const frame = document.createElement('iframe')
      frame.src = options
      document.body.append(frame)
      setTimeout(() => {
        let shows = 'another site'
        try { shows = frame.contentWindow.location.href } catch {}
        post('/frame', { asked: options, shows })
        frame.remove()
      }, 3000)
    }
    else if (method === 'tap') press(options)
    else await native.call(Capacitor, 'MonitorAudio', method, options)
  }
}, 500)
