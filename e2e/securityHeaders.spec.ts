import { expect, test } from './fixtures'
import { CORNER, seedReturningParent } from './helpers'

// The production security headers (written to _headers by `npm run generate`,
// served by e2e/serve.mjs as Netlify does). The fixture fails any spec that
// hits a CSP violation; these specs drive the parts the rest of the suite
// doesn't: the live monitor's media connection, the invitation QR code, the
// camera, and framing.

// Chromium's stand-in camera and mic, granted without a prompt, so
// getUserMedia succeeds wherever Permissions-Policy allows it.
test.use({
  launchOptions: {
    args: [
      '--autoplay-policy=document-user-activation-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream'
    ]
  }
})

const LIVEKIT_HOST = 'csp-e2e.livekit.cloud'

const owner = {
  deviceId: '11111111-1111-4111-8111-111111111111',
  secret: 's'.repeat(43),
  role: 'owner',
  monitorId: '22222222-2222-4222-8222-222222222222',
  householdId: '33333333-3333-4333-8333-333333333333',
  displayName: 'Parent phone'
}

test('every response carries the security headers', async ({ page, request }) => {
  for (const path of ['/', '/monitor/', '/sw.js', '/manifest.webmanifest', '/no-such-page']) {
    const response = await request.get(path)
    const headers = response.headers()
    expect(headers['strict-transport-security'], path).toBe('max-age=31536000')
    expect(headers['x-frame-options'], path).toBe('DENY')
    expect(headers['x-content-type-options'], path).toBe('nosniff')
    expect(headers['referrer-policy'], path).toBe('no-referrer')
    expect(headers['permissions-policy'], path).toContain('camera=(self), microphone=(self)')
    expect(headers['permissions-policy'], path).toContain('geolocation=()')
    expect(headers['content-security-policy'], path).toContain("frame-ancestors 'none'")
  }

  const csp = (await request.get('/')).headers()['content-security-policy']
  const directive = (name: string) => csp.split('; ').find(part => part.startsWith(`${name} `))
  expect(directive('script-src')).toMatch(/^script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')+$/)
  // LIVEKIT_URL or NUXT_PUBLIC_MONITOR_API_BASE in the build may add origins.
  expect(directive('connect-src')).toMatch(/^connect-src 'self' https:\/\/\*\.livekit\.cloud wss:\/\/\*\.livekit\.cloud(?: |$)/)
  expect(csp).not.toContain('unsafe-eval')
  expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/)

  // The hashed inline config script really runs: without it Nuxt can't boot.
  await seedReturningParent(page)
  await page.goto('/?clock=19:40')
  await expect(page.locator(CORNER)).toBeVisible()
})

test('a parent device connects to LiveKit and shows an invitation QR under the CSP', async ({ page }) => {
  await page.addInitScript(credential => {
    localStorage.setItem('riselight_riselight-monitor-credential-v1', JSON.stringify(credential))
  }, owner)

  const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/media-token', route => route.fulfill(json({
    token: 'e2e-token', wsUrl: `wss://${LIVEKIT_HOST}`, roomName: 'room', role: 'owner', purpose: 'video'
  })))
  await page.route('**/family-devices', route => route.fulfill(json({ devices: [], pending: [] })))
  await page.route('**/family-invites', route => route.fulfill(route.request().method() === 'POST'
    ? json({
        id: 'i1', kind: 'device', code: 'RL-7K2M9-QXDPA', expiresAt: new Date(Date.now() + 900_000).toISOString(),
        link: `https://riselight.netlify.app/join/#i=${'i'.repeat(43)}&t=device`
      })
    : json({ role: 'owner', accessExpiresAt: null, invitableRoles: ['caregiver'], canAddOwnDevice: true, nurseries: [], invites: [], pending: [] })))
  // Region discovery and connection validation on the LiveKit host. Reaching
  // the route at all means connect-src let the request out.
  const liveKitHttp: string[] = []
  await page.route(`https://${LIVEKIT_HOST}/**`, route => {
    liveKitHttp.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } })
  })
  let signalled!: (url: string) => void
  const signalling = new Promise<string>(resolve => { signalled = resolve })
  // Registered (awaited) before the page loads, so the socket can't beat it.
  await page.routeWebSocket(new RegExp(`^wss://${LIVEKIT_HOST.replaceAll('.', '\\.')}/`), socket => {
    signalled(socket.url())
    socket.close()
  })

  await page.goto('/monitor/')
  expect(new URL(await signalling).host).toBe(LIVEKIT_HOST)
  // The client's HTTP calls run alongside the socket, so wait for them.
  await expect.poll(() => liveKitHttp.length).toBeGreaterThan(0)

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: /^People and invitations/ }).click()
  await page.getByRole('button', { name: 'Add another phone of mine' }).click()
  const qr = page.getByRole('img', { name: 'Invitation QR code' })
  await expect(qr).toHaveAttribute('src', /^data:image\/png;base64,/)
  await expect.poll(() => qr.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
})

test('the QR scanner can open the camera', async ({ page }) => {
  await page.goto('/monitor/')
  await page.getByRole('link', { name: 'Scan the code instead' }).click()
  await page.getByRole('button', { name: 'Scan invitation QR' }).click()
  const preview = page.getByLabel('QR scanner preview')
  await expect.poll(() => preview.evaluate(video => (video as HTMLVideoElement).srcObject !== null)).toBe(true)
  await expect(page.getByRole('button', { name: 'Stop scanning' })).toBeVisible()
})

test('Permissions-Policy keeps camera and mic for this origin and turns off the rest', async ({ page }) => {
  await page.goto('/monitor/')
  const result = await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true })
    const tracks = stream.getTracks().map(track => track.kind).sort()
    stream.getTracks().forEach(track => track.stop())
    const geolocation = await new Promise<number>(resolve => {
      navigator.geolocation.getCurrentPosition(() => resolve(0), error => resolve(error.code))
    })
    return { tracks, geolocation }
  })
  expect(result.tracks).toEqual(['audio', 'video'])
  expect(result.geolocation).toBe(1) // PERMISSION_DENIED, by policy
})

test.describe('blocked on purpose', () => {
  test.use({ allowedCspViolations: /frame-ancestors|evil\.example/ })

  test('another site cannot frame the app', async ({ page, baseURL }) => {
    await page.route('http://embed.example/', route => route.fulfill({
      contentType: 'text/html',
      body: `<iframe src="${baseURL}/monitor/" width="400" height="400"></iframe>`
    }))
    await page.goto('http://embed.example/')
    // Chromium swaps a refused frame for its own error page.
    await expect.poll(() => page.frames().find(frame => frame !== page.mainFrame())?.url()).toBe('chrome-error://chromewebdata/')
    await expect(page.frameLocator('iframe').getByRole('heading', { name: 'Link this phone' })).toHaveCount(0)
  })

  test('the page cannot send data to an origin outside connect-src', async ({ page, cspViolations }) => {
    let reached = false
    await page.route('https://evil.example/**', route => {
      reached = true
      return route.fulfill({ status: 200, body: 'ok' })
    })
    await page.goto('/monitor/')
    const outcome = await page.evaluate(() => fetch('https://evil.example/steal', { method: 'POST', body: 'x' })
      .then(() => 'sent', () => 'blocked'))
    expect(outcome).toBe('blocked')
    expect(reached).toBe(false)
    await expect.poll(() => cspViolations.some(text => text.includes('connect-src') && text.includes('evil.example'))).toBe(true)
  })
})
