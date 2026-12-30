<script setup lang="ts">
// For somebody whose own phones are all out of their family.
const emit = defineEmits<{ go: [next: '/join/' | '/link/#first']; back: [] }>()
</script>

<template>
  <div class="no-phone">
    <p class="text-sm">Is another adult’s phone still working? They can tap <b>•••</b>, <b>People and invitations</b>, and invite you.</p>
    <button class="no-phone__main" @click="emit('go', '/join/')">I have an invitation</button>
    <p class="text-sm">If nobody’s phone works, start again. Your old rooms can’t be moved over, so each of their iPads needs setting up again.</p>
    <button class="no-phone__other" @click="emit('go', '/link/#first')">Start again</button>
    <button class="no-phone__other" @click="emit('back')">Back</button>
  </div>
</template>

<style scoped>
.no-phone { @apply flex flex-col gap-2; }
.no-phone__main { @apply w-full rounded-full bg-blue-600 px-4 text-sm font-medium text-white; min-height: 48px; }
.no-phone__other { @apply w-full text-sm text-blue-300; min-height: 44px; }
</style>
