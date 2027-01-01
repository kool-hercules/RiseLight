import type { SignInProvider } from '../types/monitor'

export const PROVIDER_LABEL: Record<SignInProvider, string> = { google: 'Google', apple: 'Apple' }

/** Where to take back what Apple itself remembers: we keep nothing that could do it for them. */
export const APPLE_REVOKE_URL = 'https://support.apple.com/102571'

const SIGN_IN_ORIGINS: Record<SignInProvider, string> = { google: 'https://accounts.google.com', apple: 'https://appleid.apple.com' }
/** Nobody is ever sent anywhere else to sign in. */
export const isSignInUrl = (provider: SignInProvider, url: string): boolean => {
  try {
    return new URL(url).origin === SIGN_IN_ORIGINS[provider]
  } catch {
    return false
  }
}

/** What the family's list calls a device that signed in: nobody is asked for a name. */
export const deviceNameFor = ({ userAgent, maxTouchPoints }: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>, phone: boolean): string => {
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1 && !phone)) return 'iPad'
  if (/iPhone|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && phone)) return 'iPhone'
  if (/Android/.test(userAgent)) return phone ? 'Android phone' : 'Android tablet'
  return /Macintosh/.test(userAgent) ? 'Mac' : /Windows/.test(userAgent) ? 'Windows computer' : 'Computer'
}
