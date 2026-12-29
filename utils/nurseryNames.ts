// Names a nursery device gives itself, so two of them are told apart from the
// first minute. A browser can't read the iPad's own name. Short, easy to say
// out loud, and unlike each other at a glance across a room.
const ANIMALS = [
  'Bear', 'Fox', 'Owl', 'Whale', 'Tiger', 'Panda', 'Koala', 'Otter', 'Zebra', 'Duck', 'Lion', 'Moose',
  'Penguin', 'Rabbit', 'Turtle', 'Giraffe', 'Elephant', 'Hedgehog', 'Dolphin', 'Squirrel'
]

/** What every nursery was called before they named themselves. */
export const DEFAULT_NURSERY_NAME = 'Nursery'

export const isUnnamedNursery = (name: string): boolean => name.trim().toLowerCase() === DEFAULT_NURSERY_NAME.toLowerCase()

export const suggestNurseryName = (random: () => number = Math.random): string =>
  `${ANIMALS[Math.floor(random() * ANIMALS.length) % ANIMALS.length]} nursery`

/** A name no parent chose: every nursery's old one, or an animal it gave itself. */
export const isMadeUpName = (name: string): boolean =>
  isUnnamedNursery(name) || ANIMALS.some(animal => `${animal} nursery`.toLowerCase() === name.trim().toLowerCase())

// The name travels in the QR code's link after the `#`, which browsers never
// send to a server, so the phone can say which nursery it is about to link.
export const withNurseryName = (link: string, name: string | null): string => {
  if (!name) return link
  const url = new URL(link)
  url.hash = new URLSearchParams({ nursery: name }).toString()
  return url.toString()
}

/** The nursery's name in a scanned or opened link; null from an older nursery. */
export const nurseryNameIn = (link: string): string | null => {
  try {
    const name = new URLSearchParams(new URL(link.trim()).hash.slice(1)).get('nursery')?.trim().replace(/\s+/g, ' ')
    return name ? name.slice(0, 40) : null
  } catch {
    return null
  }
}

/** What leaving a family does to a phone. Without names it still says that every room goes. */
export const roomsLost = (names: readonly string[]): string => {
  if (!names.length) return 'stop showing every room in your family'
  const last = names[names.length - 1]
  return `stop showing ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${last}` : last}`
}
