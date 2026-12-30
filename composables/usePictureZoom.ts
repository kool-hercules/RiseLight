import { computed, onBeforeUnmount, readonly, ref, watch, type Ref } from 'vue'

export const MOST_ZOOM = 4
/** What a double tap zooms to. */
export const TAP_ZOOM = 2.5
const DOUBLE_TAP_MS = 280
const DOUBLE_TAP_PX = 40
/** A finger that moved this far was no tap. */
const MOVED_PX = 8

interface Point { x: number; y: number }

/** How often its place the element itself becomes, at most. */
const MOST_GROWTH = 2

/**
 * Pinch, drag and double tap on one picture, inside its own frame. At first the
 * picture grows as an element, so LiveKit sends one sharp enough for it
 * (utils/roomSource.ts). From there on it is only scaled: more would not get a
 * sharper one, and a phone would have to run night view's filter over all of it.
 */
export const usePictureZoom = (picture: {
  frame: Ref<HTMLElement | null>
  /** Width divided by height. */
  ratio: Ref<number>
  /** Fills its frame, and so may be larger than it without any zoom. */
  large: () => boolean
  /** Nobody sees it now: the element goes back to its usual size, and LiveKit to the smaller stream. */
  unseen: () => boolean
  /** One tap, once it can't become two any more. */
  tap: () => void
}) => {
  const scale = ref(1)
  /** From the middle of the frame to the middle of the picture, in parts of the picture's own size. */
  const x = ref(0)
  const y = ref(0)
  const free = ref({ x: false, y: false })
  /** The part of the zoom by which the element grows. */
  const grown = ref(1)
  /** A double tap glides; under the fingers it follows at once. */
  const glides = ref(false)

  /** As the stylesheet of RoomPicture.vue does it. */
  const size = (): { width: number; height: number; fit: number; box: DOMRect } => {
    const box = picture.frame.value!.getBoundingClientRect()
    const ratio = picture.ratio.value
    const fit = Math.min(box.width, box.height * ratio)
    const width = (picture.large() ? Math.min(Math.max(box.width, box.height * ratio), fit * 2) : fit) * scale.value
    return { width, height: width / ratio, fit, box }
  }
  /** No edge of the picture comes further in than the frame's. */
  const settle = (): void => {
    if (!picture.frame.value) return
    const { width, height, fit, box } = size()
    // Not on screen now: it stays where it was.
    if (!width || !height) return
    const usual = width / scale.value
    grown.value = picture.unseen() ? fit / usual : Math.max(1, Math.min(scale.value, fit * MOST_GROWTH / usual))
    const [mostX, mostY] = [width, height].map((length, at) => Math.max(0, (length - (at ? box.height : box.width)) / 2 / length)) as [number, number]
    x.value = Math.min(mostX, Math.max(-mostX, x.value))
    y.value = Math.min(mostY, Math.max(-mostY, y.value))
    free.value = { x: mostX * width > .5, y: mostY * height > .5 }
  }
  /** What is under `at` stays there. */
  const zoomTo = (next: number, at: Point): void => {
    if (!picture.frame.value) return
    const { width, height, box } = size()
    const target = Math.min(MOST_ZOOM, Math.max(1, next))
    const grows = target / scale.value
    if (width && height) {
      x.value += (at.x - box.left - box.width / 2) / width * (1 / grows - 1)
      y.value += (at.y - box.top - box.height / 2) / height * (1 / grows - 1)
    }
    scale.value = target < 1.02 ? 1 : target
    settle()
  }
  const move = (by: Point): void => {
    const { width, height } = size()
    if (!width || !height) return
    x.value += by.x / width
    y.value += by.y / height
    settle()
  }
  const reset = (): void => {
    scale.value = grown.value = 1
    x.value = y.value = 0
    settle()
  }

  const fingers = new Map<number, Point>()
  let start: Point = { x: 0, y: 0 }
  let moved = false
  const middle = (): Point & { apart: number } => {
    const [one, other = one] = [...fingers.values()] as [Point, Point?]
    return { x: (one.x + other.x) / 2, y: (one.y + other.y) / 2, apart: Math.hypot(one.x - other.x, one.y - other.y) }
  }
  const down = (event: PointerEvent): void => {
    if (event.button > 0) return
    // A new first finger: one whose end was never told is gone.
    if (event.isPrimary) fingers.clear()
    if (fingers.size > 1) return
    if (!fingers.size) {
      moved = false
      start = { x: event.clientX, y: event.clientY }
    } else moved = true
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  }
  const follow = (event: PointerEvent): void => {
    if (!fingers.has(event.pointerId)) return
    const before = middle()
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (!moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < MOVED_PX) return
    if (!moved && event.pointerType === 'mouse') (event.currentTarget as Element).setPointerCapture?.(event.pointerId)
    moved = true
    glides.value = false
    const now = middle()
    if (before.apart && now.apart) zoomTo(scale.value * now.apart / before.apart, before)
    if (free.value.x || free.value.y) move({ x: now.x - before.x, y: now.y - before.y })
  }
  const up = (event: PointerEvent): void => { fingers.delete(event.pointerId) }

  let last: Point | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const forget = (): void => {
    if (timer) clearTimeout(timer)
    timer = last = null
  }
  const click = (event: MouseEvent): void => {
    // The keyboard: no place, and nothing to wait for.
    if (!event.detail) return picture.tap()
    if (moved) return forget()
    const at = { x: event.clientX, y: event.clientY }
    if (last && Math.hypot(at.x - last.x, at.y - last.y) < DOUBLE_TAP_PX) {
      forget()
      glides.value = true
      return scale.value > 1 ? reset() : zoomTo(TAP_ZOOM, at)
    }
    forget()
    last = at
    timer = setTimeout(() => { forget(); picture.tap() }, DOUBLE_TAP_MS)
  }

  // The browser's own answers to two fingers, which would zoom or scroll the page.
  const twoFingers = (event: TouchEvent): void => { if (event.touches.length > 1 && event.cancelable) event.preventDefault() }
  const never = (event: Event): void => event.preventDefault()
  /** A trackpad's pinch. */
  const wheel = (event: WheelEvent): void => {
    if (!event.ctrlKey) return
    event.preventDefault()
    glides.value = false
    zoomTo(scale.value * Math.exp(-event.deltaY / 100), { x: event.clientX, y: event.clientY })
  }
  let sizes: ResizeObserver | null = null
  const unwatch = (element: HTMLElement | null): void => {
    sizes?.disconnect()
    element?.removeEventListener('touchmove', twoFingers)
    element?.removeEventListener('gesturestart', never)
    element?.removeEventListener('wheel', wheel)
  }
  watch(picture.frame, (element, before) => {
    unwatch(before ?? null)
    if (!element) return
    element.addEventListener('touchmove', twoFingers, { passive: false })
    element.addEventListener('gesturestart', never)
    element.addEventListener('wheel', wheel, { passive: false })
    if (typeof ResizeObserver === 'undefined') return
    sizes = new ResizeObserver(settle)
    sizes.observe(element)
  }, { flush: 'post' })
  watch(picture.ratio, settle)
  watch(picture.unseen, () => { glides.value = false; settle() })
  // Enlarged or not, it starts in the middle; a zoom stays where it is.
  watch(picture.large, () => { if (scale.value === 1) reset(); else settle() }, { flush: 'post' })
  onBeforeUnmount(() => {
    forget()
    unwatch(picture.frame.value)
  })

  return {
    scale: readonly(scale),
    zoomed: computed(() => scale.value > 1),
    glides: readonly(glides),
    reset: (): void => { forget(); glides.value = false; reset() },
    style: computed(() => {
      const more = scale.value / grown.value
      return { '--zoom': grown.value, transform: `translate(${(x.value * more - .5) * 100}%, ${(y.value * more - .5) * 100}%) scale(${more})` }
    }),
    /** One finger scrolls the page wherever it can't move the picture. */
    touch: computed(() => free.value.x ? free.value.y ? 'none' : 'pan-y' : free.value.y ? 'pan-x' : 'pan-x pan-y'),
    on: { pointerdown: down, pointermove: follow, pointerup: up, pointercancel: up, click }
  }
}
