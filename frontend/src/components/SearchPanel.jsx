import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Building2, ChevronRight, MapPin, Search, X } from 'lucide-react';
import { geocodeBuilding, getCityCenter, getStreetBuildings, inCityArea, saveSearch, searchStreets } from '../lib/api';
import { MOLDOVA_CITIES } from '../lib/moldovaCities';
import { addAddressToCache } from '../lib/searchCache';
import { getCachedGeocode, setGeocodeCache } from '../lib/geocodeCache';

const PRIORITY_CITY = 'Florești';
const MANUAL_COORDS = {
  '21': { lat: 47.90479, lon: 28.29035 },
  '25': { lat: 47.90479, lon: 28.29035 },
  '67': { lat: 47.90616, lon: 28.28910 },
};
// User-confirmed point for the circled building.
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

// Geocoders commonly return either {lat, lon}, GeoJSON coordinates [lon, lat],
// or a nested result/geometry. Normalize these shapes before validating.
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
  // When the geocoder provides a locality, reject explicit non-Florești matches.
  return !locality || normalize(locality).includes(normalize(PRIORITY_CITY));
}

function isMihaiViteazul(street) {
  return normalize(street).replace(/^strada?\s+/, '') === 'mihai viteazul';
}

export default function SearchPanel({ onSelectDestination }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState([]);
  const [selectedStreet, setSelectedStreet] = useState(null);
  const [buildingsLoading, setBuildingsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [adminOpen, setAdminOpen] = useState(false);
  const [citySearch, setCitySearch] = useState('');
  const [selectedCities, setSelectedCities] = useState(() => {
    try {
      const raw = localStorage.getItem('navigator_md_selected_cities');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) {
        if (!parsed.includes('Florești')) parsed.unshift('Florești');
        return parsed;
      }
    } catch (e) {}
    return ['Florești'];
  });
  const debounceRef = useRef(null);
  const abortRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    try { localStorage.setItem('navigator_md_selected_cities', JSON.stringify(selectedCities)); } catch (e) {}
  }, [selectedCities]);

  const toggleCity = (city) => {
    if (city === 'Florești') return;
    setSelectedCities((prev) => (prev.includes(city) ? prev.filter((c) => c !== city) : [...prev, city]));
  };

  const allSelected = MOLDOVA_CITIES.every((city) => selectedCities.includes(city));
  const toggleAll = () => {
    if (allSelected) {
      setSelectedCities(['Florești']);
    } else {
      setSelectedCities([...MOLDOVA_CITIES]);
    }
  };

  const handleInputFocus = () => {
    setOpen(true);
  };

  const handleInputChange = (event) => {
    setQ(event.target.value);
    setOpen(true);
    setError(null);
  };

  useEffect(() => {
    const query = q.trim();
    if (normalize(query) === 'admin') {
      setAdminOpen(true);
      setCitySearch('');
      setQ('');
      setResults([]);
      setError(null);
      setLoading(false);
      return undefined;
    }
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
        const data = await searchStreets(query, selectedCities);
        if (controller.signal.aborted) return;
        const items = (data.results || []).filter((item) => item.type === 'street')
          .filter((item) => selectedCities.some((c) => normalize(c) === normalize(item.parent_name || item.city)))
          .map((item) => (item.name === 'str. 9 Mai' && normalize(item.city || item.parent_name) === 'floresti') ? { ...item, name: 'Strada 9 Mai' } : item);
        setResults(items);
        setError(items.length ? null : 'Nu am găsit această stradă în localitățile selectate.');
        if (items.length) {
          await saveSearch(query);
          const pending = items.filter((item) => !item.buildings?.length);
          if (pending.length) {
            Promise.all(pending.map((item) => getStreetBuildings(item.name, item.city || item.parent_name).catch(() => null)))
              .then((lists) => {
                if (controller.signal.aborted) return;
                const loaded = new Map(pending.map((item, index) => [item.name + '|' + (item.city || item.parent_name), lists[index]]));
                setResults((current) => current
                  .filter((item) => {
                    const list = loaded.get(item.name + '|' + (item.city || item.parent_name));
                        if (list === undefined) return true;
    return list == null || list.length > 0;
                  })
                  .map((item) => {
                    const list = loaded.get(item.name + '|' + (item.city || item.parent_name));
                    return Array.isArray(list) ? { ...item, buildings: list, count: list.length, buildingsLoaded: true } : item;
                  }));
              });
          }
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
  }, [q, selectedCities]);

  const handleStreetClick = async (street) => {
    const city = street.city || street.parent_name || selectedCities[0] || 'Florești';
    const picked = {
      ...(street.name === 'str. 9 Mai' ? { ...street, name: 'Strada 9 Mai' } : street),
      city,
    };
    setSelectedStreet(picked);
    setError(null);
    if (!picked.buildings?.length) {
      setBuildingsLoading(true);
      try {
        const buildings = await getStreetBuildings(picked.name, city);
        setSelectedStreet((current) => (current && current.name === picked.name
          ? { ...current, buildings, count: buildings.length, city }
          : current));
      } catch (e) {
        console.warn('Failed to load buildings', e);
      } finally {
        setBuildingsLoading(false);
      }
    }
  };

  const resolveAddress = async (street, building, cachedItem = null, city = 'Florești') => {
    const c = city || 'Florești';
    if (cachedItem?.lat != null && cachedItem?.lon != null && await inCityArea(c, cachedItem.lat, cachedItem.lon)) {
      return { lat: Number(cachedItem.lat), lon: Number(cachedItem.lon) };
    }
    const cached = getCachedGeocode(street, building, c);
    if (cached && await inCityArea(c, cached.lat, cached.lon)) return cached;

    const result = await geocodeBuilding(street, building, c);
    const coordinates = extractCoordinates(result);
    if (!coordinates) return null;
    if (normalize(c) === 'floresti') {
      if (!isFlorestiResult(result, coordinates)) return null;
    } else {
      if (!(await inCityArea(c, coordinates.lat, coordinates.lon))) return null;
    }
    return { lat: coordinates.lat, lon: coordinates.lon };
  };

  const handleBuildingClick = async (building) => {
    if (!selectedStreet) return;
    setError(null);
    const street = selectedStreet.name;
    const city = selectedStreet.city || 'Florești';
    const house = String(building).trim();
    let coordinates = null;
    if (normalize(city) === 'floresti' && isMihaiViteazul(street) && house === '9') {
      coordinates = MIHAI_VITEAZUL_9;
    } else if (normalize(city) === 'floresti' && normalize(street) === 'strada 9 mai' && MANUAL_COORDS[house]) {
      coordinates = MANUAL_COORDS[house];
    } else {
      try {
        coordinates = await resolveAddress(street, house, null, city);
      } catch (e) {
        console.warn('Geocoding error', e);
        setError(e?.response?.status === 404
          ? 'Adresa nu a fost găsită în serviciul de geocodare.'
          : 'Serviciul de geocodare nu a răspuns. Încearcă din nou.');
        return;
      }
    }
    if (!coordinates || !(await inCityArea(city, coordinates.lat, coordinates.lon))) {
      setError(`Nu am găsit o poziție validă pentru casa selectată în ${city}. Verifică serviciul de geocodare.`);
      return;
    }
    addAddressToCache(street, house, city, coordinates.lat, coordinates.lon);
    onSelectDestination({ ...coordinates, label: `${street}, ${house}, ${city}`, street, building: house, city }, false);
    resetAfterSelect();
  };

  const resetAfterSelect = () => {
    setQ(''); setSelectedStreet(null); setResults([]); setError(null); setBuildingsLoading(false);
  };
  const reset = () => {
    abortRef.current?.abort();
    setQ(''); setSelectedStreet(null); setResults([]); setError(null); setBuildingsLoading(false);
  };

  return (
    <div className="absolute left-3 right-3 z-30" style={{ top: 'calc(0.75rem + env(safe-area-inset-top, 0px))' }}>
      <div className="bg-white/30 backdrop-blur-sm border border-white/40 rounded-xl flex items-center px-3 py-2 gap-2">
        {selectedStreet ? <button onClick={() => { setSelectedStreet(null); setError(null); }} className="text-black/70"><ArrowLeft size={20} /></button> : <Search size={20} className="text-black/70" />}
        <input ref={inputRef} type="text" value={selectedStreet ? `${selectedStreet.name}, ${selectedStreet.city || 'Florești'}` : q} onChange={handleInputChange} onFocus={handleInputFocus} placeholder={selectedStreet ? 'Alegeți numărul casei...' : 'Caută strada...'} className="flex-1 outline-none text-black placeholder:text-black/50 bg-transparent" />
        {(q || selectedStreet) && <button onClick={reset} className="text-black/50"><X size={18} /></button>}
      </div>
      {(open || selectedStreet) && <div className="mt-2 bg-white/30 backdrop-blur-sm border border-white/40 rounded-xl max-h-[60vh] overflow-auto">
        {!selectedStreet && <>
          {q.trim().length >= 2 && <>
            {loading && <div className="px-4 py-3 text-black/70">Caut...</div>}
            {error && <div className="px-4 py-3 text-red-700">{error}</div>}
            {!loading && !error && results.length === 0 && <div className="px-4 py-3 text-black/70">Nu există rezultate în localitățile selectate.</div>}
            {results.map((street) => <button key={street.id} onClick={() => handleStreetClick(street)} className="w-full text-left px-3 py-2.5 flex gap-3 border-b border-white/30 bg-amber-50/30">
              <div className="w-9 h-9 rounded-full bg-amber-500/70 flex items-center justify-center text-white"><MapPin size={18} /></div>
              <div className="flex-1"><div className="text-black font-medium">{street.name}<span className="text-amber-600 text-xs ml-2">⭐</span></div><div className="text-black/60 text-xs">{street.city || street.parent_name} · {!street.buildings?.length && street.count === 0 && !street.buildingsLoaded ? 'caut numerele...' : `${street.count ?? street.buildings?.length ?? 0} case`}</div></div><ChevronRight size={16} className="text-black/40" />
            </button>)}
          </>}
        </>}
        {selectedStreet && <div className="p-3">
          {error && <div className="text-red-700 mb-2">{error}</div>}
          {buildingsLoading ? <div className="px-1 py-2 text-black/70">Caut numerele de casă...</div> : <>
            <div className="text-black font-bold mb-2">Alegeți numărul casei ({selectedStreet.buildings?.length || 0}) în {selectedStreet.city || 'Florești'}:</div>
            {selectedStreet.buildings?.length ? <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">{(selectedStreet.buildings || []).map((building) => <button key={building} onClick={() => handleBuildingClick(building)} className="px-2 py-3 rounded-xl bg-white/40 border border-white/50 text-black font-bold flex justify-center gap-1"><Building2 size={13} className="text-black/60" /> {building}</button>)}</div>
              : <div className="px-1 py-2 text-black/70">Nu am găsit numere de casă pentru această stradă.</div>}
          </>}
        </div>}
      </div>}
      {adminOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center px-4 pb-6" style={{ background: 'rgba(0,0,0,0.35)' }} onClick={() => setAdminOpen(false)}>
          <div className="w-full max-w-md rounded-2xl shadow-2xl flex flex-col" style={{ background: '#ffffff', color: '#111827', maxHeight: '80vh' }} onClick={(e) => e.stopPropagation()}>
            <div className="p-5 pb-2 shrink-0">
              <div className="flex items-center justify-between mb-1">
                <div className="text-base font-bold">Selectează localitățile pentru căutare</div>
                <button onClick={() => setAdminOpen(false)} className="text-gray-500 text-xl leading-none" aria-label="Închide">✕</button>
              </div>
              <div className="text-sm" style={{ color: '#4b5563' }}>Bifează localitățile în care să se caute strada. Florești este întotdeauna primul.</div>
              <input type="text" value={citySearch} onChange={(e) => setCitySearch(e.target.value)} placeholder="Caută localitatea..." className="mt-2 w-full rounded-lg border px-3 py-2 text-sm" style={{ borderColor: '#d1d5db', color: '#111827' }} />
            </div>
            <div className="px-5 overflow-auto flex-1" style={{ minHeight: 0 }}>
              <div className="space-y-1 pb-2">
                {MOLDOVA_CITIES.filter((city) => normalize(city).includes(normalize(citySearch))).map((city) => (
                  <label key={city} className="flex items-center gap-2 py-1 cursor-pointer">
                    <input type="checkbox" checked={selectedCities.includes(city)} disabled={city === 'Florești'} onChange={() => toggleCity(city)} />
                    <span>{city}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="p-5 pt-2 shrink-0 flex gap-2 border-t" style={{ borderColor: '#e5e7eb' }}>
              <button onClick={toggleAll} className="flex-1 py-2 rounded-xl font-semibold" style={{ background: '#dbeafe', color: '#1e3a8a' }}>{allSelected ? 'Scoate toate bifele' : 'Bifează toate'}</button>
              <button onClick={() => { setCitySearch(''); setAdminOpen(false); }} className="flex-1 py-2 rounded-xl font-semibold" style={{ background: '#16a34a', color: '#ffffff' }}>Salvează</button>
              <button onClick={() => { setCitySearch(''); setAdminOpen(false); }} className="flex-1 py-2 rounded-xl font-semibold" style={{ background: '#e5e7eb', color: '#111827' }}>Închide</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
