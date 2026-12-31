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
      <p>The site runs on Netlify and its database on Neon. To stop somebody guessing codes, the database also counts tries by internet address. Those counts are deleted within about two days.</p>
      <p>For some families, a small service at Cloudflare calls the nursery device when somebody wants to watch, and helps phones on the home Wi-Fi connect to it directly. It gets the IDs of rooms and devices, and passes on what two devices need to find each other, such as their network addresses. It gets no names, picture or sound, and deletes the IDs within a day of their last use.</p>
      <h2>Signing in with Google or Apple</h2>
      <p>This is optional. RiseLight stores the ID that Google or Apple gives your account, which of the two it is, and when you connected it. Google may also send your name and picture, which RiseLight doesn’t read or keep, and it never asks for your email address. It doesn’t use your account for anything but linking your phones.</p>
      <p>A sign-in you don’t finish holds that ID for up to about a day.</p>
      <p>To delete it, tap <b>•••</b>, <b>Account</b>, <b>Disconnect and delete account</b>. If it is connected in two families, do that in each. Your family’s record of changes still says that a Google or Apple account was connected, and when, but not which one. It also says when you answered “That was me”.</p>
      <NuxtLink to="/" class="join-secondary">Back to RiseLight</NuxtLink>
    </article>
  </main>
</template>

<style scoped>
.privacy h2 { @apply mt-4 font-medium; }
.privacy p { @apply mt-1 text-sm text-white/75; }
</style>
