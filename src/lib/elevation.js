// Elevation comes from Open-Meteo's free elevation API (up to 100 points per
// request, no key), with Open-Elevation as a fallback. Both public services
// rate-limit (HTTP 429), so this module is deliberately gentle:
//  - points are sampled coarsely (the underlying data is ~90 m resolution),
//  - results are cached by location, so re-generating or comparing routes
//    over the same streets doesn't ask again,
//  - requests go one at a time through a shared queue,
//  - a 429 is retried once after a short pause before falling back.
const OPEN_METEO = 'https://api.open-meteo.com/v1/elevation'
const OPEN_ELEVATION = 'https://api.open-elevation.com/api/v1/lookup'
const CHUNK_SIZE = 100

const cache = new Map() // "lat,lon" (4 decimals, ~11 m) -> meters
const keyOf = (p) => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}`
const pause = (ms) => new Promise((r) => setTimeout(r, ms))

let queue = Promise.resolve()
function enqueue(task) {
  const run = queue.then(task, task)
  queue = run.catch(() => {})
  return run
}

async function fromOpenMeteo(points) {
  const lat = points.map((p) => p.lat.toFixed(5)).join(',')
  const lon = points.map((p) => p.lon.toFixed(5)).join(',')
  const res = await fetch(`${OPEN_METEO}?latitude=${lat}&longitude=${lon}`)
  if (!res.ok) throw Object.assign(new Error(`Elevation service returned ${res.status}`), { status: res.status })
  const data = await res.json()
  if (!Array.isArray(data.elevation) || data.elevation.length !== points.length) throw new Error('Unexpected elevation response')
  return data.elevation
}

async function fromOpenElevation(points) {
  const res = await fetch(OPEN_ELEVATION, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locations: points.map((p) => ({ latitude: p.lat, longitude: p.lon })) }),
  })
  if (!res.ok) throw Object.assign(new Error(`Elevation service returned ${res.status}`), { status: res.status })
  const data = await res.json()
  return data.results.map((r) => r.elevation)
}

async function fetchChunk(points) {
  for (const source of [fromOpenMeteo, fromOpenElevation]) {
    try {
      return await source(points)
    } catch (err) {
      if (err.status === 429) {
        await pause(1500)
        try {
          return await source(points)
        } catch {
          // fall through to the next source
        }
      }
    }
  }
  throw new Error('No elevation source available')
}

// Fetches elevation (meters) for a list of {lat, lon} points. Returns an array
// aligned with the input; entries are `null` where no service could answer,
// so callers should tolerate gaps.
export function fetchElevations(points) {
  return enqueue(async () => {
    const results = points.map((p) => (cache.has(keyOf(p)) ? cache.get(keyOf(p)) : null))
    const missing = []
    const seen = new Set()
    points.forEach((p, i) => {
      const k = keyOf(p)
      if (results[i] == null && !seen.has(k)) {
        seen.add(k)
        missing.push(p)
      }
    })
    for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
      const chunk = missing.slice(i, i + CHUNK_SIZE)
      try {
        const elevations = await fetchChunk(chunk)
        chunk.forEach((p, idx) => {
          if (elevations[idx] != null) cache.set(keyOf(p), elevations[idx])
        })
      } catch {
        // Leave this chunk unknown; a partial profile still lets us report
        // a (slightly conservative) gain figure rather than none.
      }
    }
    return points.map((p) => (cache.has(keyOf(p)) ? cache.get(keyOf(p)) : null))
  })
}

// Builds an ordered list of {lat, lon} points along a route, thinned to
// roughly `intervalMeters` spacing - fine enough to catch real hills,
// coarse enough to keep the elevation API request small.
function decimateRoutePoints(graph, edgeKeys, intervalMeters = 50) {
  const points = []
  let sinceLast = Infinity
  edgeKeys.forEach((key, i) => {
    const edge = graph.edges.get(key)
    const from = graph.nodes.get(edge.from)
    const to = graph.nodes.get(edge.to)
    if (i === 0) points.push({ lat: from.lat, lon: from.lon })
    sinceLast += edge.distance
    if (sinceLast >= intervalMeters || i === edgeKeys.length - 1) {
      points.push({ lat: to.lat, lon: to.lon })
      sinceLast = 0
    }
  })
  return points
}

// Sums positive elevation deltas (climbing) and negative ones (descending)
// along a simple elevation profile. A small per-step threshold filters out
// sensor/data noise so tiny jitter in the elevation dataset isn't counted
// as real climbing.
function summarizeElevationProfile(elevations, noiseThresholdMeters = 1) {
  let gain = 0
  let loss = 0
  let prev = null
  for (const e of elevations) {
    if (e == null) continue
    if (prev != null) {
      const delta = e - prev
      if (delta > noiseThresholdMeters) gain += delta
      else if (delta < -noiseThresholdMeters) loss += -delta
    }
    prev = e
  }
  return { gainMeters: gain, lossMeters: loss }
}

// Fetches and summarizes elevation gain/loss for a generated route. Returns
// null gain/loss (with `available: false`) if the elevation service
// couldn't be reached at all, so the UI can say so rather than show a
// silently-wrong zero.
export async function computeRouteElevation(graph, edgeKeys) {
  const points = decimateRoutePoints(graph, edgeKeys)
  const elevations = await fetchElevations(points)
  const knownCount = elevations.filter((e) => e != null).length
  if (knownCount < Math.max(2, points.length * 0.5)) {
    return { available: false, gainMeters: 0, lossMeters: 0 }
  }
  const { gainMeters, lossMeters } = summarizeElevationProfile(elevations)
  return { available: true, gainMeters, lossMeters }
}
