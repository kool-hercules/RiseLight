import { createApp } from 'vue'
import { createPinia } from 'pinia'
import HelpPopover from '../../components/HelpPopover.vue'
import NightLight from '../../components/NightLight.vue'
import ParentControls from '../../components/ParentControls.vue'
import SettingsPanel from '../../components/SettingsPanel.vue'
import Light from '../../pages/index.vue'
import '../../assets/css/main.css'

// The light on its own, with the real capture rules; see liveKit.ts.
const app = createApp(Light).use(createPinia())
// Nuxt finds these by itself.
for (const [name, component] of Object.entries({ HelpPopover, NightLight, ParentControls, SettingsPanel })) app.component(name, component)
app.mount('#app')
