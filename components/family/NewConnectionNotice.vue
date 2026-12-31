<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DeviceCredential, LetIn } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { undoConnection } from '../../utils/monitorApi'
import { nextConnection, noteSeen } from '../../utils/newConnections'
import { PROVIDER_LABEL } from '../../utils/signIn'

// Said to a person, and to who manages them, when an account was connected: it
// can link phones without asking anybody. It stays while someone it let in
// still has access, also if they disconnected the account meanwhile.
const props = defineProps<{ credential: Readonly<DeviceCredential> }>()
const nurseries = useNurseries()
const answered = ref(0)
const busy = ref(false)
/** One line until it is tapped: it must not push the room off a sideways phone. */
const open = ref(false)
const error = ref<string | null>(null)
/** Undone here, until the list says so itself. */
const undone = ref<number | null>(null)
watch(() => nurseries.list.value, () => { undone.value = null })

const notice = computed(() => {
  void answered.value
  const next = nextConnection(nurseries.list.value?.newConnections)
  return next?.id === undone.value ? null : next
})
const provider = computed(() => notice.value ? PROVIDER_LABEL[notice.value.provider] : '')
const whom = computed(() => notice.value?.you ? 'you' : notice.value?.memberName)
const text = computed(() => {
  if (!notice.value) return ''
  const { here, at, connected } = notice.value
  const when = new Date(at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  return `${notice.value.provider === 'apple' ? 'An' : 'A'} ${provider.value} account was connected to ${whom.value}${here ? ' on this phone' : ''} (${when}). ${
    connected ? 'It can link more phones.' : 'It is disconnected now, but whoever came in with it still has access.'}`
})
const leaving = computed(() => notice.value?.letIn.filter(({ removable }) => removable) ?? [])
const staying = computed(() => notice.value?.letIn.filter(({ removable }) => !removable) ?? [])
const named = ({ name, devices }: LetIn): string => `${name} (${devices.join(', ')})`

/** What it names must be how things are now, not a minute ago. */
const look = (): Promise<boolean> => nurseries.refresh(props.credential as DeviceCredential).then(() => true, () => false)
const show = async (): Promise<void> => {
  open.value = true
  busy.value = true
  await look()
  busy.value = false
}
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
    const { stillLinked } = await undoConnection(connection.id, props.credential as DeviceCredential)
    // Not noted as seen: if anybody it let in is back, it is said again.
    if (!stillLinked.length) {
      undone.value = connection.id
      open.value = false
    }
    await look()
  } catch {
    // Whatever went wrong, only the list knows who still has access.
    error.value = await look()
      ? 'That didn’t work. This is who still has access. Try again.'
      : 'Couldn’t undo that. Check your connection and try again.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="notice" class="new-connection" role="group" aria-label="An account was connected" data-testid="new-connection">
    <button v-if="!open" class="new-connection__line" aria-expanded="false" @click="show"><span>{{ provider }} was connected to {{ whom }}</span> <span aria-hidden="true">›</span></button>
    <template v-else>
      <p class="pt-2">{{ text }}</p>
      <template v-if="leaving.length">
        <p class="mt-2 font-medium">“Undo it” removes:</p>
        <ul data-testid="undo-removes">
          <li v-for="(person, at) in leaving" :key="at">{{ person.wholly ? named(person) : `${person.devices.join(', ')} (${person.name} stays)` }}</li>
        </ul>
      </template>
      <p v-if="staying.length" class="mt-2" data-testid="undo-leaves">This phone can’t remove {{ staying.map(named).join(', ') }}. Do that on the nursery device, in its Settings.</p>
      <p v-if="notice.rooms.length" class="mt-2">Added that way too, and stays: {{ notice.rooms.join(', ') }}. If you don’t know it, remove it under •••, Rooms.</p>
      <div class="flex gap-2">
        <button :disabled="busy" @click="fine">{{ notice.you ? 'That was me' : 'That’s fine' }}</button>
        <button v-if="notice.connected || leaving.length" class="new-connection__undo" :disabled="busy" @click="undo">{{ busy ? 'One moment…' : 'Undo it' }}</button>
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
