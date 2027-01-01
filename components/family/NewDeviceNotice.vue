<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DeviceCredential } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { ROLE_LABEL } from '../../utils/inviteChoices'
import { noteAddition, removeNursery, revokeFamilyDevice } from '../../utils/monitorApi'
import { heardAdditions, nextAddition, nextConnection, noteSeen } from '../../utils/newConnections'
import { PROVIDER_LABEL } from '../../utils/signIn'

// Said to the owner and every admin when a phone or nursery device joined,
// until each has answered. One at a time, and after NewConnectionNotice.
const props = defineProps<{ credential: Readonly<DeviceCredential> }>()
const nurseries = useNurseries()
const answered = ref(0)
const busy = ref(false)
/** Which one was tapped: one line until then. */
const open = ref<number | null>(null)
const error = ref<string | null>(null)
watch(() => nurseries.list.value, list => { if (list) heardAdditions(list.newAdditions ?? []) }, { immediate: true })

const notice = computed(() => {
  void answered.value
  const list = nurseries.list.value
  return nextConnection(list?.newConnections) ? null : nextAddition(list?.newAdditions)
})
const isRoom = computed(() => notice.value?.kind === 'nursery_added' || notice.value?.kind === 'nursery_replaced')
const provider = computed(() => notice.value?.provider ? PROVIDER_LABEL[notice.value.provider] : 'an account')
const title = computed(() => {
  if (!notice.value) return ''
  const { kind, name, person } = notice.value
  if (kind === 'account_connected') return `${provider.value} was connected to ${person ?? 'the owner'}`
  if (kind === 'nursery_replaced') return `“${name ?? 'A room'}” has another iPad`
  if (kind === 'entries_merged') return `“${name ?? 'A phone'}” is now ${person ? `${person}’s` : 'another person’s'} phone`
  return kind === 'nursery_added' ? `“${name ?? 'A room'}” was added` : `“${name ?? 'A phone'}” was linked`
})
const text = computed(() => {
  if (!notice.value) return ''
  const { kind, name, person, role, at, by, here, gone } = notice.value
  const when = new Date(at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  const where = here ? ' It was let in on this phone.' : by ? ` It was let in on “${by}”.` : ''
  const now = gone ? ' It is no longer linked.' : ''
  const whose = person && person !== name ? `${person}’s` : 'a'
  switch (kind) {
    case 'account_connected': return `${notice.value.provider === 'apple' ? 'An' : 'A'} ${provider.value} account was connected to ${person ? `${person}, the owner` : 'the owner'} (${when}). It can link more phones. If ${person ?? 'the owner'} doesn’t know about this, they can undo it on their own phone.`
    case 'nursery_added': return `A nursery iPad for “${name}” joined your family (${when}).${where}${now}`
    case 'nursery_replaced': return `Another iPad took the place of the one in “${name}” (${when}).${where}${now}`
    case 'device_signed_in': return `“${name}” was linked as ${whose} phone by signing in with ${provider.value} (${when}).${now}`
    case 'entries_merged': return `“${name}” ${notice.value.was ? `was ${notice.value.was}’s phone and ` : ''}became ${whose} phone${role ? ` (${ROLE_LABEL[role].toLowerCase()})` : ''} by signing in with ${provider.value} (${when}). It can do what ${person ?? 'that person'} can.${now}`
    default: return `“${name}” was linked as ${whose} phone${role ? ` (${ROLE_LABEL[role].toLowerCase()})` : ''} (${when}).${where}${now}`
  }
})
const advice = computed(() => {
  if (!notice.value || notice.value.gone || notice.value.remove || notice.value.kind === 'account_connected') return ''
  return isRoom.value
    ? `If you don’t know this iPad, put your own back: on that one, tap Set up baby monitor, then here •••, Scan an iPad’s code, and choose “${notice.value.name}”.`
    : 'This phone can’t remove it. If you don’t know it, ask the owner to remove it before anybody changes phones or iPads. The nursery iPad can remove it too.'
})

/** Whoever changes devices first would leave the one they don't know as the oldest. */
const first = computed(() => notice.value?.remove && !isRoom.value
  ? 'Don’t know it? Remove it before you change phones or iPads, on a phone you’ve had longer or on the nursery iPad.' : '')

const disconnects = computed(() => {
  const target = notice.value?.remove
  return target && 'disconnects' in target && target.disconnects
    ? `“Remove it” also disconnects ${notice.value?.person ? `${notice.value.person}’s` : 'their'} ${PROVIDER_LABEL[target.disconnects]} account.` : ''
})

const answer = (id: number): void => {
  noteSeen(id)
  // For their other devices. If it fails, they are told there too, as before.
  noteAddition(id, props.credential as DeviceCredential).catch(() => undefined)
  error.value = null
  open.value = null
  answered.value++
}
const remove = async (): Promise<void> => {
  const { id, remove: target } = notice.value ?? {}
  if (!id || !target || busy.value) return
  busy.value = true
  error.value = null
  try {
    const credential = props.credential as DeviceCredential
    await ('phone' in target ? revokeFamilyDevice(target.phone, credential) : removeNursery(target.nursery, credential))
    answer(id)
    await nurseries.refreshNow(credential).catch(() => undefined)
  } catch (cause) {
    error.value = cause instanceof Error && cause.message ? cause.message : 'Couldn’t remove it. Check your connection and try again.'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="notice" class="new-device" role="group" aria-label="New in your family" data-testid="new-device">
    <button v-if="open !== notice.id" class="new-device__line" aria-expanded="false" @click="open = notice.id; error = null"><span>{{ title }}</span> <span aria-hidden="true">›</span></button>
    <template v-else>
      <p class="pt-2">{{ text }}</p>
      <p v-if="first" class="mt-2">{{ first }}</p>
      <p v-if="disconnects" class="mt-2">{{ disconnects }}</p>
      <p v-if="advice" class="mt-2">{{ advice }}</p>
      <div class="flex gap-2">
        <button :disabled="busy" @click="answer(notice.id)">{{ notice.gone || notice.kind === 'account_connected' ? 'OK' : 'I know it' }}</button>
        <button v-if="notice.remove" class="new-device__remove" :disabled="busy" @click="remove">{{ busy ? 'One moment…' : isRoom ? 'Remove this room' : 'Remove it' }}</button>
      </div>
      <p v-if="error" class="pb-2 text-red-300" role="alert">{{ error }}</p>
    </template>
  </div>
</template>

<style scoped>
.new-device { @apply mx-2 shrink-0 rounded-xl bg-white/10 px-3 text-sm text-white; overflow-wrap: anywhere; }
.new-device button { @apply flex-1 font-medium text-blue-300 disabled:opacity-60; min-height: 44px; }
.new-device .new-device__line { @apply flex w-full items-center justify-between gap-2 text-left text-white; }
.new-device .new-device__remove { @apply text-red-300; }
</style>
