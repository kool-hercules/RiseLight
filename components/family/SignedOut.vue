<script setup lang="ts">
import { ref } from 'vue'

// The server refuses this phone: it was removed from its family. Nothing stored
// here is given up until one of these is tapped.
const emit = defineEmits<{ leave: [next: string] }>()
const noPhone = ref(false)
</script>

<template>
  <div class="signed-out" data-testid="signed-out">
    <div role="alert">
      <p class="text-xl font-semibold">This phone was signed out</p>
      <p class="mt-1 text-sm">Its access to your family ended, so it can’t watch or add an iPad.</p>
    </div>
    <template v-if="!noPhone">
      <p class="text-sm">On a phone that still shows your rooms, tap <b>•••</b>, <b>People and invitations</b>, <b>Add another phone of mine</b>.</p>
      <button class="signed-out__main" @click="emit('leave', '/link/')">Link this phone again</button>
      <button class="signed-out__other" @click="noPhone = true">None of my phones work</button>
    </template>
    <template v-else>
      <p class="text-sm">Is another adult’s phone still working? They can tap <b>•••</b>, <b>People and invitations</b>, and invite you.</p>
      <button class="signed-out__main" @click="emit('leave', '/join/')">I have an invitation</button>
      <p class="text-sm">If nobody’s phone works, start again. Your old rooms can’t be moved over, so each of their iPads needs setting up again.</p>
      <button class="signed-out__other" @click="emit('leave', '/link/#first')">Start again</button>
      <button class="signed-out__other" @click="noPhone = false">Back</button>
    </template>
  </div>
</template>

<style scoped>
.signed-out { @apply mx-auto flex w-full max-w-sm flex-col gap-2; }
.signed-out__main { @apply w-full rounded-full bg-blue-600 px-4 text-sm font-medium text-white; min-height: 48px; }
.signed-out__other { @apply w-full text-sm text-blue-300; min-height: 44px; }
</style>
