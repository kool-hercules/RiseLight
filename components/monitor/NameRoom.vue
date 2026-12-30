<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { DeviceCredential, Nursery } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import { renameNursery } from '../../utils/monitorApi'

// The last step of a first set-up: the iPad has only the name it gave itself.
const props = defineProps<{ room: Pick<Nursery, 'id'>; credential: DeviceCredential }>()
const emit = defineEmits<{ done: [] }>()

const nurseries = useNurseries()
const name = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const heading = ref<HTMLElement | null>(null)
onMounted(() => heading.value?.focus({ preventScroll: true }))

const save = async (): Promise<void> => {
  if (saving.value) return
  saving.value = true
  error.value = null
  try {
    await renameNursery(props.room.id, name.value.trim(), props.credential)
    void nurseries.refreshNow(props.credential).catch(() => undefined)
    emit('done')
  } catch {
    error.value = 'The name was not saved. Try again, or name it later under •••, Rooms.'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <form class="join-card" data-testid="name-room" @submit.prevent="save">
    <h1 ref="heading" tabindex="-1" class="join-title">What do you call this room?</h1>
    <label class="join-text block" for="room-name">This name shows on the iPad and in every alert.</label>
    <input id="room-name" v-model="name" class="join-input" maxlength="40" required placeholder="Blue room" autocomplete="off">
    <p v-if="error" class="join-error" role="alert">{{ error }}</p>
    <button type="submit" class="join-primary" :disabled="saving || !name.trim()">{{ saving ? 'Saving…' : 'Save and see the room' }}</button>
    <button type="button" class="join-secondary" @click="emit('done')">Not now</button>
  </form>
</template>
