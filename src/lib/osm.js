import { readCachedStreets, writeCachedStreets, cacheKey } from './streetCache.js'

// All calls here run in the user's browser at request time (no server
// involved), which is what lets this app live as a static site on GitHub
// Pages. Both Nominatim and Overpass are free public OSM services and ask
// that you not hammer them - keep requests to one-at-a-time, user-triggered.

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'

// Public Overpass endpoints, tried one at a time, in order. Only the next one
// is tried if the previous one returns an error.
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]

export async function geocodeAddress(address) {
  const url = `${NOMINATIM_URL}?format=json&limit=5&addressdetails=1&q=${encodeURIComponent(address)}`
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) throw new Error('Geocoding request failed. Please try again.')
  const data = await res.json()
  if (!data || data.length === 0) {
    throw new Error(`Couldn't find "${address}". Try adding a city and state.`)
  }
  // When a house number was typed, only accept a result that actually has one.
  // Otherwise Nominatim falls back to the middle (or far end) of the street,
  // and the loop would start somewhere other than the entered address.
  const wantsNumber = /^\s*\d+/.test(address)
  const best = wantsNumber ? data.find((d) => d.address && d.address.house_number) : data[0]
  if (!best) {
    throw new Error(
      `Couldn't find that exact house number. Pick a suggestion from the dropdown, or add the city and state (e.g. "${address}, Wilmington, DE").`
    )
  }
  return {
    lat: parseFloat(best.lat),
    lon: parseFloat(best.lon),
    displayName: best.display_name,
  }
}

// Highway types we consider runnable. Motorways/trunks and their links are
// excluded outright - not safe or legal to run a loop along.
const RUNNABLE_HIGHWAYS = [
  'residential',
  'living_street',
  'unclassified',
  'tertiary',
  'tertiary_link',
  'secondary',
  'secondary_link',
  'primary',
  'primary_link',
  'pedestrian',
  'footway',
  'path',
  'track',
  'cycleway',
  'service',
  'steps',
]

// Same query the app used when street loading last worked reliably:
// one request, no extra filters, no splitting into pieces.
function buildOverpassQuery(lat, lon, radiusMeters) {
  const highwayFilter = RUNNABLE_HIGHWAYS.join('|')
  return `
    [out:json][timeout:30];
    (
      way["highway"~"^(${highwayFilter})$"]["area"!~"yes"](around:${Math.round(radiusMeters)},${lat},${lon});
    );
    (._;>;);
    out body;
  `.trim()
}

// Requests already underway, so two identical calls share one download.
const inflight = []

export function fetchStreetGraph(lat, lon, radiusMeters) {
  const existing = inflight.find(
    (f) => cacheKey(f.lat, f.lon) === cacheKey(lat, lon) && f.radius >= radiusMeters && f.radius <= radiusMeters * 1.6
  )
  if (existing) return existing.promise
  const entry = { lat, lon, radius: radiusMeters }
  entry.promise = doFetchStreetGraph(lat, lon, radiusMeters).finally(() => {
    const idx = inflight.indexOf(entry)
    if (idx >= 0) inflight.splice(idx, 1)
  })
  inflight.push(entry)
  return entry.promise
}

async function doFetchStreetGraph(lat, lon, radiusMeters) {
  const t0 = performance.now()
  const cached = await readCachedStreets(lat, lon, radiusMeters)
  if (cached) {
    console.info(`[Looper] street data from cache in ${Math.round(performance.now() - t0)} ms`)
    return cached
  }

  const query = buildOverpassQuery(lat, lon, radiusMeters)
  let lastError
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      // No client-side timeout and no cancelling: Overpass can take a while on
      // a busy day, and abandoning a request leaves it running on the server.
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`Overpass returned ${res.status}`)
      if (text.trimStart().startsWith('<')) {
        const remark = text.match(/<remark>([\s\S]*?)<\/remark>/)?.[1] || text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
        throw new Error(`server said: ${remark.slice(0, 160)}`)
      }
      const data = JSON.parse(text)
      console.info(`[Looper] street data from ${new URL(endpoint).host} in ${Math.round(performance.now() - t0)} ms`)
      writeCachedStreets(lat, lon, radiusMeters, data)
      return data
    } catch (err) {
      lastError = err
      console.warn(`[Looper] ${new URL(endpoint).host} failed: ${err.message}`)
    }
  }
  throw new Error(
    `Couldn't fetch street data (${lastError?.message ?? 'unknown error'}). The map data service may be busy - try again in a moment.`
  )
}
