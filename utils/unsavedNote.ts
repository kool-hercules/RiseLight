// Changes dropped without the parent choosing to: Settings closed by itself, or
// the page was left. Remembered until the parent controls can say so.
const KEY = 'riselight-unsaved-note'

export const noteUnsaved = (): void => {
  try { localStorage.setItem(KEY, '1') } catch { /* Nothing to say it with. */ }
}

/** Whether there is something to say, once. */
export const takeUnsaved = (): boolean => {
  try {
    const noted = localStorage.getItem(KEY) !== null
    if (noted) localStorage.removeItem(KEY)
    return noted
  } catch {
    return false
  }
}
