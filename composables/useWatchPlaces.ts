import { inject, provide, ref, type InjectionKey, type Ref } from 'vue'

// Two places of the watching page that any part of it can fill. Warnings of lost
// sound have a place of their own at the top, outside everything that scrolls or
// opens, so nothing can cover them or push them away.

interface WatchPlaces {
  alerts: Ref<HTMLElement | null>
  /** Under the warnings; sheets cover the rest of the page. */
  sheets: Ref<HTMLElement | null>
  /** The sheet about lost sound, which ••• opens too. */
  lostSoundOpen: Ref<boolean>
}
const KEY: InjectionKey<WatchPlaces> = Symbol('watch places')
const places = (): WatchPlaces => ({ alerts: ref(null), sheets: ref(null), lostSoundOpen: ref(false) })

export const provideWatchPlaces = (): WatchPlaces => {
  const own = places()
  provide(KEY, own)
  return own
}
/** Without a page around it, a part keeps its words where it is. */
export const useWatchPlaces = (): WatchPlaces => inject(KEY, places, true)
