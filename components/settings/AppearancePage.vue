<script lang="ts">
import type { LightMode } from '../../types'
/** Where the parent was, kept through a full-screen preview. */
export interface AppearancePlace { stage: LightMode; previewed: boolean }
</script>
<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { PictureChoice, Settings } from '../../types'
import { BEDROOM_ART, BEDROOM_SIZES } from '../../utils/bedroomArt'
import { MODE_ORDER, MODE_PRESENTATION } from '../../utils/modes'
import { isValidColor } from '../../utils/settings'

// The picture, colours and brightness. Unlike the schedule, a change here is
// applied and saved at once.

const props = defineProps<{ settings: Settings; place: AppearancePlace }>()
const emit = defineEmits<{
  'update-picture': [choice: PictureChoice]
  'update-brightness': [state: LightMode, value: number]
  'update-color': [state: LightMode, color: string]
  'preview-mode': [mode: LightMode]
}>()

const pictureOptions: { key: PictureChoice, label: string }[] = [
  { key: 'painted', label: 'Bunny' },
  { key: 'lines', label: 'Line drawing' },
  { key: 'off', label: 'Off' }
]
const picture = computed<PictureChoice>(() => props.settings.sceneEnabled ? props.settings.sceneStyle : 'off')
const pictureHelp = computed(() => ({
  painted: 'A painted bunny in bed that shows little ones what time it is.',
  lines: 'A simple line drawing in the light colour: a moon that sets and a sun that rises.',
  off: 'Just the glow.'
})[picture.value])

const stage = computed(() => props.place.stage)
const label = computed(() => MODE_PRESENTATION[stage.value].label)

// One step back: a whole drag of a slider, or a whole visit to the colour picker.
type Gesture = { of: 'picture'; from: PictureChoice; to: PictureChoice } | { of: 'brightness'; stage: LightMode; from: number; to: number } | { of: 'color'; stage: LightMode; from: string; to: string }
const last = ref<Gesture | null>(null)
let open = false
const remember = (gesture: Gesture): void => {
  const same = open && last.value && last.value.of === gesture.of && ('stage' in gesture ? 'stage' in last.value && last.value.stage === gesture.stage : true)
  if (same) gesture.from = last.value!.from as never
  last.value = gesture
  open = true
}
const done = (): void => { open = false }

const choosePicture = (choice: PictureChoice): void => {
  if (choice === picture.value) return
  open = false
  remember({ of: 'picture', from: picture.value, to: choice })
  done()
  emit('update-picture', choice)
}
const setBrightness = (event: Event): void => {
  const value = parseInt((event.target as HTMLInputElement).value)
  if (isNaN(value)) return
  remember({ of: 'brightness', stage: stage.value, from: props.settings.brightness[stage.value], to: value })
  emit('update-brightness', stage.value, value)
}

/** A colour typed and not yet one that can be used. */
const typed = ref<string | null>(null)
watch(stage, () => { typed.value = null; done() })
const setColor = (color: string): void => {
  typed.value = null
  remember({ of: 'color', stage: stage.value, from: props.settings.colors[stage.value], to: color })
  emit('update-color', stage.value, color)
}
const typeColor = (event: Event): void => {
  const text = (event.target as HTMLInputElement).value.trim()
  if (isValidColor(text)) setColor(text)
  else typed.value = text
}

const undo = (): void => {
  const step = last.value
  last.value = null
  open = false
  if (!step) return
  typed.value = null
  // Changed by something else since: leave it.
  if (step.of === 'picture') { if (picture.value === step.to) emit('update-picture', step.from) }
  else if (step.of === 'brightness') { if (props.settings.brightness[step.stage] === step.to) emit('update-brightness', step.stage, step.from) }
  else if (props.settings.colors[step.stage] === step.to) emit('update-color', step.stage, step.from)
}

const previewButton = ref<HTMLButtonElement | null>(null)
const preview = (): void => {
  props.place.previewed = true
  emit('preview-mode', stage.value)
}
onMounted(async () => {
  if (!props.place.previewed) return
  props.place.previewed = false
  await nextTick()
  previewButton.value?.focus()
})

const onStageKey = async (event: KeyboardEvent): Promise<void> => {
  const at = MODE_ORDER.indexOf(stage.value)
  const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: MODE_ORDER.length - 1 }[event.key]
  if (to === undefined) return
  event.preventDefault()
  const next = (to + MODE_ORDER.length) % MODE_ORDER.length
  props.place.stage = MODE_ORDER[next]
  const row = event.currentTarget as HTMLElement
  await nextTick()
  row.querySelectorAll('button')[next]?.focus()
}
</script>

