// One place for "storage may be missing, blocked or full". Private browsing,
// a full quota, or a sandboxed iframe can make every Storage call throw; a
// bedside app must degrade to "nothing stored" instead of breaking.

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export const getBrowserStorage = (): StorageLike | null => {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    return window.localStorage
  } catch {
    return null
  }
}

/** Whether it answers at all. A failed read is no answer, unlike a key with nothing stored. */
export const canRead = (storage: StorageLike | null, key: string): storage is StorageLike => {
  try {
    storage?.getItem(key)
    return storage !== null
  } catch {
    return false
  }
}

// Null when there is no storage, nothing stored, or the read throws.
export const safeGetItem = (storage: StorageLike | null, key: string): string | null => {
  if (!storage) {
    return null
  }
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

// True only when the write actually landed.
export const safeSetItem = (storage: StorageLike | null, key: string, value: string): boolean => {
  if (!storage) {
    return false
  }
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export const safeRemoveItem = (storage: StorageLike | null, key: string): boolean => {
  if (!storage) {
    return false
  }
  try {
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}
