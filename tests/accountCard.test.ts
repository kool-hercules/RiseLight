// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getAccount: vi.fn(), disconnectAccount: vi.fn(), revokeFamilyDevice: vi.fn(), undoConnection: vi.fn(), confirmConnection: vi.fn() }))
const begin = vi.hoisted(() => vi.fn())
const refresh = vi.hoisted(() => vi.fn())
const here = vi.hoisted(() => ({ canSignIn: true }))
vi.mock('../utils/monitorApi', async original => ({ ...await original<typeof import('../utils/monitorApi')>(), ...api }))
vi.mock('../composables/useAccountSignIn', () => ({ canSignInHere: () => here.canSignIn, useAccountSignIn: () => ({ begin }) }))
vi.mock('../composables/useNurseries', () => ({ useNurseries: () => ({ list, refreshNow: refresh }) }))

import { shallowRef } from 'vue'
import AccountCard from '../components/family/AccountCard.vue'
import NewConnectionNotice from '../components/family/NewConnectionNotice.vue'
import { MonitorApiError } from '../utils/monitorApi'
import { nextAddition, noteConnectedHere } from '../utils/newConnections'

const list = shallowRef<unknown>(null)

const credential = { deviceId: 'd1', secret: 's', role: 'owner' as const, monitorId: 'm', householdId: 'h', displayName: 'Phone' }
const devices = [
  { id: 'd1', displayName: 'Phone', lastSeenAt: null, current: true },
  { id: 'd2', displayName: 'Old phone', lastSeenAt: null, current: false }
]
const connected = (provider: string) => ({ providers: ['google', 'apple'], connected: { provider, since: '2026-12-01T12:00:00Z' }, devices })
const none = { providers: ['google'], connected: null, devices }
const show = async (component: typeof AccountCard | typeof NewConnectionNotice) => {
  const wrapper = mount(component as typeof AccountCard, { props: { credential }, global: { stubs: { NuxtLink: { template: '<a><slot /></a>' } } } })
  await flushPromises()
  const tap = async (label: string) => {
    const button = wrapper.findAll('button').find(item => item.text() === label)
    if (!button) throw new Error(`No button "${label}" in: ${wrapper.text()}`)
    await button.trigger('click')
    await flushPromises()
  }
  return { wrapper, tap }
}

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  here.canSignIn = true
  refresh.mockResolvedValue(undefined)
  api.confirmConnection.mockResolvedValue({ done: true })
  list.value = null
})

describe('the account of a linked phone', () => {
  it('asks who somebody with more access is, and sends them to that phone', async () => {
    api.getAccount.mockResolvedValue(none)
    begin.mockResolvedValue([{ name: 'Alex', accessRole: 'owner', deviceNames: ['Alex’s iPhone'] }])
    const { wrapper, tap } = await show(AccountCard)
    await tap('Connect Google')
    expect(wrapper.text()).toContain('Alex’s iPhone')
    await tap('Yes, that’s me')
    expect(wrapper.text()).toContain('Connect that phone first')
    expect(begin).toHaveBeenCalledTimes(1)
  })

  it('goes on once they say it is somebody else', async () => {
    api.getAccount.mockResolvedValue(none)
    begin.mockResolvedValueOnce([{ name: 'Alex', accessRole: 'owner' }]).mockResolvedValueOnce(null)
    const { tap } = await show(AccountCard)
    await tap('Connect Google')
    await tap('No, that’s somebody else')
    expect(begin).toHaveBeenLastCalledWith('google', true)
  })

  it('promises a sign-in only where there is one', async () => {
    api.getAccount.mockResolvedValue(connected('google'))
    expect((await show(AccountCard)).wrapper.text()).toContain('On your next phone or browser, sign in')
    here.canSignIn = false
    expect((await show(AccountCard)).wrapper.text()).toContain('This app needs a code')
    api.getAccount.mockResolvedValue({ ...connected('google'), providers: [] })
    expect((await show(AccountCard)).wrapper.text()).not.toMatch(/sign in/i)
  })

  it('disconnects only after asking, and says where Apple still lists it', async () => {
    api.getAccount.mockResolvedValueOnce(connected('apple')).mockResolvedValue(none)
    api.disconnectAccount.mockResolvedValue({ accountDeleted: true })
    const { wrapper, tap } = await show(AccountCard)
    await tap('Disconnect and delete account')
    expect(api.disconnectAccount).not.toHaveBeenCalled()
    await tap('Disconnect and delete')
    expect(wrapper.text()).toContain('Disconnected and deleted')
    expect(wrapper.find('a[href="https://support.apple.com/102571"]').exists()).toBe(true)
  })

  it('says when another family keeps the account', async () => {
    api.getAccount.mockResolvedValueOnce(connected('google')).mockResolvedValue(none)
    api.disconnectAccount.mockResolvedValue({ accountDeleted: false })
    const { wrapper, tap } = await show(AccountCard)
    await tap('Disconnect and delete account')
    await tap('Disconnect and delete')
    expect(wrapper.text()).toContain('Another family still uses this account')
    expect(wrapper.text()).not.toContain('Disconnected and deleted')
  })

  it('removes a lost phone of one’s own, never this one', async () => {
    api.getAccount.mockResolvedValue(connected('google'))
    const { wrapper, tap } = await show(AccountCard)
    expect(wrapper.findAll('button').filter(button => button.text() === 'Remove')).toHaveLength(1)
    await tap('Remove')
    expect(wrapper.text()).toContain('disconnected too')
    await tap('Yes, remove')
    expect(api.revokeFamilyDevice).toHaveBeenCalledWith('d2', credential)
  })
})

