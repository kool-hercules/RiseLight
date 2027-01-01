import { ref } from 'vue'

/** The room of a notification that was just tapped, until the watching page opens it. */
export const tappedRoom = ref<{ id: string; displayName: string } | null>(null)
