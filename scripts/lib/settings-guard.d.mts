type Env = Record<string, string | undefined>
/** Netlify's word about a deploy. Anything may be missing. */
export type DeployFacts = { context?: string; published?: boolean } | null | undefined
export const TEST_DATABASE: string
export const NO_LIVEKIT: string
export const TEST_SERVICE: string
export function notTestValues(env: Env): string[]
export function testValues(env: Env): string[]
export function siteKind(deploy: DeployFacts, env: Env): 'live' | 'test'
export function settingsProblem(deploy: DeployFacts, env: Env): { refuse: boolean; text: string } | null