describe('an account was connected', () => {
  const connection = { id: 7, provider: 'google', at: '2026-12-31T09:00:00Z', memberName: 'Alex', you: true, here: false, connected: true, letIn: [], nurseries: [], roles: [], changes: [] }
  const undone = { disconnected: true, stillLinked: [], nurseries: [], roles: [], noOwner: false }
  const attic = { id: 'attic', name: 'Attic', added: true, removable: true }
  const stranger = { name: 'Alex', devices: ['New phone', 'Laptop'], wholly: false, removable: true }
  const friend = { name: 'Friend', devices: ['Friend’s phone'], wholly: true, removable: true }
  const tell = (...connections: unknown[]) => { list.value = { newConnections: connections } }
  const open = async () => {
    const shown = await show(NewConnectionNotice)
    await shown.wrapper.find('button').trigger('click')
    await flushPromises()
    return shown
  }

  it('is said until it is answered on this phone', async () => {
    tell(connection)
    const { wrapper, tap } = await open()
    expect(wrapper.text()).toContain('It can link more phones')
    await tap('That was me')
    expect(wrapper.text()).toBe('')
    expect(api.confirmConnection).toHaveBeenCalledWith(7, credential)
    expect((await show(NewConnectionNotice)).wrapper.text()).toBe('')
  })

  it('is answered with whoever it names, and not for who comes in later', async () => {
    const named = { id: 8, listedIn: [7] }
    list.value = { newConnections: [{ ...connection, letIn: [stranger] }], newAdditions: [named, { id: 9 }] }
    const { tap } = await open()
    expect(nextAddition([named, { id: 9 }] as never)).toMatchObject({ id: 9 })
    await tap('That was me')
    expect(nextAddition([named] as never)).toBeNull()
    expect(nextAddition([named, { id: 9 }] as never)).toMatchObject({ id: 9 })
    expect(nextAddition([named, { id: 10, listedIn: [7] }] as never)).toMatchObject({ id: 10 })
  })

  it('looks again when it is opened, and names whom undoing removes', async () => {
    tell(connection)
    refresh.mockImplementationOnce(async () => tell({ ...connection, letIn: [stranger, friend] }))
    const { wrapper } = await open()
    expect(wrapper.findAll('[data-testid="undo-removes"] li').map(item => item.text()))
      .toEqual(['New phone, Laptop (Alex stays)', 'Friend (Friend’s phone)'])
  })

  it('is undone, and said again if somebody it let in is back', async () => {
    tell({ ...connection, connected: false, letIn: [stranger] })
    const { wrapper, tap } = await open()
    expect(wrapper.text()).toContain('still has access')
    api.undoConnection.mockResolvedValue(undone)
    refresh.mockRejectedValueOnce(new Error('offline'))
    await tap('Undo it')
    expect(api.undoConnection).toHaveBeenCalledWith(7, [], credential)
    expect(wrapper.text()).toContain('Undone. Check the list of phones too')
    await tap('OK')
    expect(wrapper.text()).toBe('')
    tell({ ...connection, connected: false, letIn: [stranger] })
    await flushPromises()
    expect(wrapper.text()).toContain('Google was connected to you')
  })

  it('never takes a refusal for done: it says who still has access', async () => {
    tell(connection)
    const { wrapper, tap } = await open()
    api.undoConnection.mockRejectedValueOnce(new MonitorApiError(409, 'No account is connected', 'not_connected'))
    refresh.mockImplementationOnce(async () => tell({ ...connection, connected: false, letIn: [stranger] }))
    await tap('Undo it')
    expect(wrapper.find('[role="alert"]').text()).toContain('This is who still has access')
    expect(wrapper.text()).toContain('New phone, Laptop')
    api.undoConnection.mockRejectedValueOnce(new Error('offline'))
    refresh.mockRejectedValueOnce(new Error('offline'))
    await tap('Undo it')
    expect(wrapper.find('[role="alert"]').text()).toContain('Couldn’t undo')
  })

  it('says whom this phone can’t remove', async () => {
    tell({ ...connection, connected: false, letIn: [{ ...friend, removable: false }] })
    const { wrapper } = await open()
    expect(wrapper.find('[data-testid="undo-leaves"]').text()).toContain('can’t remove Friend (Friend’s phone)')
    expect(wrapper.findAll('button').map(button => button.text())).toEqual(['That was me'])
  })

  it('removes a nursery device only once it is ticked, and stays while one is left', async () => {
    tell({ ...connection, nurseries: [attic, { ...attic, id: 'blue', name: 'Blue room', added: false }] })
    const { wrapper, tap } = await open()
    const nurseries = () => wrapper.find('[data-testid="undo-nurseries"]')
    expect(nurseries().text()).toContain('can let phones in and remove yours')
    expect(nurseries().findAll('label').map(label => label.text())).toEqual(['Remove “Attic”', 'Unlink the device that is in “Blue room” now (the room stays)'])
    expect(nurseries().findAll('input').map(input => (input.element as HTMLInputElement).checked)).toEqual([false, false])
    api.undoConnection.mockResolvedValueOnce({ ...undone, nurseries: [attic] })
    refresh.mockImplementationOnce(async () => tell({ ...connection, connected: false, nurseries: [attic] }))
    await tap('Undo it')
    expect(api.undoConnection).toHaveBeenLastCalledWith(7, [], credential)
    expect(wrapper.text()).toContain('Undone, except for what is listed below')
    // Nothing else is left to undo.
    expect(wrapper.findAll('button').map(button => button.text())).toEqual(['That’s fine'])
    await nurseries().find('input').setValue(true)
    api.undoConnection.mockResolvedValueOnce(undone)
    refresh.mockImplementationOnce(async () => tell())
    await tap('Undo it')
    expect(api.undoConnection).toHaveBeenLastCalledWith(7, ['attic'], credential)
    expect(wrapper.text()).toContain('Undone. Check')
  })

  it('says that another device took the place of an iPad, and to link that again', async () => {
    const taken = { ...connection, nurseries: [{ ...attic, name: 'Blue room', added: false }], changes: [{ kind: 'nursery_replaced', name: 'Blue room', to: null }] }
    tell(taken)
    const { wrapper, tap } = await open()
    expect(wrapper.find('[data-testid="undo-nurseries"]').text()).toContain('Another device took the place of the iPad in “Blue room”. That iPad is no longer linked.')
    expect(wrapper.find('[data-testid="undo-changes"]').exists()).toBe(false)
    // Not while that device is still there: it may be the family's own after all.
    api.undoConnection.mockResolvedValueOnce({ ...undone, nurseries: taken.nurseries })
    refresh.mockImplementationOnce(async () => tell({ ...taken, connected: false }))
    await tap('Undo it')
    expect(wrapper.find('[data-testid="undo-relink"]').exists()).toBe(false)
    await wrapper.find('[data-testid="undo-nurseries"] input').setValue(true)
    api.undoConnection.mockResolvedValueOnce(undone)
    refresh.mockImplementationOnce(async () => tell())
    await tap('Undo it')
    expect(wrapper.find('[data-testid="undo-relink"]').text()).toContain('“Blue room” has no iPad now. Link it again')
  })

  it('names whom it made owner or admin, and what else was done', async () => {
    tell({
      ...connection, connected: false, roles: [{ name: 'Nana', role: 'owner' }, { name: 'Uncle', role: 'admin' }],
      changes: [{ kind: 'member_removed', name: 'Aunt', to: null }, { kind: 'nursery_renamed', name: 'Blue', to: 'Den' }]
    })
    const { wrapper } = await open()
    const roles = wrapper.find('[data-testid="undo-roles"]').text()
    expect(roles).toContain('Nana was made the owner that way')
    expect(roles).toContain('Uncle was made an admin that way')
    expect(wrapper.findAll('[data-testid="undo-changes"] li').map(item => item.text())).toEqual(['Removed Aunt from the family', 'Renamed “Blue” to “Den”'])
  })

  it('says that the next phone becomes the owner when there is none', async () => {
    tell({ ...connection, letIn: [stranger] })
    const { wrapper, tap } = await open()
    api.undoConnection.mockResolvedValue({ ...undone, noOwner: true })
    refresh.mockImplementationOnce(async () => tell())
    await tap('Undo it')
    expect(wrapper.find('[data-testid="undo-done"]').text()).toContain('The next phone approved on the nursery device becomes the owner')
  })

  it('waits on the phone that just did it until that is opened again', async () => {
    tell({ ...connection, here: true })
    noteConnectedHere()
    const { wrapper } = await show(NewConnectionNotice)
    expect(wrapper.text()).toBe('')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    visibility.mockRestore()
    await flushPromises()
    expect(wrapper.text()).toContain('Google was connected')
  })

  it.each([{ letIn: [stranger] }, { nurseries: [attic] }])('but says at once whom it let in: %o', async named => {
    tell({ ...connection, here: true })
    noteConnectedHere()
    const { wrapper } = await show(NewConnectionNotice)
    expect(wrapper.text()).toBe('')
    tell({ ...connection, here: true, ...named })
    await flushPromises()
    expect(wrapper.text()).toContain('Google was connected')
  })
})
