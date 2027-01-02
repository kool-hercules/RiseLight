type Settings = Record<string, string>
export type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; content: any }>
export const TEST_PROJECT: RegExp
export class Refused extends Error {}
export function settingsToSend(parsed: Record<string, string | undefined>): Settings
export function findTestProject(api: Api, name: string | undefined, settings: Settings): Promise<{ id: string; variable: (key?: string) => string; there: string[] }>
export function deployTo(project: { id: string; name: string }, env?: Record<string, string | undefined>): void
export function sendSettings(api: Api, name: string | undefined, settings: Settings, say?: (text: string) => void): Promise<void>
