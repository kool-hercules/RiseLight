<script setup lang="ts">
import { computed, ref } from 'vue'
import type { FamilyDevice } from '../../types/monitor'
import { useSteady } from '../../composables/useCodeEntry'
import { useMonitorFamily } from '../../composables/useMonitorFamily'
import { describeMoment, ROLE_LABEL } from '../../utils/inviteChoices'
import { groupByPerson, type Person } from '../../utils/familyPeople'
import { stillWaits, waitText } from '../../utils/newDevice'
import { PROVIDER_LABEL } from '../../utils/signIn'

// Who can watch, one entry per person with their phones under them, so ending
// someone's access never leaves another of their phones watching unnoticed.
// Used by the monitor's family sheet and by settings.

const family = useMonitorFamily()
// On the nursery this list is above the cards where codes are typed.
const { shown, sync } = useSteady(() => family.devices.value)
const people = computed(() => groupByPerson(shown.value.filter(device => !device.revokedAt)))

/** What was tapped and needs a second tap: a person's or a device's ID. */
const confirming = ref<string | null>(null)

const roleLabel = (device: FamilyDevice): string => {
  if (device.role === 'monitor') return 'This nursery'
  const role = device.accessRole ? ROLE_LABEL[device.accessRole] : device.role === 'owner' ? 'Owner' : 'Can watch'
  return device.accessExpiresAt ? `${role} until ${describeMoment(device.accessExpiresAt, new Date())}` : role
}
const hasNoNursery = (person: Person): boolean => person.devices[0].nurseryNames?.length === 0
const detailOf = (person: Person): string => {
  const [first] = person.devices
  if (first.noDevice) return `${roleLabel(first)}, no phone linked${first.signsInWith ? `. ${PROVIDER_LABEL[first.signsInWith]} account connected` : ''}`
  if (person.devices.length > 1) return `${roleLabel(first)}, ${person.devices.length} phones`
  return first.displayName === person.name ? roleLabel(first) : `${roleLabel(first)}, ${first.displayName}`
}
const canRevoke = (device: FamilyDevice): boolean => !device.current && device.canRevoke !== false
const others = (person: Person, device: FamilyDevice): string => {
  const names = person.devices.filter(other => other.id !== device.id).map(other => other.displayName)
  return names.length === 1 ? `${names[0]} keeps` : `${names.join(' and ')} keep`
}

/** When this device may remove that person, if it still has to wait. */
const waitFor = (person: Person): string | undefined => {
  const until = person.canRemove ? person.devices[0].memberRemovableFrom : person.devices.length === 1 ? person.devices[0].removableFrom : undefined
  return stillWaits(until) ? until : undefined
}

const revoke = async (id: string): Promise<void> => {
  confirming.value = null
  await family.revoke(id)
  sync()
}
const remove = async (id: string): Promise<void> => {
  confirming.value = null
  await family.removePerson(id)
  sync()
}
</script>

<template>
  <ul class="space-y-2">
    <li v-for="person in people" :key="person.id" class="family-person">
      <div class="flex items-center gap-3">
        <span
          class="w-2 h-2 rounded-full shrink-0"
          :class="person.online ? 'bg-green-400' : 'bg-gray-600'"
          role="img"
          :aria-label="person.online ? 'Online' : 'Offline'"
        />
        <span class="flex-1 min-w-0">
          <span class="block text-sm truncate">{{ person.name }}</span>
          <span class="block text-xs text-gray-400 truncate">{{ detailOf(person) }}</span>
          <span v-if="hasNoNursery(person)" class="block text-xs text-amber-200">No nursery to watch: theirs was removed. Invite them again to give them another.</span>
        </span>
        <button
          v-if="person.canRemove"
          class="family-person__end"
          :aria-label="`Remove person: ${person.name}`"
          :disabled="family.busy.value"
          @click="confirming = person.id"
        >
          Remove person
        </button>
        <button
          v-else-if="person.devices.length === 1 && canRevoke(person.devices[0])"
          class="family-person__end"
          :aria-label="`Revoke ${person.devices[0].noDevice ? person.name : person.devices[0].displayName}`"
          :disabled="family.busy.value"
          @click="waitFor(person) ? confirming = person.id : revoke(person.devices[0].id)"
        >
          Revoke
        </button>
      </div>
      <div v-if="confirming === person.id && waitFor(person)" class="family-person__confirm" role="status" data-testid="device-waits">
        <p>{{ waitText(waitFor(person)!) }}</p>
        <button class="family-person__no" @click="confirming = null">OK</button>
      </div>
      <div v-else-if="confirming === person.id" class="family-person__confirm" role="group" :aria-label="`Remove ${person.name}?`">
        <p>Remove {{ person.name }}? {{ person.devices[0].noDevice ? 'Their account is disconnected' : person.devices.length > 1 ? `All ${person.devices.length} of their phones stop watching` : 'Their phone stops watching' }}, and they need a new invitation to come back.</p>
        <button class="family-person__yes" @click="remove(person.id)">Yes, remove</button>
        <button class="family-person__no" @click="confirming = null">Keep</button>
      </div>

      <ul v-if="person.devices.length > 1" class="mt-2 border-t border-white/10" :aria-label="`${person.name}’s phones`">
        <li v-for="device in person.devices" :key="device.id" class="pl-5">
          <div class="flex items-center gap-3 family-person__phone">
            <span class="flex-1 min-w-0 truncate text-sm text-gray-200">{{ device.displayName }}<span v-if="device.current" class="text-gray-400"> (this phone)</span></span>
            <span class="text-xs text-gray-400">{{ device.online ? 'Online' : '' }}</span>
            <button
              v-if="canRevoke(device)"
              class="family-person__end"
              :aria-label="`Revoke ${device.displayName}`"
              :disabled="family.busy.value"
              @click="confirming = device.id"
            >
              Revoke
            </button>
          </div>
          <div v-if="confirming === device.id && stillWaits(device.removableFrom)" class="family-person__confirm" role="status" data-testid="device-waits">
            <p>{{ waitText(device.removableFrom) }}</p>
            <button class="family-person__no" @click="confirming = null">OK</button>
          </div>
          <div v-else-if="confirming === device.id" class="family-person__confirm" role="group" :aria-label="`Revoke ${device.displayName}?`">
            <p>
              Only this phone stops. {{ others(person, device) }} access.
              {{ device.signsInWith ? `Their ${PROVIDER_LABEL[device.signsInWith]} account is disconnected too, so this phone can’t sign in again.` : '' }}
              {{ person.canRemove ? `To end it for ${person.name} completely, use Remove person.` : `To end it for ${person.name} completely, revoke each phone.` }}
            </p>
            <button class="family-person__yes" @click="revoke(device.id)">Revoke this phone</button>
            <button class="family-person__no" @click="confirming = null">Keep</button>
          </div>
        </li>
      </ul>
    </li>
  </ul>
</template>

<style scoped>
.family-person { @apply rounded-lg bg-gray-800/70 p-3; }
.family-person__phone { min-height: 44px; }
.family-person__end { @apply text-xs text-red-300 disabled:opacity-50 px-2 shrink-0; min-height: 44px; }
.family-person__confirm { @apply text-sm text-gray-200 pt-1; }
.family-person__yes { @apply text-sm font-medium text-red-300 pr-4; min-height: 44px; }
.family-person__no { @apply text-sm text-gray-200 px-2; min-height: 44px; }
</style>
