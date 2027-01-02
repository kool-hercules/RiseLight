/** What asking for a LiveKit token fails with where a family has none: it watches on the home Wi-Fi alone. */
export class HomeOnlyError extends Error {
  constructor() {
    super('This family watches on the home Wi-Fi')
  }
}

/**
 * Why a phone of such a family doesn't get to a room whose iPad is there. `full`: two phones are watching it already.
 * `notAllowed`: iOS keeps RiseLight from the home Wi-Fi, which only the iPhone app's native side can tell.
 */
export type OutOfReach = 'away' | 'full' | 'notAllowed'
