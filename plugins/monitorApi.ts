import { configureMonitorApi } from '../utils/monitorApi'

export default defineNuxtPlugin(() => {
  configureMonitorApi(useRuntimeConfig().public.monitorApiBase as string)
})
