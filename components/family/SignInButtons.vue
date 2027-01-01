<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { SignInProvider, SignInStart } from '../../types/monitor'
import { useAccountSignIn } from '../../composables/useAccountSignIn'
import { ROLE_LABEL } from '../../utils/inviteChoices'
import { MonitorApiError } from '../../utils/monitorApi'
import { accountWaitText } from '../../utils/newDevice'
import { PROVIDER_LABEL } from '../../utils/signIn'

// One button for each way to sign in. If somebody in the family has more access
// and isn't connected yet, it asks first whether that is the same person: their
// phone has to be connected before this one, or this one has to wait.
defineProps<{ providers: readonly SignInProvider[]; verb: 'Sign in' | 'Connect' }>()
const signIn = useAccountSignIn()
const going = ref(false)
const error = ref<string | null>(null)
const chosen = ref<SignInProvider | null>(null)
const people = ref<Extract<SignInStart, { status: 'start_elsewhere' }>['people'] | null>(null)
/** It is one of them. */
const goThere = ref(false)

const begin = async (provider: SignInProvider, notListed = false): Promise<void> => {
  if (going.value) return
  going.value = true
  error.value = null
  chosen.value = provider
  try {
    people.value = await signIn.begin(provider, notListed)
    // Otherwise the browser is on its way.
    if (people.value) going.value = false
  } catch (cause) {
    going.value = false
    error.value = cause instanceof MonitorApiError && cause.status === 429
      ? 'Too many tries. Wait a few minutes, then try again.'
      : cause instanceof MonitorApiError && cause.reason === 'too_new' && cause.until ? accountWaitText(cause.until)
      : `Couldn’t reach ${PROVIDER_LABEL[provider]}. Check your connection and try again.`
  }
}
// Safari's Back brings this page as it was left.
const back = (event: PageTransitionEvent): void => { if (event.persisted) going.value = false }
onMounted(() => window.addEventListener('pageshow', back))
onBeforeUnmount(() => window.removeEventListener('pageshow', back))
</script>

<template>
  <div>
    <div v-if="people && goThere" data-testid="start-there" role="status">
      <p class="font-medium">Connect that phone first</p>
      <p class="mt-1 text-sm text-white/75">On the phone where you’re {{ people.length === 1 ? `${people[0].name} (${ROLE_LABEL[people[0].accessRole]})` : 'listed with the most access' }}, open RiseLight and tap <b>•••</b>, <b>Account</b>. When it’s connected, come back and do the same here. Both are then you.</p>
      <button class="sign-in__other" @click="people = null; goThere = false">OK</button>
    </div>
    <div v-else-if="people && chosen" data-testid="who-first" role="group" aria-label="Is one of these you?">
      <p class="font-medium" role="alert">Is {{ people.length === 1 ? 'this' : 'one of these' }} you too?</p>
      <ul class="my-2 space-y-1">
        <li v-for="(person, at) in people" :key="at" class="rounded-lg bg-white/10 px-3 py-2 text-sm break-words">
          {{ person.name }}<span class="block text-xs text-white/65">{{ ROLE_LABEL[person.accessRole] }}{{ person.deviceNames?.length ? `, ${person.deviceNames.join(', ')}` : '' }}</span>
        </li>
      </ul>
      <p class="text-sm text-white/75">That phone can do more than this one, so it has to be connected first.</p>
      <button class="sign-in__main" @click="goThere = true">Yes, that’s me</button>
      <button class="sign-in__other" :disabled="going" @click="begin(chosen, true)">No, {{ people.length === 1 ? 'that’s' : 'those are' }} somebody else</button>
    </div>
    <template v-else>
      <button v-for="provider in providers" :key="provider" class="sign-in__main" :disabled="going" @click="begin(provider)">
        {{ going && chosen === provider ? `Opening ${PROVIDER_LABEL[provider]}…` : verb === 'Connect' ? `Connect ${PROVIDER_LABEL[provider]}` : `Sign in with ${PROVIDER_LABEL[provider]}` }}
      </button>
    </template>
    <p v-if="error" class="mt-2 text-sm text-red-300" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.sign-in__main { @apply mt-2 flex w-full items-center justify-center rounded-lg bg-white px-4 text-base font-medium text-gray-900 hover:bg-gray-100 disabled:opacity-60; min-height: 48px; }
.sign-in__other { @apply mt-1 flex w-full items-center justify-center text-sm text-blue-300 disabled:opacity-60; min-height: 44px; }
</style>
