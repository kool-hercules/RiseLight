<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import NoPhoneWorks from './NoPhoneWorks.vue'

// An iPad's code was opened where nobody watches a room yet, by somebody who
// does elsewhere. Says nothing about any family: this phone has no rights to one.
const emit = defineEmits<{ go: [next: string]; back: [] }>()
const inApp = Capacitor.isNativePlatform()
const noPhone = ref(false)
const heading = ref<HTMLElement | null>(null)
onMounted(() => heading.value?.focus({ preventScroll: true }))
</script>

<template>
  <div data-testid="not-linked">
    <h1 ref="heading" tabindex="-1" class="join-title">{{ inApp ? 'This app isn’t linked to a family' : 'This browser isn’t linked to a family' }}</h1>
    <NoPhoneWorks v-if="noPhone" class="text-center" @go="next => emit('go', next)" @back="noPhone = false" />
    <template v-else>
      <p class="join-text">Scan the iPad’s code with what you already watch on: {{ inApp ? 'your browser' : 'the RiseLight app, another browser' }}, or another phone.</p>
      <p class="join-text">Or link this one. Where you see your rooms, tap <b>•••</b>, <b>People and invitations</b>, <b>Add another phone of mine</b>.</p>
      <button class="join-primary" @click="emit('go', '/link/')">Scan or type that code</button>
      <button class="join-secondary" @click="noPhone = true">None of my phones work</button>
      <button class="join-secondary" @click="emit('back')">Back</button>
    </template>
  </div>
</template>
