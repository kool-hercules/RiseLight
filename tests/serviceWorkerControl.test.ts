import { describe, expect, it, vi } from 'vitest'
import { whenServiceWorkerControls } from '../utils/serviceWorkerControl'

const fakeContainer = (controlled: boolean) => {
  const target = new EventTarget()
  return {
    controller: controlled ? ({} as ServiceWorker) : null,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    takeControl: () => target.dispatchEvent(new Event('controllerchange'))
  }
}

describe('whenServiceWorkerControls', () => {
  it('resolves at once with no worker support or when already controlled', async () => {
    await expect(whenServiceWorkerControls(undefined, 1000)).resolves.toBeUndefined()
    await expect(whenServiceWorkerControls(fakeContainer(true), 1000)).resolves.toBeUndefined()
  })

  it('waits for the worker to take control', async () => {
    vi.useFakeTimers()
    const container = fakeContainer(false)
    let done = false
    void whenServiceWorkerControls(container, 4000).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(done).toBe(false)
    container.takeControl()
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
    vi.useRealTimers()
  })

  it('gives up after the timeout so the picture still appears without a worker', async () => {
    vi.useFakeTimers()
    let done = false
    void whenServiceWorkerControls(fakeContainer(false), 4000).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(4000)
    expect(done).toBe(true)
    vi.useRealTimers()
  })
})
