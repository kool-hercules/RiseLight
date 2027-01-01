// Whether something moves in a room, told from small grey pictures twice a second.
//
// Light is told from movement in three ways:
// - Each part of the picture is compared by its pattern, not its brightness. Light that
//   gets stronger or weaker, or a camera that adapts, scales a pattern and leaves it the same.
// - A lamp or a door changes shadows too, but only for a moment. Movement goes on.
// - A change in most of the picture at once is light, or the iPad itself being moved.
// A part that hardly ever stops (a fan, a curtain, a mobile) becomes usual after a few minutes,
// until it has been still for one. So a child that moves in one spot for longer, without such a
// pause, is told of at first and not again before it has lain still.
// In a room too dark to see anything it says so, and never that nothing moves.

export const MOTION_WIDTH = 160
export const MOTION_HEIGHT = 90
export const LOOK_MS = 500
const CELL = 10
const COLUMNS = MOTION_WIDTH / CELL
const CELLS = COLUMNS * (MOTION_HEIGHT / CELL)
/** How far apart the compared pictures are, in looks. Two distances, as rocking looks the same again after one of them. */
const APART = [3, 4]
const LONGEST = Math.max(...APART)
/** Least difference of a pattern that counts, in grey levels of 255. */
const LEAST = 2
/** And how far above the camera's noise. */
const ABOVE_NOISE = 2
/** The noise changes with the light, so only the last 20 seconds count. */
const NOISE_LOOKS = 40
/** A pattern this alike is the same one in another light. */
const ALIKE = 0.9
/** Fewer parts than this are a flicker, and more than this share of them is light. */
const FEWEST = 2
const MOST = CELLS / 2
/** So many moving looks within so many: about 4 seconds of movement within 10. One change alone lasts 5 looks. */
const MOVING = { looks: 12, of: 20 }
/** A part that moved for most of the last minutes is usual. */
const LEARNS = 1 / 600
const USUAL = 0.5
/** Still for this many looks, a minute, it is no longer usual: a fan doesn't pause for that long. */
const STILL = 120
/** Darker than this on average, nothing can be told. */
const DARK = 6
/** Nor with fewer parts than this in which there is more to see than the noise: a night light lights only its own corner. */
const READABLE = CELLS / 8

export const createMotionRule = () => {
  let frames: Float32Array[] = []
  let looks: boolean[] = []
  /** What half of the picture differs by at most, for the last looks: at its lowest, the camera's noise alone. */
  let halves: number[][] = []
  const busy = new Float32Array(CELLS)
  /** For how many looks each part has been still. */
  const still = new Uint32Array(CELLS)
  let dark = false

  /** Two pictures in one, which halves the noise. */
  const mean = (one: Float32Array, other: Float32Array): Float32Array => one.map((value, index) => (value + other[index]) / 2)

  /** For each part: how much of its pattern no change of light explains, and how alike the two are. */
  const compare = (now: Float32Array, before: Float32Array, cell: number): { left: number; alike: number; contrast: number } => {
    const from = Math.floor(cell / COLUMNS) * CELL * MOTION_WIDTH + (cell % COLUMNS) * CELL
    let [a, b, aa, bb, ab] = [0, 0, 0, 0, 0]
    for (let y = 0; y < CELL; y++) {
      for (let at = from + y * MOTION_WIDTH; at < from + y * MOTION_WIDTH + CELL; at++) {
        a += now[at]
        b += before[at]
        aa += now[at] * now[at]
        bb += before[at] * before[at]
        ab += now[at] * before[at]
      }
    }
    const n = CELL * CELL
    const [varA, varB, both] = [aa / n - (a / n) ** 2, bb / n - (b / n) ** 2, ab / n - (a / n) * (b / n)]
    const alike = varA > 0 && varB > 0 ? both / Math.sqrt(varA * varB) : 0
    const most = Math.max(varA, varB, 0)
    return { left: Math.sqrt(most * (1 - Math.max(0, alike) ** 2)), alike, contrast: Math.sqrt(most) }
  }

  const median = (values: number[]): number => values.sort((one, other) => one - other)[Math.floor(values.length / 2)]

  return {
    /** A picture of MOTION_WIDTH by MOTION_HEIGHT, 0 to 255, every LOOK_MS. */
    look: (grey: Float32Array): void => {
      frames = [...frames, grey].slice(-(LONGEST + 2))
      if (frames.length < LONGEST + 2) return
      const pair = (ago: number): Float32Array => mean(frames[LONGEST + 1 - ago], frames[LONGEST - ago])
      const now = pair(0)
      const compared = APART.map(ago => {
        const before = pair(ago)
        const parts = Array.from({ length: CELLS }, (_, cell) => compare(now, before, cell))
        return { parts, half: median(parts.map(part => part.left)) }
      })
      halves = [...halves, compared.map(({ half }) => half)].slice(-NOISE_LOOKS)
      const noises = APART.map((_, at) => halves.map(half => half[at]).sort((one, other) => one - other)[Math.floor(halves.length / 5)])
      const [{ parts }] = compared
      const brightness = now.reduce((sum, value) => sum + value, 0) / now.length
      const readable = parts.filter(part => part.contrast >= Math.max(LEAST, ABOVE_NOISE * noises[0])).length
      dark = brightness < DARK || readable < READABLE
      const changed = parts.map((_, cell) => compared.some(({ parts }, at) =>
        parts[cell].alike < ALIKE && parts[cell].left > Math.max(LEAST, ABOVE_NOISE * noises[at])))
      const count = changed.filter(Boolean).length
      const isLight = count > MOST
      const moving = changed.filter((is, cell) => is && busy[cell] < USUAL).length
      if (!isLight) {
        changed.forEach((is, cell) => {
          still[cell] = is ? 0 : still[cell] + 1
          busy[cell] = still[cell] >= STILL ? 0 : busy[cell] + ((is ? 1 : 0) - busy[cell]) * LEARNS
        })
      }
      looks = [...looks, !dark && !isLight && moving >= FEWEST].slice(-MOVING.of)
    },
    /** Nothing was seen for a while. What usually moves still holds. */
    forgetRecent: (): void => { [frames, looks, halves, dark] = [[], [], [], false] },
    moves: (): boolean => looks.filter(Boolean).length >= MOVING.looks,
    /** Too dark to tell. */
    dark: (): boolean => dark
  }
}
