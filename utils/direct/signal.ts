import type { DeviceCredential } from '../../types/monitor'
import type { NurseryMessage, PhoneMessage, Signal } from './messages'

// Where the two ends find each other: the connection service
// (services/connection). Its sockets are not part of the app yet, so there is
// no signal, and without one every room uses LiveKit.

export interface OpenSignal<Out, In> extends Signal<Out, In> {
  close(): void
}

/** The nursery's line to its phones. `accessChanged`: someone may have lost their access. */
export const openNurserySignal = (
  _credential: DeviceCredential, _nurseryId: string, _accessChanged: () => void
): OpenSignal<NurseryMessage, PhoneMessage> | null => null

/** A phone's line to one nursery. */
export const openPhoneSignal = (
  _credential: DeviceCredential, _nurseryId: string
): OpenSignal<PhoneMessage, NurseryMessage> | null => null
