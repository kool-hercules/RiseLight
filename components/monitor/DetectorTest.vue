<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { MonitorAudio, type DetectorTestResult } from '../../utils/nativeMonitorAudio'

// Not for parents: whether Apple's sound classifier goes on working on a locked
// phone, which only a real iPhone can show (AppleDetectorTest.swift). Nothing on
// screen says that it is here. Hold the words for five seconds; it counts for ten
// minutes, decides nothing, and holding them again shows the numbers so far.
const HOLD_MS = 5_000
const LOOK_EVERY_MS = 2_000
const PHONE = { open: 'App open', background: 'In the background', locked: 'Locked' } as const

const result = ref<DetectorTestResult | null>(null)
const failed = ref(false)
let hold: ReturnType<typeof setTimeout> | undefined
let looking: ReturnType<typeof setInterval> | undefined
let closed = false

const look = async (): Promise<boolean> => {
  const now = await MonitorAudio.detectorTestResult().catch(() => null)
  if (now?.open) result.value = now
  return Boolean(now?.open)
}
const begin = async (): Promise<void> => {
  const { started } = await MonitorAudio.startDetectorTest().catch(() => ({ started: false }))
  failed.value = !started
  if (started) await look()
}
const reveal = async (): Promise<void> => {
  // One that ran while the phone was locked is shown, not started over.
  if (!await look()) await begin()
  clearInterval(looking)
  // The sheet may have been closed while the app was asked.
  if (closed) return
  looking = setInterval(() => void look(), LOOK_EVERY_MS)
}
const letGo = (): void => clearTimeout(hold)
const press = (): void => {
  letGo()
  hold = setTimeout(() => void reveal(), HOLD_MS)
}
onBeforeUnmount(() => { closed = true; letGo(); clearInterval(looking) })
</script>

<template>
  <div class="detector-test" @pointerdown="press" @pointerup="letGo" @pointercancel="letGo" @pointerleave="letGo"><slot /></div>
  <div v-if="result || failed" class="text-xs tabular-nums" data-testid="detector-test">
    <p class="font-semibold">Test of Apple’s detector</p>
    <p v-if="failed">It didn’t start: no room is playing.</p>
    <template v-if="result">
      <p v-for="(label, phone) in PHONE" :key="phone">{{ label }}: {{ result[phone]?.seconds }} s of sound, {{ result[phone]?.answers }} answers, {{ result[phone]?.cries }} cries, {{ result[phone]?.failures }} failures</p>
      <p v-if="result.lastFailure">Last failure: {{ result.lastFailure }}</p>
    </template>
    <button class="min-h-[2.75rem] font-semibold text-blue-300" @click="begin">Start again</button>
  </div>
</template>

<style scoped>
.detector-test { user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
</style>
