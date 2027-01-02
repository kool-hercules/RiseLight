import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// An iPad that keeps RiseLight on its Home Screen knows it by this: a changed
// id, name, scope or address would make it another app, with empty storage.

const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'))
const png = (path: string) => {
  const file = readFileSync(path)
  return { size: file.readUInt32BE(16), square: file.readUInt32BE(16) === file.readUInt32BE(20), opaque: file[25] === 2 }
}

describe('the icons', () => {
  it('leave alone what a saved Home Screen icon is known by', () => {
    expect(manifest).toMatchObject({ id: '/', start_url: '/', scope: '/', name: 'RiseLight', short_name: 'RiseLight', display: 'standalone' })
  })

  it('exist at the size the manifest and the page say, and are opaque', () => {
    for (const { src, sizes } of manifest.icons) expect(png(`public${src}`), src).toEqual({ size: parseInt(sizes), square: true, opaque: true })
    expect(png('public/apple-touch-icon.png')).toEqual({ size: 180, square: true, opaque: true })
  })

  // One missing file, and the worker keeps none of them for the night.
  it('the offline worker asks for no file that isn’t there', () => {
    const list = readFileSync('public/sw.js', 'utf8').match(/CORE_SHELL_URLS = \[([^\]]+)\]/)![1]
    const files = [...list.matchAll(/'(\/[^']+)'/g)].map(match => match[1])
    expect(files).toContain('/icons/icon-192.png')
    for (const file of files) expect(existsSync(`public${file}`), file).toBe(true)
  })

  it('come in light, dark and tinted in the app', () => {
    const folder = 'ios/App/App/Assets.xcassets/AppIcon.appiconset'
    const { images } = JSON.parse(readFileSync(`${folder}/Contents.json`, 'utf8'))
    expect(images.map((image: { appearances?: { value: string }[] }) => image.appearances?.[0].value ?? 'light')).toEqual(['light', 'dark', 'tinted'])
    for (const image of images) expect(png(`${folder}/${image.filename}`)).toEqual({ size: 1024, square: true, opaque: true })
  })
})
