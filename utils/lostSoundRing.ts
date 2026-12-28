import { getBrowserStorage, safeGetItem, safeSetItem } from './safeStorage'

// "Ring if the sound stays gone for 2 minutes", as this device remembers it.
// Off unless someone turned it on here.

export const LOST_SOUND_RING_KEY = 'riselight-lost-sound-ring-v1'
/** This device was told that a lost sound no longer rings by itself, or never knew it otherwise. */
export const RING_NEWS_KEY = 'riselight-lost-sound-ring-news-v1'

/** 'none': nothing stored. Null: storage gave no answer, which says nothing about the choice. */
export const readRingChoice = (): 'on' | 'off' | 'none' | null => {
  const storage = getBrowserStorage()
  if (!storage) return null
  try {
    const stored = storage.getItem(LOST_SOUND_RING_KEY)
    return stored === 'on' || stored === 'off' ? stored : 'none'
  } catch {
    return null
  }
}

/** False when it couldn't be stored. */
export const storeRingChoice = (on: boolean): boolean => safeSetItem(getBrowserStorage(), LOST_SOUND_RING_KEY, on ? 'on' : 'off')

export const wasToldRingNews = (): boolean => safeGetItem(getBrowserStorage(), RING_NEWS_KEY) !== null
export const noteRingNewsTold = (): void => { safeSetItem(getBrowserStorage(), RING_NEWS_KEY, 'told') }
