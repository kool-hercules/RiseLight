/** The smallest iPad's short side is 744, the largest iPhone's 440. */
const SMALLEST_IPAD = 600

/**
 * An iPad, also one whose browser says that it is a Mac. No Mac has a touch
 * screen, and an iPhone that asks for desktop pages says Mac too, but is
 * smaller. When in doubt it is not an iPad: then its alarm rings.
 */
export const isIpad = (): boolean => {
  if (typeof navigator === 'undefined') return false
  if (/iPad/.test(navigator.userAgent)) return true
  return /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1 &&
    typeof screen !== 'undefined' && Math.min(screen.width, screen.height) >= SMALLEST_IPAD
}
