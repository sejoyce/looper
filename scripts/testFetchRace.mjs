import { fetchStreetGraph } from '../src/lib/osm.js'

function mock(handler) {
  const hits = []
  globalThis.fetch = (url) => { hits.push(url); return Promise.resolve(handler(url)) }
  return hits
}
const okBody = (tag) => ({ ok: true, status: 200, text: async () => JSON.stringify({ elements: [{ id: tag }] }) })

// 1. Healthy first server: exactly one request is made (no hedging / racing).
let hits = mock(() => okBody('x'))
await fetchStreetGraph(39.1, -75.1, 1000)
if (hits.length !== 1) throw new Error('expected a single request, got ' + hits.length)

// 2. First server returns 502: falls through to the next, one at a time.
hits = mock((url) => (url.startsWith('https://overpass-api.de') ? { ok: false, status: 502, text: async () => '' } : okBody('second')))
const d = await fetchStreetGraph(39.2, -75.2, 1000)
if (hits.length !== 2 || d.elements[0].id !== 'second') throw new Error('should fall through after 502: ' + hits.length)

// 3. XML error page reports the server's reason.
mock(() => ({ ok: true, status: 200, text: async () => '<osm><remark> runtime error: Query timed out </remark></osm>' }))
try { await fetchStreetGraph(39.3, -75.3, 1000); throw new Error('should fail') }
catch (e) { if (!/Query timed out/.test(e.message)) throw new Error('reason not surfaced: ' + e.message) }

// 4. No request is ever cancelled by the client (no abort signal passed).
let sawSignal = false
globalThis.fetch = (url, opts) => { if (opts && opts.signal) sawSignal = true; return Promise.resolve(okBody('y')) }
await fetchStreetGraph(39.4, -75.4, 1000)
if (sawSignal) throw new Error('requests must not carry an abort signal')
console.log('PASS: single sequential Overpass request, falls through on errors, never cancelled')
