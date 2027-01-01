import { expect, test } from '@playwright/test'
import { nurseryStatus, type NurseryStatusInput } from '../utils/nurseryStatus'
import { noticeSign, type NoticesHere } from '../utils/roomNotice/noticeSign'
import { seedReturningParent } from './helpers'

// The nursery's name and status stay on the light all night. They must never
// cover the kid picture or the clock, and a warning must never be cut short.

const LONGEST_NAME = 'Grandma Rosalind and Leonard upstairs rm'
const working: NurseryStatusInput = {
  setUp: true, connection: 'connected', viewerCount: 0, publishing: false, capture: 'ready', phones: 1, error: null
}
// What it adds while phones want to be told of sound and movement, each the longest of its kind.
const both: NoticesHere = { choice: 'sound and movement', hears: true, sees: true, microphone: true, camera: true, waits: false }
const sign = (change: Partial<NoticesHere> = {}, reachesServer = true, watched = false) => ({ notice: noticeSign({ ...both, ...change }, reachesServer, watched) })
const waits = sign({ microphone: false, camera: false, waits: true })
// One of each thing it can say.
const STATUSES = ([
  sign(), sign({ sees: 'dark' }), sign({ sees: null }), { capture: 'unsure', ...waits }, { phones: 0, ...sign() }, { viewerCount: 1, ...sign({}, true, true) },
  { capture: 'unsure', check: { state: 'checking', who: 'The iPad', wouldAsk: [], left: null }, ...waits },
  { capture: 'unsure', check: { state: 'asks', who: 'This browser', wouldAsk: [], left: null }, ...waits },
  { ...sign({ hears: false }), noticeTrouble: 'failed' }, { ...sign({ hears: false, sees: false }), noticeTrouble: 'both' }, { ...sign({ sees: false }), noticeTrouble: 'camera' }, { ...sign({ sees: false }), noticeTrouble: 'ask' },
  { connection: 'offline', ...sign({}, false) }, { connection: 'reconnecting', ...sign({}, false) }, { capture: 'ask', ...waits }, { capture: 'blocked', ...waits },
  { asking: true, ...sign({ hears: false, microphone: false }) }, { failed: true, ...sign({ hears: false, sees: false }) },
  { failed: true, viewerCount: 1, ...sign({ hears: false, sees: false }) }, { failed: true, cameraOnly: true, viewerCount: 1, ...sign({ sees: false }, true, true) },
  { capture: 'blocked', cameraRefused: true, viewerCount: 1, ...sign({ sees: false, camera: false }, true, true) },
  { failed: true, notice: noticeSign(both, false, false, true) },
  ...([true, 'unread'] as const).flatMap(offHere => [{}, { failed: true }, { connection: 'offline' }].map(change => ({ ...change, noticeOff: true, ...sign({ choice: 'off', offHere }) }))),
  {}, { publishing: true, viewerCount: 2 }, { capture: 'unsure' }, { phones: null },
  { capture: 'unsure', check: { state: 'checking', who: 'Safari', wouldAsk: [], left: 11 * 60_000 } },
  { capture: 'unsure', check: { state: 'checking', who: 'The iPad', wouldAsk: [], left: null } },
  { capture: 'unsure', check: { state: 'asks', who: 'Safari', wouldAsk: ['camera'], left: null } },
  { capture: 'unsure', check: { state: 'asks', who: 'This browser', wouldAsk: [], left: null } }, { phones: 0 }, { setUp: false },
  { connection: 'offline' }, { connection: 'reconnecting' }, { connection: 'connecting' }, { capture: 'ask' }, { viewerCount: 1 },
  { asking: true }, { capture: 'blocked' }, { failed: true }, { failed: true, viewerCount: 1 },
  { failed: true, cameraOnly: true, viewerCount: 1 }, { capture: 'blocked', cameraRefused: true, viewerCount: 1 },
  { connection: 'error', error: 'This device no longer has access to the monitor' }
] as Partial<NurseryStatusInput>[]).map(change => nurseryStatus({ ...working, ...change }))

