import type { Netlify } from '../../services/connection/scripts/netlify.mjs'
export const KEY: string
export const KEY_ID: string
export interface PushKeyFile { id: string; key: string }
export function readKeyFile(name: string, text: string): PushKeyFile
export function storePushKey(netlify: Netlify, site: string, file: PushKeyFile, confirm: (id: string, unknown: string[]) => Promise<boolean>, alsoBuilds?: boolean): Promise<void>
