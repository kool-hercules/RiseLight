<script setup lang="ts">
import { computed, ref } from 'vue'
import type { DeviceCredential } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { MonitorApiError, undoConnection } from '../../utils/monitorApi'
import { nextConnection, noteSeen } from '../../utils/newConnections'
import { PROVIDER_LABEL } from '../../utils/signIn'

// Said to a person, and to who manages them, whenever an account was connected:
// it can link phones without asking anybody.
const props = defineProps<{ credential: Readonly<DeviceCredential> }>()
const nurseries = useNurseries()
const answered = ref(0)
const busy = ref(false)
/** One line until it is tapped: it must not push the room off a sideways phone. */
const open = ref(false)
const error = ref<string | null>(null)
const notice = computed(() => {
  void answered.value
  return nextConnection(nurseries.list.value?.newConnections)
})
const short = computed(() => notice.value
  ? `${PROVIDER_LABEL[notice.value.provider]} was connected to ${notice.value.you ? 'you' : notice.value.memberName}`
  : '')
const text = computed(() => {
  if (!notice.value) return ''
  const { provider, memberName, you, here, at } = notice.value
  const when = new Date(at).toLocaleString(undefined, { weekday: 'long', hour: 'numeric', minute: '2-digit' })
  return `${provider === 'apple' ? 'An' : 'A'} ${PROVIDER_LABEL[provider]} account was connected to ${you ? 'you' : memberName}${here ? ' on this phone' : ''} (${when}). It can link more phones.`
})
const fine = (): void => {
  if (notice.value) noteSeen(notice.value.id)
  error.value = null
  open.value = false
  answered.value++
}
const undo = async (): Promise<void> => {
  const connection = notice.value
  if (!connection || busy.value) return
  busy.value = true
  error.value = null
  try {
    await undoConnection(connection.id, props.credential as DeviceCredential)
    fine()
  } catch (cause) {
    // Somebody else was faster.
    if (cause instanceof MonitorApiError && cause.reason === 'not_connected') fine()
    else error.value = 'Couldn’t undo that. Check your connection and try again.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="notice" class="new-connection" role="group" aria-label="An account was connected" data-testid="new-connection">
    <button v-if="!open" class="new-connection__line" aria-expanded="false" @click="open = true"><span>{{ short }}</span> <span aria-hidden="true">›</span></button>
    <template v-else>
      <p class="pt-2">{{ text }}</p>
      <div class="flex gap-2">
        <button :disabled="busy" @click="fine">{{ notice.you ? 'That was me' : 'That’s fine' }}</button>
        <button class="new-connection__undo" :disabled="busy" @click="undo">{{ busy ? 'Undoing…' : 'Undo it' }}</button>
      </div>
      <p v-if="error" class="pb-2 text-red-300" role="alert">{{ error }}</p>
    </template>
  </div>
</template>

<style scoped>
.new-connection { @apply mx-2 shrink-0 rounded-xl bg-white/10 px-3 text-sm text-white; overflow-wrap: anywhere; }
.new-connection button { @apply flex-1 font-medium text-blue-300 disabled:opacity-60; min-height: 44px; }
.new-connection .new-connection__line { @apply flex w-full items-center justify-between gap-2 text-left text-white; }
.new-connection .new-connection__undo { @apply text-red-300; }
</style>
