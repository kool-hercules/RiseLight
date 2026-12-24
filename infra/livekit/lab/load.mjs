// Families at once against the lab server, and what they cost it.
//   node infra/livekit/lab/load.mjs [families ...]     default: 1 5 25
// Each family is a room with one nursery and two phones. "watching" is the
// busiest moment (both phones show the picture), "listening" is the night.
// The server is held to LAB_CPUS and LAB_MEMORY (1 CPU, 1 GB) by compose.lab.yaml.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compose, keys, run, sleep, tmp } from './lab.mjs'

const SECONDS = 25
const { LIVEKIT_API_KEY, LIVEKIT_API_SECRET } = keys()
const inside = (service, ...command) => run('docker', ['exec', compose('ps', '-q', service), ...command])
/** CPU time (µs), memory now (MB) and network bytes in and out. */
const reading = () => {
  const cpu = service => Number(/usage_usec (\d+)/.exec(inside(service, 'cat', '/sys/fs/cgroup/cpu.stat'))[1])
  const memory = service => Number(inside(service, 'cat', '/sys/fs/cgroup/memory.current')) / 1e6
  const network = inside('livekit', 'cat', '/proc/net/dev').split('\n').find(line => line.includes('eth0')).split(/[\s:]+/).filter(Boolean)
  return { at: Date.now(), cpu: cpu('livekit') + cpu('caddy'), memory: memory('livekit') + memory('caddy'), in: Number(network[1]), out: Number(network[9]) }
}

const family = (index, video) => run('docker', [
  'run', '-d', '--network', 'riselight-lab_lab', '--label', 'riselight-load',
  '-v', `${join(tmp, 'caddy/pki/authorities/local/root.crt')}:/ca.crt:ro`, '-e', 'SSL_CERT_FILE=/ca.crt',
  'livekit/livekit-cli:v3.0.2', 'perf', 'load-test', '--legacy-auth', '--url', 'wss://live.lab.test',
  '--api-key', LIVEKIT_API_KEY, '--api-secret', LIVEKIT_API_SECRET, '--room', `load-${index}`,
  ...(video ? ['--video-publishers', '1'] : []), '--audio-publishers', '1', '--subscribers', '2', '--duration', '10m'
])
const stopFamilies = () => {
  const running = run('docker', ['ps', '-aq', '--filter', 'label=riselight-load']).split('\n').filter(Boolean)
  if (running.length) run('docker', ['rm', '-f', ...running])
}

const rows = []
try {
  for (const families of (process.argv.slice(2).length ? process.argv.slice(2) : [1, 5, 25]).map(Number)) {
    for (const mode of ['listening', 'watching']) {
      stopFamilies()
      const containers = Array.from({ length: families }, (_, index) => family(index, mode === 'watching'))
      await sleep(8000 + families * 200)
      const from = reading()
      await sleep(SECONDS * 1000)
      const to = reading()
      // Ending early, so that each prints what its phones received.
      run('docker', ['kill', '-s', 'INT', ...containers])
      await sleep(2500)
      const logs = containers.map(id => run('docker', ['logs', id], { stdio: ['ignore', 'pipe', 'pipe'] }))
      const mbit = key => Number(((to[key] - from[key]) * 8 / (to.at - from.at) / 1000).toFixed(2))
      const row = {
        families, mode, cpuPercentOfOneCore: Number(((to.cpu - from.cpu) / (to.at - from.at) / 10).toFixed(1)),
        memoryMB: Math.round(to.memory), inMbit: mbit('in'), outMbit: mbit('out'), report: logs[0].split('\n').filter(line => /Total|Sub/.test(line)).slice(-4)
      }
      rows.push(row)
      console.log(JSON.stringify(row))
    }
  }
} finally {
  stopFamilies()
}
writeFileSync(join(tmp, 'load.json'), JSON.stringify(rows, null, 2))
