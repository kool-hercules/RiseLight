<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

// First in something that scrolls: says so while there is more below, and covers
// whatever button would otherwise be cut in two at the edge.

const FADE = 4
const LEAST = 44 + FADE
const CONTROLS = 'button, a, input, select, summary, [role=switch]'

const root = ref<HTMLElement | null>(null)
/** How much it covers, null with nothing more below. */
const height = ref<number | null>(null)
let scroller: HTMLElement | null = null
let observers: { disconnect: () => void }[] = []

const measure = (): void => {
  if (!scroller || !root.value) return
  const { paddingTop, paddingBottom } = getComputedStyle(scroller)
  // The padding at the end is nothing to scroll for.
  if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= (parseFloat(paddingBottom) || 0) + 1) {
    height.value = null
    return
  }
  // At its lower edge: from the top, as what sticks to the bottom goes no lower than where it stands.
  root.value.style.top = `${scroller.clientHeight - (parseFloat(paddingTop) || 0)}px`
  const edge = scroller.getBoundingClientRect().top + scroller.clientTop + scroller.clientHeight
  let line = edge - LEAST
  const boxes = [...scroller.querySelectorAll(CONTROLS)].map(one => one.getBoundingClientRect())
  // One as tall as half the screen can't always be shown whole.
  const tallest = scroller.clientHeight / 2
  for (const box of boxes.filter(box => box.height > 0 && box.height < tallest).sort((a, b) => b.bottom - a.bottom)) {
    if (box.bottom > line + FADE && box.top < line + FADE) line = box.top - FADE
  }
  height.value = edge - line
}
/** Once more a frame later: the last step of a smooth scroll can come after its event. */
const moved = (): void => {
  measure()
  requestAnimationFrame(measure)
}
const showMore = (): void => {
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  scroller?.scrollBy({ top: scroller.clientHeight * .6, behavior: still ? 'auto' : 'smooth' })
}

onMounted(() => {
  scroller = root.value?.parentElement ?? null
  if (!scroller) return
  // What the keyboard goes to ends above it. Not in rem: larger text would
  // reserve half of a low screen, and what is scrolled to would not fit.
  scroller.style.scrollPaddingBottom = `${LEAST + 4}px`
  scroller.addEventListener('scroll', moved, { passive: true })
  const resized = new ResizeObserver(measure)
  // Two deep: a part that is as tall as the screen keeps its size when what is in it grows.
  const watchSizes = (): void => { for (const one of [scroller!, ...scroller!.querySelectorAll(':scope > *, :scope > * > *')]) if (!root.value?.contains(one)) resized.observe(one) }
  const changed = new MutationObserver(() => { watchSizes(); measure() })
  changed.observe(scroller, { childList: true, subtree: true, characterData: true })
  observers = [resized, changed]
  watchSizes()
  measure()
})
onBeforeUnmount(() => {
  scroller?.removeEventListener('scroll', moved)
  for (const one of observers) one.disconnect()
})
</script>

<template>
  <div ref="root" class="more" aria-hidden="true">
    <div v-if="height !== null" class="more__cover" :style="{ height: `${height}px` }" data-testid="scroll-more">
      <!-- Not a button to the keyboard or a screen reader, which go on to the next one by themselves. -->
      <div class="more__button" @click.stop="showMore">
        More
        <svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Takes no room of its own. */
.more { position: sticky; z-index: 5; flex: none; width: 100%; height: 0; }
.more__cover {
  @apply absolute inset-x-0 bottom-0 flex items-end justify-center;
  background: linear-gradient(to bottom, transparent, var(--more-over, #05070d) 4px);
}
.more__button { @apply flex cursor-pointer items-center gap-1 px-4 text-sm font-semibold text-white; min-height: 44px; }
</style>
