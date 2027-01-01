import type { LightMode } from '../types'
import storySmall from '../assets/scenes/bedroom/story-640.webp'
import storyLarge from '../assets/scenes/bedroom/story-1024.webp'
import nightSmall from '../assets/scenes/bedroom/night-640.webp'
import nightLarge from '../assets/scenes/bedroom/night-1024.webp'
import wakeSmall from '../assets/scenes/bedroom/wake-640.webp'
import wakeLarge from '../assets/scenes/bedroom/wake-1024.webp'
import awakeSmall from '../assets/scenes/bedroom/awake-640.webp'
import awakeLarge from '../assets/scenes/bedroom/awake-1024.webp'

/** The four paintings of the bunny's room. */
export const BEDROOM_ART: Record<LightMode, string> = {
  bedtime: `${storySmall} 640w, ${storyLarge} 1024w`,
  night: `${nightSmall} 640w, ${nightLarge} 1024w`,
  wake: `${wakeSmall} 640w, ${wakeLarge} 1024w`,
  awake: `${awakeSmall} 640w, ${awakeLarge} 1024w`
}

/**
 * Mirrors .kid-scene__art's width so the browser picks the right file. Small
 * pictures ask for the same one: it is the only size kept for a night offline.
 */
export const BEDROOM_SIZES = 'min(96vw, 88vh, 40rem)'
