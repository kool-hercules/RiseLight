// Resolves once the offline service worker controls this page, so anything
// fetched afterwards goes through it and is kept for an offline night. On the
// very first visit the page loads before the worker takes over; files fetched
// in that window are not cached until the next launch. Waiting closes that gap
// for files the page can load a moment late (like the kid picture).
//
// Never waits forever: with no worker (native shells, dev, unsupported
// browsers, a failed registration) it gives up after `timeoutMs`.

type ServiceWorkerLike = Pick<ServiceWorkerContainer, 'controller' | 'addEventListener' | 'removeEventListener'>

export const whenServiceWorkerControls = (
  container: ServiceWorkerLike | undefined,
  timeoutMs: number,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = globalThis
): Promise<void> => {
  if (!container || container.controller) {
    return Promise.resolve()
  }

  return new Promise(resolve => {
    const finish = () => {
      timers.clearTimeout(timer)
      container.removeEventListener('controllerchange', finish)
      resolve()
    }
    const timer = timers.setTimeout(finish, timeoutMs)
    container.addEventListener('controllerchange', finish)
  })
}
