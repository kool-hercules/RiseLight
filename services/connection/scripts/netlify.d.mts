export type Netlify = (method: string, path: string, body?: unknown) => Promise<{ status: number; content: any }>
export const NO_SIGN_IN: string
export function netlifySignIn(): string | null
export function netlifyApi(token: string): Netlify
export function said(status: number): string
