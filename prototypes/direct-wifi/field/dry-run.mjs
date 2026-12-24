// Both pages in two browsers on this Mac, through every step:
// node prototypes/direct-wifi/field/dry-run.mjs [webkit|chromium]
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from '@playwright/test'
import { startFieldServer } from './server.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const engine = process.argv[2] ?? 'webkit'
let stopped = false
const server = await startFieldServer({ port: 17871, results: mkdtempSync(join(tmpdir(), 'field-dry-')), onStop: () => { stopped = true } })
const flags = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding']
const camera = await chromium.launch({ channel: 'chromium', args: flags })
const phone = engine === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chromium', args: flags.slice(2) })
try {
  const contexts = [await camera.newContext({ ignoreHTTPSErrors: true, viewport: { width: 820, height: 1180 } }), await phone.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 760 } })]
  const [ipad, parent] = await Promise.all(contexts.map(context => context.newPage()))
  for (const page of [ipad, parent]) { page.on('pageerror', error => console.error('PAGE ERROR', error.message)); await page.goto(`${server.url}/?c=${server.code}`); await page.waitForSelector('body[data-ready]') }
  const tap = (text, timeout = 90_000) => parent.getByRole('button', { name: text, exact: true }).click({ timeout })
  const state = async (text, timeout = 60_000) => parent.waitForFunction(t => document.querySelector('#state').textContent.includes(t), text, { timeout })
  await ipad.getByRole('button', { name: /iPad/ }).click()
  await ipad.getByText('The iPad is ready').waitFor()
  await parent.evaluate(() => { window.fieldWalkMs = 8000 })
  await parent.getByRole('button', { name: /phone/ }).click()
  await tap('Both')
  await parent.screenshot({ path: join(tmpdir(), `field-phone-${engine}.png`) })
  await parent.getByText('2. Lock the phone').waitFor({ timeout: 60_000 })
  // The nearest thing to a locked phone: the page's code stands still while media runs on.
  await parent.evaluate(() => { const until = Date.now() + 6000; while (Date.now() < until); })
  await tap('I’ve unlocked it'); await tap('The whole time'); await tap('Yes')
  // Leaving the Wi-Fi: the Mac can't be reached and the stream stops dead.
  await state('Direct')
  await contexts[1].setOffline(true)
  await ipad.evaluate(() => window.field.cut())
  await state('NOT HEARING')
  await parent.screenshot({ path: join(tmpdir(), `field-alarm-${engine}.png`) })
  await contexts[1].setOffline(false)
  await state('Direct')
  await tap('Wi-Fi is on again'); await tap('Both'); await tap('Yes, by themselves')
  await tap('No'); await tap('No'); await tap('No')
  await tap('Stop the test on the Mac')
  await parent.getByText('Stopped. Close this page').waitFor()
  await wait(1000)
  console.log(`Stopped from the page: ${stopped}`)
} finally {
  await Promise.all([camera.close(), phone.close()])
  server.close()
}
execFileSync(process.execPath, [fileURLToPath(new URL('summary.mjs', import.meta.url)), server.log], { stdio: 'inherit' })
process.exit()
