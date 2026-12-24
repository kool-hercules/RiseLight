// Runs inside the browser containers: Chromium with a pretend camera and
// microphone, which the tests drive from outside.
const { chromium } = require('/usr/lib/node_modules/playwright')

chromium.launchServer({
  host: '0.0.0.0',
  port: 4399,
  wsPath: '/lab',
  args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-video-capture=/lab/night.y4m',
    '--use-file-for-fake-audio-capture=/lab/night.wav', '--autoplay-policy=no-user-gesture-required', '--unsafely-treat-insecure-origin-as-secure=http://10.77.0.20:4310'
  ]
}).then(() => console.log('browser ready'))
