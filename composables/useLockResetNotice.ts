import { readonly, ref } from 'vue'
import { LOCK_RESET_NOTICE_KEY } from '../utils/settings'
import { getBrowserStorage, safeGetItem, safeRemoveItem } from '../utils/safeStorage'

// A one-time note in the parent controls after an update turned a stored child
// lock off (see applyLockDefaultOnce). Shown until the parent acknowledges it.
export const useLockResetNotice = () => {
  const show = ref(false)
  const lookAgain = (): void => { show.value = safeGetItem(getBrowserStorage(), LOCK_RESET_NOTICE_KEY) === '1' }
  lookAgain()

  const dismiss = (): void => {
    show.value = false
    // Blocked storage: it only stays hidden for this session.
    safeRemoveItem(getBrowserStorage(), LOCK_RESET_NOTICE_KEY)
  }

  return { show: readonly(show), dismiss, lookAgain }
}
