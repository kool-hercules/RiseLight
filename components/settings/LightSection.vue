<script setup lang="ts">
import type { LightMode, PictureChoice, Settings } from '../../types'
import type { ScheduleDraft } from '../../composables/useScheduleDraft'
import type { Override } from '../../utils/routine'
import ScheduleEditor from '../ScheduleEditor.vue'
import AppearancePage, { type AppearancePlace } from './AppearancePage.vue'

// Light & schedule: the plan, and on a page of its own how each stage looks.
defineProps<{ settings: Settings; plan: ScheduleDraft; place: AppearancePlace; now: Date; override: Override | null }>()

const emit = defineEmits<{
  appearance: []
  'update-picture': [choice: PictureChoice]
  'update-brightness': [state: LightMode, value: number]
  'update-color': [state: LightMode, color: string]
  'preview-mode': [mode: LightMode]
}>()
</script>

<template>
  <div class="light-section">
    <AppearancePage
      v-if="plan.page === 'appearance'"
      :settings="settings"
      :place="place"
      @update-picture="choice => emit('update-picture', choice)"
      @update-brightness="(state, value) => emit('update-brightness', state, value)"
      @update-color="(state, color) => emit('update-color', state, color)"
      @preview-mode="mode => emit('preview-mode', mode)"
    />
    <ScheduleEditor v-else :settings="settings" :plan="plan" :now="now" :override="override" @appearance="emit('appearance')" />
  </div>
</template>

<style scoped>
/* Large text on a small phone: words and fields give way, never the page. */
.light-section { overflow-wrap: anywhere; }
.light-section :deep(:is(input, button)) { max-width: 100%; }
.light-section :deep(input:is([type='time'], [type='number'], [type='text'])) { min-width: 0; overflow: hidden; }
</style>
