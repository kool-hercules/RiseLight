// What the server tells everyone in a nursery's live room, through the room's
// metadata (rooms.ts). Clients that don't know it ignore it.
export interface NurseryNews {
  displayName: string
  /** New each time somebody taps "Which iPad is this?". */
  identify?: string
  /** New each time what phones want to be told of may have changed: its device asks our server again. */
  notices?: string
}

export const parseNurseryNews = (metadata: string | undefined): NurseryNews | null => {
  try {
    const news = JSON.parse(metadata ?? '') as Partial<NurseryNews> | null
    if (typeof news?.displayName !== 'string' || !news.displayName) return null
    return {
      displayName: news.displayName,
      ...(typeof news.identify === 'string' ? { identify: news.identify } : {}),
      ...(typeof news.notices === 'string' ? { notices: news.notices } : {})
    }
  } catch {
    return null
  }
}
