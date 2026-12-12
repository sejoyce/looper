import { haversine } from './geo.js'

// Turns the street graph into a list of lines for the "streets coming in"
// animation: one line per street segment (both directions collapsed),
// ordered outward from the start so the drawing ripples away from the
// address. Capped so the animation stays smooth on huge networks.
export function computeTraceLines(graph, startLat, startLon, maxLines = 5000) {
  const seen = new Set()
  const lines = []
  for (const edge of graph.edges.values()) {
    if (seen.has(edge.reverseKey)) continue
    seen.add(edge.key)
    const a = graph.nodes.get(edge.from)
    const b = graph.nodes.get(edge.to)
    if (!a || !b) continue
    const dist = haversine(startLat, startLon, (a.lat + b.lat) / 2, (a.lon + b.lon) / 2)
    lines.push({ pts: [[a.lat, a.lon], [b.lat, b.lon]], isTrail: !!edge.isTrail, dist })
  }
  lines.sort((x, y) => x.dist - y.dist)
  if (lines.length <= maxLines) return lines
  // Keep every nth line (preserving outward order) rather than truncating,
  // so the whole area still gets traced.
  const step = lines.length / maxLines
  const out = []
  for (let i = 0; i < maxLines; i++) out.push(lines[Math.floor(i * step)])
  return out
}
