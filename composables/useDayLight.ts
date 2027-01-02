import { computed, ref, watch, type Ref } from 'vue'

// The light outside its plan, and only ever by somebody's tap on "Turn on":
// where nobody can tell whether this is a nursery, a dark screen stays dark but
// says how to light it. Nothing of it is stored, so a reload is dark again.
export const useDayLight = (options: {
  /** Nothing else decides about the light now. */
  dark: Readonly<Ref<boolean>>
  /** A nursery with a phone follows its plan and nothing else. */
  nursery: Readonly<Ref<boolean>>
}) => {
  const on = ref(false)
  const shining = computed(() => on.value && options.dark.value && !options.nursery.value)
  // The plan has lit it, a parent chose something else, or it is a nursery after all.
  watch([options.dark, options.nursery], ([dark, nursery]) => { if (!dark || nursery) on.value = false }, { flush: 'sync' })
  return {
    shining,
    turnOn: (): void => { on.value = true },
    turnOff: (): void => { on.value = false }
  }
}
