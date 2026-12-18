import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Building2, ChevronRight, MapPin, Search, X } from 'lucide-react';
import { deleteSearch, geocodeBuilding, getSearchHistory, getStreetBuildings, saveSearch, searchStreets } from '../lib/api';
import { addAddressToCache, getCache, removeFromCache } from '../lib/searchCache';
import { getCachedGeocode, setGeocodeCache } from '../lib/geocodeCache';

const PRIORITY_CITY = 'Florești';
const MANUAL_COORDS = {
  '21': { lat: 47.90479, lon: 28.29035 },
  '25': { lat: 47.90479, lon: 28.29035 },
  '67': { lat: 47.90616, lon: 28.28910 },
};
const MIHAI_VITEAZUL_9 = { lat: 47.8946761, lon: 28.3107701 };
const FLORESTI_CENTER = { lat: 47.89286, lon: 28.29854 };
const MAX_GEOCODE_DISTANCE_METERS = 4000;

function normalize(value) {
  return String(value || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[.,]/g, '').replace(/\s+/g, ' ');
}

function isFlorestiCoordinate(lat, lon) {
  const latitude = Number(lat);
  const longitude = Number(lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude === 0 || longitude === 0) return false;
  const toRad = (n) => n * Math.PI / 180;
  const dLat = toRad(latitude - FLORESTI_CENTER.lat);
  const dLon = toRad(longitude - FLORESTI_CENTER.lon);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(FLORESTI_CENTER.lat)) * Math.cos(toRad(latitude)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) <= MAX_GEOCODE_DISTANCE_METERS;
}

function getLocality(result) {
  const address = result?.address;
  return result?.parent_name || result?.locality || result?.city || result?.town || result?.village ||
    (typeof address === 'string' ? address : address?.city || address?.town || address?.village || address?.municipality);
}

function extractCoordinates(result, depth = 0) {
  if (!result || depth > 4) return null;
  if (Array.isArray(result)) {
    if (result.length >= 2 && Number.isFinite(Number(result[0])) && Number.isFinite(Number(result[1]))) {
      return { lat: Number(result[1]), lon: Number(result[0]) };
    }
    for (const value of result) {
      const found = extractCoordinates(value, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof result !== 'object') return null;

  const lat = result.lat ?? result.latitude;
  const lon = result.lon ?? result.lng ?? result.longitude;
  if (lat != null && lon != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))) {
    return { lat: Number(lat), lon: Number(lon), source: result };
  }
  for (const key of ['result', 'results', 'data', 'feature', 'features', 'geometry', 'coordinates', 'center', 'location']) {
    if (result[key] == null) continue;
    const found = extractCoordinates(result[key], depth + 1);
    if (found) return { ...found, source: found.source || result };
  }
  return null;
}

function isFlorestiResult(result, coordinates) {
  if (!coordinates || !isFlorestiCoordinate(coordinates.lat, coordinates.lon)) return false;
  const locality = getLocality(coordinates.source) || getLocality(result);
  return !locality || normalize(locality).includes(normalize(PRIORITY_CITY));
}

function isMihaiViteazul(street) {
  return normalize(street).replace(/^strada?\s+/, '') === 'mihai viteazul';
}

