// Writes `<publish dir>/offline-files.json`: the build's id and every file in
// it, for the offline worker (public/sw.js), which saves a build whole before
// it lets it take over. Runs after `nuxt generate`.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const publicDir = process.argv[2] ?? '.output/public'
const { id } = JSON.parse(readFileSync(join(publicDir, '_nuxt/builds/latest.json'), 'utf8'))
if (!id || !readFileSync(join(publicDir, 'index.html'), 'utf8').includes(id)) {
  throw new Error('The start page does not carry the build id, so no iPad would ever save this build.')
}
const files = readdirSync(join(publicDir, '_nuxt'), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => `/${relative(publicDir, join(entry.parentPath ?? entry.path, entry.name))}`)
  // Names the newest build, whichever that is: not a file of this one.
  .filter(path => path !== '/_nuxt/builds/latest.json')
  .sort()
writeFileSync(join(publicDir, 'offline-files.json'), JSON.stringify({ build: id, files }))
console.log(`offline files: ${files.length} in build ${id}`)
