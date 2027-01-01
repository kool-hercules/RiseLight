import { microphoneLevel } from '../direct/microphoneLevel'

const LOOK_MS = 250

/**
 * Whether the microphone that this connection sends gives anything now: a working
 * one always does, however quiet the room. False where the browser can't tell.
 */
export const isMicrophoneAlive = async (sender: Pick<RTCRtpSender, 'getStats'>): Promise<boolean> => {
  const before = microphoneLevel(await sender.getStats(), null)
  await new Promise(resolve => setTimeout(resolve, LOOK_MS))
  return (microphoneLevel(await sender.getStats(), before.energy).level ?? 0) > 0
}
