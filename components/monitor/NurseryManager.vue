<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { LAST_NURSERY, NURSERY_NOT_FOUND, type DeviceCredential, type Nursery } from '../../types/monitor'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { useNurseries, useNurseriesRefresh, type NurseryChoice } from '../../composables/useNurseries'
import { groupByPerson } from '../../utils/familyPeople'
import { identifyNursery, MonitorApiError } from '../../utils/monitorApi'
import { stillWaits, waitText } from '../../utils/newDevice'
import { isReady, isUnsure, presenceLabel } from '../../utils/nurseryStatus'
import { pollDelay } from '../../utils/pollPace'
import NurseryAdd from './NurseryAdd.vue'

// The owner's and admins' list of nurseries, in the family sheet and in settings.

const props = defineProps<{ credential: DeviceCredential | null }>()

/** To look at a room that has just got its iPad. */
const emit = defineEmits<{ see: [room: NurseryChoice]; leave: [next: string]; allowed: [] }>()

const nurseries = useNurseries()
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
const editing = ref<string | null>(null)
const name = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const input = ref<HTMLInputElement[]>([])

const edit = async (id: string, current: string): Promise<void> => {
  clearRemoval()
  editing.value = id
  name.value = current
  error.value = null
  await nextTick()
  input.value[0]?.select()
}

const save = async (): Promise<void> => {
  if (!props.credential || !editing.value || saving.value) return
  saving.value = true
  error.value = null
  try {
    await nurseries.rename(editing.value, name.value, props.credential as DeviceCredential)
    editing.value = null
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Could not rename this nursery'
  } finally {
    saving.value = false
  }
}

// "Which iPad is this?": that device shows its name large for a moment.
const shown = ref<{ id: string; text: string } | null>(null)
const identify = async (room: Pick<Nursery, 'id' | 'displayName'>): Promise<void> => {
  if (!props.credential) return
  shown.value = { id: room.id, text: 'Asking…' }
  const answer = await identifyNursery(room.id, props.credential as DeviceCredential).catch(() => null)
  shown.value = {
    id: room.id,
    text: answer?.shown ? `Look for the screen that says “${room.displayName}”.`
      : answer?.reason === 'off' ? `${room.displayName} is off, so it can't show its name.`
        : answer?.reason === 'old' ? `${room.displayName} has an older version of RiseLight open. Reload it there, then try again.`
          : 'Could not ask it. Check the connection and try again.'
  }
}

const family = useMonitorFamily()
const adding = ref<InstanceType<typeof NurseryAdd> | null>(null)
/** The room Remove was tapped on. Shown from here, so it can't change under the question. */
const confirming = ref<Pick<Nursery, 'id' | 'displayName'> | null>(null)
const isLast = ref(false)
const removing = ref(false)
const removed = ref<{ name: string; stillOpen: boolean } | null>(null)
/** When this phone may, if it still has to wait. */
const waitsUntil = computed(() => {
  const until = rooms.value.find(({ id }) => id === confirming.value?.id)?.removableFrom
  return stillWaits(until) ? until : undefined
})
/** People who can watch this room and no other. */
const leftWithout = computed(() => groupByPerson(family.devices.value.filter(device => !device.revokedAt))
  .filter(({ devices: [{ nurseryNames }] }) => nurseryNames?.length === 1 && nurseryNames[0] === confirming.value?.displayName)
  .map(person => person.name))

const clearRemoval = (): void => {
  confirming.value = null
  removed.value = null
}
const askToRemove = (room: Pick<Nursery, 'id' | 'displayName'>): void => {
  editing.value = null
  error.value = null
  removed.value = null
  isLast.value = rooms.value.length === 1
  confirming.value = { id: room.id, displayName: room.displayName }
}

const remove = async (): Promise<void> => {
  const credential = props.credential as DeviceCredential | null
  const room = confirming.value
  if (!credential || !room || removing.value) return
  removing.value = true
  error.value = null
  const done = (stillOpen: boolean): void => {
    confirming.value = null
    removed.value = { name: room.displayName, stillOpen }
    void family.refresh()
  }
  try {
    done((await nurseries.remove(room.id, credential)).disconnected === false)
  } catch (cause) {
    // Somebody else removed the other one a moment ago.
    if (cause instanceof MonitorApiError && cause.message === LAST_NURSERY) {
      isLast.value = true
      await nurseries.refreshNow(credential).catch(() => undefined)
      return
    }
    // Already removed, or it was and the answer got lost: the list knows.
    const known = await nurseries.refreshNow(credential).then(() => true, () => false)
    if (known && !rooms.value.some(({ id }) => id === room.id)) return done(false)
    error.value = cause instanceof MonitorApiError && cause.status > 0 && cause.status < 500 && cause.message !== NURSERY_NOT_FOUND
      ? cause.message
      : `Could not remove ${room.displayName}. Check the connection and try again.`
  } finally {
    removing.value = false
  }
}
const replaceInstead = (): void => {
  const room = confirming.value
  confirming.value = null
  if (room) adding.value?.open(room.id)
}

