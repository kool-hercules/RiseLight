<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useJoinFamily, type JoinProblem } from '../composables/useJoinFamily'
import { Capacitor } from '@capacitor/core'
import { isPhoneHere } from '../composables/useStartPage'
import { useFamilyRooms } from '../composables/useFamilyRooms'
import { addNurseryWanted, ipadCodeUnused, joinInviteFromHash, offeredJoinInvite, parseJoinPayload, takeOfferedJoinInvite, type JoinInvite } from '../utils/joinInvite'

// Where an invited adult lands: from the link in a message (web, or the iOS app
// through a universal link), or by typing the short code. Nothing is sent, and
// the invitation isn't used, until they tap Ask to join.

const join = useJoinFamily()
const rooms = useFamilyRooms()
const router = useRouter()

// An iPhone's app, each of its browsers and a Home Screen icon are linked apart.
const besideApp = !Capacitor.isNativePlatform() && isPhoneHere() && !/Android/.test(navigator.userAgent)

const homeScreenIcon = !Capacitor.isNativePlatform() && (navigator as { standalone?: boolean }).standalone === true
const here = homeScreenIcon ? 'Home Screen icon' : 'browser'
const elsewhere = `The RiseLight app and ${homeScreenIcon ? 'Safari' : 'a Home Screen icon'} each need a link of their own.`

const name = ref('')
const typed = ref('')
const typedProblem = ref<string | null>(null)
const heading = ref<HTMLElement | null>(null)

const PROBLEM: Record<JoinProblem, { title: string; detail: string }> = {
  expired: { title: 'This invitation has expired', detail: 'Ask whoever sent it for a new one.' },
  used: { title: 'This invitation was already used', detail: 'Each one works once. If that wasn’t you, tell whoever sent it, and ask for a new one.' },
  cancelled: { title: 'This invitation was cancelled', detail: 'Ask whoever sent it for a new one.' },
  unavailable: { title: 'This invitation no longer works', detail: 'Ask the family for a new one.' },
  unknown: { title: 'We don’t recognise that invitation', detail: 'Check the code, or ask for a new invitation.' },
  declined: { title: 'Your request was turned down', detail: 'If that’s a mistake, ask the family for a new invitation.' },
  unanswered: { title: 'Nobody approved this in time', detail: 'Ask for a new invitation, and let them know you’re waiting.' }
}
const problem = computed(() => join.problem.value ? PROBLEM[join.problem.value] : null)

const enterCode = (): void => {
  const invite = parseJoinPayload(typed.value)
  if (!invite) {
    typedProblem.value = 'That isn’t a RiseLight invitation. A code looks like RL-7K2M9-QXDPA.'
    return
  }
  typedProblem.value = null
  typed.value = ''
  join.showInvite(invite)
}

const ask = (): void => {
  if (name.value.trim()) void join.ask(name.value.trim())
}

onMounted(async () => {
  // Through the router, not history.replaceState: the router would write its
  // own copy of the address, token included, back into history later.
  const { hash } = router.currentRoute.value
  const linked = hash ? joinInviteFromHash(hash) : null
  if (hash) await router.replace({ path: '/join/', hash: '' })
  await join.start(takeOfferedJoinInvite() ?? linked)
  if (hash && !linked && join.step.value === 'enter') typedProblem.value = 'That link is incomplete. Ask for it again, or type the code.'
})

// A link opened while this screen is already up.
const canOpen = (): boolean => ['member', 'checking', 'unchecked', 'enter', 'ready', 'problem'].includes(join.step.value)
const open = (invite: JoinInvite | null): void => {
  // This phone's own link may have ended since, or that isn't known yet.
  if (['member', 'checking', 'unchecked'].includes(join.step.value)) void join.start(invite)
  else join.showInvite(invite)
}
const useOffered = (): void => { if (offeredJoinInvite.value && canOpen()) open(takeOfferedJoinInvite()) }
watch(offeredJoinInvite, useOffered)
const onHashChange = async (hash: string): Promise<void> => {
  if (!hash) return
  const linked = joinInviteFromHash(hash)
  await router.replace({ path: '/join/', hash: '' })
  if (linked && canOpen()) open(linked)
}
watch(() => router.currentRoute.value.hash, hash => { void onHashChange(hash) })

