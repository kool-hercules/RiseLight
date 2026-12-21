import { readonly, ref } from 'vue'
import { getBrowserStorage, LOCK_RESET_NOTICE_KEY } from '../utils/settings'

// A one-time note in the parent controls after an update turned a stored child
// lock off (see applyLockDefaultOnce). Shown until the parent acknowledges it.
export const useLockResetNotice = () => {
  const read = (): boolean => {
    try {
      return getBrowserStorage()?.getItem(LOCK_RESET_NOTICE_KEY) === '1'
    } catch {
      return false
    }
  }

  const show = ref(read())

  const dismiss = (): void => {
    show.value = false
    try {
      getBrowserStorage()?.removeItem(LOCK_RESET_NOTICE_KEY)
    } catch {
      // Blocked storage: it only stays hidden for this session.
    }
  }

  return { show: readonly(show), dismiss }
}
