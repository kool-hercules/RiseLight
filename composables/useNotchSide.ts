import { onBeforeUnmount, onMounted, readonly, ref } from 'vue'

export type NotchSide = 'left' | 'right' | null

/**
 * An iPhone on its side reports the notch's margin on both sides, also inside a
 * browser whose own bar already covers one of them. Which side it is really on
 * follows from the way the phone is turned.
 */
export const notchSide = (orientation: unknown): NotchSide => orientation === 90 ? 'left' : orientation === -90 || orientation === 270 ? 'right' : null

export const useNotchSide = () => {
  const side = ref<NotchSide>(null)
  const look = (): void => { side.value = notchSide(window.orientation) }
  onMounted(() => {
    look()
    window.addEventListener('orientationchange', look)
    window.addEventListener('resize', look)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('orientationchange', look)
    window.removeEventListener('resize', look)
  })
  return readonly(side)
}
