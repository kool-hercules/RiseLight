<script setup lang="ts">
// Safari's website settings, in the two shapes iPads have. Drawn here, in
// colours as dim as the screen around them.
const site = location.hostname
const rows = [['Camera', 'Allow'], ['Microphone', 'Allow'], ['Location', 'Ask']] as const
</script>

<template>
  <div class="steps" data-testid="safari-steps">
    <ol>
      <li>Tap the page button beside the address.
        <div class="picture picture--bar" role="img" aria-label="The page button is at the left end of the address bar.">
          <span class="page-button"><svg viewBox="0 0 20 18" aria-hidden="true"><rect x="2" y="1.5" width="16" height="10" rx="2" /><path d="M2 16h16" /></svg></span>
          <span class="address">{{ site }}</span>
        </div>
      </li>
      <li>If you see <b>Website Settings</b>, tap it. If not, look below “Tab actions”.</li>
      <li>Set <b>Camera</b> and <b>Microphone</b> to <b>Allow</b>.
        <div class="sheets">
          <figure v-for="older in [false, true]" :key="String(older)">
            <figcaption>{{ older ? 'Older iPads' : 'Newer iPads' }}</figcaption>
            <div class="picture" role="img" :aria-label="older ? 'A Page Menu with Done at the top right, and the website settings below Tab actions.' : 'A sheet with a blue check at the top right.'">
              <p class="sheet-top">
                <b>{{ older ? 'Page Menu' : `Settings for ${site}` }}</b>
                <span v-if="older" class="done">Done</span>
                <span v-else class="check"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.500l3 3 6-7" /></svg></span>
              </p>
              <template v-if="older">
                <p class="faint">Tab actions</p>
                <p class="blank" />
              </template>
              <p class="faint">{{ older ? `Website settings for ${site}` : `Allow ${site} to access` }}</p>
              <p v-for="[name, value] in rows" :key="name" class="row" :class="{ 'row--other': value !== 'Allow' }"><span>{{ name }}</span><span>{{ value }}</span></p>
            </div>
          </figure>
        </div>
      </li>
      <li>Tap the <b>blue check</b>, or <b>Done</b>.</li>
    </ol>
  </div>
</template>

<style scoped>
.steps { text-align: left; }
ol { list-style: decimal; padding-left: 1.25rem; display: grid; gap: 0.625rem; }
.sheets { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: 0.625rem; margin: 0.375rem 0 0 -1.25rem; }
figure { min-width: 0; }
figcaption { font-size: 0.75rem; margin-bottom: 0.25rem; }
.picture { border: 1px solid #4b5563; border-radius: 0.625rem; background: #111827; color: #9ca3af; padding: 0.5rem 0.625rem; font-size: 0.6875rem; line-height: 1.35; overflow-wrap: anywhere; text-shadow: none; }
.picture--bar { display: flex; align-items: center; gap: 0.5rem; margin-top: 0.375rem; padding: 0.3rem 0.5rem; border-radius: 999px; }
.page-button { display: grid; place-items: center; width: 1.75rem; height: 1.75rem; flex-shrink: 0; border: 2px solid #b45309; border-radius: 50%; }
.page-button svg { width: 0.9rem; }
svg { fill: none; stroke: #7da2dd; stroke-width: 1.800; stroke-linecap: round; stroke-linejoin: round; }
.address { flex: 1; min-width: 0; text-align: center; padding-right: 1.75rem; }
.sheet-top { display: flex; align-items: center; justify-content: space-between; gap: 0.375rem; color: #d1d5db; }
.check { display: grid; place-items: center; width: 1.25rem; height: 1.25rem; flex-shrink: 0; border-radius: 50%; background: #1d4ed8; }
.check svg { width: 0.75rem; stroke: #d1d5db; stroke-width: 2.200; }
.done { color: #7da2dd; font-weight: 600; }
.faint { margin-top: 0.375rem; font-size: 0.625rem; }
.blank { height: 0.75rem; margin-top: 0.25rem; border-radius: 0.25rem; background: #1f2937; }
.row { display: flex; justify-content: space-between; gap: 0.5rem; margin-top: 0.25rem; padding: 0.2rem 0.4rem; border-radius: 0.3rem; background: #1f2937; color: #d1d5db; }
.row span:last-child { color: #7da2dd; font-weight: 700; }
.row--other { opacity: 0.5; }
</style>
