<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ConnectionChange, DeviceCredential, LetIn, LetInNursery } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { confirmConnection, MonitorApiError, undoConnection } from '../../utils/monitorApi'
import { nextConnection, noteConnectionSeen } from '../../utils/newConnections'
import { PROVIDER_LABEL } from '../../utils/signIn'

// Said to a person, and to who manages them, when an account was connected: it
// can link phones without asking anybody. It stays while someone it let in
// still has access, also if they disconnected the account meanwhile, and while
// a nursery device or somebody's role is left of it.
const props = defineProps<{ credential: Readonly<DeviceCredential> }>()
const nurseries = useNurseries()
const answered = ref(0)
const busy = ref(false)
/** One line until it is tapped: it must not push the room off a sideways phone. */
const open = ref(false)
const error = ref<string | null>(null)
/** Undone here, until the list says so itself. */
const undone = ref<number | null>(null)
/** Said after undoing, until it is tapped away. */
const after = ref<{ noOwner: boolean; changes: readonly ConnectionChange[]; relink: string[] } | null>(null)
/** Nursery devices to remove too. Only what somebody ticked: it may be the family's own iPad. */
const chosen = ref<string[]>([])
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
    connected ? 'It can link more phones.' : anybody.value ? 'It is disconnected now, but whoever came in with it still has access.' : 'It is disconnected now, but this is left of it:'}`
})
const anybody = computed(() => !!notice.value?.letIn.length)
const leaving = computed(() => notice.value?.letIn.filter(({ removable }) => removable) ?? [])
const staying = computed(() => notice.value?.letIn.filter(({ removable }) => !removable) ?? [])
const removable = computed(() => notice.value?.nurseries.filter(nursery => nursery.removable) ?? [])
const fixed = computed(() => notice.value?.nurseries.filter(nursery => !nursery.removable) ?? [])
const chosenHere = computed(() => removable.value.map(({ id }) => id).filter(id => chosen.value.includes(id)))
const canUndo = computed(() => !!notice.value && (notice.value.connected || leaving.value.length > 0 || chosenHere.value.length > 0))
const nurseryText = ({ name, added }: LetInNursery): string => added ? `Remove “${name}”` : `Unlink the device that is in “${name}” now (the room stays)`
const replaced = computed(() => notice.value?.nurseries.filter(({ added }) => !added) ?? [])
/** Said by itself while the device that took the place is still there. */
const otherChanges = (changes: readonly ConnectionChange[], devices: readonly LetInNursery[]): ConnectionChange[] =>
  changes.filter(({ kind, name }) => kind !== 'nursery_replaced' || !devices.some(device => !device.added && device.name === name))
const changes = computed(() => notice.value ? otherChanges(notice.value.changes, notice.value.nurseries) : [])
const ROLE = { owner: 'the owner', admin: 'an admin', caregiver: 'a caregiver', sitter: 'a babysitter' }
const changeText = ({ kind, name, to }: ConnectionChange): string => {
  const what = name ?? 'someone'
  switch (kind) {
    case 'member_removed': return `Removed ${what} from the family`
    case 'device_revoked': return `Removed the device “${what}”`
    case 'account_disconnected': return `Disconnected ${what}’s account`
    case 'nursery_removed': return `Removed the room “${what}”`
    case 'nursery_replaced': return `Unlinked the iPad in “${what}”`
    case 'nursery_renamed': return `Renamed “${what}” to “${to}”`
    case 'invite_cancelled': return `Cancelled an invitation${name ? ` for ${name}` : ''}`
    case 'join_rejected': return `Turned down “${what}”`
  }
}
const named = ({ name, devices }: LetIn): string => `${name} (${devices.join(', ')})`

/** What it names must be how things are now, not a minute ago. */
const look = (): Promise<boolean> => nurseries.refreshNow(props.credential as DeviceCredential).then(() => true, () => false)
const show = async (): Promise<void> => {
  open.value = true
  after.value = null
  chosen.value = []
  busy.value = true
  await look()
  busy.value = false
}
const fine = (): void => {
  if (notice.value) {
    noteConnectionSeen(notice.value.id, nurseries.list.value?.newAdditions)
    // For their other devices. If it fails, they are told there too, as before.
    confirmConnection(notice.value.id, props.credential as DeviceCredential).catch(() => undefined)
  }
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
    const { stillLinked, nurseries: devices, roles, noOwner } = await undoConnection(connection.id, chosenHere.value, props.credential as DeviceCredential)
    const lost = otherChanges(connection.changes, devices)
    after.value = {
      noOwner,
      changes: lost.filter(({ kind }) => kind !== 'nursery_replaced'),
      relink: lost.flatMap(({ kind, name }) => kind === 'nursery_replaced' && name ? [name] : [])
    }
    chosen.value = []
    // Not noted as seen: if anybody it let in is back, it is said again.
    if (!stillLinked.length && !devices.length && !roles.length) {
      undone.value = connection.id
      open.value = false
    }
    await look()
  } catch (cause) {
    if (cause instanceof MonitorApiError && cause.reason === 'too_new') {
      error.value = cause.message
      return
    }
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
  <div v-if="notice || after" class="new-connection" role="group" aria-label="An account was connected" data-testid="new-connection">
    <div v-if="after" class="py-2" role="status" data-testid="undo-done">
      <p>{{ notice && open ? 'Undone, except for what is listed below.' : 'Undone.' }} Check the list of phones too: •••, <b>People and invitations</b>.</p>
      <p v-if="after.noOwner" class="mt-2 text-red-300">Your family has no owner now. The next phone approved on the nursery device becomes the owner, so link your own there first.</p>
      <p v-for="room in after.relink" :key="room" class="mt-2 font-medium" data-testid="undo-relink">“{{ room }}” has no iPad now. Link it again: on the iPad, tap <b>Set up baby monitor</b>, then here •••, <b>Scan an iPad’s code</b>, and choose “{{ room }}”.</p>
      <template v-if="after.changes.length">
        <p class="mt-2">Done that way, and not brought back:</p>
        <ul><li v-for="(change, at) in after.changes" :key="at">{{ changeText(change) }}</li></ul>
      </template>
      <button v-if="!notice || !open" class="w-full" @click="after = null">OK</button>
    </div>
    <button v-if="notice && !open" class="new-connection__line" aria-expanded="false" @click="show"><span>{{ provider }} was connected to {{ whom }}</span> <span aria-hidden="true">›</span></button>
    <template v-else-if="notice">
      <p class="pt-2">{{ text }}</p>
      <template v-if="leaving.length">
        <p class="mt-2 font-medium">“Undo it” removes:</p>
        <ul data-testid="undo-removes">
          <li v-for="(person, at) in leaving" :key="at">{{ person.wholly ? named(person) : `${person.devices.join(', ')} (${person.name} stays)` }}</li>
        </ul>
      </template>
      <p v-if="staying.length" class="mt-2" data-testid="undo-leaves">This phone can’t remove {{ staying.map(named).join(', ') }}. Do that on the nursery device, in its Settings.</p>
      <div v-if="notice.nurseries.length" class="mt-2" data-testid="undo-nurseries">
        <p v-if="replaced.length < notice.nurseries.length">A nursery device was added that way.</p>
        <p v-for="nursery in replaced" :key="nursery.id">Another device took the place of the iPad in “{{ nursery.name }}”. That iPad is no longer linked.</p>
        <p>A device added that way can let phones in and remove yours.<template v-if="removable.length"> Tick what you didn’t set up yourself:</template></p>
        <label v-for="nursery in removable" :key="nursery.id" class="new-connection__choice">
          <input v-model="chosen" type="checkbox" :value="nursery.id" :disabled="busy"> <span>{{ nurseryText(nursery) }}</span>
        </label>
        <p v-if="fixed.length">Only the owner or an admin can remove {{ fixed.map(({ name }) => `“${name}”`).join(', ') }}.</p>
      </div>
      <div v-if="notice.roles.length" class="mt-2" data-testid="undo-roles">
        <p v-for="(person, at) in notice.roles" :key="at">{{ person.name }} was made {{ ROLE[person.role] }} that way, and stays that. If it’s wrong, remove {{ person.name }} {{ person.role === 'owner' ? 'on the nursery device, in its Settings' : 'in •••, People and invitations' }}, and invite them again.</p>
      </div>
      <template v-if="changes.length && !after">
        <p class="mt-2">Also done that way, and undoing doesn’t bring it back:</p>
        <ul data-testid="undo-changes"><li v-for="(change, at) in changes" :key="at">{{ changeText(change) }}</li></ul>
      </template>
      <div class="flex gap-2">
        <button :disabled="busy" @click="fine">{{ notice.you && !after ? 'That was me' : 'That’s fine' }}</button>
        <button v-if="canUndo" class="new-connection__undo" :disabled="busy" @click="undo">{{ busy ? 'One moment…' : 'Undo it' }}</button>
      </div>
      <p v-if="error" class="pb-2 text-red-300" role="alert">{{ error }}</p>
    </template>
  </div>
</template>

<style scoped>
.new-connection { @apply mx-2 shrink-0 rounded-xl bg-white/10 px-3 text-sm text-white; overflow-wrap: anywhere; }
.new-connection button { @apply flex-1 font-medium text-blue-300 disabled:opacity-60; min-height: 44px; }
.new-connection .new-connection__line { @apply flex w-full items-center justify-between gap-2 text-left text-white; }
.new-connection__choice { @apply flex items-center gap-3; min-height: 44px; }
.new-connection__choice input { @apply h-5 w-5 shrink-0; }
.new-connection .new-connection__undo { @apply text-red-300; }
</style>
