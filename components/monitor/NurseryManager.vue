<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { DeviceCredential } from '../../types/monitor'
import { useNurseries } from '../../composables/useNurseries'
import NurseryAdd from './NurseryAdd.vue'

// The owner's and admins' list of nurseries, in the family sheet.

const props = defineProps<{ credential: DeviceCredential | null; claim?: string | null }>()

const nurseries = useNurseries()
const rooms = computed(() => nurseries.list.value?.nurseries ?? [])
const editing = ref<string | null>(null)
const name = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const input = ref<HTMLInputElement[]>([])

const edit = async (id: string, current: string): Promise<void> => {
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

onMounted(() => void nurseries.refresh(props.credential as DeviceCredential | null).catch(() => undefined))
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
        <div v-else class="flex items-center gap-3">
          <span class="flex-1 min-w-0 truncate">{{ room.displayName }}</span>
          <button class="nursery-action text-blue-300" :aria-label="`Rename ${room.displayName}`" @click="edit(room.id, room.displayName)">Rename</button>
        </div>
      </li>
    </ul>
    <p v-if="error" class="text-red-300 text-sm mt-2" role="alert">{{ error }}</p>
    <NurseryAdd :credential="credential" :claim="claim ?? null" />
  </section>
</template>

<style scoped>
.nursery-input { @apply flex-1 min-w-0 rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-base text-white outline-none focus:border-blue-400; }
.nursery-action { @apply px-2 text-sm disabled:opacity-50; min-height: 44px; }
</style>
