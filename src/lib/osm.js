import { readCachedStreets, writeCachedStreets, cacheKey } from './streetCache.js'

// All calls here run in the user's browser at request time (no server
// involved), which is what lets this app live as a static site on GitHub
// Pages. Both Nominatim and Overpass are free public OSM services and ask
// that you not hammer them - keep requests to one-at-a-time, user-triggered.

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'

// Public Overpass endpoints, all queried at once; the first good answer wins.
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter', // official sibling servers
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]
const REQUEST_TIMEOUT_MS = 35000

// A mirror that answered with a server-side error (broken database, "open64:
// No such file", overloaded) is skipped for a few minutes instead of being
// retried with every request.
const UNHEALTHY_MS = 5 * 60 * 1000
const unhealthyUntil = new Map()
function healthyEndpoints() {
  const now = Date.now()
  const ok = OVERPASS_ENDPOINTS.filter((ep) => (unhealthyUntil.get(ep) || 0) < now)
  return ok.length ? ok : OVERPASS_ENDPOINTS
}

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

// Unnamed service roads are discarded later anyway (parking aisles,
// driveways, alleys - see isJunkService in graph.js), so don't download them.
// In built-up areas they are a large share of the data.
const NON_SERVICE_HIGHWAYS = RUNNABLE_HIGHWAYS.filter((h) => h !== 'service')

// `area` is either { around: [radius, lat, lon] } or { bbox: [s, w, n, e] }.
function buildOverpassQuery(area) {
  const filter = NON_SERVICE_HIGHWAYS.join('|')
  const where = area.around
    ? `(around:${Math.round(area.around[0])},${area.around[1]},${area.around[2]})`
    : `(${area.bbox.map((v) => v.toFixed(6)).join(',')})`
  return `
    [out:json][timeout:30];
    (
      way["highway"~"^(${filter})$"]["area"!~"yes"]${where};
      way["highway"="service"]["name"]["area"!~"yes"]${where};
    );
    (._;>;);
    out body;
  `.trim()
}

// A big area is fetched as several smaller bounding-box requests. Public
// Overpass servers handle small queries quickly but time out (502 / "query
// timed out" errors) on large dense ones. Ways that cross a tile edge come
// back whole from either tile and are de-duplicated when merged.
const TILE_TARGET_METERS = 5000
const MAX_TILES_PER_SIDE = 3

export function planAreas(lat, lon, radiusMeters) {
  if (radiusMeters <= 3500) return [{ around: [radiusMeters, lat, lon] }]
  const n = Math.min(MAX_TILES_PER_SIDE, Math.ceil((2 * radiusMeters) / TILE_TARGET_METERS))
  const dLat = radiusMeters / 111320
  const dLon = radiusMeters / (111320 * Math.cos((lat * Math.PI) / 180))
  const south = lat - dLat
  const west = lon - dLon
  const tiles = []
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      tiles.push({
        bbox: [
          south + (2 * dLat * r) / n,
          west + (2 * dLon * c) / n,
          south + (2 * dLat * (r + 1)) / n,
          west + (2 * dLon * (c + 1)) / n,
        ],
      })
    }
  }
  return tiles
}

function mergeElements(parts) {
  const seen = new Set()
  const elements = []
  for (const part of parts) {
    for (const el of part.elements) {
      const k = `${el.type}${el.id}`
      if (seen.has(k)) continue
      seen.add(k)
      elements.push(el)
    }
  }
  return { elements }
}

async function queryEndpoint(endpoint, query, signal) {
  const timeoutCtl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; timeoutCtl.abort() }, REQUEST_TIMEOUT_MS)
  const onAbort = () => timeoutCtl.abort()
  signal.addEventListener('abort', onAbort)
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `data=${encodeURIComponent(query)}`,
      signal: timeoutCtl.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`Overpass returned ${res.status}`)
    // Overpass reports query problems (timeouts, out of memory, "too busy")
    // as an XML/HTML page, sometimes with a 200 status. Surface the reason.
    if (text.trimStart().startsWith('<')) {
      const remark = text.match(/<remark>([\s\S]*?)<\/remark>/)?.[1] || text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      throw new Error(`server said: ${remark.slice(0, 160)}`)
    }
    return JSON.parse(text)
  } catch (err) {
    if (timedOut) throw new Error(`no response within ${REQUEST_TIMEOUT_MS / 1000} s`)
    throw err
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
  const endpoints = healthyEndpoints()
  const controller = new AbortController()
  const attempts = []
  let failures = 0
  let lastError
  return new Promise((resolve, reject) => {
    let launched = 0
    let timer = null
    const launchNext = () => {
      if (launched >= endpoints.length) return
      const ep = endpoints[launched++]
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
          unhealthyUntil.set(ep, Date.now() + UNHEALTHY_MS)
          failures++
          if (failures >= endpoints.length) {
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
      if (launched < endpoints.length) timer = setTimeout(() => { launchNext(); scheduleHedge() }, HEDGE_DELAY_MS)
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

  const areas = planAreas(lat, lon, radiusMeters)
  console.info(`[Looper] downloading street data in ${areas.length} part(s), radius ${Math.round(radiusMeters)} m`)
  const parts = new Array(areas.length)
  let next = 0
  let lastError
  // At most two parts in flight at once, to stay polite to the public servers.
  async function worker() {
    while (next < areas.length) {
      const idx = next++
      const query = buildOverpassQuery(areas[idx])
      let ok = false
      for (let pass = 0; pass < 2 && !ok; pass++) {
        try {
          parts[idx] = await hedgedPass(query, t0)
          ok = true
        } catch (err) {
          lastError = err
          if (pass === 0) await wait(2500)
        }
      }
      if (!ok) throw lastError
    }
  }
  try {
    await Promise.all([worker(), worker()].slice(0, Math.min(2, areas.length)))
    const data = parts.length === 1 ? parts[0] : mergeElements(parts)
    writeCachedStreets(lat, lon, radiusMeters, data)
    return data
  } catch (err) {
    lastError = err
  }
  throw new Error(
    `Couldn't fetch street data (${lastError?.message ?? 'unknown error'}). The map data service may be busy - try again in a moment.`
  )
}
