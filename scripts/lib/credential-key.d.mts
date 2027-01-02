export const newKey: (options?: { forTest?: boolean }) => string
export const hashWith: (key: string, text: string) => string
export const describeKey: (text: string) => { ok: boolean; text: string }
