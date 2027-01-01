<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useSignInReturn, type ReturnProblem } from '../composables/useSignInReturn'
import { ROLE_LABEL } from '../utils/inviteChoices'
import { accountWaitText } from '../utils/newDevice'
import { PROVIDER_LABEL } from '../utils/signIn'
import type { MemberRole } from '../types/monitor'

// Where Google or Apple send the browser back to.
const router = useRouter()
const back = useSignInReturn()
const heading = ref<HTMLElement | null>(null)
const provider = computed(() => back.pending.value ? PROVIDER_LABEL[back.pending.value.provider] : 'your account')
const connecting = computed(() => Boolean(back.pending.value?.deviceId))
/** Where another try begins. */
const again = computed(() => connecting.value ? '/monitor/' : '/link/')
const who = (person: { name: string; accessRole: MemberRole }): string => `${person.name} (${ROLE_LABEL[person.accessRole]})`

const PROBLEM: Record<ReturnProblem, { title: string; detail: string }> = {
  cancelled: { title: 'Sign-in cancelled', detail: 'Nothing has changed.' },
  expired: { title: 'That sign-in ran out', detail: 'Nothing has changed. Please try again.' },
  failed: { title: 'Signing in didn’t work', detail: 'Nothing has changed. Please try again, or use a code instead.' },
  elsewhere: { title: 'This sign-in began somewhere else', detail: 'It can only be finished in the browser it began in. Did someone send you a link? Ignore it.' },
  changed: { title: 'This phone’s link has changed', detail: 'That happened while you were signing in, so the sign-in wasn’t used.' },
  another_account: { title: 'You’re connected with another account', detail: 'To use this one, first disconnect the other: tap •••, then Account.' },
  too_new: { title: 'Not on this phone yet', detail: 'This phone is new in your family, so it can’t do this during its first 7 days. Watching works already.' },
  refused: { title: 'This phone can’t do that', detail: 'Its access may have changed. Nothing else has.' }
}

onMounted(async () => {
  // Through the router, so that its copy of the address leaves history too.
  const { hash, query } = router.currentRoute.value
  if (hash || Object.keys(query).length) await router.replace({ path: '/sign-in/', query: {}, hash: '' })
  if (!await back.start(hash)) await router.replace('/')
})
const stop = async (to: string): Promise<void> => {
  await back.giveUp()
  await router.push(to)
}
watch(back.step, async () => {
  await nextTick()
  heading.value?.focus({ preventScroll: true })
})
</script>

