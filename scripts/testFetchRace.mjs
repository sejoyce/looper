import { fetchStreetGraph } from '../src/lib/osm.js'
const hits = []
globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
  hits.push(url)
  const bad = url.startsWith('https://overpass-api.de')
  const t = setTimeout(() => bad ? resolve({ ok: false, status: 502 }) : resolve({ ok: true, text: async () => JSON.stringify({ elements: [{ id: url }] }) }), 20)
  opts.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) })
})
const t0 = Date.now()
const [a, b] = await Promise.all([fetchStreetGraph(39.7, -75.5, 3000), fetchStreetGraph(39.7, -75.5, 2500)])
if (!a.elements[0].id.includes('lz4')) throw new Error('should fall through to next mirror: ' + a.elements[0].id)
if (a !== b) throw new Error('concurrent similar requests should share one download')
if (hits.length !== 2) throw new Error('expected 2 requests (502 then lz4), got ' + hits.length)
if (Date.now() - t0 > 500) throw new Error('too slow')
console.log('PASS: 502 falls through to next mirror immediately; similar requests share one download')

// --- tiled download for a big area: merged + de-duplicated ---
import { planAreas } from '../src/lib/osm.js'
const tiles = planAreas(39.74, -75.55, 5000)
if (tiles.length !== 4) throw new Error('5 km radius should plan 4 tiles, got ' + tiles.length)
if (planAreas(39.74, -75.55, 3000).length !== 1) throw new Error('small area should be one query')
if (planAreas(39.74, -75.55, 16000).length !== 9) throw new Error('huge area should cap at 9 tiles')

hits.length = 0
globalThis.fetch = (url, opts) => new Promise((resolve) => {
  hits.push(url)
  const myId = 1000 + hits.length
  // every tile returns one shared element plus one unique to it
  resolve({ ok: true, text: async () => JSON.stringify({ elements: [{ type: 'node', id: 1 }, { type: 'node', id: myId }] }) })
})
const big = await fetchStreetGraph(39.74, -75.55, 5000)
if (hits.length !== 4) throw new Error('expected 4 tile requests, got ' + hits.length)
if (big.elements.length !== 5) throw new Error('expected 5 merged unique elements, got ' + big.elements.length)
console.log('PASS: big area split into 4 tiles and merged without duplicates')

// --- XML error page is reported with the server's reason ---
globalThis.fetch = () => Promise.resolve({ ok: true, text: async () => '<?xml version="1.0"?><osm><remark> runtime error: Query timed out </remark></osm>' })
try {
  await fetchStreetGraph(10, 10, 1000)
  throw new Error('should have failed')
} catch (e) {
  if (!/Query timed out/.test(e.message)) throw new Error('reason not surfaced: ' + e.message)
}
console.log('PASS: Overpass XML errors surface the real reason')
