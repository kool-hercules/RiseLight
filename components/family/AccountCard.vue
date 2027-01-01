<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { AccountState, DeviceCredential } from '../../types/monitor'
import { canSignInHere } from '../../composables/useAccountSignIn'
import { useNurseries } from '../../composables/useNurseries'
import { disconnectAccount, getAccount, MonitorApiError, revokeFamilyDevice } from '../../utils/monitorApi'
import { stillWaits, waitText } from '../../utils/newDevice'
import { APPLE_REVOKE_URL, PROVIDER_LABEL } from '../../utils/signIn'
import SignInButtons from './SignInButtons.vue'

// A linked device's own account: connect one, see since when, get rid of it.
// Signing this phone out is with "Leave this family" (pages/monitor.vue).
const props = defineProps<{ credential: Readonly<DeviceCredential> }>()
const state = ref<AccountState | null>(null)
const unreachable = ref(false)
const asking = ref<'disconnect' | string | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
/** What was just disconnected, for what is left to say. */
const gone = ref<{ apple: boolean; deleted: boolean | null } | null>(null)

const load = async (): Promise<void> => {
  unreachable.value = false
  try {
    state.value = await getAccount(props.credential as DeviceCredential)
  } catch {
    unreachable.value = true
  }
}
onMounted(load)

const act = async (work: () => Promise<void>): Promise<void> => {
  if (busy.value) return
  busy.value = true
  error.value = null
  try {
    await work()
    asking.value = null
    await load()
    void useNurseries().refresh(props.credential as DeviceCredential).catch(() => undefined)
  } catch (cause) {
    error.value = cause instanceof MonitorApiError && cause.status === 409 ? cause.message : 'That didn’t work, so nothing has changed. Check your connection and try again.'
  } finally {
    busy.value = false
  }
}
const disconnect = (): Promise<void> => act(async () => {
  const apple = state.value?.connected?.provider === 'apple'
  const { accountDeleted } = await disconnectAccount(props.credential as DeviceCredential)
  gone.value = { apple, deleted: accountDeleted }
})
const lost = (id: string): Promise<void> => act(async () => { await revokeFamilyDevice(id, props.credential as DeviceCredential) })
const canConnect = computed(() => canSignInHere() && Boolean(state.value?.providers.length))
/** Promises nothing where signing in isn't offered: not in the app, nor while its settings are missing. */
const nextTime = computed(() => {
  const connected = state.value?.connected
  if (!connected || !state.value?.providers.includes(connected.provider)) return ''
  return canSignInHere() ? ' On your next phone or browser, sign in instead of using a code.' : ' In a browser you can sign in instead of using a code. This app needs a code.'
})
const day = (at: string): string => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
</script>

<template>
  <div data-testid="account" class="text-sm">
    <p v-if="unreachable" role="alert">Couldn’t check your account. <button class="account__link" @click="load">Try again</button></p>
    <p v-else-if="!state" role="status" class="text-white/65">Checking…</p>
    <template v-else>
      <div v-if="gone && !state.connected" role="status" class="mb-3" data-testid="account-gone">
        <p class="font-medium">{{ gone.deleted === false ? 'Disconnected in this family' : 'Disconnected and deleted' }}</p>
        <p v-if="gone.deleted === false" class="mt-1 text-white/75">Another family still uses this account. To delete it there too, open RiseLight on a phone of that family and disconnect it.</p>
        <p v-if="gone.apple" class="mt-1 text-white/75">Apple still lists RiseLight. <a class="account__link" :href="APPLE_REVOKE_URL" target="_blank" rel="noopener noreferrer">Remove it in your Apple Account</a>.</p>
      </div>

      <template v-if="state.connected">
        <p class="font-medium">Connected with {{ PROVIDER_LABEL[state.connected.provider] }}</p>
        <p class="text-white/65">Since {{ day(state.connected.since) }}.{{ nextTime }}</p>
      </template>
      <template v-else-if="canConnect">
        <p class="font-medium">Next phone without a code</p>
        <p class="text-white/65">Connect an account once, then just sign in on your other phones and browsers. RiseLight keeps no name or email address from it.</p>
        <SignInButtons :providers="state.providers" verb="Connect" class="mt-3" />
      </template>
      <p v-else-if="!gone" class="text-white/65">This phone was linked with a code.</p>

      <template v-if="state.devices.length > 1">
        <h4 class="mt-5 font-medium">Your phones and browsers</h4>
        <ul aria-label="Your phones and browsers">
          <li v-for="device in state.devices" :key="device.id" class="border-b border-white/10 py-1">
            <div class="flex items-center gap-3" style="min-height: 44px">
              <span class="min-w-0 flex-1 truncate">{{ device.displayName }}<span v-if="device.current" class="text-white/65"> (this one)</span></span>
              <button v-if="!device.current" class="account__end" :aria-label="`Remove ${device.displayName}`" :disabled="busy" @click="asking = device.id">Remove</button>
            </div>
            <div v-if="asking === device.id && stillWaits(device.removableFrom)" role="status" data-testid="device-waits">
              <p>{{ waitText(device.removableFrom) }}</p>
              <button class="account__no" @click="asking = null">OK</button>
            </div>
            <div v-else-if="asking === device.id" role="group" :aria-label="`Remove ${device.displayName}?`">
              <p>It stops watching at once.{{ state.connected ? ` Your ${PROVIDER_LABEL[state.connected.provider]} account is disconnected too, in case somebody else has that phone.${canConnect ? ' You can connect it again here.' : ''}` : '' }}</p>
              <button class="account__yes" :disabled="busy" @click="lost(device.id)">Yes, remove</button>
              <button class="account__no" @click="asking = null">Keep</button>
            </div>
          </li>
        </ul>
      </template>

      <template v-if="state.connected">
        <button v-if="asking !== 'disconnect'" class="account__end mt-3" @click="asking = 'disconnect'">Disconnect and delete account</button>
        <div v-else class="mt-3" role="group" aria-label="Disconnect and delete account?">
          <p class="font-medium">Disconnect and delete this account?</p>
          <p class="mt-1 text-white/75">RiseLight deletes the ID it keeps of your {{ PROVIDER_LABEL[state.connected.provider] }} account. The family’s record still says that one was connected, and when. Linked phones keep watching, and your name stays in the family’s list until you leave the family. New phones need a code again.</p>
          <button class="account__yes" :disabled="busy" @click="disconnect">Disconnect and delete</button>
          <button class="account__no" @click="asking = null">Keep</button>
        </div>
      </template>
      <p v-if="error" class="mt-2 text-red-300" role="alert">{{ error }}</p>
      <NuxtLink to="/privacy/" class="account__link mt-2 flex items-center" style="min-height: 44px">What RiseLight stores</NuxtLink>
    </template>
  </div>
</template>

<style scoped>
.account__link { @apply text-blue-300; }
.account__end { @apply shrink-0 text-red-300 disabled:opacity-50; min-height: 44px; }
.account__yes { @apply pr-4 font-medium text-red-300 disabled:opacity-50; min-height: 44px; }
.account__no { @apply px-2 text-gray-200; min-height: 44px; }
</style>