<template>
  <main class="join-page">
    <div class="join-card" :data-step="back.step.value">
      <p v-if="back.step.value === 'loading'" role="status">Finishing sign-in…</p>

      <template v-else-if="back.step.value === 'joined'">
        <h1 ref="heading" tabindex="-1" class="join-title">Signed in as {{ back.memberName.value }}</h1>
        <p class="join-text">You stay signed in here. Your other phones are as they were.</p>
        <NuxtLink to="/monitor/" class="join-primary">Watch my rooms</NuxtLink>
      </template>

      <template v-else-if="back.step.value === 'family'">
        <h1 ref="heading" tabindex="-1" class="join-title">Which family?</h1>
        <p class="join-text">This browser shows one family at a time.</p>
        <button v-for="family in back.families.value" :key="family.householdId" class="sign-in__choice" :disabled="back.busy.value" @click="back.chooseFamily(family.householdId)">
          <span class="block font-medium">{{ family.nurseryNames.join(', ') }}</span>
          <span class="block text-sm text-white/70">{{ family.familyName }}, as {{ family.memberName }}</span>
        </button>
      </template>

      <template v-else-if="back.step.value === 'noFamily'">
        <h1 ref="heading" tabindex="-1" class="join-title">This account isn’t connected yet</h1>
        <p class="join-text">Signing in works once {{ provider }} is connected on a phone that already shows your rooms. There, tap <b>•••</b>, <b>Account</b>. If you have several, start with the one that can do the most.</p>
        <NuxtLink to="/link/" class="join-primary">Use a code instead</NuxtLink>
        <p class="join-text mt-3 mb-0">RiseLight kept nothing from this sign-in.</p>
      </template>

      <template v-else-if="back.step.value === 'connected'">
        <h1 ref="heading" tabindex="-1" class="join-title">{{ provider }} is connected</h1>
        <p class="join-text">On your other phones and browsers, open RiseLight and choose <b>Sign in with {{ provider }}</b>. This phone stays linked as it was.</p>
        <NuxtLink to="/monitor/" class="join-primary">Back to my rooms</NuxtLink>
      </template>

      <template v-else-if="back.step.value === 'merge' && back.merge.value">
        <h1 ref="heading" tabindex="-1" class="join-title">Are you both of these?</h1>
        <p class="join-text break-words">This phone is listed as <b>{{ who(back.merge.value.from) }}</b>. {{ provider }} is connected to <b>{{ who(back.merge.value.into) }}</b>.</p>
        <p class="join-text break-words">If both are you, this phone moves to {{ back.merge.value.into.name }} and can do what {{ back.merge.value.into.name }} can.</p>
        <button class="join-primary" :disabled="back.busy.value" @click="back.confirmMerge">Yes, both are me</button>
        <button class="join-secondary" @click="stop('/monitor/')">No, change nothing</button>
      </template>

      <template v-else-if="back.step.value === 'merged'">
        <h1 ref="heading" tabindex="-1" class="join-title">This phone is now {{ back.memberName.value }}’s</h1>
        <NuxtLink to="/monitor/" class="join-primary">Back to my rooms</NuxtLink>
      </template>

      <template v-else-if="back.step.value === 'less' && back.less.value">
        <h1 ref="heading" tabindex="-1" class="join-title">Connect this phone instead?</h1>
        <p class="join-text break-words">{{ provider }} is already connected to <b>{{ who(back.less.value) }}</b>, who can do less than this phone. The phone that can do the most has to come first.</p>
        <template v-if="back.less.value.canDisconnect">
          <p class="join-text break-words">This disconnects it there and connects it here. Phones of {{ back.less.value.name }} stay linked. If they are yours, connect them again afterwards.</p>
          <button class="join-primary" :disabled="back.busy.value" @click="back.moveHere">Connect this phone instead</button>
        </template>
        <p v-else class="join-text break-words">On a phone of {{ back.less.value.name }}, tap <b>•••</b>, <b>Account</b>, <b>Disconnect and delete account</b>. Then connect this phone, and that one after it.</p>
        <button class="join-secondary" @click="stop('/monitor/')">Change nothing</button>
      </template>

      <template v-else-if="back.step.value === 'offline'">
        <h1 ref="heading" tabindex="-1" class="join-title">No answer from RiseLight</h1>
        <p class="join-text">You don’t have to sign in again. Check your connection, then try again within ten minutes.</p>
        <button class="join-primary" :disabled="back.busy.value" @click="back.finish">{{ back.busy.value ? 'Trying…' : 'Try again' }}</button>
        <button class="join-secondary" @click="stop(again)">Not now</button>
      </template>

      <template v-else-if="back.problem.value">
        <h1 ref="heading" tabindex="-1" class="join-title">{{ PROBLEM[back.problem.value].title }}</h1>
        <p class="join-text">{{ back.waitsUntil.value ? accountWaitText(back.waitsUntil.value) : PROBLEM[back.problem.value].detail }}</p>
        <NuxtLink :to="back.problem.value === 'elsewhere' ? '/' : again" class="join-primary">{{ connecting || back.problem.value === 'elsewhere' ? 'Back to RiseLight' : 'Try again' }}</NuxtLink>
      </template>
    </div>
  </main>
</template>

<style scoped>
.sign-in__choice { @apply mt-2 block w-full rounded-xl bg-white/10 px-4 py-3 text-left hover:bg-white/15 disabled:opacity-60; min-height: 48px; overflow-wrap: anywhere; }
</style>
