import { fetchStreetGraph } from '../src/lib/osm.js'
const hits = []
globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
  hits.push(url)
  const bad = url.includes('overpass-api.de')
  const t = setTimeout(() => bad ? resolve({ ok: false, status: 502 }) : resolve({ ok: true, json: async () => ({ elements: [{ id: url }] }) }), 20)
  opts.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) })
})
const t0 = Date.now()
const [a, b] = await Promise.all([fetchStreetGraph(39.7, -75.5, 3000), fetchStreetGraph(39.7, -75.5, 2500)])
if (!a.elements[0].id.includes('kumi')) throw new Error('should fall through to next mirror: ' + a.elements[0].id)
if (a !== b) throw new Error('concurrent similar requests should share one download')
if (hits.length !== 2) throw new Error('expected 2 requests (502 then kumi), got ' + hits.length)
if (Date.now() - t0 > 500) throw new Error('too slow')
console.log('PASS: 502 falls through to next mirror immediately; similar requests share one download')
