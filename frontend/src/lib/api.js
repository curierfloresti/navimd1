import axios from 'axios';
import { FLORESTI_STREETS } from './florestiStreets';

// The backend URL is optional. When it is missing (or wrong), the app works
// directly with public OpenStreetMap services, so it never calls a dead URL.
const RAW_BACKEND_URL = (process.env.REACT_APP_BACKEND_URL || '').trim();
const BACKEND_URL = RAW_BACKEND_URL && RAW_BACKEND_URL !== 'undefined' ? RAW_BACKEND_URL : '';
export const API = BACKEND_URL ? `${BACKEND_URL}/api` : '';

export const api = axios.create({ baseURL: API, timeout: 45000 });

const FLORESTI_CENTER = { lat: 47.89286, lon: 28.29854 };
const MAX_DISTANCE_METERS = 4000;
const OVERPASS_URL = 'https://overpass.openstreetmap.fr/api/interpreter';
const PHOTON_URL = 'https://photon.komoot.io/api/';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const OSRM_URL = 'https://router.project-osrm.org';

function normalizeText(value) {
  return String(value || '').trim()
    .replace(/[şș]/g, 's').replace(/[ţț]/g, 't').replace(/[ăâ]/g, 'a').replace(/î/g, 'i')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizeStreet(value) {
  let text = normalizeText(value);
  for (const prefix of ['strada', 'stradela', 'street', 'bulevardul', 'bd', 'bulevard', 'ulita', 'ul']) {
    if (text.startsWith(prefix) && text.length > prefix.length) { text = text.slice(prefix.length); break; }
  }
  for (const suffix of ['street', 'strada', 'stradela', 'bulevard', 'bulevardul']) {
    if (text.endsWith(suffix) && text.length > suffix.length) { text = text.slice(0, -suffix.length); break; }
  }
  return text;
}

function distanceMeters(lat1, lon1, lat2, lon2) {
  const toRad = (n) => (n * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function inFloresti(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0
    && distanceMeters(FLORESTI_CENTER.lat, FLORESTI_CENTER.lon, lat, lon) <= MAX_DISTANCE_METERS;
}

const CITY_CENTER_CACHE = new Map();
const CITY_HOUSES_CACHE = new Map();

export async function getCityCenter(city) {
  const key = String(city || '').trim();
  if (CITY_CENTER_CACHE.has(key)) return CITY_CENTER_CACHE.get(key);
  let center = null;
  try {
    const url = `${PHOTON_URL}?q=${encodeURIComponent(key + ', Moldova')}&limit=5`;
    const response = await fetch(url);
    if (response.ok) {
      const data = await response.json();
      for (const feature of data.features || []) {
        const props = feature.properties || {};
        const name = props.name || props.city;
        if (name && normalizeText(name) === normalizeText(key)) {
          const country = normalizeText(props.country || '');
          if (!country || country === 'moldova') {
            const coords = feature.geometry?.coordinates || [];
            if (coords.length >= 2) { center = { lat: Number(coords[1]), lon: Number(coords[0]) }; break; }
          }
        }
      }
      if (!center && (data.features || []).length) {
        const feature = data.features[0];
        const coords = feature.geometry?.coordinates || [];
        if (coords.length >= 2) center = { lat: Number(coords[1]), lon: Number(coords[0]) };
      }
    }
  } catch (error) { /* fall through */ }
  if (!center) {
    try {
      const response = await fetch(`${NOMINATIM_URL}?q=${encodeURIComponent(key + ', Moldova')}&format=jsonv2&limit=5&countrycodes=md`, { headers: { 'User-Agent': 'Navigator-MD/1.0' } });
      if (response.ok) {
        const data = await response.json();
        for (const item of data || []) {
          const first = String(item.display_name || '').split(',')[0].trim();
          if (normalizeText(first) === normalizeText(key)) { center = { lat: Number(item.lat), lon: Number(item.lon) }; break; }
        }
        if (!center && (data || []).length) center = { lat: Number(data[0].lat), lon: Number(data[0].lon) };
      }
    } catch (error) { /* ignore */ }
  }
  if (center) CITY_CENTER_CACHE.set(key, center);
  return center;
}

export async function inCityArea(city, lat, lon) {
  if (normalizeText(city) === 'floresti') return inFloresti(lat, lon);
  const center = await getCityCenter(city);
  if (!center) return true;
  return Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0
    && distanceMeters(center.lat, center.lon, lat, lon) <= 6000;
}

async function loadCityHouses(city) {
  const key = String(city || '').trim();
  if (CITY_HOUSES_CACHE.has(key)) return CITY_HOUSES_CACHE.get(key);
  const center = await getCityCenter(city);
  const map = new Map();
  if (center) {
    const query = `[out:json][timeout:30];(node(around:4000,${center.lat},${center.lon})["addr:housenumber"]["addr:street"];way(around:4000,${center.lat},${center.lon})["addr:housenumber"]["addr:street"];);out tags center;`;
    try {
      const response = await fetch(OVERPASS_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `data=${encodeURIComponent(query)}` });
      if (response.ok) {
        const data = await response.json();
        for (const element of data.elements || []) {
          const tags = element.tags || {};
          const street = normalizeText(tags['addr:street']);
          const number = String(tags['addr:housenumber'] || '').trim();
          if (!street || !number) continue;
          const town = normalizeText(tags['addr:city'] || tags['addr:municipality'] || '');
          if (town && !town.includes(normalizeText(city))) continue;
          const lat = element.lat ?? element.center?.lat;
          const lon = element.lon ?? element.center?.lon;
          if (!map.has(street)) map.set(street, []);
          map.get(street).push({ number, lat, lon });
        }
      }
    } catch (error) { /* ignore */ }
  }
  CITY_HOUSES_CACHE.set(key, map);
  return map;
}

// Street names used by the house data can differ from the road names
// (e.g. road "Strada Anton Makarenko", houses "Strada Andrei Makarenko").
const STREET_ALIASES = {
  [normalizeText('Strada Anton Makarenko')]: { houses: 'stradaandreimakarenko', search: ['Strada Andrei Makarenko'] },
  [normalizeText('Strada Aviatorul Beleaev')]: { houses: 'stradaaviatorulpavelbeleaev', search: ['Strada Aviatorul Pavel Beleaev'] },
  [normalizeText('Strada Gavriil Musicescu')]: { houses: 'stradagavrilmusicescu', search: ['Strada Gavril Musicescu'] },
  [normalizeText('Strada Ioan Vodă cel Viteaz')]: { houses: 'stradaioanvoda', search: ['Strada Ioan Vodă'] },
  [normalizeText('Strada Iona Iakir')]: { houses: 'stradaionaiachir', search: ['Strada Iona Aiachir'] },
  [normalizeText('Strada Nicolae Tcacenco')]: { houses: 'stradapaveltcacenco', search: ['Strada Pavel Tcacenco'] },
  [normalizeText('Strada Constantin Negruzzi')]: { houses: 'stradaconstantinnegruta', search: ['Strada Constantin Negruță'] },
  [normalizeText('Strada Gribov')]: { houses: 'stradanicolaegribov', search: [] },
  [normalizeText('Strada Vasile Alexandri')]: { houses: 'stradavasilealecsandri', search: [] },
  [normalizeText('Piața Independenței')]: { houses: 'stradaindependentei', search: [] },
  [normalizeText('Stradela Constantin Stamati')]: { houses: 'stradaconstantinstamati', search: [] },
  [normalizeText('Stradela Gheorghe Asachi')]: { houses: 'stradagheorgheasachi', search: [] },
  [normalizeText('Stradela Miorița')]: { houses: 'stradamiorita', search: [] },
  [normalizeText('Stradela Nicolae Tcaci')]: { houses: 'stradanicolaetcaci', search: [] },
};

// ===== LOCAL SEARCH (no backend needed) =====

function localSearchStreets(q) {
  let query = normalizeText(q);
  for (const prefix of ['stradela', 'strada', 'str', 'bulevardul', 'bulevard', 'bd']) {
    if (query.startsWith(prefix) && query.length > prefix.length) { query = query.slice(prefix.length); break; }
  }
  if (!query) return { results: [], priority_city: 'Florești' };
  const results = FLORESTI_STREETS
    .filter((name) => {
      const alias = STREET_ALIASES[normalizeText(name)];
      const names = [name, ...((alias && alias.search) || [])];
      return names.some((variant) => normalizeStreet(variant).includes(query));
    })
    .map((name, index) => ({
      id: `floresti-${normalizeStreet(name)}-${index}`,
      name,
      parent_name: 'Florești',
      type: 'street',
      count: 0,
      buildings: [],
    }));
  return { results, priority_city: 'Florești' };
}

// ===== HOUSES FROM OPENSTREETMAP (Overpass) =====

let housesPromise = null;

function loadAllHouses() {
  if (!housesPromise) {
    housesPromise = (async () => {
      const query = '[out:json][timeout:30];(node(around:2500,47.89286,28.29854)["addr:housenumber"]["addr:street"];way(around:2500,47.89286,28.29854)["addr:housenumber"]["addr:street"];);out tags center;';
      const response = await fetch(OVERPASS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(query)}`,
      });
      if (!response.ok) throw new Error(`Overpass error ${response.status}`);
      const data = await response.json();
      const map = new Map();
      for (const element of data.elements || []) {
        const tags = element.tags || {};
        // Keep the street type in the key: Bulevardul Victoriei and Strada Victoriei are different streets.
        const street = normalizeText(tags['addr:street']);
        const number = String(tags['addr:housenumber'] || '').trim();
        if (!street || !number) continue;
        // Skip houses of other localities that share a street name (e.g. Vărvăreuca has its own Strada Miron Costin).
        const town = normalizeText(tags['addr:city'] || '');
        if (town && !town.includes('floresti')) continue;
        const lat = element.lat ?? element.center?.lat;
        const lon = element.lon ?? element.center?.lon;
        if (!map.has(street)) map.set(street, []);
        map.get(street).push({ number, lat, lon });
      }
      return map;
    })().catch((error) => { housesPromise = null; throw error; });
  }
  return housesPromise;
}

function housesForStreet(map, street) {
  const full = normalizeText(street);
  const alias = STREET_ALIASES[full];
  const key = alias ? alias.houses : full;
  return map.get(key) || [];
}

// All street names (road name, aliases and house-data name) without the type prefix.
function streetNameVariants(street) {
  const full = normalizeText(street);
  const alias = STREET_ALIASES[full];
  const names = new Set([normalizeStreet(street)]);
  if (alias) {
    names.add(normalizeStreet(alias.houses));
    for (const extra of alias.search || []) names.add(normalizeStreet(extra));
  }
  return names;
}

async function localStreetBuildings(street, city = 'Florești') {
  if (normalizeText(city) !== 'floresti') {
    const map = await loadCityHouses(city);
    const key = normalizeText(street);
    let houses = map.get(key);
    if (!houses) {
      for (const [mapKey, value] of map) {
        if (normalizeStreet(mapKey) === normalizeStreet(key)) { houses = value; break; }
      }
    }
    const numbers = [...new Set((houses || []).map((house) => house.number))];
    return numbers.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }
  const map = await loadAllHouses();
  const houses = housesForStreet(map, street);
  const numbers = [...new Set(houses.map((house) => house.number))];
  return numbers.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

// ===== GEOCODING =====

async function photonFindHouse(street, building, city = 'Florești') {
  const variants = streetNameVariants(street);
  const wantedHouse = normalizeText(building);
  const center = await getCityCenter(city);
  const url = `${PHOTON_URL}?limit=5&q=${encodeURIComponent(`${building} ${street}, ${city}, Moldova`)}` + (center ? `&lat=${center.lat}&lon=${center.lon}` : '');
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Photon error ${response.status}`);
  const data = await response.json();
  for (const feature of data.features || []) {
    const props = feature.properties || {};
    const coords = feature.geometry?.coordinates || [];
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!(await inCityArea(city, lat, lon))) continue;
    const featureStreet = normalizeStreet(props.street || props.name || '');
    if (!variants.has(featureStreet)) continue;
    if (normalizeText(props.housenumber || '') !== wantedHouse) continue;
    const locality = normalizeText(`${props.city || ''}${props.district || ''}${props.county || ''}`);
    if (locality && !locality.includes(normalizeText(city))) continue;
    return { lat, lon };
  }
  const error = new Error(`Exact house address not found in ${city}`);
  error.response = { status: 404 };
  throw error;
}

async function localGeocode(street, building, city = 'Florești') {
  const wantedHouse = normalizeText(building);
  if (normalizeText(city) === 'floresti') {
    try {
      const map = await loadAllHouses();
      const exact = housesForStreet(map, street)
        .filter((house) => normalizeText(house.number) === wantedHouse && inFloresti(house.lat, house.lon));
      if (exact.length === 1) return { lat: Number(exact[0].lat), lon: Number(exact[0].lon) };
      if (exact.length > 1) {
        try {
          const pick = await photonFindHouse(street, building, city);
          const nearest = exact.reduce((best, house) => (
            distanceMeters(house.lat, house.lon, pick.lat, pick.lon) < distanceMeters(best.lat, best.lon, pick.lat, pick.lon)
              ? house : best
          ));
          return { lat: Number(nearest.lat), lon: Number(nearest.lon) };
        } catch (error) {
          return { lat: Number(exact[0].lat), lon: Number(exact[0].lon) };
        }
      }
    } catch (error) {
      // Fall through to Photon.
    }
    return photonFindHouse(street, building, city);
  }

  try {
    const map = await loadCityHouses(city);
    const key = normalizeText(street);
    let houses = map.get(key);
    if (!houses) {
      for (const [mapKey, value] of map) {
        if (normalizeStreet(mapKey) === normalizeStreet(key)) { houses = value; break; }
      }
    }
    const exact = (houses || []).filter((house) => normalizeText(house.number) === wantedHouse && inCityArea(city, house.lat, house.lon));
    if (exact.length === 1) return { lat: Number(exact[0].lat), lon: Number(exact[0].lon) };
    if (exact.length > 1) {
      try {
        const pick = await photonFindHouse(street, building, city);
        const nearest = exact.reduce((best, house) => (
          distanceMeters(house.lat, house.lon, pick.lat, pick.lon) < distanceMeters(best.lat, best.lon, pick.lat, pick.lon)
            ? house : best
        ));
        return { lat: Number(nearest.lat), lon: Number(nearest.lon) };
      } catch (error) {
        return { lat: Number(exact[0].lat), lon: Number(exact[0].lon) };
      }
    }
  } catch (error) {
    // Fall through to Photon.
  }
  return photonFindHouse(street, building, city);
}

// ===== PUBLIC API FUNCTIONS =====

function isStreetFeature(props) {
  if (props?.osm_key === 'highway') {
    return !['bus_stop', 'turning_circle', 'crossing', 'traffic_signals', 'street_lamp'].includes(props.osm_value);
  }
  const name = normalizeText(props?.name || '');
  return ['strada', 'stradela', 'bulevardul', 'bulevard', 'bd'].some((prefix) => name.startsWith(prefix));
}

async function photonStreetsForCity(q, city) {
  const center = await getCityCenter(city);
  const url = `${PHOTON_URL}?q=${encodeURIComponent(`${q}, ${city}, Moldova`)}&limit=15` + (center ? `&lat=${center.lat}&lon=${center.lon}` : '');
  try {
    const response = await fetch(url);
    if (!response.ok) return [];
    const data = await response.json();
    const wanted = normalizeStreet(q);
    const seen = new Set();
    const out = [];
    for (const feature of data.features || []) {
      const props = feature.properties || {};
      if (!isStreetFeature(props)) continue;
      const locality = normalizeText(`${props.city || ''}${props.district || ''}${props.county || ''}`);
      if (locality && !locality.includes(normalizeText(city))) continue;
      const name = String(props.name || '').trim();
      if (!name) continue;
      const key = normalizeStreet(name);
      if (wanted && !key.includes(wanted)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(name);
    }
    return out;
  } catch (error) {
    return [];
  }
}

export async function searchStreets(q, cities = ['Florești']) {
  const cityList = (Array.isArray(cities) ? cities : [cities]).filter(Boolean);
  // Florești is always first, regardless of selection order.
  const ordered = [...cityList].sort((a, b) => {
    const aF = normalizeText(a) === 'floresti';
    const bF = normalizeText(b) === 'floresti';
    if (aF && !bF) return -1;
    if (!aF && bF) return 1;
    return 0;
  });
  const effective = ordered.length ? ordered : ['Florești'];
  const results = [];
  const seen = new Set();
  for (const city of effective) {
    if (normalizeText(city) === 'floresti') {
      const data = localSearchStreets(q);
      for (const item of data.results || []) {
        const key = `floresti|${normalizeStreet(item.name)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ ...item, parent_name: city, city });
      }
    } else {
      const streets = await photonStreetsForCity(q, city);
      for (const name of streets) {
        const key = `${normalizeText(city)}|${normalizeStreet(name)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({ id: `${normalizeText(city)}-${normalizeStreet(name)}`, name, parent_name: city, type: 'street', count: 0, buildings: [], city });
      }
    }
  }
  if (BACKEND_URL && effective.length === 1 && normalizeText(effective[0]) === 'floresti') {
    try {
      const { data } = await api.get('/search', { params: { q, location: 'Florești', lang: 'ro' } });
      if (data && Array.isArray(data.results) && data.results.length) {
        // Merge backend results for Florești if local returned nothing.
        if (!results.length) {
          for (const item of data.results) {
            const key = `floresti|${normalizeStreet(item.name)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            results.push({ ...item, parent_name: 'Florești', city: 'Florești' });
          }
        }
      }
    } catch (error) { /* ignore */ }
  }
  return { results, priority_city: effective[0] || 'Florești', cities: effective };
}

function buildInstruction(step) {
  const maneuver = step.maneuver || {};
  const kind = maneuver.type || '';
  const modifier = maneuver.modifier || '';
  const name = step.name || '';
  const directions = {
    left: 'la stânga', right: 'la dreapta', 'sharp left': 'brusc la stânga', 'sharp right': 'brusc la dreapta',
    'slight left': 'ușor la stânga', 'slight right': 'ușor la dreapta', straight: 'drept înainte', uturn: 'întoarceți-vă',
  };
  const direction = directions[modifier] || modifier;
  if (kind === 'depart') return name ? `Începeți deplasarea pe ${name}` : 'Începeți deplasarea';
  if (kind === 'arrive') return 'Ați ajuns la destinație';
  if (kind === 'turn') return name ? `Virați ${direction} pe ${name}` : `Virați ${direction}`;
  if (kind === 'roundabout' || kind === 'rotary') {
    const exit = maneuver.exit || 1;
    return name ? `La sensul giratoriu, luați ieșirea ${exit} spre ${name}` : `La sensul giratoriu, luați ieșirea ${exit}`;
  }
  if (kind === 'continue') return name ? `Continuați ${direction} pe ${name}` : `Continuați ${direction}`;
  return name ? `Mergeți pe ${name}` : 'Continuați deplasarea';
}

async function localRoute(fromLat, fromLon, toLat, toLon, profile = 'driving') {
  const profiles = { driving: 'driving', car: 'driving', walking: 'walking', foot: 'walking', cycling: 'cycling' };
  const kind = profiles[String(profile || 'driving').toLowerCase()] || 'driving';
  const coords = `${fromLon},${fromLat};${toLon},${toLat}`;
  const url = `${OSRM_URL}/route/v1/${kind}/${coords}?steps=true&geometries=geojson&overview=full&annotations=true`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`OSRM error ${response.status}`);
  const data = await response.json();
  if (data.code !== 'Ok' || !data.routes?.length) throw new Error('No route found');
  const route = data.routes[0];
  const steps = [];
  for (const leg of route.legs || []) {
    for (const step of leg.steps || []) {
      const maneuver = step.maneuver || {};
      steps.push({
        distance: step.distance || 0,
        duration: step.duration || 0,
        name: step.name || '',
        instruction: buildInstruction(step),
        type: maneuver.type,
        modifier: maneuver.modifier,
        location: maneuver.location,
        geometry: step.geometry,
      });
    }
  }
  return { distance: route.distance || 0, duration: route.duration || 0, geometry: route.geometry, steps };
}

export async function getRoute(fromLat, fromLon, toLat, toLon, profile = 'driving') {
  if (!BACKEND_URL) return localRoute(fromLat, fromLon, toLat, toLon, profile);
  try {
    const { data } = await api.post('/route', {
      from_lat: fromLat, from_lon: fromLon, to_lat: toLat, to_lon: toLon, profile,
    });
    return data;
  } catch (error) {
    return localRoute(fromLat, fromLon, toLat, toLon, profile);
  }
}

export async function getStreetBuildings(street, city = 'Florești') {
  if (normalizeText(city) !== 'floresti') {
    try { return await localStreetBuildings(street, city); } catch (error) { return []; }
  }
  if (!BACKEND_URL) return localStreetBuildings(street, city);
  try {
    const { data } = await api.get('/buildings', { params: { street_name: street, city, lang: 'ro' } });
    if (data.buildings?.length) return data.buildings;
  } catch (error) {
    // Fall through to local houses.
  }
  try {
    return await localStreetBuildings(street, city);
  } catch (error) {
    return [];
  }
}

export async function geocodeBuilding(street, building, city = 'Florești') {
  if (normalizeText(city) !== 'floresti') {
    try { return await localGeocode(street, building, city); } catch (error) { return null; }
  }
  if (!BACKEND_URL) return localGeocode(street, building, city);
  try {
    const { data } = await api.get('/geocode', { params: { street, building, city } });
    return data;
  } catch (error) {
    return localGeocode(street, building, city);
  }
}

// Vector map style (OpenFreeMap / OpenMapTiles): beige buildings with outlines,
// bold house numbers and bold street names. Vector tiles stay sharp at every zoom.
const FALLBACK_STYLE_URL = {
  version: 8,
  name: 'Navigator MD',
  glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
  sprite: 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm',
  sources: {
    openmaptiles: {
      type: 'vector',
      url: 'https://tiles.openfreemap.org/planet',
      attribution: '© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors',
    },
    // Building shapes: OpenFreeMap has only a few buildings at its max zoom, VersaTiles has all of them.
    shortbread: {
      type: 'vector',
      tiles: ['https://tiles.versatiles.org/tiles/osm/{z}/{x}/{y}'],
      minzoom: 0,
      maxzoom: 14,
    },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#f7f3ea' } },
    { id: 'landuse', type: 'fill', source: 'openmaptiles', 'source-layer': 'landuse', paint: { 'fill-color': '#f2ede1', 'fill-opacity': 0.8 } },
    {
      id: 'landuse-green', type: 'fill', source: 'openmaptiles', 'source-layer': 'landuse',
      filter: ['match', ['get', 'class'], ['stadium', 'pitch', 'playground', 'park', 'garden', 'sports_centre', 'recreation_ground', 'zoo'], true, false],
      paint: { 'fill-color': '#d5e8c4', 'fill-opacity': 0.95 },
    },
    {
      id: 'landuse-green-outline', type: 'line', source: 'openmaptiles', 'source-layer': 'landuse',
      filter: ['match', ['get', 'class'], ['stadium', 'pitch', 'playground', 'park', 'garden', 'sports_centre', 'recreation_ground', 'zoo'], true, false],
      paint: { 'line-color': '#b8d3a3', 'line-width': ['interpolate', ['linear'], ['zoom'], 13, 0.5, 18, 1.6] },
    },
    { id: 'landcover', type: 'fill', source: 'openmaptiles', 'source-layer': 'landcover', filter: ['match', ['get', 'class'], ['wood', 'grass', 'farmland'], true, false], paint: { 'fill-color': '#e4ecd6', 'fill-opacity': 0.7 } },
    { id: 'park', type: 'fill', source: 'openmaptiles', 'source-layer': 'park', paint: { 'fill-color': '#dfe9cf', 'fill-opacity': 0.75 } },
    { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water', paint: { 'fill-color': '#cfe3f3' } },
    {
      id: 'road-casing', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation',
      filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'], true, false],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ddd6c6', 'line-width': ['interpolate', ['exponential', 1.3], ['zoom'], 13, 1, 15, 5, 17, 12, 19, 26] },
    },
    {
      id: 'road', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation',
      filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'], true, false],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['exponential', 1.3], ['zoom'], 13, 0.4, 15, 3.4, 17, 9, 19, 21] },
    },
    {
      id: 'path', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation',
      filter: ['match', ['get', 'class'], ['path', 'track'], true, false],
      paint: { 'line-color': '#d9d2c2', 'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.6, 19, 2.5], 'line-dasharray': [2, 1.5] },
    },
    {
      id: 'building', type: 'fill', source: 'shortbread', 'source-layer': 'buildings', minzoom: 14,
      paint: { 'fill-color': '#e9e2d2', 'fill-outline-color': '#c9bfa8' },
    },
    {
      id: 'building-outline', type: 'line', source: 'shortbread', 'source-layer': 'buildings', minzoom: 15,
      layout: { 'line-join': 'round' },
      paint: { 'line-color': '#c9bfa8', 'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.6, 19, 2.2] },
    },
    {
      id: 'housenumber', type: 'symbol', source: 'openmaptiles', 'source-layer': 'housenumber', minzoom: 15,
      layout: {
        'text-field': ['get', 'housenumber'],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 15, 9, 16, 11, 17, 12.5, 18, 14, 19, 15],
        'text-allow-overlap': true,
        'text-ignore-placement': true,
      },
      paint: { 'text-color': '#555555', 'text-halo-color': '#ffffff', 'text-halo-width': 1 },
    },
    {
      id: 'road-label', type: 'symbol', source: 'openmaptiles', 'source-layer': 'transportation_name', minzoom: 14,
      layout: {
        'symbol-placement': 'line',
        'text-field': ['coalesce', ['get', 'name:ro'], ['get', 'name']],
        'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 14, 10, 16, 12, 18, 15, 19, 17],
        'text-rotation-alignment': 'map',
        'symbol-spacing': 280,
      },
      paint: { 'text-color': '#7d766a', 'text-halo-color': '#f7f3ea', 'text-halo-width': 1.6 },
    },
    {
      id: 'place-label', type: 'symbol', source: 'openmaptiles', 'source-layer': 'place', minzoom: 10,
      filter: ['match', ['get', 'class'], ['city', 'town', 'village', 'suburb', 'neighbourhood', 'quarter'], true, false],
      layout: {
        'text-field': ['coalesce', ['get', 'name:ro'], ['get', 'name']],
        'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 10, 11, 14, 14, 17, 16],
        'text-max-width': 8,
      },
      paint: { 'text-color': '#5d574d', 'text-halo-color': '#ffffff', 'text-halo-width': 1.8 },
    },
    // Shops, pharmacies, bars, cafes and other commercial places.
    {
      id: 'poi-commerce', type: 'symbol', source: 'openmaptiles', 'source-layer': 'poi', minzoom: 16,
      filter: ['all',
        ['match', ['geometry-type'], ['Point', 'MultiPoint'], true, false],
        ['match', ['get', 'class'], ['shop', 'grocery', 'pharmacy', 'restaurant', 'fast_food', 'cafe', 'bar', 'beer', 'pub', 'bakery', 'butcher', 'bank', 'fuel', 'hairdresser', 'lodging', 'cinema', 'theatre', 'nightclub', 'ice_cream', 'alcohol_shop', 'clothing_store', 'bicycle', 'kiosk'], true, false],
      ],
      layout: {
        'icon-image': ['coalesce', ['image', ['get', 'subclass']], ['image', ['get', 'class']]],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 16, 0.5, 18, 0.7, 19, 0.85],
        'text-field': ['coalesce', ['get', 'name:ro'], ['get', 'name']],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 16, 10, 18, 11.5, 19, 12.5],
        'text-anchor': 'top',
        'text-offset': [0, 0.8],
        'text-max-width': 8,
        'text-optional': true,
      },
      paint: { 'text-color': '#4b5563', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 },
    },
    // Other places (schools, clinics, churches, monuments...) at closer zoom.
    {
      id: 'poi-other', type: 'symbol', source: 'openmaptiles', 'source-layer': 'poi', minzoom: 17.2,
      filter: ['all',
        ['match', ['geometry-type'], ['Point', 'MultiPoint'], true, false],
        ['!', ['match', ['get', 'class'], ['shop', 'grocery', 'pharmacy', 'restaurant', 'fast_food', 'cafe', 'bar', 'beer', 'pub', 'bakery', 'butcher', 'bank', 'fuel', 'hairdresser', 'lodging', 'cinema', 'theatre', 'nightclub', 'ice_cream', 'alcohol_shop', 'clothing_store', 'bicycle', 'kiosk', 'parking', 'gate', 'bicycle_parking', 'bench', 'waste_basket', 'entrance', 'barrier'], true, false]],
      ],
      layout: {
        'icon-image': ['coalesce', ['image', ['get', 'subclass']], ['image', ['get', 'class']]],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 17.2, 0.5, 19, 0.8],
        'text-field': ['coalesce', ['get', 'name:ro'], ['get', 'name']],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 17.2, 10, 19, 12],
        'text-anchor': 'top',
        'text-offset': [0, 0.8],
        'text-max-width': 8,
        'text-optional': true,
      },
      paint: { 'text-color': '#4b5563', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 },
    },
  ],
};

export const STYLE_URL = process.env.REACT_APP_MAP_STYLE_URL
  ? process.env.REACT_APP_MAP_STYLE_URL
  : FALLBACK_STYLE_URL;

export function formatDistance(m) {
  if (m == null) return '';
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
}

export function formatDuration(s) {
  if (s == null) return '';
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h} h ${m} min`;
}

export function haversine(lat1, lon1, lat2, lon2) {
  return distanceMeters(lat1, lon1, lat2, lon2);
}

// ===== ISTORIC CĂUTĂRI (local, in browser) =====
const HISTORY_KEY = 'navigator_md_search_history';

function readHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch (error) {
    return [];
  }
}

function writeHistory(items) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 100))); } catch (error) { /* ignore */ }
}

export async function saveSearch(query) {
  const text = String(query || '').trim();
  if (!text) return null;
  const items = readHistory().filter((item) => item.query !== text);
  items.unshift({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, query: text, timestamp: new Date().toISOString() });
  writeHistory(items);
  return { message: 'Search saved' };
}

export async function getSearchHistory(limit = 20) {
  return readHistory().slice(0, limit);
}

export async function deleteSearch(searchId) {
  writeHistory(readHistory().filter((item) => item.id !== searchId));
  return { message: 'Search deleted' };
}
