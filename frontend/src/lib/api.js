import axios from 'axios';

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL || '';
export const API = BACKEND_URL + '/api';

export const api = axios.create({ baseURL: API, timeout: 45000 });

const MAPMD_HOST = 'https://map.md';
const MAPMD_SEARCH_URL = MAPMD_HOST + '/api/companies/webmap/map_company_search';
const MAPMD_BUILDINGS_URL = MAPMD_HOST + '/api/companies/webmap/map_get_buildings_mobile';

const buildingsCache = {};
const streetIdCache = {};

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ş/g, 's')
    .replace(/ţ/g, 't')
    .replace(/[^a-z0-9]+/g, '');
}

function normalizeStreet(value) {
  const text = normalizeText(value);
  const prefixes = ['strada', 'str', 'street', 'bulevardul', 'bd', 'bulevard', 'ulita', 'ul'];
  for (const p of prefixes) {
    if (text.startsWith(p)) return text.slice(p.length);
  }
  return text;
}

function isFloresti(parentName) {
  return normalizeText(parentName).includes('floresti');
}

async function fetchJsonSmart(targetUrl) {
  try {
    const res = await fetch(targetUrl, { headers: { Accept: 'application/json' } });
    if (res.ok) return await res.json();
  } catch (e) {}

  try {
    const u1 = new URL('https://allorigins.win');
    u1.pathname = '/get';
    u1.searchParams.set('url', targetUrl);
    const res = await fetch(u1.toString());
    if (res.ok) {
      const wrapped = await res.json();
      if (wrapped && wrapped.contents) {
        return JSON.parse(wrapped.contents);
      }
    }
  } catch (e) {}

  try {
    const u2 = new URL('https://corsproxy.io');
    u2.search = '?' + encodeURIComponent(targetUrl);
    const res = await fetch(u2.toString());
    if (res.ok) return await res.json();
  } catch (e) {}

  return null;
}

export async function searchStreets(q, location = 'Florești') {
  const cleanQ = String(q || '').replace(/^(strada|str\.?|bulevardul|bd\.?)\s+/i, '').trim() || String(q || '').trim();
  const searchUrl = new URL(MAPMD_SEARCH_URL);
  searchUrl.searchParams.set('q', cleanQ);

  const data = await fetchJsonSmart(searchUrl.toString());

  if (data && Array.isArray(data.list)) {
    const results = [];
    const seen = new Set();

    for (const item of data.list) {
      if (!item || (item.type && item.type !== 'street')) continue;
      const parent = item.parent_name || item.city || item.locality || '';
      if (!isFloresti(parent)) continue;

      const name = String(item.name || '').trim();
      if (!name) continue;
      const key = normalizeStreet(name);
      if (seen.has(key)) continue;
      seen.add(key);

      const id = String(item.id || '');
      if (id) streetIdCache[key] = id;

      const buildings = Array.isArray(item.buildings) ? item.buildings : [];
      results.push({
        ...item,
        id: id || ('floresti-' + key),
        name,
        parent_name: 'Florești',
        type: 'street',
        buildings,
        count: buildings.length,
      });
    }

    if (results.length > 0) {
      return { results, priority_city: 'Florești' };
    }
  }

  try {
    const { data: fallbackData } = await api.get('/search', { params: { q, location, lang: 'ro' } });
    return fallbackData;
  } catch (err) {
    return { results: [], priority_city: 'Florești' };
  }
}

export async function getStreetBuildings(streetId, streetName) {
  let id = String(streetId || '');
  const streetKey = normalizeStreet(streetName);

  if (!id || id.startsWith('floresti-')) {
    id = streetIdCache[streetKey] || '';
    if (!id && streetName) {
      const sRes = await searchStreets(streetName, 'Florești');
      const match = (sRes.results || []).find((r) => normalizeStreet(r.name) === streetKey);
      if (match && match.id && !String(match.id).startsWith('floresti-')) {
        id = String(match.id);
      }
    }
  }

  if (!id || id.startsWith('floresti-')) return [];

  if (!buildingsCache[id]) {
    const bUrl = new URL(MAPMD_BUILDINGS_URL);
    bUrl.searchParams.set('street_id', id);
    const fetched = await fetchJsonSmart(bUrl.toString());
    if (Array.isArray(fetched)) {
      buildingsCache[id] = fetched;
    }
  }

  const list = buildingsCache[id] || [];
  return list.map((b) => String(b.name || '')).filter(Boolean);
}

