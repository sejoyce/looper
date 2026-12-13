import { haversine, projectPointToSegment } from './geo.js'

// Tiny IndexedDB cache for raw Overpass responses, so a repeat visit to the
// same area (or the same address with a similar distance) skips the slow
// network download entirely. Every call degrades silently if IndexedDB is
// unavailable (private windows, blocked storage).
const DB_NAME = 'looper-cache'
const STORE = 'streets'
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'))
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export function cacheKey(lat, lon) {
  // ~100 m grid so tiny coordinate differences still hit the same entry.
  return `${lat.toFixed(3)},${lon.toFixed(3)}`
}

// Trims saved Overpass data down to what a smaller request would have
// returned: every way with any part within `radius` of the point (kept whole,
// with all of its nodes), and nothing else. Pure function, no storage.
export function cropStreets(data, lat, lon, radius) {
  const nodes = new Map()
  for (const el of data.elements) if (el.type === 'node') nodes.set(el.id, el)
  const keptWays = []
  const needed = new Set()
  for (const el of data.elements) {
    if (el.type !== 'way' || !el.nodes) continue
    let inside = false
    for (let i = 0; i < el.nodes.length && !inside; i++) {
      const a = nodes.get(el.nodes[i])
      if (!a) continue
      if (haversine(lat, lon, a.lat, a.lon) <= radius) {
        inside = true
        break
      }
      const b = nodes.get(el.nodes[i + 1])
      // A long segment can pass through the circle with both ends outside it.
      if (b && projectPointToSegment(lat, lon, a.lat, a.lon, b.lat, b.lon).distMeters <= radius) inside = true
    }
    if (inside) {
      keptWays.push(el)
      for (const id of el.nodes) needed.add(id)
    }
  }
  const elements = []
  for (const id of needed) {
    const n = nodes.get(id)
    if (n) elements.push(n)
  }
  return { elements: elements.concat(keptWays) }
}

// Returns saved data that covers a request for `radius` around (lat, lon), or
// null. Any saved area that is big enough works - a larger one is cropped
// down to the smaller request, so a 3-mile download also serves 1-mile runs.
// (The key is rounded to ~100 m, so require a margin for that offset.)
const ROUNDING_MARGIN_M = 100

export async function readCachedStreets(lat, lon, radius) {
  try {
    const db = await openDb()
    return await new Promise((resolve) => {
      const req = db.transaction(STORE).objectStore(STORE).get(cacheKey(lat, lon))
      req.onsuccess = () => {
        const e = req.result
        const ok = e && Date.now() - e.savedAt < MAX_AGE_MS && e.radius >= radius + ROUNDING_MARGIN_M
        if (!ok) return resolve(null)
        resolve(e.radius > radius * 1.02 ? cropStreets(e.data, lat, lon, radius) : e.data)
      }
      req.onerror = () => resolve(null)
    })
  } catch {
    return null
  }
}

export async function writeCachedStreets(lat, lon, radius, data) {
  try {
    const db = await openDb()
    db.transaction(STORE, 'readwrite')
      .objectStore(STORE)
      .put({ radius, data, savedAt: Date.now() }, cacheKey(lat, lon))
  } catch {
    // ignore - caching is best-effort
  }
}
