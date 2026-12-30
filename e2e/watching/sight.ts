import type { Page } from '@playwright/test'

/** Buttons and words of a panel cut off, off the side, or that no scrolling brings on screen. */
export const outOfReach = (page: Page, panel: string): Promise<string[]> => page.evaluate(panel => {
  const root = document.querySelector<HTMLElement>(panel)!
  const found: string[] = []
  for (const part of root.querySelectorAll<HTMLElement>('h2, h3, p, button, input, video, label')) {
    const what = (part.textContent!.trim() || part.tagName).replace(/\s+/g, ' ')
    part.scrollIntoView({ block: 'nearest' })
    const { left, right, top, bottom, width, height } = part.getBoundingClientRect()
    if (!width || !height) continue
    if (left < -1 || right > innerWidth + 1) found.push(`off the side: ${what}`)
    if (part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).display !== 'inline') found.push(`cut: ${what}`)
    if (part.tagName !== 'BUTTON') continue
    if (height < 44) found.push(`hard to hit, ${Math.round(height)} px: ${what}`)
    const there = document.elementFromPoint((left + right) / 2, (Math.max(top, 0) + Math.min(bottom, innerHeight)) / 2)
    if (!there || !(part.contains(there) || there.contains(part))) found.push(`covered: ${what}`)
  }
  return found
}, panel)
