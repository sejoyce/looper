import { fetchStreetGraph } from '../src/lib/osm.js'
let calls = 0
globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
  calls++
  const slow = url.includes('overpass-api.de')
  const fail = url.includes('kumi')
  const t = setTimeout(() => fail ? resolve({ ok: false, status: 503 }) : resolve({ ok: true, json: async () => ({ elements: [{ id: url }] }) }), slow ? 300 : 20)
  opts.signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')) })
})
const t0 = Date.now()
const [a, b] = await Promise.all([fetchStreetGraph(39.7, -75.5, 3000), fetchStreetGraph(39.7, -75.5, 3000)])
const dt = Date.now() - t0
if (!a.elements[0].id.includes('private.coffee')) throw new Error('fastest mirror should win: ' + a.elements[0].id)
if (dt > 200) throw new Error('took too long ' + dt)
if (calls !== 3) throw new Error('expected 3 requests (deduped), got ' + calls)
console.log('PASS: race picks fastest, dedupes concurrent calls', dt + 'ms')