export async function geocodeBuilding(street, building, city = 'Florești') {
  const streetKey = normalizeStreet(street);
  const wantedBuilding = normalizeText(building);
  let streetId = streetIdCache[streetKey];

  if (!streetId) {
    const searchRes = await searchStreets(street, city);
    const match = (searchRes.results || []).find((r) => normalizeStreet(r.name) === streetKey);
    if (match && match.id && !String(match.id).startsWith('floresti-')) {
      streetId = String(match.id);
      streetIdCache[streetKey] = streetId;
    }
  }

  if (streetId) {
    let buildings = buildingsCache[streetId];
    if (!buildings) {
      const bUrl = new URL(MAPMD_BUILDINGS_URL);
      bUrl.searchParams.set('street_id', streetId);
      const fetched = await fetchJsonSmart(bUrl.toString());
      if (Array.isArray(fetched)) {
        buildings = fetched;
        buildingsCache[streetId] = buildings;
      }
    }

    if (Array.isArray(buildings)) {
      const found = buildings.find((b) => normalizeText(b.name) === wantedBuilding);
      if (found && Array.isArray(found.lat_lon) && found.lat_lon.length >= 2) {
        return {
          lat: Number(found.lat_lon[0]),
          lon: Number(found.lat_lon[1]),
          street,
          building,
          city: 'Florești',
        };
      }
    }
  }

  const { data } = await api.get('/geocode', { params: { street, building, city } });
  return data;
}

export async function getRoute(fromLat, fromLon, toLat, toLon, profile = 'driving') {
  const { data } = await api.post('/route', {
    from_lat: fromLat,
    from_lon: fromLon,
    to_lat: toLat,
    to_lon: toLon,
    profile,
  });
  return data;
}

const TILE_HOST = 'https://openstreetmap.org';
const OSM_TILE_URL = [TILE_HOST, '{z}', '{x}', '{y}.png'].join('/');

const FALLBACK_STYLE_URL = {
  version: 8,
  sources: {
    osm: {
      type: 'raster',
      tiles: [OSM_TILE_URL],
      tileSize: 256,
      attribution: '© OpenStreetMap contributors',
    },
  },
  layers: [
    { id: 'osm-tiles', type: 'raster', source: 'osm', minzoom: 0, maxzoom: 19 },
  ],
};

export const STYLE_URL = process.env.REACT_APP_MAP_STYLE_URL
  ? process.env.REACT_APP_MAP_STYLE_URL
  : FALLBACK_STYLE_URL;

export function formatDistance(m) {
  if (m == null) return '';
  if (m < 1000) return Math.round(m) + ' м';
  return (m / 1000).toFixed(m < 10000 ? 1 : 0) + ' км';
}

export function formatDuration(s) {
  if (s == null) return '';
  const mins = Math.round(s / 60);
  if (mins < 60) return mins + ' мин';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h + ' ч ' + m + ' мин';
}

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export async function saveSearch(query) {
  try {
    const { data } = await api.post('/search/save', null, { params: { query } });
    return data;
  } catch (err) {
    return null;
  }
}

export async function getSearchHistory(limit = 20) {
  try {
    const { data } = await api.get('/search/history', { params: { limit } });
    return data.history || [];
  } catch (err) {
    return [];
  }
}

export async function deleteSearch(searchId) {
  try {
    const { data } = await api.delete('/search/history/' + searchId);
    return data;
  } catch (err) {
    return null;
  }
}
