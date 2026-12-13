import { readCachedStreets, writeCachedStreets, cacheKey } from './streetCache.js'

// All calls here run in the user's browser at request time (no server
// involved), which is what lets this app live as a static site on GitHub
// Pages. Both Nominatim and Overpass are free public OSM services and ask
// that you not hammer them - keep requests to one-at-a-time, user-triggered.

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'

// Public Overpass endpoints, all queried at once; the first good answer wins.
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
]
const REQUEST_TIMEOUT_MS = 25000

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

async function queryEndpoint(endpoint, query, signal) {
  const timeoutCtl = new AbortController()
  const timer = setTimeout(() => timeoutCtl.abort(), REQUEST_TIMEOUT_MS)
  const onAbort = () => timeoutCtl.abort()
  signal.addEventListener('abort', onAbort)
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `data=${encodeURIComponent(query)}`,
      signal: timeoutCtl.signal,
    })
    if (!res.ok) throw new Error(`Overpass returned ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

// Requests already underway, so a background prefetch and the real request
// for the same area share one download.
const inflight = [] // { lat, lon, radius, promise }

export function fetchStreetGraph(lat, lon, radiusMeters) {
  // Join a download already underway for this spot if it covers what we need
  // (and isn't far larger), instead of hitting the public servers again.
  const existing = inflight.find(
    (f) =>
      cacheKey(f.lat, f.lon) === cacheKey(lat, lon) &&
      f.radius >= radiusMeters &&
      f.radius <= radiusMeters * 1.6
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

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// One pass over the mirrors, "hedged": the first server is asked right away,
// the next only if the previous has failed or is still silent after
// HEDGE_DELAY_MS. This keeps a slow server from blocking us without hitting
// every public server with every request (which gets us rate-limited and
// causes the 502/429 errors those services return under load).
const HEDGE_DELAY_MS = 6000

async function hedgedPass(query, t0) {
  const controller = new AbortController()
  const attempts = []
  let failures = 0
  let lastError
  return new Promise((resolve, reject) => {
    let launched = 0
    let timer = null
    const launchNext = () => {
      if (launched >= OVERPASS_ENDPOINTS.length) return
      const ep = OVERPASS_ENDPOINTS[launched++]
      attempts.push(ep)
      queryEndpoint(ep, query, controller.signal)
        .then((d) => {
          if (!d || !Array.isArray(d.elements)) throw new Error('Empty Overpass response')
          console.info(`[Looper] street data from ${new URL(ep).host} in ${Math.round(performance.now() - t0)} ms`)
          clearTimeout(timer)
          controller.abort()
          resolve(d)
        })
        .catch((err) => {
          if (controller.signal.aborted) return
          lastError = err
          console.warn(`[Looper] ${new URL(ep).host} failed: ${err.message}`)
          failures++
          if (failures >= OVERPASS_ENDPOINTS.length) {
            reject(lastError)
          } else {
            clearTimeout(timer)
            launchNext() // previous one failed: move to the next mirror now
            scheduleHedge()
          }
        })
    }
    const scheduleHedge = () => {
      clearTimeout(timer)
      if (launched < OVERPASS_ENDPOINTS.length) timer = setTimeout(() => { launchNext(); scheduleHedge() }, HEDGE_DELAY_MS)
    }
    launchNext()
    scheduleHedge()
  })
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
  // If every mirror is overloaded, pause briefly and go around once more.
  for (let pass = 0; pass < 2; pass++) {
    try {
      const data = await hedgedPass(query, t0)
      writeCachedStreets(lat, lon, radiusMeters, data)
      return data
    } catch (err) {
      lastError = err
      if (pass === 0) await wait(2500)
    }
  }
  throw new Error(
    `Couldn't fetch street data (${lastError?.message ?? 'unknown error'}). The map data service may be busy - try again in a moment.`
  )
}