onBeforeUnmount(() => { ipadCodeUnused.value = false })
watch(join.step, step => { if (step === 'member') void rooms.load() })
const addNursery = (): void => {
  addNurseryWanted.value = true
  void router.push('/monitor/')
}

// Each step replaces the last, so tell screen readers where they are now.
watch(join.step, async () => {
  await nextTick()
  heading.value?.focus({ preventScroll: true })
})
</script>

<template>
  <main class="join-page">
    <div class="join-card" :data-step="join.step.value">
      <p v-if="join.step.value === 'loading'" role="status">Loading…</p>

      <template v-else-if="join.step.value === 'checking'">
        <h1 ref="heading" tabindex="-1" class="join-title">Checking this phone’s access…</h1>
        <p class="join-text" role="status">This takes a few seconds.</p>
        <NuxtLink to="/monitor/" class="join-secondary">Not now</NuxtLink>
      </template>

      <template v-else-if="join.step.value === 'unchecked'">
        <h1 ref="heading" tabindex="-1" class="join-title">Couldn’t check this phone’s access</h1>
        <p class="join-text">The invitation hasn’t been used. Check your connection, then try again.</p>
        <button class="join-primary" @click="join.tryAgain">Try again</button>
        <NuxtLink to="/monitor/" class="join-secondary">Not now</NuxtLink>
      </template>

      <template v-else-if="join.step.value === 'nursery'">
        <h1 ref="heading" tabindex="-1" class="join-title">This is the nursery device</h1>
        <p class="join-text">Open the invitation on the phone you want to watch from.</p>
        <NuxtLink to="/" class="join-primary">Back to RiseLight</NuxtLink>
      </template>

      <template v-else-if="join.step.value === 'member'">
        <h1 ref="heading" tabindex="-1" class="join-title">You’re already in a family</h1>
        <p v-if="join.tooLate.value" class="join-text">Another tab put this phone in a family first, so it stays there. The family that just approved it still lists this phone.</p>
        <p v-else class="join-text break-words">The invitation hasn’t been used. To use it, this phone would have to leave your family, and would {{ rooms.lost.value }}.</p>
        <p class="join-text">If it’s for another room of yours, {{ rooms.canAdd.value ? 'add that room’s iPad to your family instead.' : 'ask your family’s owner or an admin to add that room’s iPad instead.' }}</p>
        <button v-if="rooms.canAdd.value" class="join-primary" @click="addNursery">Add the iPad to my family instead</button>
        <NuxtLink to="/monitor/" :class="rooms.canAdd.value ? 'join-secondary' : 'join-primary'">Go to the nursery</NuxtLink>
      </template>

      <template v-else-if="join.step.value === 'enter'">
        <h1 ref="heading" tabindex="-1" class="join-title">Join a family</h1>
        <p class="join-text">Type the code you were given, or paste the invitation link.</p>
        <form @submit.prevent="enterCode">
          <label class="join-label" for="join-code">Invitation code</label>
          <input id="join-code" v-model="typed" class="join-input" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="RL-7K2M9-QXDPA">
          <p v-if="typedProblem" class="join-error" role="alert">{{ typedProblem }}</p>
          <button type="submit" class="join-primary" :disabled="!typed.trim()">Continue</button>
        </form>
        <NuxtLink to="/monitor/" class="join-secondary">Scan the nursery’s code instead</NuxtLink>
      </template>

      <template v-else-if="join.step.value === 'ready'">
        <h1 ref="heading" tabindex="-1" class="join-title">{{ join.forOwnPhone.value ? 'Add this phone' : 'You’re invited to watch a nursery' }}</h1>
        <p class="join-text">
          {{ join.forOwnPhone.value
            ? 'Name this phone, then approve it on the one that showed the code.'
            : 'Tell the family who you are. Once they approve you, you can see and hear the nursery from this phone.' }}
        </p>
        <p v-if="join.replacesEnded.value" class="join-text">This phone’s old link has ended. The new one replaces it.</p>
        <form @submit.prevent="ask">
          <label class="join-label" for="join-name">{{ join.forOwnPhone.value ? 'Name for this phone' : 'Your name' }}</label>
          <input
            id="join-name"
            v-model="name"
            class="join-input"
            maxlength="40"
            :autocomplete="join.forOwnPhone.value ? 'off' : 'name'"
            :placeholder="join.forOwnPhone.value ? 'My iPad' : 'Grandma'"
          >
          <p v-if="join.error.value" class="join-error" role="alert">{{ join.error.value }}</p>
          <p v-if="besideApp" class="join-text mt-3">This links only this {{ here }}. {{ elsewhere }} To use this invitation there instead, {{ join.byCode.value ? 'type its code there.' : 'copy the link from the message and paste it there.' }}</p>
          <button type="submit" class="join-primary" :disabled="join.asking.value || !name.trim()">
            {{ join.asking.value ? 'Asking…' : join.forOwnPhone.value ? 'Add this phone' : 'Ask to join' }}
          </button>
        </form>
        <button v-if="join.byCode.value" class="join-secondary" @click="join.showInvite(null)">Use a different code</button>
      </template>

      <template v-else-if="join.step.value === 'waiting' && join.request.value">
        <h1 ref="heading" tabindex="-1" class="join-title">
          {{ join.request.value.forOwnPhone ? 'Approve this on your other phone' : join.request.value.inviterName ? `Waiting for ${join.request.value.inviterName} to approve` : 'Waiting for approval' }}
        </h1>
        <p class="join-text">{{ join.request.value.forOwnPhone ? 'Type this code there:' : 'They’ll ask you for this code, to be sure it’s you:' }}</p>
        <p class="join-code">{{ join.request.value.fingerprint }}</p>
        <p class="join-text">
          {{ join.request.value.forOwnPhone ? 'This screen moves on by itself.' : 'Let them know you’re waiting. You can close this and come back; it keeps your place.' }}
        </p>
        <p v-if="ipadCodeUnused" class="join-text" role="status">The iPad’s code hasn’t been used. If you still want to add that iPad once you’re in, scan its code again from RiseLight.</p>
        <p v-if="join.error.value" class="join-text" role="status">{{ join.error.value }}</p>
        <button class="join-secondary" @click="join.giveUp">{{ join.hasAnotherInvite.value ? 'Use the invitation I just opened instead' : 'Stop waiting' }}</button>
      </template>

      <template v-else-if="join.step.value === 'joined'">
        <h1 ref="heading" tabindex="-1" class="join-title">You’re in</h1>
        <p class="join-text">{{ besideApp ? `This ${here} can now see and hear the nursery.` : 'This phone can now see and hear the nursery.' }}</p>
        <p v-if="besideApp" class="join-text">{{ elsewhere }} To link one, tap <b>•••</b>, <b>People and invitations</b>, <b>Add another phone of mine</b> here, and type the code there. If that isn’t offered, ask the family for another invitation.</p>
        <NuxtLink to="/monitor/" class="join-primary">Watch the nursery</NuxtLink>
      </template>

      <template v-else-if="problem">
        <h1 ref="heading" tabindex="-1" class="join-title">{{ problem.title }}</h1>
        <p class="join-text">{{ problem.detail }}</p>
        <button class="join-primary" @click="join.showInvite(null)">Enter another code</button>
      </template>
    </div>
  </main>
</template>
