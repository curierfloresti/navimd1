import React, { useEffect, useRef, useState, useCallback } from 'react';
import maplibregl from 'maplibre-gl';
import { STYLE_URL, getRoute, haversine } from '../lib/api';
import SearchPanel from './SearchPanel';
import NavigationPanel from './NavigationPanel';
import { Locate, X } from 'lucide-react';

// ===== FILTRU KALMAN =====
class KalmanFilter1D {
  constructor(processNoise = 0.1, measurementNoise = 2.0) {
    this.q = processNoise;
    this.r = measurementNoise;
    this.p = 1.0;
    this.x = 0;
    this.initialized = false;
  }
  update(measurement) {
    if (!this.initialized) {
      this.x = measurement;
      this.p = 1.0;
      this.initialized = true;
      return this.x;
    }
    this.p = this.p + this.q;
    const k = this.p / (this.p + this.r);
    this.x = this.x + k * (measurement - this.x);
    this.p = (1 - k) * this.p;
    return this.x;
  }
  // Fixed-gain version: the caller decides how much to trust the new point.
  updateWithGain(measurement, gain) {
    if (!this.initialized) {
      this.x = measurement;
      this.p = 1.0;
      this.initialized = true;
      return this.x;
    }
    this.x = this.x + gain * (measurement - this.x);
    return this.x;
  }
}

class KalmanFilter2D {
  constructor(processNoise = 0.3, measurementNoise = 1.5) {
    this.filterLat = new KalmanFilter1D(processNoise, measurementNoise);
    this.filterLon = new KalmanFilter1D(processNoise, measurementNoise);
  }
  update(lat, lon) {
    return { lat: this.filterLat.update(lat), lon: this.filterLon.update(lon) };
  }
  // While moving, follow the GPS closely so the dot does not trail behind.
  // While standing still, average more to hide GPS jitter.
  updateAdaptive(lat, lon, moving) {
    const gain = moving ? 0.85 : 0.4;
    return {
      lat: this.filterLat.updateWithGain(lat, gain),
      lon: this.filterLon.updateWithGain(lon, gain),
    };
  }
}

