<script setup lang="ts">
// Linked from the account settings, and what Google and Apple ask to be shown.
</script>

<template>
  <main class="join-page">
    <article class="join-card privacy">
      <h1 class="join-title">What RiseLight stores</h1>
      <h2>Night light</h2>
      <p>Its settings stay on the device.</p>
      <h2>Baby monitor</h2>
      <p>For your family: the names you give people, phones and rooms, what each person may do, when a phone was last seen, and a record of changes such as a phone that was added or removed.</p>
      <p>Picture and sound go live from the room to your phones, directly or through the video service LiveKit. RiseLight doesn’t record them.</p>
      <p>The site runs on Netlify and its database on Neon. To stop somebody guessing codes, the database also counts tries by internet address.</p>
      <h2>Signing in with Google or Apple</h2>
      <p>This is optional. RiseLight stores the ID that Google or Apple gives your account, which of the two it is, and when you connected it. It doesn’t store your email address, name or photo from them, and doesn’t use your account for anything but linking your phones.</p>
      <p>To delete it, tap <b>•••</b>, <b>Account</b>, <b>Disconnect and delete account</b>. If it is connected in two families, do that in each.</p>
      <NuxtLink to="/" class="join-secondary">Back to RiseLight</NuxtLink>
    </article>
  </main>
</template>

<style scoped>
.privacy h2 { @apply mt-4 font-medium; }
.privacy p { @apply mt-1 text-sm text-white/75; }
</style>
