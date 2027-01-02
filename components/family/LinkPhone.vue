<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { useAccountSignIn } from '../../composables/useAccountSignIn'
import type { SignInProvider } from '../../types/monitor'
import { deviceHere } from '../../composables/useStartPage'
import { offerJoinInvite, parseJoinPayload } from '../../utils/joinInvite'
import { getBrowserStorage } from '../../utils/safeStorage'
import { writeOpensOn } from '../../utils/startPage'
import SignInButtons from './SignInButtons.vue'

// For a phone that is in no family here: the way in from a phone that is.

const router = useRouter()
const typed = ref('')
const problem = ref<string | null>(null)
/** Shown once we know: codes don't wait for it. */
const providers = ref<SignInProvider[]>([])
onMounted(async () => { providers.value = await useAccountSignIn().providers() })
const firstIPad = ref(router.currentRoute.value.hash === '#first')

// On an iPhone or iPad the Home Screen icon has storage of its own, so the
// link made in Safari isn't there.
const homeScreenIcon = !Capacitor.isNativePlatform() && (navigator as { standalone?: boolean }).standalone === true

const useCode = (): void => {
  const invite = parseJoinPayload(typed.value)
  if (!invite) {
    problem.value = 'That isn’t a RiseLight code. It looks like RL-7K2M9-QXDPA.'
    return
  }
  offerJoinInvite(homeScreenIcon ? { ...invite, forOwnPhone: true } : invite)
  void router.push('/join/')
}

/** The way out, from every address and for good: this page has no other one in the app or from a Home Screen icon. */
const useAsLight = (): void => {
  writeOpensOn(getBrowserStorage(), 'light')
  void router.replace('/')
}
</script>

<template>
  <div class="join-card" data-testid="link-phone">
    <h1 class="join-title">{{ homeScreenIcon ? 'Link this icon once' : `Link this ${deviceHere()}` }}</h1>
    <template v-if="homeScreenIcon">
      <p class="join-text">The icon keeps its own sign-in, apart from Safari’s.</p>
      <ol class="link-steps">
        <li>In Safari, open your rooms and tap <b>•••</b>, <b>People and invitations</b>, <b>Add another phone of mine</b>.</li>
        <li>Come back and type the code here.</li>
        <li>Back in Safari, approve it with the code this icon shows next.</li>
      </ol>
    </template>
    <p v-else class="join-text">On a phone that already shows your rooms, tap <b>•••</b>, <b>People and invitations</b>, then <b>Add another phone of mine</b>.</p>

    <form @submit.prevent="useCode">
      <label class="join-label" for="link-code">{{ homeScreenIcon ? 'Code from Safari' : 'Code from that phone' }}</label>
      <input id="link-code" v-model="typed" class="join-input" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="RL-7K2M9-QXDPA">
      <p v-if="problem" class="join-error" role="alert">{{ problem }}</p>
      <button type="submit" class="join-primary" :disabled="!typed.trim()">Continue</button>
    </form>
    <NuxtLink v-if="!homeScreenIcon" to="/monitor/" class="join-secondary">Scan the code instead</NuxtLink>

    <!-- Below the code: it comes a moment later, and must not move what is being typed or tapped. -->
    <div v-if="providers.length" class="link-other" data-testid="link-sign-in">
      <p class="join-text mb-0 mt-2">Connected an account on your other phone? Then you need no code.</p>
      <SignInButtons :providers="providers" verb="Sign in" />
    </div>

    <div class="link-other">
      <button class="join-secondary" :aria-expanded="firstIPad" @click="firstIPad = !firstIPad">I’m setting up our first iPad</button>
      <div v-if="firstIPad" class="link-first">
        <ol class="link-steps">
          <li>On the iPad, open RiseLight and tap the light. In the app, first choose <b>Put it in a child’s room</b>.</li>
          <li>Tap the gear, <b>Baby monitor</b>, then <b>Set up this room</b>.</li>
          <li>Scan the code it shows with this {{ deviceHere() }}.</li>
        </ol>
        <NuxtLink to="/monitor/" class="join-primary">Scan the iPad’s code</NuxtLink>
      </div>
      <NuxtLink to="/join/" class="join-secondary">I was invited by someone</NuxtLink>
      <button class="join-secondary" @click="useAsLight">Use as a night light instead</button>
    </div>
  </div>
</template>

<style scoped>
.link-steps { @apply mb-4 list-decimal space-y-2 pl-5 text-sm text-white/80; }
.link-other { @apply mt-4 border-t border-white/15 pt-2; }
.link-first { @apply rounded-xl bg-white/10 p-4; }
</style>
