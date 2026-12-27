/** Another tab put this device in a family first. It stays there: nothing replaces a family unasked. */
export class AlreadyInFamilyError extends Error {
  constructor () {
    super('This browser is already in a family.')
    this.name = 'AlreadyInFamilyError'
  }
}