export default function SearchPanel({ onSelectDestination }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingBuildings, setLoadingBuildings] = useState(false);
  const [results, setResults] = useState([]);
  const [selectedStreet, setSelectedStreet] = useState(null);
  const [error, setError] = useState(null);
  const [searchHistory, setSearchHistory] = useState([]);
  const [cachedAddresses, setCachedAddresses] = useState([]);
  const [showCacheOnFocus, setShowCacheOnFocus] = useState(false);
  const debounceRef = useRef(null);
  const abortRef = useRef(null);
  const inputRef = useRef(null);

  const loadHistory = async () => setSearchHistory(await getSearchHistory(10));
  useEffect(() => { loadHistory(); }, []);

  const handleInputFocus = () => {
    setOpen(true);
    if (!q.trim()) {
      setCachedAddresses(getCache());
      setShowCacheOnFocus(true);
    }
  };

  const handleInputChange = (event) => {
    const value = event.target.value;
    setQ(value);
    setOpen(true);
    setError(null);
    if (value.trim()) {
      setShowCacheOnFocus(false);
      setCachedAddresses([]);
    } else {
      setCachedAddresses(getCache());
      setShowCacheOnFocus(true);
    }
  };

  useEffect(() => {
    const query = q.trim();
    if (query.length < 2) {
      setResults([]);
      setError(null);
      setLoading(false);
      return undefined;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    clearTimeout(debounceRef.current);
    setLoading(true);
    setError(null);
    debounceRef.current = setTimeout(async () => {
      try {
        const data = await searchStreets(query, PRIORITY_CITY);
        if (controller.signal.aborted) return;
        const items = (data.results || []).filter((item) => item.type === 'street')
          .filter((item) => normalize(item.parent_name).includes(normalize(PRIORITY_CITY)))
          .map((item) => item.name === 'str. 9 Mai' ? { ...item, name: 'Strada 9 Mai' } : item);
        setResults(items);
        setError(items.length ? null : 'Nu am găsit această stradă în Florești.');
        if (items.length) {
          await saveSearch(query);
          loadHistory();
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setError('Eroare la căutare. Încearcă din nou.');
          console.warn(e);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 300);
    return () => { clearTimeout(debounceRef.current); controller.abort(); };
  }, [q]);

  const handleStreetClick = async (street) => {
    const normalizedStreet = street.name === 'str. 9 Mai' ? { ...street, name: 'Strada 9 Mai' } : street;
    setSelectedStreet(normalizedStreet);
    setCachedAddresses([]);
    setShowCacheOnFocus(false);
    setError(null);

    if (!normalizedStreet.buildings || normalizedStreet.buildings.length === 0) {
      setLoadingBuildings(true);
      try {
        const freshBuildings = await getStreetBuildings(normalizedStreet.id, normalizedStreet.name);
        if (freshBuildings.length > 0) {
          setSelectedStreet((prev) => prev ? { ...prev, buildings: freshBuildings, count: freshBuildings.length } : prev);
        }
      } finally {
        setLoadingBuildings(false);
      }
    }
  };

  const resolveAddress = async (street, building, cachedItem = null) => {
    if (cachedItem?.lat != null && cachedItem?.lon != null && isFlorestiCoordinate(cachedItem.lat, cachedItem.lon)) {
      return { lat: Number(cachedItem.lat), lon: Number(cachedItem.lon) };
    }
    const cached = getCachedGeocode(street, building, PRIORITY_CITY);
    if (cached && isFlorestiCoordinate(cached.lat, cached.lon)) return cached;

    const result = await geocodeBuilding(street, building, PRIORITY_CITY);
    const coordinates = extractCoordinates(result);
    if (!isFlorestiResult(result, coordinates)) return null;
    setGeocodeCache(street, building, PRIORITY_CITY, coordinates.lat, coordinates.lon);
    return { lat: coordinates.lat, lon: coordinates.lon };
  };

  const selectCachedAddress = async (item) => {
    setError(null);
    try {
      const coordinates = await resolveAddress(item.street, item.building, item);
      if (!coordinates) {
        setError('Geocodarea nu a returnat o poziție validă în Florești pentru această adresă.');
        return;
      }
      addAddressToCache(item.street, item.building, PRIORITY_CITY, coordinates.lat, coordinates.lon);
      onSelectDestination({ ...coordinates, label: `${item.street}, ${item.building}, ${PRIORITY_CITY}`, street: item.street, building: item.building, city: PRIORITY_CITY }, false);
      resetAfterSelect();
    } catch (e) {
      console.warn('Geocoding error for cached address:', e);
      setError('Serviciul de geocodare nu a răspuns. Încearcă din nou.');
    }
  };

  const handleBuildingClick = async (building) => {
    if (!selectedStreet) return;
    setError(null);
    const street = selectedStreet.name;
    const house = String(building).trim();
    let coordinates = null;
    if (isMihaiViteazul(street) && house === '9') {
      coordinates = MIHAI_VITEAZUL_9;
    } else if (normalize(street) === 'strada 9 mai' && MANUAL_COORDS[house]) {
      coordinates = MANUAL_COORDS[house];
    } else {
      try {
        coordinates = await resolveAddress(street, house);
      } catch (e) {
        console.warn('Geocoding error', e);
        setError('Serviciul de geocodare nu a răspuns. Încearcă din nou.');
        return;
      }
    }
    if (!coordinates || !isFlorestiCoordinate(coordinates.lat, coordinates.lon)) {
      setError('Nu am găsit o poziție validă pentru casa selectată în Florești. Verifică serviciul de geocodare.');
      return;
    }
    addAddressToCache(street, house, PRIORITY_CITY, coordinates.lat, coordinates.lon);
    onSelectDestination({ ...coordinates, label: `${street}, ${house}, ${PRIORITY_CITY}`, street, building, city: PRIORITY_CITY }, false);
    resetAfterSelect();
  };

  const resetAfterSelect = () => {
    setQ(''); setSelectedStreet(null); setResults([]); setError(null);
    setCachedAddresses([]); setShowCacheOnFocus(false);
  };
  const reset = () => {
    abortRef.current?.abort();
    setQ(''); setSelectedStreet(null); setResults([]); setError(null);
    setCachedAddresses([]); setShowCacheOnFocus(false);
  };
  const handleDeleteHistoryItem = async (id) => { await deleteSearch(id); loadHistory(); };
  const handleDeleteCacheItem = (address) => {
