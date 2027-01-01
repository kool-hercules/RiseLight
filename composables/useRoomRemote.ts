import { computed, onBeforeUnmount, watch } from 'vue'
import type { useMonitorViewer } from './useMonitorViewer'
import { useNurseries } from './useNurseries'
import { createRoomRemote } from '../utils/roomControl/phone'

const LOOK_MS = 1_000

/** Changing a room from the phone that watches it. Asks nothing where our server doesn't offer it. */
export const useRoomRemote = (viewer: ReturnType<typeof useMonitorViewer>) => {
  const nurseries = useNurseries()
  const remote = createRoomRemote({ say: viewer.tellRoom })
  viewer.listenToRoom(remote.heard, remote.moved)
  const offered = computed(() => nurseries.list.value?.canControl === true)
  // First, so that nothing of the room before is shown or changed.
  watch(viewer.nurseryId, remote.forget, { flush: 'sync' })
  watch([offered, viewer.state], ([may, state]) => remote.use(may, state === 'connected'), { immediate: true, flush: 'sync' })
  const timer = setInterval(remote.look, LOOK_MS)
  onBeforeUnmount(() => {
    clearInterval(timer)
    viewer.listenToRoom(() => undefined)
  })
  return remote
}