const SCREENS = {
  'iPad 11"': [820, 1180], 'iPad 9.7"': [768, 1024], 'iPad mini': [744, 1133], 'iPad 13"': [1024, 1366], iPhone: [390, 844], 'small iPhone': [375, 667]
} as const
// Lit, with every kind of picture; the line drawing's moon and stars move.
const PICTURES = [['painted', '07:30'], ['lines', '19:29'], ['lines', '20:00'], ['lines', '07:30']] as const

for (const [device, [short, long]] of Object.entries(SCREENS)) {
  for (const [orientation, width, height] of [['portrait', short, long], ['landscape', long, short]] as const) {
    test(`the name and status keep clear of the picture and the clock: ${device}, ${orientation}`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      for (const [sceneStyle, clock] of PICTURES) {
        await seedReturningParent(page, { monitorEnabled: true, sceneStyle })
        await page.goto(`/?clock=${clock}`)
        await expect(page.getByTestId('nameplate')).toContainText('Not set up')
        const problems = await page.evaluate(({ name, statuses }) => {
          const plate = document.querySelector<HTMLElement>('.nameplate')!
          const title = plate.querySelector<HTMLElement>('.nameplate__title')!
          const detail = plate.querySelector<HTMLElement>('.nameplate__detail')!
          const nameLine = title.cloneNode() as HTMLElement
          nameLine.className = 'nameplate__name'
          nameLine.textContent = name
          plate.prepend(nameLine)
          const notice = detail.cloneNode() as HTMLElement
          notice.classList.add('nameplate__notice')
          plate.append(notice)
          plate.style.transition = 'none'
          const lines = (element: Element): DOMRect[] => {
            const range = document.createRange()
            range.selectNodeContents(element)
            return [...range.getClientRects()]
          }
          const painting = document.querySelector('.kid-scene__art')
          const shapes = [...document.querySelectorAll('.kid-scene__svg *')]
            .filter(shape => shape instanceof SVGGeometryElement && !shape.closest('defs'))
          const picture = (painting ? [painting] : shapes).map(element => {
            const { x, y, width, height } = element.getBoundingClientRect()
            // The ground fades to nothing at both ends.
            return element.hasAttribute('mask') && width > height * 2 ? new DOMRect(x + width / 10, y, width * 0.8, height) : new DOMRect(x, y, width, height)
          })
          const clock = document.querySelector('.time-display')!.getBoundingClientRect()
          const meet = (a: DOMRect, b: DOMRect): boolean => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
          const found: string[] = picture.length ? [] : ['no picture']
          for (const status of statuses) {
            for (const [element, base] of [[title, 'nameplate__title'], [detail, 'nameplate__detail'], [notice, 'nameplate__detail']] as const) {
              element.classList.toggle(`${base}--attention`, status.tone === 'attention')
            }
            title.lastChild!.textContent = status.title
            detail.textContent = status.detail
            notice.textContent = status.notice ?? ''
            notice.style.display = status.notice ? '' : 'none'
            // As far as it drifts, and in a system font with wider letters than this one.
            for (const [x, y, spacing] of [[-6, -6, 0], [6, -6, 0], [-6, 6, 0], [6, 6, 0], [6, 6, 0.03], [6, -6, 0.03]]) {
              plate.style.letterSpacing = `${spacing}em`
              plate.style.transform = `translate(${x}px, ${y}px)`
              // The name's box: what its line clamp hides is not on the screen.
              const text = [nameLine.getBoundingClientRect(), ...lines(title), ...lines(detail), ...lines(notice)]
              if (text.some(line => picture.some(shape => meet(line, shape)))) found.push(`over the picture: ${status.title}, ${status.notice ?? status.detail}`)
              if (text.some(line => meet(line, clock))) found.push(`over the clock: ${status.title}`)
              if (text.some(line => line.left < 0 || line.top < 0 || line.right > innerWidth || line.bottom > innerHeight)) found.push(`off the screen: ${status.title}`)
              for (const element of [title, detail, notice]) {
                if (element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1) found.push(`cut: ${status.title}`)
                if (parseFloat(getComputedStyle(element).fontSize) < 13.5) found.push(`too small: ${status.title}`)
              }
            }
          }
          return [...new Set(found)]
        }, { name: LONGEST_NAME, statuses: STATUSES })
        expect(problems, `${sceneStyle} at ${clock}`).toEqual([])
      }
    })
  }
}
