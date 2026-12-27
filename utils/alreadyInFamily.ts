/** Another tab put this device in a family first. It stays there: nothing replaces a family unasked. */
export class AlreadyInFamilyError extends Error {
  constructor () {
    super('This browser is already in a family.')
    this.name = 'AlreadyInFamilyError'
  }
}

/** The stored setup could not be read, so there may be a family there: nothing is written over it. */
export class UnreadableSetupError extends Error {
  constructor () {
    super('Could not read this device’s setup. Try again.')
    this.name = 'UnreadableSetupError'
  }
}
