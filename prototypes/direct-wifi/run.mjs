// Runs the prototype for real devices: node prototypes/direct-wifi/run.mjs
import { startLiveKit } from './livekit.mjs'
import { startServer } from './server.mjs'

const liveKit = await startLiveKit({ port: 17880 })
const server = await startServer({ ...liveKit, port: 17870, liveKitPort: liveKit.port })
console.log(`Enter these in the prototype app on both devices:\n  Mac address  ${server.host}\n  Code         ${server.code}\nCtrl+C stops it.`)
const stop = () => { server.close(); liveKit.kill(); process.exit() }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
