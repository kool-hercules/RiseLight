import { ref } from 'vue'

/** This device is leaving its family: every room was stopped for that, and must not be started again meanwhile. */
export const leavingFamily = ref(false)
