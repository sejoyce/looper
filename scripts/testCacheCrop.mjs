import { cropStreets } from '../src/lib/streetCache.js'
import { buildGraph } from '../src/lib/graph.js'
import { haversine } from '../src/lib/geo.js'

// A 21x21 grid, ~100 m spacing, centered on (39.95, -75.16).
const N = 21, SP = 0.0009
const lat0 = 39.95, lon0 = -75.16
const elements = []
const id = (x, y) => y * N + x + 1
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++)
  elements.push({ type: 'node', id: id(x, y), lat: lat0 + (y - 10) * SP, lon: lon0 + (x - 10) * SP * 1.3 })
let w = 1000
for (let y = 0; y < N; y++) elements.push({ type: 'way', id: w++, nodes: Array.from({ length: N }, (_, x) => id(x, y)), tags: { highway: 'residential', name: 'R' + y } })
for (let x = 0; x < N; x++) elements.push({ type: 'way', id: w++, nodes: Array.from({ length: N }, (_, y) => id(x, y)), tags: { highway: 'residential', name: 'C' + x } })
const full = { elements }

const R = 300
const cropped = cropStreets(full, lat0, lon0, R)
const ways = cropped.elements.filter((e) => e.type === 'way')
const nodes = new Map(cropped.elements.filter((e) => e.type === 'node').map((n) => [n.id, n]))
if (ways.length >= 42 || ways.length === 0) throw new Error('crop should drop outer ways, kept ' + ways.length)
if (cropped.elements.length >= full.elements.length) throw new Error('crop did not shrink the data')
// every kept way must be intact (all of its nodes present) and touch the circle
for (const way of ways) {
  if (!way.nodes.every((n) => nodes.has(n))) throw new Error('kept way is missing nodes')
  if (!way.nodes.some((n) => haversine(lat0, lon0, nodes.get(n).lat, nodes.get(n).lon) <= R + 150)) throw new Error('kept a way far outside the circle')
}
// the center street must survive, a street ~1 km out must not
if (!ways.some((x) => x.tags.name === 'R10')) throw new Error('center street dropped')
if (ways.some((x) => x.tags.name === 'R0')) throw new Error('far street kept')
const g = buildGraph(cropped)
if (g.nodes.size === 0) throw new Error('cropped data does not build a graph')
console.log(`PASS: crop kept ${ways.length}/42 ways, ${cropped.elements.length}/${full.elements.length} elements, graph builds`)
