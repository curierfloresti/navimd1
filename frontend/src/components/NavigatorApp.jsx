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
}

class KalmanFilter2D {
  constructor(processNoise = 0.3, measurementNoise = 1.5) {
    this.filterLat = new KalmanFilter1D(processNoise, measurementNoise);
    this.filterLon = new KalmanFilter1D(processNoise, measurementNoise);
  }
  update(lat, lon) {
    return { lat: this.filterLat.update(lat), lon: this.filterLon.update(lon) };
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

// Direction of the route that lies ahead of the given position.
// The map uses it to keep the blue line in front of the user.
function routeBearingFrom(lat, lon, coords) {
  if (!coords || coords.length < 2) return null;
  const { index, point } = findClosestPointOnRoute(lat, lon, coords);
  const LOOK_AHEAD = 20;
  let fromLon = point[0];
  let fromLat = point[1];
  let remaining = LOOK_AHEAD;
  for (let i = index + 1; i < coords.length; i++) {
    const segLen = haversine(fromLat, fromLon, coords[i][1], coords[i][0]);
    if (segLen >= remaining && segLen > 0.01) {
      const t = remaining / segLen;
      const targetLon = fromLon + (coords[i][0] - fromLon) * t;
      const targetLat = fromLat + (coords[i][1] - fromLat) * t;
      return calcBearing(fromLat, fromLon, targetLat, targetLon);
    }
    remaining -= segLen;
    fromLon = coords[i][0];
    fromLat = coords[i][1];
  }
  const last = coords[coords.length - 1];
  if (haversine(fromLat, fromLon, last[1], last[0]) > 0.5) {
    return calcBearing(fromLat, fromLon, last[1], last[0]);
  }
  const n = coords.length;
  return calcBearing(coords[n - 2][1], coords[n - 2][0], coords[n - 1][1], coords[n - 1][0]);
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

function RouteOverlay({ routeCoords, map }) {
  const [points, setPoints] = useState([]);

  useEffect(() => {
    if (!map || !routeCoords || routeCoords.length === 0) {
      setPoints([]);
      return;
    }
    const update = () => {
      setPoints(routeCoords.map(([lng, lat]) => {
        const p = map.project([lng, lat]);
        return `${p.x},${p.y}`;
      }));
    };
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
    };
  }, [map, routeCoords]);

  if (points.length < 2) return null;
  return (
    <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 10 }}>
      <polyline points={points.join(' ')} fill="none" stroke="#1d4ed8" strokeWidth="12" strokeOpacity="0.25" strokeLinecap="round" strokeLinejoin="round" />
      <polyline points={points.join(' ')} fill="none" stroke="#2c7be5" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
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
  const firstPositionRef = useRef(true);
  const hasPositionRef = useRef(false);
  const animFrameRef = useRef(null);
  const animFromRef = useRef(null);
  const animToRef = useRef(null);
  const animStartRef = useRef(0);
  const animDurationRef = useRef(900);
  const displayPosRef = useRef(null);
  const followingRef = useRef(false);
  const bearingRef = useRef(0);
  const rotateFrameRef = useRef(null);
  const cameraEaseUntilRef = useRef(0);
  const compassTrackingRef = useRef(false);
  const lastCompassUpdateRef = useRef(0);
  const compassHandlerRef = useRef(null);

  const [mapReady, setMapReady] = useState(false);
  const [mapInstance, setMapInstance] = useState(null);
  const [rawUserPos, setRawUserPos] = useState(null);
  const [filteredUserPos, setFilteredUserPos] = useState(null);
  const [compass, setCompass] = useState(null);
  const [destination, setDestination] = useState(null);
  const [route, setRoute] = useState(null);
  const [routeCoords, setRouteCoords] = useState(null);
  const [currentStep, setCurrentStep] = useState(0);
  const [profile] = useState('driving');
  const [error, setError] = useState(null);
  const [following, setFollowing] = useState(true);
  useEffect(() => { followingRef.current = following; }, [following]);
  const [navStarted, setNavStarted] = useState(false);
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
    map.on('dragstart', () => setFollowing(false));
    mapRef.current = map;
    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
      }
    };
  }, []);

  const startCompassTracking = useCallback(() => {
    if (compassTrackingRef.current) return;
    compassTrackingRef.current = true;
    const onOrient = (e) => {
      let heading = null;
      // iOS gives the real compass heading (clockwise from north).
      if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading) && e.webkitCompassHeading >= 0) {
        heading = e.webkitCompassHeading;
      } else if (e.type === 'deviceorientationabsolute' || e.absolute === true) {
        // alpha turns counter-clockwise, so heading = 360 - alpha, adjusted for screen rotation.
        if (typeof e.alpha === 'number' && Number.isFinite(e.alpha)) {
          const screenAngle = (screen.orientation && typeof screen.orientation.angle === 'number')
            ? screen.orientation.angle
            : (window.orientation || 0);
          heading = ((360 - e.alpha + screenAngle) % 360 + 360) % 360;
        }
      }
      if (heading == null) return;
      const now = performance.now();
      if (now - lastCompassUpdateRef.current < 80) return;
      lastCompassUpdateRef.current = now;
      setCompass((prev) => {
        if (prev == null) return heading;
        const diff = ((heading - prev + 540) % 360) - 180;
        return (prev + diff * 0.3 + 360) % 360;
      });
    };
    window.addEventListener('deviceorientationabsolute', onOrient, true);
    window.addEventListener('deviceorientation', onOrient, true);
    compassHandlerRef.current = onOrient;
  }, []);

  const ensureCompass = useCallback(async () => {
    if (!window.DeviceOrientationEvent) return;
    try {
      if (typeof DeviceOrientationEvent.requestPermission === 'function') {
        const result = await DeviceOrientationEvent.requestPermission();
        if (result === 'granted') startCompassTracking();
      } else {
        startCompassTracking();
      }
    } catch (e) {
      startCompassTracking();
    }
  }, [startCompassTracking]);

  useEffect(() => {
    if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission !== 'function') {
      startCompassTracking();
    }
    return () => {
      if (compassHandlerRef.current) {
        window.removeEventListener('deviceorientationabsolute', compassHandlerRef.current, true);
        window.removeEventListener('deviceorientation', compassHandlerRef.current, true);
        compassHandlerRef.current = null;
      }
      if (rotateFrameRef.current) {
        cancelAnimationFrame(rotateFrameRef.current);
        rotateFrameRef.current = null;
      }
    };
  }, [startCompassTracking]);

  // Turn the map smoothly to a new bearing.
  const rotateCameraTo = useCallback((target) => {
    const map = mapRef.current;
    if (!map || !Number.isFinite(target)) return;
    target = ((target % 360) + 360) % 360;
    if (rotateFrameRef.current) cancelAnimationFrame(rotateFrameRef.current);
    const from = ((map.getBearing() % 360) + 360) % 360;
    const delta = ((target - from + 540) % 360) - 180;
    if (Math.abs(delta) < 0.5) {
      bearingRef.current = target;
      rotateFrameRef.current = null;
      return;
    }
    const start = performance.now();
    const duration = 350;
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const bearing = (from + delta * eased + 360) % 360;
      bearingRef.current = bearing;
      // The position animation reads bearingRef and writes the camera itself.
      // Writing here as well would cancel its camera move.
      if (followingRef.current && mapRef.current && !animFrameRef.current) {
        mapRef.current.jumpTo({ bearing });
      }
      if (t < 1) {
        rotateFrameRef.current = requestAnimationFrame(tick);
      } else {
        rotateFrameRef.current = null;
        bearingRef.current = target;
      }
    };
    rotateFrameRef.current = requestAnimationFrame(tick);
  }, []);

  useEffect(() => {
    if (!mapReady || !filteredUserPos || !firstPositionRef.current) return;
    firstPositionRef.current = false;
    const map = mapRef.current;
    if (!map) return;
    map.flyTo({
      center: [filteredUserPos.lon, filteredUserPos.lat],
      zoom: 18.5,
      duration: 400,
    });
    setFollowing(true);
  }, [mapReady, filteredUserPos]);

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

  const startSmoothAnimation = useCallback((targetLat, targetLon, navStartedMode) => {
    const map = mapRef.current;
    if (!mapReady || !map) {
      updateUserMarker(targetLat, targetLon);
      displayPosRef.current = { lat: targetLat, lon: targetLon };
      return;
    }
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    const from = displayPosRef.current || { lat: targetLat, lon: targetLon };
    animFromRef.current = from;
    animToRef.current = { lat: targetLat, lon: targetLon };
    animStartRef.current = performance.now();
    const dist = haversine(from.lat, from.lon, targetLat, targetLon);
    animDurationRef.current = Math.max(300, Math.min(1000, 300 + dist * 25));
    const followingMode = followingRef.current;

    const tick = (now) => {
      const t = Math.min(1, (now - animStartRef.current) / animDurationRef.current);
      const eased = 1 - Math.pow(1 - t, 3);
      const lat = animFromRef.current.lat + (animToRef.current.lat - animFromRef.current.lat) * eased;
      const lon = animFromRef.current.lon + (animToRef.current.lon - animFromRef.current.lon) * eased;
      displayPosRef.current = { lat, lon };
      if (userMarkerRef.current) userMarkerRef.current.setLngLat([lon, lat]);
      else updateUserMarker(lat, lon);
      if (followingMode) {
        const zoom = navStartedMode ? 18.5 : 18;
        const bearing = navStartedMode ? bearingRef.current : 0;
        const opts = {
          center: [lon, lat],
          zoom,
          bearing,
          pitch: 0,
        };
        if (navStartedMode) opts.padding = { top: 280, bottom: 150, left: 0, right: 0 };
        map.jumpTo(opts);
      }
      if (t < 1) {
        animFrameRef.current = requestAnimationFrame(tick);
      } else {
        animFrameRef.current = null;
        displayPosRef.current = { lat: targetLat, lon: targetLon };
      }
    };
    animFrameRef.current = requestAnimationFrame(tick);
  }, [mapReady, updateUserMarker]);

  useEffect(() => {
    if (!('geolocation' in navigator)) return;

    const onPos = (pos) => {
      const { latitude, longitude, heading, accuracy, speed } = pos.coords;
      hasPositionRef.current = true;
      setError((prev) => (prev === 'Nu s-a putut obține geolocația.' ? null : prev));
      const now = Date.now();
      if (now - lastUpdateTimeRef.current < 100) return;
      lastUpdateTimeRef.current = now;

      const filtered = kalmanFilterRef.current.update(latitude, longitude);
      setRawUserPos({ lat: latitude, lon: longitude, heading, accuracy, speed });
      setFilteredUserPos({ lat: filtered.lat, lon: filtered.lon, heading, accuracy, speed });

      if (firstPositionRef.current && mapRef.current) {
        firstPositionRef.current = false;
        const map = mapRef.current;
        map.flyTo({
          center: [filtered.lon, filtered.lat],
          zoom: 18.5,
          duration: 400,
        });
        setFollowing(true);
        displayPosRef.current = { lat: filtered.lat, lon: filtered.lon };
        updateUserMarker(filtered.lat, filtered.lon);
        return;
      }

      if (navStarted && routeGeomRef.current) {
        const coords = routeGeomRef.current;
        if (coords.length >= 2) {
          const { point, distance } = findClosestPointOnRoute(filtered.lat, filtered.lon, coords);
          if (distance < 30) {
            snapPointRef.current = { lat: point[1], lon: point[0], distance };
            startSmoothAnimation(point[1], point[0], true);
          } else {
            snapPointRef.current = null;
            startSmoothAnimation(filtered.lat, filtered.lon, true);
          }
        } else {
          startSmoothAnimation(filtered.lat, filtered.lon, true);
        }
      } else {
        startSmoothAnimation(filtered.lat, filtered.lon, false);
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
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    };
  }, [navStarted, updateUserMarker, startSmoothAnimation]);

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

  useEffect(() => {
    if (!filteredUserPos || !routeGeomRef.current || !navStarted) return;
    const fullCoords = routeGeomRef.current;
    if (fullCoords.length < 2) return;
    const pos = snapPointRef.current || filteredUserPos;
    if (!pos) return;
    const { index, point } = findClosestPointOnRoute(pos.lat, pos.lon, fullCoords);
    const newCoords = [point, ...fullCoords.slice(index + 1)];
    setRouteCoords(newCoords);
  }, [filteredUserPos, navStarted]);

  const drawRoute = useCallback((geo) => {
    routeGeomRef.current = geo.coordinates;
    setRouteCoords(geo.coordinates);
  }, []);

  const resetAll = useCallback(() => {
    if (animFrameRef.current) { cancelAnimationFrame(animFrameRef.current); animFrameRef.current = null; }
    if (rotateFrameRef.current) { cancelAnimationFrame(rotateFrameRef.current); rotateFrameRef.current = null; }
    bearingRef.current = 0;
    if (destMarkerRef.current) { destMarkerRef.current.remove(); destMarkerRef.current = null; }
    const map = mapRef.current;
    if (map) {
      const pos = displayPosRef.current;
      if (pos) {
        map.easeTo({ center: [pos.lon, pos.lat], pitch: 0, bearing: 0, zoom: 18.5, duration: 600 });
      } else {
        map.easeTo({ pitch: 0, bearing: 0, zoom: 18, duration: 600 });
      }
    }
    setFollowing(true);
    routeGeomRef.current = null;
    snapPointRef.current = null;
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
      map.fitBounds(bounds, {
        padding: { top: 80, bottom: 160, left: 40, right: 40 },
        maxZoom: 19.5,
        duration: 800,
      });
      setFollowing(false);
    } catch (e) {
      if (destMarkerRef.current) { destMarkerRef.current.remove(); destMarkerRef.current = null; }
      setDestination(null);
      setError('Nu s-a putut construi ruta. Verifică conexiunea la internet și încearcă din nou.');
    }
  }, [rawUserPos, drawRoute, profile]);

  const startNavigation = useCallback(() => {
    if (!route || !rawUserPos) return;
    setError(null);
    ensureCompass();
    setNavStarted(true);
    setFollowing(true);
    offRouteSinceRef.current = null;
    arrivedRef.current = false;
    const map = mapRef.current;
    if (map) {
      const pos = snapPointRef.current || { lat: rawUserPos.lat, lon: rawUserPos.lon };
      if (routeGeomRef.current) {
        const { index, point } = findClosestPointOnRoute(pos.lat, pos.lon, routeGeomRef.current);
        const newCoords = [point, ...routeGeomRef.current.slice(index + 1)];
        setRouteCoords(newCoords);
      }
      // Point the map along the route so the blue line stays ahead.
      let startBearing = routeBearingFrom(pos.lat, pos.lon, routeGeomRef.current);
      if (startBearing == null) startBearing = compass ?? rawUserPos.heading ?? 0;
      if (!Number.isFinite(startBearing)) startBearing = 0;
      bearingRef.current = startBearing;
      // Rotate only after this move ends; jumpTo would cancel it.
      cameraEaseUntilRef.current = performance.now() + 750;
      map.easeTo({
        center: [rawUserPos.lon, rawUserPos.lat],
        zoom: 18.5,
        bearing: startBearing,
        pitch: 0,
        duration: 700,
        padding: { top: 280, bottom: 150, left: 0, right: 0 },
      });
    }
  }, [route, rawUserPos, compass, ensureCompass]);

  // Keep the map turned along the route while navigating. The compass is only
  // a fallback, because many phones give no reliable compass heading.
  useEffect(() => {
    if (!navStarted || !following) return;
    if (performance.now() < cameraEaseUntilRef.current) return;
    const pos = snapPointRef.current || filteredUserPos;
    let bearing = null;
    if (pos) {
      bearing = routeBearingFrom(pos.lat, pos.lon, routeGeomRef.current);
      if (bearing == null) {
        if (compass != null && Number.isFinite(compass)) bearing = compass;
        else if (filteredUserPos && filteredUserPos.heading != null && Number.isFinite(filteredUserPos.heading)) bearing = filteredUserPos.heading;
      }
    } else if (compass != null && Number.isFinite(compass)) {
      bearing = compass;
    }
    if (bearing == null) return;
    rotateCameraTo(bearing);
  }, [navStarted, following, filteredUserPos, compass, routeCoords, rotateCameraTo]);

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
      const pos = snapPointRef.current || filteredUserPos;
      mapRef.current.flyTo({ center: [pos.lon, pos.lat], zoom: 18.5, duration: 600 });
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
        <RouteOverlay routeCoords={routeCoords} map={mapInstance} />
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
