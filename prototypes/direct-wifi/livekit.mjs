// A throwaway local LiveKit server with keys made up for this run.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lanAddress } from './server.mjs'

export const startLiveKit = async ({ port }) => {
  const apiKey = 'prototype'
  const apiSecret = randomBytes(32).toString('hex')
  let child
  const start = async () => {
    child = spawn('livekit-server', ['--bind', '0.0.0.0', '--node-ip', lanAddress(), '--config-body', JSON.stringify({
      port, keys: { [apiKey]: apiSecret }, rtc: { tcp_port: port + 1, udp_port: port + 2, use_external_ip: false }, logging: { level: process.env.LIVEKIT_LOG ?? 'error' }
    })], { stdio: ['ignore', 'ignore', 'inherit'] })
    let failed = null
    child.on('error', error => { failed = error })
    for (let tries = 0; tries < 100; tries++) {
      if (failed) throw new Error(`livekit-server did not start (brew install livekit): ${failed.message}`)
      if (await fetch(`http://127.0.0.1:${port}`).then(r => r.ok, () => false)) return
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error('livekit-server did not answer')
  }
  await start()
  return { apiKey, apiSecret, port, start, kill: () => child.kill('SIGKILL') }
}
