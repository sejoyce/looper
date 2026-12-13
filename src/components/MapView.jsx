import { useEffect, useRef } from 'react'
import L from 'leaflet'

// Fix default marker icon paths (Vite doesn't resolve Leaflet's internal
// asset URLs correctly out of the box).
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png'
import markerIcon from 'leaflet/dist/images/marker-icon.png'
import markerShadow from 'leaflet/dist/images/marker-shadow.png'
delete L.Icon.Default.prototype._getIconUrl
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
})

// Colorblind-safe palette (Okabe-Ito), chosen so trail vs. street reads
// clearly regardless of color vision, and arrows share the same hue as the
// segment they're on rather than standing out as an unrelated accent color.
const TRAIL_COLOR = '#009E73' // bluish green
const STREET_COLOR = '#0072B2' // blue

export default function MapView({ start, renderSegments, directionArrows, trace, traceMs = 1600, viewRadiusMeters }) {
  const mapRef = useRef(null)
  const containerRef = useRef(null)
  const layerGroupRef = useRef(null)

  // Initialize map once
  useEffect(() => {
    if (mapRef.current || !containerRef.current) return
    const map = L.map(containerRef.current, {
      zoomControl: true,
    }).setView([39.9526, -75.1652], 13)

    const tiles = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      // A muted, mostly-monochrome basemap (Esri Light Gray Canvas) so the
      // route itself is the most visually prominent thing on the map,
      // instead of competing with a busy, colorful default street-map
      // style. Free to use without an API key, unlike CARTO's basemaps.
      attribution: 'Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 16,
      keepBuffer: 2,
      maxNativeZoom: 16,
      updateWhenIdle: false,
    }).addTo(map)

    // The free tile server occasionally drops or times out individual tile
    // requests, which Leaflet leaves as permanent gray boxes (zooming
    // requests a different set, which is why zooming out "fixes" it).
    // Retry failed tiles a few times with a growing delay.
    tiles.on('tileerror', (e) => {
      const tile = e.tile
      const tries = (tile._retries || 0) + 1
      if (tries > 4) return
      tile._retries = tries
      const src = tile.src.split('?r=')[0]
      setTimeout(() => {
        if (tile.isConnected) tile.src = src + '?r=' + tries
      }, 400 * tries)
    })

    layerGroupRef.current = L.layerGroup().addTo(map)
    mapRef.current = map

    // Leaflet measures its container once at startup. If the layout hasn't
    // settled yet (fonts/CSS loading, sidebar sizing, mobile toolbars), it
    // only loads tiles for a smaller area and leaves gray boxes. Re-measure
    // whenever the container changes size and once the page finishes loading.
    const refresh = () => map.invalidateSize()
    let observer = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(refresh)
      observer.observe(containerRef.current)
    }
    window.addEventListener('load', refresh)
    window.addEventListener('resize', refresh)
    const settleTimers = [setTimeout(refresh, 100), setTimeout(refresh, 600)]

    return () => {
      if (observer) observer.disconnect()
      window.removeEventListener('load', refresh)
      window.removeEventListener('resize', refresh)
      settleTimers.forEach(clearTimeout)
      map.remove()
      mapRef.current = null
    }
  }, [])

  // "Streets coming in" animation: draw the street network outward from the
  // start in batches, one animation frame at a time, until the duration ends.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !trace || trace.length === 0) return
    const group = L.layerGroup().addTo(map)
    const renderer = L.canvas({ padding: 0.1 })
    // Deliberately no re-zooming here: the map keeps the zoom chosen when
    // the address was located, so it doesn't jump around during loading.
    let drawn = 0
    let raf = 0
    const t0 = performance.now()
    const step = () => {
      const progress = Math.min(1, (performance.now() - t0) / Math.max(300, traceMs * 0.85))
      const target = Math.ceil(progress * trace.length)
      for (; drawn < target; drawn++) {
        const line = trace[drawn]
        L.polyline(line.pts, {
          renderer,
          color: line.isTrail ? '#009E73' : '#0072B2',
          weight: line.isTrail ? 3 : 2,
          opacity: 0.6,
          interactive: false,
        }).addTo(group)
      }
      if (progress < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)

    // The traced streets stay visible while the route is computed, and are
    // removed as soon as `trace` is cleared (route displayed or error).
    return () => {
      cancelAnimationFrame(raf)
      map.removeLayer(group)
    }
  }, [trace, traceMs])

  // Recenter on the geocoded start point
  useEffect(() => {
    if (!mapRef.current || !start) return
    const map = mapRef.current
    if (viewRadiusMeters) {
      // Zoom once, centered on the address, to a view big enough to hold a
      // loop of the requested length (a loop never strays more than half its
      // length from its start). The map then stays at this zoom through
      // tracing and route display.
      const area = L.latLng(start.lat, start.lon).toBounds(viewRadiusMeters * 2)
      map.fitBounds(area, { animate: false })
    } else {
      map.setView([start.lat, start.lon], 15, { animate: false })
    }
  }, [start, viewRadiusMeters])

  // Draw / redraw the route
  useEffect(() => {
    const map = mapRef.current
    const layerGroup = layerGroupRef.current
    if (!map || !layerGroup) return
    layerGroup.clearLayers()

    if (renderSegments && renderSegments.length > 0) {
      const bounds = []
      for (const seg of renderSegments) {
        const color = seg.isTrail ? TRAIL_COLOR : STREET_COLOR
        const repeated = seg.passIndex > 1
        L.polyline(seg.points, {
          color,
          weight: seg.isTrail ? 5 : 4,
          // A repeated pass (an entire lap re-run, or just crossing the
          // same block twice) is nudged sideways in computeRenderSegments
          // and drawn dashed here, so multiple passes over the same street
          // read as clearly separate lines instead of one indistinguishable
          // overlap.
          opacity: repeated ? 0.85 : 0.9,
          dashArray: repeated ? '7, 7' : seg.isTrail ? null : undefined,
          lineCap: 'round',
        }).addTo(layerGroup)
        bounds.push(...seg.points)
      }
      // Only re-fit if part of the route would fall outside the current
      // view; otherwise leave the zoom and position exactly as they are.
      if (bounds.length > 0) {
        const routeBounds = L.latLngBounds(bounds)
        if (!map.getBounds().pad(-0.03).contains(routeBounds)) {
          map.fitBounds(routeBounds, { padding: [32, 32], animate: false })
        }
      }
    }

    if (directionArrows && directionArrows.length > 0) {
      for (const arrow of directionArrows) {
        const color = arrow.isTrail ? TRAIL_COLOR : STREET_COLOR
        const icon = L.divIcon({
          className: 'direction-arrow-icon',
          html: `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;transform:rotate(${arrow.bearing}deg);opacity:${arrow.passIndex > 1 ? 0.8 : 1}">
            <svg width="15" height="15" viewBox="0 0 14 14"><polygon points="7,1 12,12 7,8.5 2,12" fill="${color}" stroke="#ffffff" stroke-width="1"/></svg>
          </div>`,
          iconSize: [15, 15],
          iconAnchor: [7, 7],
        })
        L.marker([arrow.lat, arrow.lon], { icon, interactive: false }).addTo(layerGroup)
      }
    }

    // Drawn last so it renders on top of the route lines and arrows,
    // rather than sitting underneath them.
    if (start) {
      // L.circle uses a radius in meters, so the marker scales naturally
      // with the map instead of staying a fixed pixel size (which is what
      // made it look oversized when zoomed out with circleMarker).
      L.circle([start.lat, start.lon], {
        radius: 9,
        stroke: false,
        fillColor: '#E69F00',
        fillOpacity: 1,
      })
        .bindTooltip('Start / Finish', { permanent: false })
        .addTo(layerGroup)
    }
  }, [renderSegments, directionArrows, start])

  return <div ref={containerRef} className="map-canvas" role="img" aria-label="Route map" />
}