function calcBearing(lat1, lon1, lat2, lon2) {
  const toRad = (d) => d * Math.PI / 180;
  const toDeg = (r) => r * 180 / Math.PI;
  const φ1 = toRad(lat1), φ2 = toRad(lat2);
  const Δλ = toRad(lon2 - lon1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function pointToSegMeters(pLat, pLon, aLat, aLon, bLat, bLon) {
  const R = 6371000;
  const toRad = (d) => d * Math.PI / 180;
  const lat0 = toRad((aLat + bLat) / 2);
  const ax = R * toRad(aLon) * Math.cos(lat0), ay = R * toRad(aLat);
  const bx = R * toRad(bLon) * Math.cos(lat0), by = R * toRad(bLat);
  const px = R * toRad(pLon) * Math.cos(lat0), py = R * toRad(pLat);
  const dx = bx - ax, dy = by - ay;
  const len2 = dx*dx + dy*dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function findClosestPointOnRoute(lat, lon, coords) {
  if (!coords || coords.length < 2) {
    return { index: 0, point: coords?.[0] || [0, 0], distance: Infinity };
  }
  let minDist = Infinity;
  let bestIdx = 0;
  let bestPoint = coords[0];
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) continue;
    let t = ((lon - a[0]) * dx + (lat - a[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const projLon = a[0] + t * dx;
    const projLat = a[1] + t * dy;
    const d = haversine(lat, lon, projLat, projLon);
    if (d < minDist) {
      minDist = d;
      bestIdx = i;
      bestPoint = [projLon, projLat];
    }
  }
  return { index: bestIdx, point: bestPoint, distance: minDist };
}

// Same as findClosestPointOnRoute, but looks first near the last point on the
// route. Falls back to the whole route when the user is far from that part.
function findClosestPointNear(lat, lon, coords, fromIdx) {
  if (!coords || coords.length < 2) {
    return { index: 0, point: coords?.[0] || [0, 0], distance: Infinity };
  }
  const start = Math.max(0, Math.min(coords.length - 2, fromIdx - 2));
  const end = Math.min(coords.length - 1, start + 40);
  let minDist = Infinity;
  let bestIdx = -1;
  let bestPoint = null;
  for (let i = start; i < end; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) continue;
    let t = ((lon - a[0]) * dx + (lat - a[1]) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const projLon = a[0] + t * dx;
    const projLat = a[1] + t * dy;
    const d = haversine(lat, lon, projLat, projLon);
    if (d < minDist) {
      minDist = d;
      bestIdx = i;
      bestPoint = [projLon, projLat];
    }
  }
  if (bestIdx < 0 || minDist > 25) return findClosestPointOnRoute(lat, lon, coords);
  return { index: bestIdx, point: bestPoint, distance: minDist };
}

// Direction of the current road segment at the given position.
// Used only while the user is not moving, so a turn is not shown before
// the user actually turns.
function routeDirectionAt(lat, lon, coords) {
  if (!coords || coords.length < 2) return null;
  const { index, point } = findClosestPointOnRoute(lat, lon, coords);
  const nxt = coords[index + 1];
  if (!nxt || haversine(point[1], point[0], nxt[1], nxt[0]) < 0.5) return null;
  return calcBearing(point[1], point[0], nxt[1], nxt[0]);
}

function distToRouteMeters(lat, lon, coords) {
  if (!coords || coords.length < 2) return Infinity;
  let min = Infinity;
  for (let i = 0; i < coords.length - 1; i++) {
    const d = pointToSegMeters(lat, lon, coords[i][1], coords[i][0], coords[i + 1][1], coords[i + 1][0]);
    if (d < min) min = d;
  }
  return min;
}

const DEFAULT_CENTER = [28.8474, 47.0124];

class WakeLockManager {
  constructor() { this.wakeLock = null; }
  async acquire() {
    try {
      if ('wakeLock' in navigator) {
        if (this.wakeLock) return true;
        this.wakeLock = await navigator.wakeLock.request('screen');
        return true;
      }
    } catch (e) {}
    return false;
  }
  async release() {
    if (this.wakeLock) {
      try { await this.wakeLock.release(); this.wakeLock = null; } catch (e) {}
    }
  }
}

// Small colored badge icons for map places (shops, pharmacies, food, health).
function addPoiIcons(map) {
  const make = (color, drawGlyph) => {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, size, size);
    ctx.beginPath();
    ctx.arc(32, 34, 28, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(32, 32, 25, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#ffffff';
    ctx.lineCap = 'round';
    drawGlyph(ctx);
    return ctx.getImageData(0, 0, size, size);
  };
  const cross = (ctx) => {
    ctx.fillRect(27, 17, 10, 30);
    ctx.fillRect(17, 27, 30, 10);
  };
  const icons = {
    'poi-pharmacy': make('#1e9e5a', cross),
    'poi-health': make('#d64545', cross),
    'poi-shop': make('#2f6fb3', (ctx) => {
      ctx.fillRect(21, 30, 22, 18);
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(32, 30, 7, Math.PI, 0);
      ctx.stroke();
    }),
    'poi-food': make('#d97a1f', (ctx) => {
      ctx.fillRect(21, 29, 19, 17);
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(41, 36, 6, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
    }),
    'poi-other': make('#6b7280', (ctx) => {
      ctx.beginPath();
      ctx.arc(32, 32, 7, 0, Math.PI * 2);
      ctx.fill();
    }),
  };
  Object.entries(icons).forEach(([name, image]) => {
    if (image && !map.hasImage(name)) map.addImage(name, image, { pixelRatio: 2 });
  });
}

// Distances in meters between the direction arrows on the route line.
const ARROW_SPACINGS = [20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000];

// Pick a spacing so arrows are about 70 screen pixels apart at any zoom.
function chooseArrowSpacing(metersPerPixel) {
  const want = 70 * metersPerPixel;
  for (let i = 0; i < ARROW_SPACINGS.length; i++) {
    if (ARROW_SPACINGS[i] >= want) return ARROW_SPACINGS[i];
  }
  return ARROW_SPACINGS[ARROW_SPACINGS.length - 1];
}

// The blue line is drawn straight on the SVG, so the follow loop can cut the
// passed part every frame without a React render.
function RouteOverlay({ routeCoords, map, apiRef }) {
  const baseRef = useRef(null);
  const lineRef = useRef(null);
  const arrowsRef = useRef(null);
  const coordsRef = useRef(routeCoords || null);
  const startDistRef = useRef(0);

  useEffect(() => {
    if (!map) return;
    const update = () => {
      const coords = coordsRef.current;
      const base = baseRef.current;
      const line = lineRef.current;
      const arrows = arrowsRef.current;
      if (!base || !line || !arrows) return;
      if (!coords || coords.length < 2) {
        base.setAttribute('points', '');
        line.setAttribute('points', '');
        arrows.setAttribute('d', '');
        return;
      }
      const scr = coords.map(([lng, lat]) => map.project([lng, lat]));
      const pts = scr.map((p) => `${p.x},${p.y}`).join(' ');
      base.setAttribute('points', pts);
      line.setAttribute('points', pts);

      // Direction arrows at fixed road distances, so they stay on the road
      // while the line is cut behind the dot.
      let zoom = 14;
      let centerLat = 47.9;
      try {
        zoom = map.getZoom();
        centerLat = map.getCenter().lat;
      } catch (err) { /* map removed */ }
      const mpp = (156543.03392 * Math.cos(centerLat * Math.PI / 180)) / Math.pow(2, zoom);
      const spacing = chooseArrowSpacing(mpp);
      const startDist = startDistRef.current;
      let cum = startDist;
      let nextAt = (Math.floor(startDist / spacing) + 1) * spacing;
      let d = '';
      const size = 7;
      for (let i = 0; i < coords.length - 1; i++) {
        const a = coords[i];
        const b = coords[i + 1];
        const segLen = haversine(a[1], a[0], b[1], b[0]);
        if (segLen <= 0) continue;
        while (nextAt <= cum + segLen) {
          const t = (nextAt - cum) / segLen;
          const lng = a[0] + (b[0] - a[0]) * t;
          const latp = a[1] + (b[1] - a[1]) * t;
          const p = map.project([lng, latp]);
          let dx = scr[i + 1].x - scr[i].x;
          let dy = scr[i + 1].y - scr[i].y;
          const len = Math.hypot(dx, dy);
          if (len > 0.001) {
            dx /= len;
            dy /= len;
            const nx = -dy;
            const ny = dx;
            const tipX = p.x + dx * size;
            const tipY = p.y + dy * size;
            const bx = p.x - dx * size * 0.6;
            const by = p.y - dy * size * 0.6;
            const lx = bx + nx * size * 0.85;
            const ly = by + ny * size * 0.85;
            const rx = bx - nx * size * 0.85;
            const ry = by - ny * size * 0.85;
            d += `M${tipX.toFixed(1)},${tipY.toFixed(1)}L${lx.toFixed(1)},${ly.toFixed(1)}L${rx.toFixed(1)},${ry.toFixed(1)}Z`;
          }
          nextAt += spacing;
        }
        cum += segLen;
      }
      arrows.setAttribute('d', d);
    };
    const api = {
      setCoords: (coords, startDist = 0) => {
        coordsRef.current = coords || null;
        startDistRef.current = startDist || 0;
        update();
      },
    };
    if (apiRef) apiRef.current = api;
    update();
    map.on('move', update);
    map.on('zoom', update);
    map.on('rotate', update);
    map.on('pitch', update);
    return () => {
      map.off('move', update);
      map.off('zoom', update);
      map.off('rotate', update);
      map.off('pitch', update);
      if (apiRef && apiRef.current === api) apiRef.current = null;
    };
  }, [map, apiRef]);

  useEffect(() => {
    if (apiRef && apiRef.current) apiRef.current.setCoords(routeCoords || null, 0);
    else coordsRef.current = routeCoords || null;
  }, [routeCoords, apiRef]);

  return (
    <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 10 }}>
      <polyline ref={baseRef} fill="none" stroke="#1d4ed8" strokeWidth="12" strokeOpacity="0.25" strokeLinecap="round" strokeLinejoin="round" />
      <polyline ref={lineRef} fill="none" stroke="#2c7be5" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
      <path ref={arrowsRef} fill="#ffffff" fillOpacity="0.95" stroke="none" />
    </svg>
  );
}

function weatherCodeToIcon(code) {
  if (code == null) return '❓';
  if (code === 0) return '☀️';
  if (code === 1 || code === 2) return '🌤️';
  if (code === 3) return '☁️';
  if (code === 45 || code === 48) return '🌫️';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return '🌧️';
  if (code >= 71 && code <= 77) return '❄️';
  if (code >= 95) return '⛈️';
  return '❓';
}

export default function NavigatorApp() {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const userMarkerRef = useRef(null);
  const destMarkerRef = useRef(null);
  const watchIdRef = useRef(null);
  const routeGeomRef = useRef(null);
  const wakeLockManagerRef = useRef(new WakeLockManager());
  const kalmanFilterRef = useRef(new KalmanFilter2D(1.5, 1.5));
  const snapPointRef = useRef(null);
  const lastUpdateTimeRef = useRef(0);
  const hasPositionRef = useRef(false);
  const displayPosRef = useRef(null);
  const targetPosRef = useRef(null);
  const followFrameRef = useRef(null);
  const followingRef = useRef(false);
  const navStartedRef = useRef(false);
  const filteredPosRef = useRef(null);
  const velRef = useRef({ vLat: 0, vLon: 0 });
  const lastVelPosRef = useRef(null);
  const courseRef = useRef(null);
  const lastCoursePosRef = useRef(null);
  const lastRawPosRef = useRef(null);
  const fixIntervalRef = useRef(1);
  const bearingRef = useRef(0);
  const bearingTargetRef = useRef(0);
  const zoomRef = useRef(18);
  const padRef = useRef({ top: 0, bottom: 0 });
  const routeApiRef = useRef(null);
  const trimIndexRef = useRef(0);
  const trimPointRef = useRef(null);
  const routeCumRef = useRef(null);

  const [mapReady, setMapReady] = useState(false);
  const [mapInstance, setMapInstance] = useState(null);
  const [rawUserPos, setRawUserPos] = useState(null);
  const [filteredUserPos, setFilteredUserPos] = useState(null);
  const [destination, setDestination] = useState(null);
  const [route, setRoute] = useState(null);
  const [routeCoords, setRouteCoords] = useState(null);
  const [currentStep, setCurrentStep] = useState(0);
  const [profile] = useState('driving');
  const [error, setError] = useState(null);
  const [following, setFollowing] = useState(true);
  useEffect(() => { followingRef.current = following; }, [following]);
  const [navStarted, setNavStarted] = useState(false);
  useEffect(() => { navStartedRef.current = navStarted; }, [navStarted]);
  const [rerouting, setRerouting] = useState(false);
  const lastReroutedAtRef = useRef(0);
  const offRouteSinceRef = useRef(null);
  const navSessionRef = useRef(0);
  const arrivedRef = useRef(false);
  const arrivedTimerRef = useRef(null);

  const [weather, setWeather] = useState(null);
  const [arrived, setArrived] = useState(false);
  const [houseConfirm, setHouseConfirm] = useState(null);

  const [currentTime, setCurrentTime] = useState(new Date());
  useEffect(() => {
    const interval = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(interval);
  }, []);
  const formattedTime = currentTime.toLocaleTimeString('ro-RO', { hour: '2-digit', minute: '2-digit', hour12: false });

  const isNight = (() => {
    const h = currentTime.getHours();
    return h < 6 || h >= 19;
  })();

  // Round the position so weather is not refetched on every GPS update.
  const weatherLat = (filteredUserPos?.lat ?? rawUserPos?.lat ?? DEFAULT_CENTER[1]).toFixed(2);
  const weatherLon = (filteredUserPos?.lon ?? rawUserPos?.lon ?? DEFAULT_CENTER[0]).toFixed(2);

  useEffect(() => {
    let cancelled = false;
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${weatherLat}&longitude=${weatherLon}&daily=weathercode,temperature_2m_max,temperature_2m_min,precipitation_sum&timezone=auto&forecast_days=2`;

    fetch(url)
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        if (data && data.daily) setWeather(data);
      })
      .catch(() => {});

    return () => { cancelled = true; };
  }, [weatherLat, weatherLon]);

  useEffect(() => {
    if (mapRef.current) return;
    const map = new maplibregl.Map({
      container: mapContainerRef.current,
      style: STYLE_URL,
      center: DEFAULT_CENTER,
      zoom: 18.5,
      minZoom: 6,
      maxZoom: 19.5,
      attributionControl: false,
      pitchWithRotate: false,
      dragRotate: true,
      maxBounds: [[24.5, 45.0], [31.5, 49.0]],
    });

    map.on('load', () => {
      setMapReady(true);
      setMapInstance(map);
      try {
        addPoiIcons(map);
        const layers = map.getStyle().layers;
        // Keep every layer visible at deep zoom; a layer maxzoom would blank the map.
        layers.forEach((l) => {
          if (l.maxzoom != null && l.maxzoom < 24) map.setLayerZoomRange(l.id, l.minzoom ?? 0, 24);
          // Raster sources must stop at zoom 19; deeper zoom is scaled from zoom 19 tiles.
          const src = map.getSource(l.source);
          if (l.type === 'raster' && src && src.maxzoom > 19) src.maxzoom = 19;
        });
        const houseLayers = layers.filter((l) =>
          l.id.includes('house') ||
          l.id.includes('building-number') ||
          l.id.includes('address')
        );
        houseLayers.forEach((layer) => {
          const layerId = layer.id;
          map.setLayoutProperty(layerId, 'text-size', [
            'interpolate', ['linear'], ['zoom'],
            15, 9,
            16, 11,
            17, 12.5,
            18, 14,
            19, 15,
          ]);
          map.setLayoutProperty(layerId, 'text-font', ['Noto Sans Regular']);
          map.setLayoutProperty(layerId, 'text-allow-overlap', true);
          map.setLayoutProperty(layerId, 'text-ignore-placement', true);
          map.setPaintProperty(layerId, 'text-halo-width', 1);
          map.setPaintProperty(layerId, 'text-halo-color', '#ffffff');
          map.setPaintProperty(layerId, 'text-color', '#555555');
        });
      } catch (e) {
        console.warn('Stilizare case eșuată:', e);
      }
    });

    map.on('error', (e) => console.warn('map err', e?.error?.message || e));
    // A tap on a house number on the map asks before building a route to that house.
    map.on('click', (e) => {
      if (routeGeomRef.current) return;
      const pad = 24;
      const box = [[e.point.x - pad, e.point.y - pad], [e.point.x + pad, e.point.y + pad]];
      let feats = [];
      try { feats = map.queryRenderedFeatures(box, { layers: ['housenumber'] }); } catch (err) { return; }
      const hit = feats.find((f) => f.properties && f.properties.housenumber);
      if (!hit) return;
      // Use the tapped point; vector tile point geometry is not always in lng/lat.
      const tapLat = e.lngLat.lat;
      const tapLon = e.lngLat.lng;
      const coords = hit.geometry && hit.geometry.coordinates;
      const fLat = Array.isArray(coords) ? Number(coords[1]) : NaN;
      const fLon = Array.isArray(coords) ? Number(coords[0]) : NaN;
      const useFeature = Number.isFinite(fLat) && Number.isFinite(fLon)
        && Math.abs(fLat - tapLat) < 0.01 && Math.abs(fLon - tapLon) < 0.01;
      setError(null);
      setHouseConfirm({
        number: String(hit.properties.housenumber),
        lat: useFeature ? fLat : tapLat,
        lon: useFeature ? fLon : tapLon,
      });
    });
    // iOS can start the page with a wrong viewport size, and MapLibre ignores
    // the first container resize. Re-check the canvas size on load, on viewport
    // change and a few times after start, so the map always fills the screen.
    const syncMapSize = () => {
      try {
        if (!map.getCanvas()) return;
        const container = map.getContainer();
        const canvas = map.getCanvas();
        if (!container || !canvas) return;
        if (container.clientWidth <= 0 || container.clientHeight <= 0) return;
        if (canvas.clientWidth !== container.clientWidth || canvas.clientHeight !== container.clientHeight) {
          map.resize();
          map.triggerRepaint();
        }
      } catch (err) { /* map removed */ }
    };
    const resizeTimers = [];
    const onViewportChange = () => {
      syncMapSize();
      resizeTimers.push(setTimeout(syncMapSize, 250));
      resizeTimers.push(setTimeout(syncMapSize, 1000));
    };
    const onVisibilityChangeMap = () => {
      if (document.visibilityState === 'visible') onViewportChange();
    };
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('orientationchange', onViewportChange);
    window.addEventListener('pageshow', onViewportChange);
    document.addEventListener('visibilitychange', onVisibilityChangeMap);
    resizeTimers.push(setTimeout(syncMapSize, 300));
    resizeTimers.push(setTimeout(syncMapSize, 1200));
    resizeTimers.push(setTimeout(syncMapSize, 3000));

    // Any touch or drag on the map stops the follow camera at once, so the
    // user can look around; the Locate button turns following back on.
    const onUserMove = () => {
      if (followFrameRef.current != null) {
        cancelAnimationFrame(followFrameRef.current);
        followFrameRef.current = null;
      }
      followingRef.current = false;
      setFollowing(false);
    };
    map.on('dragstart', onUserMove);
    map.on('touchstart', onUserMove);
    map.on('mousedown', onUserMove);
    mapRef.current = map;
    return () => {
      resizeTimers.forEach((t) => clearTimeout(t));
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('orientationchange', onViewportChange);
      window.removeEventListener('pageshow', onViewportChange);
      document.removeEventListener('visibilitychange', onVisibilityChangeMap);
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, []);

  const updateUserMarker = useCallback((lat, lon) => {
    if (!mapReady || !mapRef.current) return;
    const map = mapRef.current;
    if (!userMarkerRef.current) {
      const el = document.createElement('div');
      el.className = 'user-dot';
      const core = document.createElement('div');
      core.className = 'user-dot-core';
      el.appendChild(core);
      userMarkerRef.current = new maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([lon, lat])
        .addTo(map);
    } else {
      userMarkerRef.current.setLngLat([lon, lat]);
    }
  }, [mapReady]);

  // Cut the route at the point under the dot, so the line disappears behind
  // the dot as it moves.
  const trimRouteAt = useCallback((lat, lon) => {
    const full = routeGeomRef.current;
    if (!full || full.length < 2) return;
    const { index, point } = findClosestPointNear(lat, lon, full, trimIndexRef.current);
    trimIndexRef.current = index;
    const prev = trimPointRef.current;
    if (prev && prev.index === index && haversine(prev.lat, prev.lon, point[1], point[0]) < 0.2) return;
    trimPointRef.current = { index, lat: point[1], lon: point[0] };
    const cum = routeCumRef.current;
    const d0 = cum ? (cum[index] || 0) + haversine(full[index][1], full[index][0], point[1], point[0]) : 0;
    if (routeApiRef.current) routeApiRef.current.setCoords([point, ...full.slice(index + 1)], d0);
  }, []);

  const stopFollowLoop = useCallback(() => {
    if (followFrameRef.current != null) {
      cancelAnimationFrame(followFrameRef.current);
      followFrameRef.current = null;
    }
  }, []);

  // One camera loop for position, turn, zoom and padding. It eases the dot
  // toward the latest GPS target every frame, so the motion stays continuous
  // between fixes and the map turns with the user, not before.
  const ensureFollowLoop = useCallback(() => {
    if (followFrameRef.current != null) return;
    let last = performance.now();
    const tick = (now) => {
      const map = mapRef.current;
      if (!map || !followingRef.current) { followFrameRef.current = null; return; }
      const dt = Math.min(0.1, Math.max(0.001, (now - last) / 1000));
      last = now;
      const target = targetPosRef.current;
      const cur = displayPosRef.current;
      if (target && cur) {
        // Keep the dot on the current GPS point between fixes. The filter
        // trails by about (1 - gain) / gain per fix and the ease adds 0.15 s,
        // so the prediction starts with that lag and grows with elapsed time.
        // The lead fades out if no fix comes for a while.
        const elapsed = Math.max(0, now - target.t);
        const lag = Math.min(0.6, ((1 - 0.85) / 0.85) * fixIntervalRef.current + 0.15);
        const maxLead = lag + 1.6;
        const lead = elapsed <= 2500
          ? lag + Math.min(1.6, elapsed / 1000)
          : Math.max(0, maxLead - (elapsed - 2500) / 1000);
        const pLat = target.lat + velRef.current.vLat * lead;
        const pLon = target.lon + velRef.current.vLon * lead;
        const a = 1 - Math.exp(-dt / 0.15);
        displayPosRef.current = { lat: cur.lat + (pLat - cur.lat) * a, lon: cur.lon + (pLon - cur.lon) * a };
      }
      const nav = navStartedRef.current;
      const dB = ((bearingTargetRef.current - bearingRef.current + 540) % 360) - 180;
      bearingRef.current = (bearingRef.current + dB * (1 - Math.exp(-dt / 0.3)) + 360) % 360;
      zoomRef.current += ((nav ? 18.5 : 18) - zoomRef.current) * (1 - Math.exp(-dt / 0.25));
      const padTop = nav ? 280 : 0;
      const padBottom = nav ? 150 : 0;
      padRef.current = {
        top: padRef.current.top + (padTop - padRef.current.top) * (1 - Math.exp(-dt / 0.25)),
        bottom: padRef.current.bottom + (padBottom - padRef.current.bottom) * (1 - Math.exp(-dt / 0.25)),
      };
      const dp = displayPosRef.current;
      if (dp) {
        if (userMarkerRef.current) userMarkerRef.current.setLngLat([dp.lon, dp.lat]);
        else updateUserMarker(dp.lat, dp.lon);
        if (navStartedRef.current) trimRouteAt(dp.lat, dp.lon);
        map.jumpTo({
          center: [dp.lon, dp.lat],
          zoom: zoomRef.current,
          bearing: bearingRef.current,
          pitch: 0,
          padding: { top: padRef.current.top, bottom: padRef.current.bottom, left: 0, right: 0 },
        });
      }
      followFrameRef.current = requestAnimationFrame(tick);
    };
    followFrameRef.current = requestAnimationFrame(tick);
  }, [updateUserMarker, trimRouteAt]);

  useEffect(() => {
    if (!mapReady || !following) {
      stopFollowLoop();
      return;
    }
    ensureFollowLoop();
    return stopFollowLoop;
  }, [mapReady, following, ensureFollowLoop, stopFollowLoop]);

  useEffect(() => {
    if (!('geolocation' in navigator)) return;

    const onPos = (pos) => {
      const { latitude, longitude, heading, accuracy, speed } = pos.coords;
      hasPositionRef.current = true;
      setError((prev) => (prev === 'Nu s-a putut obține geolocația.' ? null : prev));
      const now = Date.now();
      if (now - lastUpdateTimeRef.current < 100) return;
      if (lastUpdateTimeRef.current) {
        const iv = (now - lastUpdateTimeRef.current) / 1000;
        if (iv >= 0.2 && iv <= 3) fixIntervalRef.current = fixIntervalRef.current * 0.7 + iv * 0.3;
      }
      lastUpdateTimeRef.current = now;

      // Moving or standing still: the filter follows fast on the road so the
      // dot passes an intersection when the user does, and smooths at rest.
      const prevRaw = lastRawPosRef.current;
      let moving = false;
      if (typeof speed === 'number' && speed >= 0) {
        moving = speed > 1;
      } else if (prevRaw) {
        const mdt = (now - prevRaw.t) / 1000;
        if (mdt > 0.2) {
          const moved = haversine(prevRaw.lat, prevRaw.lon, latitude, longitude);
          moving = moved > 3 && moved / mdt > 1;
        }
      }
      lastRawPosRef.current = { lat: latitude, lon: longitude, t: now };

      const filtered = kalmanFilterRef.current.updateAdaptive(latitude, longitude, moving);
      setRawUserPos({ lat: latitude, lon: longitude, heading, accuracy, speed });
      setFilteredUserPos({ lat: filtered.lat, lon: filtered.lon, heading, accuracy, speed });
      filteredPosRef.current = { lat: filtered.lat, lon: filtered.lon };

      const t = performance.now();
      let target = { lat: filtered.lat, lon: filtered.lon, t };
      if (navStartedRef.current && routeGeomRef.current && routeGeomRef.current.length >= 2) {
        const { point, distance } = findClosestPointOnRoute(filtered.lat, filtered.lon, routeGeomRef.current);
        if (distance < 30) {
          snapPointRef.current = { lat: point[1], lon: point[0], distance };
          target = { lat: point[1], lon: point[0], t };
        } else {
          snapPointRef.current = null;
        }
      }
      targetPosRef.current = target;

      // Speed for the smooth motion between fixes.
      const pv = lastVelPosRef.current;
      if (pv) {
        const dt = (t - pv.t) / 1000;
        const d = haversine(pv.lat, pv.lon, filtered.lat, filtered.lon);
        if (dt > 0.2 && dt < 5 && d < 40) {
          const k = 0.45;
          velRef.current = {
            vLat: velRef.current.vLat * (1 - k) + ((filtered.lat - pv.lat) / dt) * k,
            vLon: velRef.current.vLon * (1 - k) + ((filtered.lon - pv.lon) / dt) * k,
          };
        }
      }
      // A reported speed near zero means the user stopped; do not run ahead.
      if (typeof speed === 'number' && speed >= 0 && speed < 0.5) {
        velRef.current = { vLat: 0, vLon: 0 };
      }
      lastVelPosRef.current = { lat: filtered.lat, lon: filtered.lon, t };

      // Real direction of movement. The map turns with the user, so it does not
      // show a turn before the user makes it.
      const cp = lastCoursePosRef.current;
      if (!cp) {
        lastCoursePosRef.current = { lat: filtered.lat, lon: filtered.lon };
      } else if (haversine(cp.lat, cp.lon, filtered.lat, filtered.lon) >= 1.5) {
        const inst = calcBearing(cp.lat, cp.lon, filtered.lat, filtered.lon);
        courseRef.current = courseRef.current == null
          ? inst
          : (courseRef.current + (((inst - courseRef.current + 540) % 360) - 180) * 0.45 + 360) % 360;
        lastCoursePosRef.current = { lat: filtered.lat, lon: filtered.lon };
      }
      if (navStartedRef.current) {
        if (courseRef.current != null) bearingTargetRef.current = courseRef.current;
        else {
          const rb = routeDirectionAt(target.lat, target.lon, routeGeomRef.current);
          if (rb != null) bearingTargetRef.current = rb;
        }
      }

      if (!displayPosRef.current) {
        displayPosRef.current = { lat: target.lat, lon: target.lon };
        setFollowing(true);
      }
    };

    const onErr = (e) => {
      console.warn('geoloc err', e.message);
      // A single timeout while we already have a fix is not an error; the next update will come.
      if (e.code === 3 && hasPositionRef.current) return;
      setError('Nu s-a putut obține geolocația.');
    };

    const options = {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 15000,
    };

    navigator.geolocation.getCurrentPosition(onPos, onErr, options);
    watchIdRef.current = navigator.geolocation.watchPosition(onPos, onErr, options);

    return () => {
      if (watchIdRef.current) navigator.geolocation.clearWatch(watchIdRef.current);
    };
  }, []);

  useEffect(() => {
    const wl = wakeLockManagerRef.current;
    if (navStarted) wl.acquire();
    else wl.release();
    return () => { wl.release(); };
  }, [navStarted]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      const wl = wakeLockManagerRef.current;
      if (document.visibilityState === 'visible' && navStarted) wl.acquire();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [navStarted]);

  // Camera movement is handled by the smooth animation loop.

  const drawRoute = useCallback((geo) => {
    routeGeomRef.current = geo.coordinates;
    const cum = [0];
    for (let i = 1; i < geo.coordinates.length; i++) {
      const a = geo.coordinates[i - 1];
      const b = geo.coordinates[i];
      cum.push(cum[i - 1] + haversine(a[1], a[0], b[1], b[0]));
    }
    routeCumRef.current = cum;
    trimIndexRef.current = 0;
    trimPointRef.current = null;
    setRouteCoords(geo.coordinates);
  }, []);

  const resetAll = useCallback(() => {
    if (destMarkerRef.current) { destMarkerRef.current.remove(); destMarkerRef.current = null; }
    navStartedRef.current = false;
    bearingTargetRef.current = 0;
    courseRef.current = null;
    lastCoursePosRef.current = null;
    velRef.current = { vLat: 0, vLon: 0 };
    if (filteredPosRef.current) targetPosRef.current = { ...filteredPosRef.current, t: performance.now() };
    setFollowing(true);
    routeGeomRef.current = null;
    snapPointRef.current = null;
    routeCumRef.current = null;
    trimIndexRef.current = 0;
    trimPointRef.current = null;
    setRoute(null); setRouteCoords(null); setDestination(null);
    setCurrentStep(0); setNavStarted(false);
    offRouteSinceRef.current = null;
    lastReroutedAtRef.current = 0;
    navSessionRef.current += 1;
    setRerouting(false);
    if (arrivedTimerRef.current) { clearTimeout(arrivedTimerRef.current); arrivedTimerRef.current = null; }
    arrivedRef.current = false;
    setArrived(false);
  }, []);

  const clearRoute = useCallback(() => {
    resetAll();
  }, [resetAll]);

  const handleSelectDestination = useCallback(async (dest, useCustom = false) => {
    setError(null);
    if (!rawUserPos) { setError('Activează GPS.'); return; }
    setDestination(dest);
    const map = mapRef.current;
    if (destMarkerRef.current) destMarkerRef.current.remove();

    const el = document.createElement('div');
    el.className = 'dest-marker';
    el.innerHTML = '<svg width="28" height="36" viewBox="0 0 24 32" fill="currentColor"><path d="M12 0C5.4 0 0 5.4 0 12c0 8.4 12 20 12 20s12-11.6 12-20C24 5.4 18.6 0 12 0zm0 16c-2.2 0-4-1.8-4-4s1.8-4 4-4 4 1.8 4 4-1.8 4-4 4z"/></svg>';
    el.style.color = '#ef4444';
    destMarkerRef.current = new maplibregl.Marker({ element: el, anchor: 'bottom' })
      .setLngLat([dest.lon, dest.lat]).addTo(map);

    try {
      const r = await getRoute(rawUserPos.lat, rawUserPos.lon, dest.lat, dest.lon, profile);
      setRoute(r); setCurrentStep(0); setNavStarted(false);
      drawRoute(r.geometry);
      const coords = r.geometry.coordinates;
      const bounds = coords.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(coords[0], coords[0]));
      // Stop the follow loop first, so it does not pull the map back to the user.
      stopFollowLoop();
      setFollowing(false);
      bearingRef.current = 0;
      bearingTargetRef.current = 0;
      map.jumpTo({ bearing: 0, pitch: 0 });
      map.fitBounds(bounds, {
        padding: { top: 90, bottom: 300, left: 30, right: 30 },
        maxZoom: 19,
        duration: 800,
      });
    } catch (e) {
      if (destMarkerRef.current) { destMarkerRef.current.remove(); destMarkerRef.current = null; }
      setDestination(null);
      setError('Nu s-a putut construi ruta. Verifică conexiunea la internet și încearcă din nou.');
    }
  }, [rawUserPos, drawRoute, profile, stopFollowLoop]);

  const startNavigation = useCallback(() => {
    if (!route || !rawUserPos) return;
    setError(null);
    offRouteSinceRef.current = null;
    arrivedRef.current = false;
    courseRef.current = null;
    lastCoursePosRef.current = null;
    const shown = displayPosRef.current;
    const pos = shown || snapPointRef.current || { lat: rawUserPos.lat, lon: rawUserPos.lon };
    if (routeGeomRef.current) {
      trimIndexRef.current = 0;
      trimPointRef.current = null;
      const { index, point } = findClosestPointOnRoute(pos.lat, pos.lon, routeGeomRef.current);
      const newCoords = [point, ...routeGeomRef.current.slice(index + 1)];
      trimIndexRef.current = index;
      trimPointRef.current = null;
      const cum = routeCumRef.current;
      const d0 = cum ? (cum[index] || 0) + haversine(routeGeomRef.current[index][1], routeGeomRef.current[index][0], point[1], point[0]) : 0;
      setRouteCoords(newCoords);
      if (routeApiRef.current) routeApiRef.current.setCoords(newCoords, d0);
    }
    // Start the map along the current road. After that the map follows the
    // real direction of movement.
    let startBearing = routeDirectionAt(pos.lat, pos.lon, routeGeomRef.current);
    if (startBearing == null) startBearing = rawUserPos.heading ?? 0;
    if (!Number.isFinite(startBearing)) startBearing = 0;
    bearingTargetRef.current = ((startBearing % 360) + 360) % 360;
    navStartedRef.current = true;
    setNavStarted(true);
    setFollowing(true);
  }, [route, rawUserPos]);

  useEffect(() => {
    if (!route || !filteredUserPos || !navStarted) return;
    const pos = snapPointRef.current || filteredUserPos;
    if (!pos) return;

    const steps = route.steps || [];
    let nextIdx = currentStep;
    for (let i = currentStep; i < steps.length; i++) {
      const loc = steps[i].location;
      if (!loc) continue;
      const d = haversine(pos.lat, pos.lon, loc[1], loc[0]);
      if (d < 25) nextIdx = Math.min(i + 1, steps.length - 1);
    }
    if (nextIdx !== currentStep) setCurrentStep(nextIdx);

    const coords = route.geometry?.coordinates || [];
    const distOff = distToRouteMeters(pos.lat, pos.lon, coords);
    const now = Date.now();

    if (distOff > 25) {
      if (offRouteSinceRef.current == null) offRouteSinceRef.current = now;
      const elapsed = now - offRouteSinceRef.current;
      const canReroute = now - lastReroutedAtRef.current > 3000;
      if (elapsed > 1000 && canReroute && destination && !rerouting) {
        lastReroutedAtRef.current = now;
        offRouteSinceRef.current = null;
        setRerouting(true);
        const session = navSessionRef.current;
        getRoute(pos.lat, pos.lon, destination.lat, destination.lon, profile)
          .then((r) => {
            // A route that finishes after the user closed navigation must not reopen it.
            if (navSessionRef.current !== session) return;
            setRoute(r);
            setCurrentStep(0);
            drawRoute(r.geometry);
            if (routeGeomRef.current) {
              const { point } = findClosestPointOnRoute(pos.lat, pos.lon, routeGeomRef.current);
              snapPointRef.current = { lat: point[1], lon: point[0], distance: 0 };
            }
          })
          .catch(() => {})
          .finally(() => { if (navSessionRef.current === session) setRerouting(false); });
      }
    } else {
      offRouteSinceRef.current = null;
    }

    if (destination && !arrivedRef.current) {
      const dArr = haversine(pos.lat, pos.lon, destination.lat, destination.lon);
      // The road point of the destination can be tens of meters from the house pin,
      // so the end of the route also counts as arrival.
      const end = coords[coords.length - 1];
      const dEnd = end ? haversine(pos.lat, pos.lon, end[1], end[0]) : Infinity;
      if (dArr < 20 || dEnd < 20) {
        arrivedRef.current = true;
        if (steps.length) setCurrentStep(steps.length - 1);
        setArrived(true);
        arrivedTimerRef.current = setTimeout(() => {
          arrivedTimerRef.current = null;
          arrivedRef.current = false;
          resetAll();
        }, 2500);
      }
    }
  }, [filteredUserPos, route, currentStep, destination, navStarted, profile, drawRoute, rerouting, resetAll]);

  const recenter = () => {
    if (filteredUserPos && mapRef.current) {
      zoomRef.current = mapRef.current.getZoom();
      setFollowing(true);
    }
  };

  const weatherBadgeClass = isNight
    ? 'bg-black/60 text-white border border-white/20'
    : 'bg-white/20 text-black border border-white/30';

  return (
    <div className="App" style={{ position: 'relative' }}>
      <div ref={mapContainerRef} className="absolute inset-0" />
      {mapInstance && routeCoords && (
        <RouteOverlay routeCoords={routeCoords} map={mapInstance} apiRef={routeApiRef} />
      )}
      {!route && (
        <SearchPanel
          onSelectDestination={handleSelectDestination}
          userPos={rawUserPos}
        />
      )}

      {error && !arrived && (
        <div className="absolute left-3 right-3 z-40 flex justify-center pointer-events-none" style={{ top: 'calc(4.5rem + env(safe-area-inset-top, 0px))' }}>
          <div className="pointer-events-auto flex items-center gap-2 rounded-xl bg-red-600/95 text-white text-sm px-3 py-2 shadow-lg max-w-[92%]">
            <span>{error}</span>
            <button onClick={() => setError(null)} className="text-white/80 shrink-0" aria-label="Închide"><X size={16} /></button>
          </div>
        </div>
      )}

      {arrived && (
        <div className="absolute left-3 right-3 z-40 flex justify-center pointer-events-none" style={{ top: 'calc(4.5rem + env(safe-area-inset-top, 0px))' }}>
          <div className="rounded-xl bg-green-600/95 text-white text-sm font-semibold px-4 py-2 shadow-lg">
            Ai ajuns la destinație.
          </div>
        </div>
      )}


      <div className="absolute right-3 z-30 flex flex-col gap-2" style={{ bottom: 'calc(12rem + env(safe-area-inset-bottom, 0px))' }}>
        <button
          onClick={recenter}
          className="w-11 h-11 rounded-full bg-white/30 backdrop-blur-sm border border-white/40 shadow-md flex items-center justify-center text-black/80 active:scale-95 transition-transform"
        >
          <Locate size={20} />
        </button>
      </div>

      {route && (
        <NavigationPanel
          route={route}
          currentStep={currentStep}
          destination={destination}
          onCancel={clearRoute}
          onFinish={clearRoute}
          navStarted={navStarted}
          onStart={startNavigation}
          rerouting={rerouting}
          userPos={snapPointRef.current || filteredUserPos}
        />
      )}

      {houseConfirm && (
        <div
          className="absolute inset-0 z-50 flex items-center justify-center px-4"
          style={{ background: 'rgba(0,0,0,0.35)' }}
          onClick={() => setHouseConfirm(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl p-5 shadow-2xl"
            style={{ background: '#ffffff', color: '#111827' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-base font-bold">Casa nr. {houseConfirm.number}</div>
            <div className="text-sm mt-1" style={{ color: '#4b5563' }}>Construiesc ruta până la această casă de la locația ta actuală?</div>
            <div className="mt-4 flex gap-2">
              <button
                onClick={() => setHouseConfirm(null)}
                className="flex-1 py-3 rounded-xl font-semibold"
                style={{ background: '#e5e7eb', color: '#111827' }}
              >
                Anulează
              </button>
              <button
                onClick={() => {
                  const h = houseConfirm;
                  setHouseConfirm(null);
                  if (!Number.isFinite(h.lat) || !Number.isFinite(h.lon)) return;
                  handleSelectDestination({ lat: h.lat, lon: h.lon, label: `Casa nr. ${h.number}, Florești` }, true);
                }}
                className="flex-1 py-3 rounded-xl font-semibold text-white"
                style={{ background: '#f59e0b' }}
              >
                Construiește ruta
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
