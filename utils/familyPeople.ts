import type { FamilyDevice } from '../types/monitor'

export interface Person {
  /** The member's ID, or the device's own when the server didn't name one. */
  id: string
  name: string
  devices: FamilyDevice[]
  online: boolean
  canRemove: boolean
}

/** One entry per person, in the order their first device joined. */
export const groupByPerson = (devices: readonly FamilyDevice[]): Person[] => {
  const people = new Map<string, Person>()
  for (const device of devices) {
    const id = device.memberId ?? device.id
    const person = people.get(id)
    if (person) {
      person.devices.push(device)
      person.online ||= device.online
    } else {
      people.set(id, {
        id,
        name: device.memberName ?? device.displayName,
        devices: [device],
        online: device.online,
        canRemove: device.canRemoveMember === true
      })
    }
  }
  return [...people.values()]
}
