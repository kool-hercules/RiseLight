import { computed, reactive, shallowRef, watchEffect, type ShallowRef } from 'vue'

// While someone types the code a person reads out to them, the lists around
// that card stay as they are: the family reloads every few seconds, and a card
// that moved could put another person's button under the approver's finger.

const typing = reactive(new Set<string>())
const errors = reactive(new Map<string, string>())
const held = computed(() => typing.size > 0)

export const useCodeEntry = () => ({
  hold: (requestId: string): void => { typing.add(requestId) },
  /** Done with this request: lists may catch up. */
  release: (requestId: string): void => {
    typing.delete(requestId)
    errors.delete(requestId)
  },
  errorOf: (requestId: string): string | null => errors.get(requestId) ?? null,
  fail: (requestId: string, message: string): void => { errors.set(requestId, message) },
  clearError: (requestId: string): void => { errors.delete(requestId) }
})

/** `source`, except that it doesn't change while a code is being typed. `sync` catches up at once, after the user's own change. */
export const useSteady = <T>(source: () => T): { shown: Readonly<ShallowRef<T>>; sync: () => void } => {
  const shown = shallowRef(source()) as ShallowRef<T>
  const sync = (): void => { shown.value = source() }
  watchEffect(() => { if (!held.value) sync() })
  return { shown, sync }
}
