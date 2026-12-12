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

// Returns the cached raw data if it covers at least `radius` and isn't more
// than 1.6x larger (so a short run doesn't drag in a huge network).
export async function readCachedStreets(lat, lon, radius) {
  try {
    const db = await openDb()
    return await new Promise((resolve) => {
      const req = db.transaction(STORE).objectStore(STORE).get(cacheKey(lat, lon))
      req.onsuccess = () => {
        const e = req.result
        const ok =
          e && Date.now() - e.savedAt < MAX_AGE_MS && e.radius >= radius && e.radius <= radius * 1.6
        resolve(ok ? e.data : null)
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