// On or off has to be true while somebody is looking at it.
const QUICK_REFRESH_MS = 20_000
const openedAt = Date.now()
useNurseriesRefresh(() => props.credential as DeviceCredential | null, () => pollDelay(openedAt, QUICK_REFRESH_MS))
</script>

<template>
  <section class="mt-6" aria-labelledby="nurseries-heading">
    <h3 id="nurseries-heading" class="text-sm font-semibold text-white/70">Nurseries</h3>
    <ul>
      <li v-for="room in rooms" :key="room.id" class="border-b border-white/10 py-2">
        <form v-if="editing === room.id" class="flex items-center gap-2" @submit.prevent="save">
          <input ref="input" v-model="name" class="nursery-input" maxlength="40" required aria-label="Nursery name" autocomplete="off">
          <button type="submit" class="nursery-action text-blue-300" :disabled="saving">Save</button>
          <button type="button" class="nursery-action" :disabled="saving" @click="editing = null; error = null">Cancel</button>
        </form>
        <div v-else>
          <p class="font-medium break-words">{{ room.displayName }}</p>
          <p class="text-xs" :class="isReady(room, nurseries.stale.value) ? 'text-green-300' : room.online && room.capture && !nurseries.stale.value && !isUnsure(room) ? 'text-amber-300' : 'text-white/55'">{{ presenceLabel(room, nurseries.stale.value) }}</p>
          <p v-if="isUnsure(room, nurseries.stale.value)" class="text-xs text-white/55">Until this says Ready, somebody there may first have to tap Allow.</p>
        </div>
        <div v-if="editing !== room.id" class="flex items-center gap-1 -ml-2">
          <button class="nursery-action text-blue-300" :aria-label="`Which iPad is ${room.displayName}?`" @click="identify(room)">Which iPad is this?</button>
          <button class="nursery-action text-blue-300" :aria-label="`Rename ${room.displayName}`" @click="edit(room.id, room.displayName)">Rename</button>
          <button class="nursery-action text-red-300" :aria-label="`Remove ${room.displayName}`" :disabled="removing" @click="askToRemove(room)">Remove</button>
        </div>
        <p v-if="shown?.id === room.id" class="text-sm text-white/70" role="status">{{ shown.text }}</p>
        <div v-if="confirming?.id === room.id" class="nursery-confirm" role="group" :aria-label="`Remove ${confirming.displayName}?`" data-testid="nursery-remove">
          <template v-if="waitsUntil">
            <p role="status" data-testid="device-waits">{{ waitText(waitsUntil) }}</p>
            <button class="nursery-action mt-2" @click="confirming = null">OK</button>
          </template>
          <template v-else-if="isLast">
            <p>{{ confirming.displayName }} is your family’s only nursery, so it can’t be removed. If you want another device in that room, replace its iPad instead.</p>
            <div class="flex gap-2 mt-2">
              <button class="nursery-action text-blue-300 font-medium" @click="replaceInstead">Replace its iPad</button>
              <button class="nursery-action" @click="confirming = null">Cancel</button>
            </div>
          </template>
          <template v-else>
            <p class="font-medium">Remove {{ confirming.displayName }}?</p>
            <p class="mt-1">The device in that room loses access and stops being a monitor. {{ confirming.displayName }} disappears for everyone in your family, and anyone watching it now is stopped.</p>
            <p v-if="leftWithout.length" class="mt-1 text-amber-200">{{ leftWithout.join(' and ') }} can only watch {{ confirming.displayName }}, so they will have no nursery left.</p>
            <div class="flex gap-2 mt-2">
              <button class="nursery-action text-red-300 font-medium" :disabled="removing" @click="remove">{{ removing ? 'Removing…' : `Remove ${confirming.displayName}` }}</button>
              <button class="nursery-action" :disabled="removing" @click="confirming = null">Keep it</button>
            </div>
          </template>
        </div>
      </li>
    </ul>
    <p v-if="removed?.stillOpen" class="text-amber-200 text-sm mt-2" role="alert" data-testid="nursery-still-open">
      {{ removed.name }} was removed, but it could not be disconnected yet. A phone already watching it may keep showing it for up to 15 minutes. To end it now, turn the monitor off on the device in that room.
    </p>
    <p v-else-if="removed" class="text-white/70 text-sm mt-2" role="status">{{ removed.name }} was removed. To use its device again, open Settings &gt; Baby monitor on it.</p>
    <p v-if="error" class="text-red-300 text-sm mt-2" role="alert">{{ error }}</p>
    <NurseryAdd ref="adding" :credential="credential" @see="room => emit('see', room)" @leave="next => emit('leave', next)" @allowed="emit('allowed')" />
  </section>
</template>

<style scoped>
.nursery-input { @apply flex-1 min-w-0 rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-base text-white outline-none focus:border-blue-400; }
.nursery-confirm { @apply mt-1 rounded-xl bg-white/10 p-3 text-sm break-words; }
.nursery-action { @apply px-2 text-sm disabled:opacity-50; min-height: 44px; }
</style>
