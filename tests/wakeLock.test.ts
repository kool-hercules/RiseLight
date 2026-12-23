// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { useWakeLock } from '../composables/useWakeLock'

// A scriptable navigator.wakeLock: each request() waits until the test grants
// it, so the request/release races can be replayed in any order.
class FakeSentinel extends EventTarget {
  released = false
  release = vi.fn(async () => {
    this.released = true
    this.dispatchEvent(new Event('release'))
  })
}

const fakeWakeLock = () => {
  const requests: Array<(sentinel: FakeSentinel) => void> = []
  const sentinels: FakeSentinel[] = []
  const api = {
    request: vi.fn(() => new Promise<FakeSentinel>(resolve => {
      requests.push(resolve)
    }))
  }
  const grant = async (index = requests.length - 1) => {
    const sentinel = new FakeSentinel()
    sentinels.push(sentinel)
    requests[index](sentinel)
    await flush()
    return sentinel
  }
  const held = () => sentinels.filter(sentinel => !sentinel.released)
  return { api, grant, held, sentinels }
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve()
  }
  await nextTick()
}

let lock: ReturnType<typeof fakeWakeLock>

beforeEach(() => {
  lock = fakeWakeLock()
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: lock.api })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
})

afterEach(() => {
  Reflect.deleteProperty(navigator, 'wakeLock')
})

const mountWakeLock = (initial: boolean) => {
  const active = ref(initial)
  let api!: ReturnType<typeof useWakeLock>
  const wrapper = mount(defineComponent({
    setup() {
      api = useWakeLock(active)
      return () => null
    }
  }))
  return { active, api, wrapper }
}

describe('useWakeLock', () => {
  it('holds the lock while active and releases it when inactive', async () => {
    const { active, api, wrapper } = mountWakeLock(true)
    await lock.grant()
    expect(api.held.value).toBe(true)
    active.value = false
    await flush()
    expect(api.held.value).toBe(false)
    expect(lock.held()).toHaveLength(0)
    wrapper.unmount()
  })

  it('lets go of a lock granted after the light was turned off', async () => {
    const { active, api, wrapper } = mountWakeLock(true)
    active.value = false
    await flush()
    await lock.grant()
    expect(api.held.value).toBe(false)
    expect(lock.held()).toHaveLength(0)
    wrapper.unmount()
  })

  it('lets go of a lock granted after unmount', async () => {
    const { wrapper } = mountWakeLock(true)
    wrapper.unmount()
    await flush()
    await lock.grant()
    expect(lock.held()).toHaveLength(0)
  })

  it('sends one request at a time, however often it is asked', async () => {
    const { api, wrapper } = mountWakeLock(true)
    void api.acquire()
    void api.acquire()
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(lock.api.request).toHaveBeenCalledTimes(1)
    await lock.grant()
    expect(lock.held()).toHaveLength(1)
    wrapper.unmount()
  })

  it('off then on while a request is pending still ends up holding exactly one lock', async () => {
    const { active, api, wrapper } = mountWakeLock(true)
    active.value = false
    await flush()
    active.value = true
    await flush()
    // The first grant is stale (a release happened after it was asked for).
    await lock.grant(0)
    expect(lock.sentinels[0].released).toBe(true)
    // ...so a fresh request goes out, and that one is kept.
    expect(lock.api.request).toHaveBeenCalledTimes(2)
    await lock.grant(1)
    expect(api.held.value).toBe(true)
    expect(lock.held()).toHaveLength(1)
    wrapper.unmount()
    await flush()
    expect(lock.held()).toHaveLength(0)
  })

  it('re-acquires after the OS drops the lock and the page is visible again', async () => {
    const { api, wrapper } = mountWakeLock(true)
    const first = await lock.grant()
    await first.release()
    expect(api.held.value).toBe(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    await lock.grant()
    expect(api.held.value).toBe(true)
    wrapper.unmount()
  })

  it('reports unsupported and does nothing without the API', () => {
    Reflect.deleteProperty(navigator, 'wakeLock')
    const { api, wrapper } = mountWakeLock(true)
    expect(api.supported.value).toBe(false)
    expect(api.held.value).toBe(false)
    wrapper.unmount()
  })
})
