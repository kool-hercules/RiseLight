import { safeGetItem, safeRemoveItem, safeSetItem, type StorageLike } from './safeStorage'

export const ONBOARDING_STORAGE_KEY = 'riselight-onboarded'

// A tiny boolean flag: has the user seen the first-run intro? Kept separate
// from settings so clearing/exporting settings never disturbs it, and behind a
// StorageLike so it can be exercised without a real browser.
export const readOnboardingComplete = (storage: StorageLike | null): boolean =>
  safeGetItem(storage, ONBOARDING_STORAGE_KEY) === '1'

export const writeOnboardingComplete = (storage: StorageLike | null, complete: boolean): boolean =>
  complete
    ? safeSetItem(storage, ONBOARDING_STORAGE_KEY, '1')
    : safeRemoveItem(storage, ONBOARDING_STORAGE_KEY)
