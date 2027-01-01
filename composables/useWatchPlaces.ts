import { inject, provide, ref, shallowReactive, type InjectionKey, type Ref } from 'vue'

// Two places of the watching page that any part of it can fill. Warnings of lost
// sound have a place of their own at the top, outside everything that scrolls or
// opens, so nothing can cover them or push them away.

/** A room's camera button. Where it doesn't fit beside the name it stands under ••• instead. */
export interface Snapshot { name: string; fits: boolean; fresh: boolean; save: () => void }

/** A room's picture, for a small window over other apps. */
export interface WindowPicture { name: string; ready: boolean; open: () => Promise<boolean> }

interface WatchPlaces {
  alerts: Ref<HTMLElement | null>
  /** Under the warnings; sheets cover the rest of the page. */
  sheets: Ref<HTMLElement | null>
  /** The sheet about lost sound, which ••• opens too. */
  lostSoundOpen: Ref<boolean>
  /** The last button used outside a sheet, so what opened one. Safari doesn't focus a button that is tapped. */
  opener: Ref<HTMLElement | null>
  /** The ••• button. */
  more: Ref<HTMLElement | null>
  /** Almost black for the night (DimScreen.vue). */
  dimmed: Ref<boolean>
  snapshots: Map<symbol, Snapshot>
  windows: Map<symbol, WindowPicture>
}
const KEY: InjectionKey<WatchPlaces> = Symbol('watch places')
const places = (): WatchPlaces => ({ alerts: ref(null), sheets: ref(null), lostSoundOpen: ref(false), opener: ref(null), more: ref(null), dimmed: ref(false), snapshots: shallowReactive(new Map()), windows: shallowReactive(new Map()) })

export const provideWatchPlaces = (): WatchPlaces => {
  const own = places()
  provide(KEY, own)
  return own
}
/** Without a page around it, a part keeps its words where it is. */
export const useWatchPlaces = (): WatchPlaces => inject(KEY, places, true)
