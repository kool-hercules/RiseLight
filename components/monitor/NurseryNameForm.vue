<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { useNurseryIdentity } from '../../composables/useNurseryIdentity'

// This device's own nursery name, changed right where it is shown.

const identity = useNurseryIdentity()
const editing = ref(false)
const saving = ref(false)
const draft = ref('')
const error = ref<string | null>(null)
const input = ref<HTMLInputElement | null>(null)

const edit = async (): Promise<void> => {
  draft.value = identity.name.value ?? ''
  error.value = null
  editing.value = true
  await nextTick()
  input.value?.select()
}
const save = async (): Promise<void> => {
  if (saving.value) return
  saving.value = true
  error.value = null
  try {
    await identity.rename(draft.value)
    editing.value = false
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Could not rename this nursery'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4 mb-4" data-testid="nursery-name">
    <p class="text-xs text-gray-400">This device is</p>
    <form v-if="editing" class="flex items-center gap-2 mt-1" @submit.prevent="save">
      <input ref="input" v-model="draft" class="name-input" maxlength="40" required aria-label="Name of this nursery" placeholder="Leo's room" autocomplete="off">
      <button type="submit" class="name-action text-blue-300" :disabled="saving">Save</button>
      <button type="button" class="name-action" :disabled="saving" @click="editing = false">Cancel</button>
    </form>
    <div v-else class="flex items-center gap-3">
      <p class="flex-1 min-w-0 text-2xl font-semibold break-words">{{ identity.name.value ?? 'Nursery' }}</p>
      <button class="name-action text-blue-300" @click="edit">Rename</button>
    </div>
    <p v-if="error" class="text-sm text-red-300 mt-2" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.name-input { @apply flex-1 min-w-0 rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-base text-white outline-none focus:border-blue-400; }
.name-action { @apply shrink-0 px-2 text-sm disabled:opacity-50; min-height: 44px; }
</style>