<template>
  <div class="look">
    <p class="look__small">Changes apply now.</p>

    <div>
      <span id="picture-label" class="look__label">Picture</span>
      <div class="look__row" role="radiogroup" aria-labelledby="picture-label">
        <button v-for="option in pictureOptions" :key="option.key" type="button" role="radio" class="look__chip" :aria-checked="picture === option.key" @click="choosePicture(option.key)">{{ option.label }}</button>
      </div>
      <p class="look__small">{{ pictureHelp }}</p>
    </div>

    <div class="look__stages" role="tablist" aria-label="Stage" @keydown="onStageKey">
      <button v-for="key in MODE_ORDER" :key="key" type="button" role="tab" class="look__stage" :data-stage="key" :aria-selected="stage === key" :tabindex="stage === key ? 0 : -1" @click="place.stage = key">
        <img :srcset="BEDROOM_ART[key]" :sizes="BEDROOM_SIZES" alt="" decoding="async" draggable="false">
        <span>{{ MODE_PRESENTATION[key].label }}</span>
      </button>
    </div>

    <div class="look__form" role="group" :aria-labelledby="'look-stage'">
      <h4 id="look-stage" class="look__heading">{{ label }}</h4>
      <p class="look__small">{{ MODE_PRESENTATION[stage].settingHelp }}</p>
      <div class="look__row">
        <input type="color" class="look__swatch" :value="settings.colors[stage]" :aria-label="`${label} colour`" @input="setColor(($event.target as HTMLInputElement).value)" @change="done" @blur="done">
        <input type="text" class="look__hex" :value="typed ?? settings.colors[stage]" :aria-label="`${label} colour code`" :aria-invalid="typed !== null" aria-describedby="look-problem" maxlength="7" autocapitalize="off" spellcheck="false" @input="typeColor" @blur="done">
      </div>
      <p id="look-problem" class="look__problem">{{ typed === null ? '' : 'Use a colour like #ffe6c7.' }}</p>
      <label class="look__label" for="look-brightness">Brightness: {{ settings.brightness[stage] }}%</label>
      <input id="look-brightness" type="range" class="slider look__slider" min="0" max="100" step="5" :value="settings.brightness[stage]" :aria-label="`${label} brightness`" @input="setBrightness" @pointerdown="done" @pointerup="done" @blur="done">
      <div class="look__ends" aria-hidden="true"><span>0%</span><span>100%</span></div>
      <button ref="previewButton" type="button" class="look__chip look__preview" @click="preview">Preview</button>
    </div>

    <button v-if="last" type="button" class="look__chip" @click="undo">Undo appearance change</button>
  </div>
</template>

<style scoped>
.look { display: flex; flex-direction: column; align-items: stretch; gap: 1rem; max-width: 36rem; color: #fff3e2; }
.look__small { font-size: 0.8125rem; color: #b9bfcb; margin-top: 0.25rem; }
.look__label { display: block; font-size: 0.875rem; margin: 0.5rem 0 0.25rem; }
.look__row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin-top: 0.5rem; }
.look__chip { min-height: 48px; padding: 0 1rem; background: #1b2432; border: 1px solid #404957; border-radius: 12px; }
.look__chip[aria-checked='true'] { background: #37322e; border-color: #baa083; color: #ffe6c7; }
.look__stages { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 7rem), 1fr)); gap: 0.5rem; }
.look__stage { display: flex; flex-direction: column; align-items: center; gap: 0.25rem; min-height: 44px; padding: 0.5rem 0.25rem; font-size: 0.875rem; text-align: center; background: #151f2d; border: 1px solid #404957; border-radius: 12px; }
.look__stage[aria-selected='true'] { background: #222731; border-color: #baa083; }
.look__stage img { width: 56px; height: 56px; border-radius: 8px; filter: brightness(.65); }
.look__form { padding: 0.75rem; background: #191e28; border: 1px solid #8a765e; border-radius: 14px; }
.look__heading { font-weight: 600; font-family: ui-rounded, 'SF Pro Rounded', system-ui, sans-serif; }
.look__swatch { width: 48px; height: 48px; background: transparent; border: 0; cursor: pointer; }
.look__hex { width: 9rem; min-height: 48px; padding: 0 0.75rem; color: #fff3e2; background: #05070d; border: 1px solid #404957; border-radius: 10px; }
.look__hex[aria-invalid='true'] { border-color: #f5c77e; }
.look__problem:not(:empty) { margin-top: 0.25rem; padding: 0.25rem 0.5rem; font-size: 0.8125rem; color: #f5c77e; background: #342719; border-radius: 8px; }
.look__slider { height: 48px; touch-action: manipulation; }
.look__ends { display: flex; justify-content: space-between; font-size: 0.75rem; color: #b9bfcb; }
.look__preview { width: 100%; margin-top: 0.75rem; }
.look :is(button, input):focus-visible { outline: 3px solid #c5a783; outline-offset: 3px; }
</style>
