import { createApp, h } from 'vue'
import Monitor from '../../pages/monitor.vue'
import '../../assets/css/main.css'

// The watching page on its own; see viewer.ts.
Object.assign(window, { navigateTo: async () => undefined })
createApp(Monitor)
  .component('NuxtLink', (props: { to: string }, { slots }) => h('a', { href: props.to }, slots.default?.()))
  .mount('#app')
