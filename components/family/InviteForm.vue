<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CreateFamilyInvite, InviteRole } from '../../types/monitor'
import { INVITE_LIFETIMES, ROLE_HINT, ROLE_LABEL, sitterAccessEnd, sitterWindows, type SitterWindow } from '../../utils/inviteChoices'

const props = defineProps<{
  roles: readonly InviteRole[]
  nurseries: readonly { id: string; displayName: string }[]
  busy: boolean
}>()
const emit = defineEmits<{ submit: [invite: CreateFamilyInvite]; cancel: [] }>()

// Everyday choice first; admin last.
const ORDER: InviteRole[] = ['caregiver', 'sitter', 'admin']
const roles = computed(() => ORDER.filter(role => props.roles.includes(role)))

const openedAt = new Date()
const windows = sitterWindows(openedAt)
const label = ref('')
const role = ref<InviteRole>('caregiver')
const accessWindow = ref<SitterWindow>('tonight')
const customEnd = ref('')
const lifetime = ref<number>(86_400)
const everyNursery = ref(true)
const chosenNurseries = ref<string[]>([])
const problem = ref<string | null>(null)

const picksNurseries = computed(() => props.nurseries.length > 1 && role.value !== 'admin')

const submit = (): void => {
  problem.value = null
  const invite: CreateFamilyInvite = { kind: 'member', role: role.value, expiresInSeconds: lifetime.value }
  if (label.value.trim()) invite.label = label.value.trim()
  if (role.value === 'sitter') {
    const end = sitterAccessEnd(accessWindow.value, customEnd.value, new Date())
    if (!end) {
      problem.value = 'Pick a time in the future for their access to end.'
      return
    }
    invite.accessExpiresAt = end.toISOString()
  }
  if (picksNurseries.value && !everyNursery.value) {
    if (chosenNurseries.value.length === 0) {
      problem.value = 'Pick at least one nursery.'
      return
    }
    invite.nurseryIds = [...chosenNurseries.value]
  }
  emit('submit', invite)
}
</script>

<template>
  <form class="invite-form" aria-label="Invite someone" @submit.prevent="submit">
    <label class="invite-form__label" for="invite-label">Who is it for? <span class="invite-form__optional">Optional</span></label>
    <input id="invite-label" v-model="label" class="invite-form__input" maxlength="40" placeholder="Grandma" autocomplete="off">

    <fieldset class="invite-form__group">
      <legend class="invite-form__label">What can they do?</legend>
      <label v-for="item in roles" :key="item" class="invite-form__role" :class="{ 'invite-form__role--on': role === item }">
        <input v-model="role" type="radio" name="invite-role" :value="item" class="invite-form__radio">
        <span>
          <span class="block text-sm font-medium text-white">{{ ROLE_LABEL[item] }}</span>
          <span class="block text-xs text-gray-400">{{ ROLE_HINT[item] }}</span>
        </span>
      </label>
    </fieldset>

    <fieldset v-if="role === 'sitter'" class="invite-form__group">
      <legend class="invite-form__label">Access until</legend>
      <div class="invite-form__chips">
        <label v-for="item in windows" :key="item.id" class="invite-form__chip" :class="{ 'invite-form__chip--on': accessWindow === item.id }">
          <input v-model="accessWindow" type="radio" name="invite-window" :value="item.id" class="sr-only">{{ item.label }}
        </label>
      </div>
      <input v-if="accessWindow === 'custom'" v-model="customEnd" type="datetime-local" class="invite-form__input mt-2" aria-label="Access ends at">
    </fieldset>

    <fieldset v-if="picksNurseries" class="invite-form__group">
      <legend class="invite-form__label">Which nurseries?</legend>
      <label class="invite-form__check"><input v-model="everyNursery" type="checkbox"> All of them</label>
      <template v-if="!everyNursery">
        <label v-for="nursery in nurseries" :key="nursery.id" class="invite-form__check">
          <input v-model="chosenNurseries" type="checkbox" :value="nursery.id"> {{ nursery.displayName }}
        </label>
      </template>
    </fieldset>

    <fieldset class="invite-form__group">
      <legend class="invite-form__label">The invitation works for</legend>
      <div class="invite-form__chips">
        <label v-for="item in INVITE_LIFETIMES" :key="item.seconds" class="invite-form__chip" :class="{ 'invite-form__chip--on': lifetime === item.seconds }">
          <input v-model="lifetime" type="radio" name="invite-lifetime" :value="item.seconds" class="sr-only">{{ item.label }}
        </label>
      </div>
    </fieldset>

    <p v-if="problem" class="text-sm text-red-300 mt-3" role="alert">{{ problem }}</p>
    <div class="flex gap-2 mt-4">
      <button type="submit" class="invite-form__submit" :disabled="busy">{{ busy ? 'Making it…' : 'Make invitation' }}</button>
      <button type="button" class="control-button text-sm" @click="emit('cancel')">Cancel</button>
    </div>
  </form>
</template>

<style scoped>
.invite-form { @apply rounded-2xl bg-gray-800/70 border border-gray-700/60 p-4; }
.invite-form__label { @apply block text-sm font-medium text-white mb-2; }
.invite-form__optional { @apply text-xs font-normal text-gray-400; }
/* 16px, or iOS zooms the page when the field takes focus. */
.invite-form__input { @apply w-full rounded-lg border border-white/15 bg-black/30 px-3 text-base text-white outline-none focus:border-blue-400; min-height: 44px; color-scheme: dark; }
.invite-form__group { @apply mt-4 border-0 p-0 min-w-0; }
.invite-form__role { @apply flex items-start gap-3 rounded-lg border border-white/10 p-3 mb-2 cursor-pointer; }
.invite-form__role--on { @apply border-blue-400 bg-blue-500/10; }
.invite-form__radio { @apply mt-1 shrink-0; accent-color: #60a5fa; }
.invite-form__chips { @apply flex flex-wrap gap-2; }
.invite-form__chip { @apply inline-flex items-center rounded-lg border border-white/15 px-3 text-sm text-gray-200 cursor-pointer; min-height: 44px; }
.invite-form__chip--on { @apply border-blue-400 bg-blue-500/20 text-white; }
.invite-form__chip:focus-within { outline: 2px solid #93c5fd; outline-offset: 2px; }
.invite-form__check { @apply flex items-center gap-2 text-sm text-gray-200; min-height: 44px; accent-color: #60a5fa; }
.invite-form__submit { @apply flex-1 bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-60; min-height: 44px; }
</style>
