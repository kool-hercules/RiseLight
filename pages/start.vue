<script setup lang="ts">
import { useStartPage } from '../composables/useStartPage'
import { getBrowserStorage } from '../utils/safeStorage'
import { writeOpensOn } from '../utils/startPage'

// Asked once, in the app (a browser opens on the light), on a device that has nothing stored. Left alone, it goes to the
// light (components/LeftAlone.vue).

const router = useRouter()
const { isPhoneHere } = useStartPage()

const watchRoom = (): void => {
  // An iPad may have been tapped by a child, so it isn't kept there until it is linked.
  if (isPhoneHere()) writeOpensOn(getBrowserStorage(), 'rooms')
  void router.push('/link/')
}
const childsRoom = (): void => {
  writeOpensOn(getBrowserStorage(), 'light')
  void router.replace('/')
}
</script>

<template>
  <main class="join-page">
    <div class="join-card" data-testid="start-question">
      <h1 class="join-title">What is this device for?</h1>
      <p class="join-text">You can change it later.</p>
      <button class="start-choice" @click="watchRoom">
        <span class="start-choice__name">Watch a room</span>
        <span class="start-choice__detail">See and hear your child from here.</span>
      </button>
      <button class="start-choice" @click="childsRoom">
        <span class="start-choice__name">Put it in a child’s room</span>
        <span class="start-choice__detail">As a night light, a baby monitor, or both.</span>
      </button>
    </div>
  </main>
</template>

<style scoped>
.start-choice { @apply mt-3 block w-full rounded-xl bg-white/10 hover:bg-white/15 px-4 py-4 text-left transition-colors; }
.start-choice__name { @apply block text-lg font-medium; }
.start-choice__detail { @apply mt-1 block text-sm text-white/70; }
</style>
