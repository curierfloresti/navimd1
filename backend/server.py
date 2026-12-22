import logging
import os
import re
import unicodedata
import uuid
from datetime import datetime, timezone
from math import atan2, cos, radians, sin, sqrt
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
logger = logging.getLogger("navigator_md")

app = FastAPI(title="Navigator MD Backend", version="0.6.0")
api_router = APIRouter(prefix="/api")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

MAPMD_API_KEY = os.getenv("MAPMD_API_KEY", "").strip()
MAPMD_SEARCH_URL = "https://map.md/api/companies/webmap/search_street"
PHOTON_URL = "https://photon.komoot.io/api/"
NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
OSRM_BASE_URL = "https://router.project-osrm.org"
FLORESTI_CENTER = (47.89286, 28.29854)
MAX_FLORESTI_DISTANCE_METERS = 4000

STREET_NAME_MAPPING = {
    "Strada 9 Mai": "str. 9 Mai",
    "Strada Alexandru Donnici": "str. Alexandru Donnici",
    "Strada Constantin Stamati": "str. Constantin Stamati",
    "Strada Boris Glavan": "str. Boris Glavan",
    "Strada Libertății": "str. Libertății",
}
STREET_REVERSE_MAPPING = {value: key for key, value in STREET_NAME_MAPPING.items()}
# Streets of Florești from OpenStreetMap. Used for partial-name search when map.md
# returns nothing (map.md needs the full street name).
FLORESTI_STREETS = [
    "Bulevardul Victoriei", "Piața Independenței", "Strada 1 Mai", "Strada 31 August",
    "Strada 31 August 1989", "Strada 8 Martie", "Strada 9 Mai", "Strada Alecu Russo",
    "Strada Alexandru Basarab", "Strada Alexandru Donici", "Strada Alexandru Plămădeală",
    "Strada Alexandru cel Bun", "Strada Alexei Mateevici", "Strada Alexei Șciusev",
    "Strada Andrei Lupan", "Strada Andrieș", "Strada Anton Makarenko", "Strada Armatei Roșii",
    "Strada Aurel David", "Strada Aviatorul Beleaev", "Strada Axentie Brînză",
    "Strada Barbu Lăutaru", "Strada Bogdan Petriceicu Hașdeu", "Strada Bogdan Vodă",
    "Strada Boris Glavan", "Strada Ciprian Porumbescu", "Strada Constantin Negruzzi",
    "Strada Constantin Negruță", "Strada Constantin Stamati", "Strada Constantin Stere",
    "Strada Crinilor", "Strada Dacia",
    "Strada Decebal", "Strada Dimitrie Cantemir", "Strada Doina", "Strada Doinelor",
    "Strada Dragoș Vodă", "Strada Emilian Bucov", "Strada Eternității", "Strada Feroviarilor",
    "Strada Florilor", "Strada Făcliei", "Strada Gavriil Musicescu", "Strada George Coșbuc",
    "Strada Gheorghe Asachi", "Strada Gribov", "Strada Grigori Kotovski", "Strada Gării",
    "Strada Ilie Caplunov", "Strada Independenței", "Strada Ioan Vodă cel Viteaz",
    "Strada Ion Creangă", "Strada Ion Irimița", "Strada Ion Neculce", "Strada Ion Soltîs",
    "Strada Iona Iakir", "Strada Izvoarelor", "Strada Lacurilor", "Strada Libertății",
    "Strada Livezilor", "Strada Liviu Damian", "Strada Luceafărul", "Strada Maria Cebotari",
    "Strada Mihai Eminescu", "Strada Mihai Viteazul", "Strada Mihail Frunze",
    "Strada Mihail Kogălniceanu", "Strada Mihail Sadoveanu", "Strada Miorița",
    "Strada Mircea cel Bătrîn", "Strada Miron Costin", "Strada Moldova", "Strada Nicolae Gribov",
    "Strada Nicolae Tcacenco", "Strada Nicolae Tcaci", "Strada Nicolae Testemițanu",
    "Strada Nucarilor", "Strada Petru Rareș", "Strada Petru Zadnipru", "Strada Pieții",
    "Strada Prieteniei", "Strada Primăverii", "Strada Păcii", "Strada Renașterii", "Strada Răut",
    "Strada Serghei Ciobanu", "Strada Serghei Lazo", "Strada Sfîntul Mitrofan",
    "Strada Speranța", "Strada Sportivului", "Strada Tamara Ciobanu", "Strada Tineretului",
    "Strada Tinereții", "Strada Toma Ciorbă", "Strada Trandafirilor", "Strada Tricolorului",
    "Strada Vasile Alecsandri", "Strada Vasile Alexandri", "Strada Vasile Lupu",
    "Strada Victoriei", "Strada Vilelor", "Strada Vladimir Maiakovski", "Strada Școlii",
    "Strada Ștefan cel Mare", "Strada Ștefan cel Mare și Sfînt", "Stradela 28 Iunie",
    "Stradela 8 Martie", "Stradela Alexandru Plămădeală", "Stradela Codrilor",
    "Stradela Constantin Stamati", "Stradela Emilian Bucov", "Stradela Gheorghe Asachi",
    "Stradela Grigore Kotovski",
    "Stradela Iurii Gagarin", "Stradela Lăutarilor", "Stradela Miorița", "Stradela Nicolae Tcaci",
]
geocode_cache: dict[str, dict[str, Any]] = {}
search_history: list[dict[str, Any]] = []

MONGO_URL = os.getenv("MONGO_URL", "").strip()
DB_NAME = os.getenv("DB_NAME", "navigator_md")
mongo_client = None
mongo_collection = None


def is_render_local_mongo(uri: str) -> bool:
    """Render services cannot reach a developer's localhost MongoDB instance."""
    if os.getenv("RENDER", "").lower() != "true":
        return False
    try:
        host = (urlparse(uri).hostname or "").lower()
        return host in {"localhost", "127.0.0.1", "::1"}
    except ValueError:
        return True


if MONGO_URL and is_render_local_mongo(MONGO_URL):
    logger.warning("Ignoring localhost MONGO_URL on Render; using in-memory search history")
elif MONGO_URL:
    try:
        from motor.motor_asyncio import AsyncIOMotorClient

        mongo_client = AsyncIOMotorClient(MONGO_URL, serverSelectionTimeoutMS=2500)
        mongo_collection = mongo_client[DB_NAME]["searches"]
    except Exception:
        logger.exception("MongoDB initialization failed; using in-memory search history")


def disable_mongo(reason: str) -> None:
    """Stop retrying an unavailable database on every subsequent request."""
    global mongo_client, mongo_collection
    logger.warning("Disabling MongoDB for this process (%s); using in-memory history", reason)
    mongo_collection = None
    if mongo_client is not None:
        try:
            mongo_client.close()
        except Exception:
            logger.debug("Error closing MongoDB client", exc_info=True)
    mongo_client = None


class RouteRequest(BaseModel):
    from_lat: float = Field(ge=-90, le=90)
    from_lon: float = Field(ge=-180, le=180)
    to_lat: float = Field(ge=-90, le=90)
    to_lon: float = Field(ge=-180, le=180)
    profile: str = "driving"


def normalize(value: Any) -> str:
    text = unicodedata.normalize("NFKD", str(value or ""))
    text = "".join(char for char in text if not unicodedata.combining(char))
    return re.sub(r"[^a-z0-9]+", "", text.lower().replace("ş", "s").replace("ţ", "t"))


def normalize_street(value: Any) -> str:
    text = normalize(value)
    for prefix in ("strada", "str", "street", "bulevardul", "bd", "bulevard", "ulita", "ul"):
        if text.startswith(prefix):
            return text[len(prefix):]
    return text


def distance_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    radius = 6371000
    dlat, dlon = radians(lat2 - lat1), radians(lon2 - lon1)
    a = sin(dlat / 2) ** 2 + cos(radians(lat1)) * cos(radians(lat2)) * sin(dlon / 2) ** 2
    return radius * 2 * atan2(sqrt(a), sqrt(1 - a))


def in_floresti(lat: float, lon: float) -> bool:
    return (
        -90 <= lat <= 90 and -180 <= lon <= 180
        and distance_meters(lat, lon, *FLORESTI_CENTER) <= MAX_FLORESTI_DISTANCE_METERS
    )


def _coordinates(value: Any, depth: int = 0) -> tuple[float, float] | None:
    """Read lat/lon or GeoJSON [lon, lat] from common nested provider shapes."""
    if depth > 6 or value is None:
        return None
    if isinstance(value, dict):
        lat = value.get("lat", value.get("latitude"))
        lon = value.get("lon", value.get("lng", value.get("longitude")))
        try:
            if lat is not None and lon is not None:
                return float(lat), float(lon)
        except (TypeError, ValueError):
            pass
        for key in ("geometry", "coordinates", "location", "center", "point", "result", "data"):
            if key in value:
                coords = _coordinates(value[key], depth + 1)
                if coords:
                    return coords
    elif isinstance(value, (list, tuple)):
        if len(value) >= 2:
            try:
                # GeoJSON always orders coordinates as longitude, latitude.
                first, second = float(value[0]), float(value[1])
                if -180 <= first <= 180 and -90 <= second <= 90:
                    return second, first
            except (TypeError, ValueError):
                pass
        for item in value:
            coords = _coordinates(item, depth + 1)
            if coords:
                return coords
    return None


def _walk_dicts(value: Any, depth: int = 0):
    if depth > 6:
        return
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from _walk_dicts(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            yield from _walk_dicts(child, depth + 1)


def _address_candidate(value: dict[str, Any], street: str, building: str) -> tuple[float, float] | None:
    props = value.get("properties") if isinstance(value.get("properties"), dict) else {}
    address = value.get("address") if isinstance(value.get("address"), dict) else {}
    number = next((str(source.get(key)).strip() for source in (value, props, address)
                   for key in ("housenumber", "house_number", "building_number", "number")
                   if source.get(key) not in (None, "")), "")
    name = str(value.get("name") or props.get("name") or "")
    if not number:
        number = str(props.get("housenumber") or props.get("house_number") or "")
    if normalize(number) != normalize(building):
        # Some providers return a single formatted label instead of separate fields.
        label = normalize(name)
        if normalize(building) not in label:
            return None

    actual_street = next((str(source.get(key)).strip() for source in (value, props, address)
                          for key in ("street", "road", "street_name", "pedestrian", "residential")
                          if source.get(key)), "")
    if actual_street:
        if normalize_street(actual_street) != normalize_street(street):
            return None
    elif normalize_street(street) not in normalize_street(name):
        return None

    locality = next((str(source.get(key)).strip() for source in (value, props, address)
                     for key in ("city", "town", "village", "municipality", "locality", "parent_name")
                     if source.get(key)), "")
    if locality and normalize(locality) != "floresti":
        return None
    coords = _coordinates(value)
    if not coords:
        return None
    lat, lon = coords
    return (lat, lon) if in_floresti(lat, lon) else None


def photon_coordinates(feature: dict[str, Any], street: str, building: str) -> tuple[float, float] | None:
    return _address_candidate(feature, street, building)


def nominatim_coordinates(item: dict[str, Any], street: str, building: str) -> tuple[float, float] | None:
    return _address_candidate(item, street, building)


PHOTON_HEADERS = {"User-Agent": "Navigator-MD/1.0 (address lookup)"}


def _is_street_feature(feature: dict[str, Any]) -> bool:
    props = feature.get("properties") if isinstance(feature.get("properties"), dict) else {}
    if props.get("osm_key") == "highway":
        return props.get("osm_value") not in ("bus_stop", "turning_circle", "crossing", "traffic_signals", "street_lamp")
    name = normalize(props.get("name") or "")
    return any(name.startswith(prefix) for prefix in ("strada", "bulevardul", "bd", "bulevard"))


def _photon_street_queries(query: str) -> list[str]:
    query = query.strip()
    if len(query) < 2:
        return []
    variants = [f"{query}, Florești, Moldova"]
    normalized_query = normalize(query)
    if normalized_query.startswith("str") and not normalized_query.startswith("strada"):
        stripped = re.sub(r"^(str\.?|strada)\s*", "", query, flags=re.IGNORECASE)
        variants.append(f"Strada {stripped}, Florești")
    elif not any(normalized_query.startswith(prefix) for prefix in ("strada", "str", "bulevardul", "bd", "bulevard", "ulita", "ul")):
        variants.append(f"Strada {query}, Florești")
    return list(dict.fromkeys(variants))


async def photon_streets(query: str) -> list[dict[str, Any]]:
    """Fallback street search for partial queries (map.md needs full street names)."""
    variants = _photon_street_queries(query)
    if not variants:
        return []
    wanted = normalize_street(query)
    results: list[dict[str, Any]] = []
    seen: set[str] = set()
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            for variant in variants:
                try:
                    response = await client.get(
                        PHOTON_URL,
                        params={"q": variant, "limit": 15, "lat": FLORESTI_CENTER[0], "lon": FLORESTI_CENTER[1]},
                        headers=PHOTON_HEADERS,
                    )
                    response.raise_for_status()
                    features = response.json().get("features", [])
                except (httpx.HTTPError, ValueError) as exc:
                    logger.info("Photon street search failed (%s): %s", variant, exc)
                    continue
                for feature in features:
                    if not isinstance(feature, dict) or not _is_street_feature(feature):
                        continue
                    props = feature.get("properties") if isinstance(feature.get("properties"), dict) else {}
                    if normalize(props.get("city") or props.get("district") or "") != "floresti":
                        continue
                    name = str(props.get("name") or "").strip()
                    key = normalize_street(name)
                    if not key or key in seen or (wanted and wanted not in key):
                        continue
                    seen.add(key)
                    results.append({"id": f"photon-{props.get('osm_id') or key}", "name": name, "parent_name": "Florești", "type": "street", "count": 0, "buildings": []})
    except httpx.HTTPError as exc:
        logger.info("Photon unavailable: %s", exc)
    return results


async def mapmd_search(query: str, location: str, lang: str) -> list[dict[str, Any]]:
    if not MAPMD_API_KEY:
        return []
    try:
        async with httpx.AsyncClient(timeout=12) as client:
            response = await client.get(
                MAPMD_SEARCH_URL,
                params={"q": query, "location": location, "lang": lang},
                auth=(MAPMD_API_KEY, ""),
            )
            response.raise_for_status()
            data = response.json()
        if isinstance(data, dict):
            data = data.get("results", data.get("data", []))
        return data if isinstance(data, list) else []
    except (httpx.HTTPError, ValueError):
        logger.warning("map.md search failed", exc_info=True)
        return []


@api_router.get("/")
async def root():
    return {"message": "Navigator MD API", "status": "ok"}


def _vector_style() -> dict[str, Any]:
    """Vector style: beige buildings, bold house numbers and bold street names."""
    return {
        "version": 8, "name": "Navigator MD",
        "glyphs": "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
        "sprite": "https://tiles.openfreemap.org/sprites/ofm_f384/ofm",
        "sources": {
            "openmaptiles": {"type": "vector", "url": "https://tiles.openfreemap.org/planet", "attribution": "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors"},
            "shortbread": {"type": "vector", "tiles": ["https://tiles.versatiles.org/tiles/osm/{z}/{x}/{y}"], "minzoom": 0, "maxzoom": 14},
        },
        "layers": [
            {"id": "background", "type": "background", "paint": {"background-color": "#f7f3ea"}},
            {"id": "landuse", "type": "fill", "source": "openmaptiles", "source-layer": "landuse", "paint": {"fill-color": "#f2ede1", "fill-opacity": 0.8}},
            {"id": "landuse-green", "type": "fill", "source": "openmaptiles", "source-layer": "landuse", "filter": ["match", ["get", "class"], ["stadium", "pitch", "playground", "park", "garden", "sports_centre", "recreation_ground", "zoo"], True, False], "paint": {"fill-color": "#d5e8c4", "fill-opacity": 0.95}},
            {"id": "landuse-green-outline", "type": "line", "source": "openmaptiles", "source-layer": "landuse", "filter": ["match", ["get", "class"], ["stadium", "pitch", "playground", "park", "garden", "sports_centre", "recreation_ground", "zoo"], True, False], "paint": {"line-color": "#b8d3a3", "line-width": ["interpolate", ["linear"], ["zoom"], 13, 0.5, 18, 1.6]}},
            {"id": "landcover", "type": "fill", "source": "openmaptiles", "source-layer": "landcover", "filter": ["match", ["get", "class"], ["wood", "grass", "farmland"], True, False], "paint": {"fill-color": "#e4ecd6", "fill-opacity": 0.7}},
            {"id": "park", "type": "fill", "source": "openmaptiles", "source-layer": "park", "paint": {"fill-color": "#dfe9cf", "fill-opacity": 0.75}},
            {"id": "water", "type": "fill", "source": "openmaptiles", "source-layer": "water", "paint": {"fill-color": "#cfe3f3"}},
            {"id": "road-casing", "type": "line", "source": "openmaptiles", "source-layer": "transportation", "filter": ["match", ["get", "class"], ["motorway", "trunk", "primary", "secondary", "tertiary", "minor", "service"], True, False], "layout": {"line-cap": "round", "line-join": "round"}, "paint": {"line-color": "#ddd6c6", "line-width": ["interpolate", ["exponential", 1.3], ["zoom"], 13, 1, 15, 5, 17, 12, 19, 26]}},
            {"id": "road", "type": "line", "source": "openmaptiles", "source-layer": "transportation", "filter": ["match", ["get", "class"], ["motorway", "trunk", "primary", "secondary", "tertiary", "minor", "service"], True, False], "layout": {"line-cap": "round", "line-join": "round"}, "paint": {"line-color": "#ffffff", "line-width": ["interpolate", ["exponential", 1.3], ["zoom"], 13, 0.4, 15, 3.4, 17, 9, 19, 21]}},
            {"id": "path", "type": "line", "source": "openmaptiles", "source-layer": "transportation", "filter": ["match", ["get", "class"], ["path", "track"], True, False], "paint": {"line-color": "#d9d2c2", "line-width": ["interpolate", ["linear"], ["zoom"], 15, 0.6, 19, 2.5], "line-dasharray": [2, 1.5]}},
            {"id": "building", "type": "fill", "source": "shortbread", "source-layer": "buildings", "minzoom": 14, "paint": {"fill-color": "#e9e2d2", "fill-outline-color": "#c9bfa8"}},
            {"id": "building-outline", "type": "line", "source": "shortbread", "source-layer": "buildings", "minzoom": 15, "layout": {"line-join": "round"}, "paint": {"line-color": "#c9bfa8", "line-width": ["interpolate", ["linear"], ["zoom"], 15, 0.6, 19, 2.2]}},
            {"id": "housenumber", "type": "symbol", "source": "openmaptiles", "source-layer": "housenumber", "minzoom": 15, "layout": {"text-field": ["get", "housenumber"], "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 15, 9, 16, 11, 17, 12.5, 18, 14, 19, 15], "text-allow-overlap": True, "text-ignore-placement": True}, "paint": {"text-color": "#555555", "text-halo-color": "#ffffff", "text-halo-width": 1}},
            {"id": "road-label", "type": "symbol", "source": "openmaptiles", "source-layer": "transportation_name", "minzoom": 14, "layout": {"symbol-placement": "line", "text-field": ["coalesce", ["get", "name:ro"], ["get", "name"]], "text-font": ["Noto Sans Bold"], "text-size": ["interpolate", ["linear"], ["zoom"], 14, 10, 16, 12, 18, 15, 19, 17], "text-rotation-alignment": "map", "symbol-spacing": 280}, "paint": {"text-color": "#7d766a", "text-halo-color": "#f7f3ea", "text-halo-width": 1.6}},
            {"id": "place-label", "type": "symbol", "source": "openmaptiles", "source-layer": "place", "minzoom": 10, "filter": ["match", ["get", "class"], ["city", "town", "village", "suburb", "neighbourhood", "quarter"], True, False], "layout": {"text-field": ["coalesce", ["get", "name:ro"], ["get", "name"]], "text-font": ["Noto Sans Bold"], "text-size": ["interpolate", ["linear"], ["zoom"], 10, 11, 14, 14, 17, 16], "text-max-width": 8}, "paint": {"text-color": "#5d574d", "text-halo-color": "#ffffff", "text-halo-width": 1.8}},
            {"id": "poi-commerce", "type": "symbol", "source": "openmaptiles", "source-layer": "poi", "minzoom": 16, "filter": ["all", ["match", ["geometry-type"], ["Point", "MultiPoint"], True, False], ["match", ["get", "class"], ["shop", "grocery", "pharmacy", "restaurant", "fast_food", "cafe", "bar", "beer", "pub", "bakery", "butcher", "bank", "fuel", "hairdresser", "lodging", "cinema", "theatre", "nightclub", "ice_cream", "alcohol_shop", "clothing_store", "bicycle", "kiosk"], True, False]], "layout": {"icon-image": ["coalesce", ["image", ["get", "subclass"]], ["image", ["get", "class"]]], "icon-size": ["interpolate", ["linear"], ["zoom"], 16, 0.5, 18, 0.7, 19, 0.85], "text-field": ["coalesce", ["get", "name:ro"], ["get", "name"]], "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 16, 10, 18, 11.5, 19, 12.5], "text-anchor": "top", "text-offset": [0, 0.8], "text-max-width": 8, "text-optional": True}, "paint": {"text-color": "#4b5563", "text-halo-color": "#ffffff", "text-halo-width": 1.4}},
            {"id": "poi-other", "type": "symbol", "source": "openmaptiles", "source-layer": "poi", "minzoom": 17.2, "filter": ["all", ["match", ["geometry-type"], ["Point", "MultiPoint"], True, False], ["!", ["match", ["get", "class"], ["shop", "grocery", "pharmacy", "restaurant", "fast_food", "cafe", "bar", "beer", "pub", "bakery", "butcher", "bank", "fuel", "hairdresser", "lodging", "cinema", "theatre", "nightclub", "ice_cream", "alcohol_shop", "clothing_store", "bicycle", "kiosk", "parking", "gate", "bicycle_parking", "bench", "waste_basket", "entrance", "barrier"], True, False]]], "layout": {"icon-image": ["coalesce", ["image", ["get", "subclass"]], ["image", ["get", "class"]]], "icon-size": ["interpolate", ["linear"], ["zoom"], 17.2, 0.5, 19, 0.8], "text-field": ["coalesce", ["get", "name:ro"], ["get", "name"]], "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 17.2, 10, 19, 12], "text-anchor": "top", "text-offset": [0, 0.8], "text-max-width": 8, "text-optional": True}, "paint": {"text-color": "#4b5563", "text-halo-color": "#ffffff", "text-halo-width": 1.4}},
        ],
    }


@api_router.get("/map_style")
async def map_style():
    return _vector_style()


@api_router.get("/search")
async def search(q: str = Query(..., min_length=2), location: str = Query("Florești"), lang: str = Query("ro")):
    if normalize(location) != "floresti":
        raise HTTPException(status_code=400, detail="Only Florești is supported")
    results: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in await mapmd_search(q, location, lang):
        if not isinstance(item, dict) or item.get("type") not in (None, "street"):
            continue
        parent = item.get("parent_name") or item.get("city") or item.get("locality")
        if parent and normalize(parent) != "floresti":
            continue
        api_name = str(item.get("name") or "").strip()
        if not api_name:
            continue
        name = STREET_REVERSE_MAPPING.get(api_name, api_name)
        key = normalize_street(name)
        if key in seen:
            continue
        result = dict(item)
        result.update({"name": name, "parent_name": "Florești", "type": "street"})
        buildings = result.get("buildings")
        if not isinstance(buildings, list):
            buildings = []
        result["buildings"] = buildings
        result["count"] = len(buildings)
        results.append(result)
        seen.add(key)
    query = normalize_street(q)
    for name in FLORESTI_STREETS:
        key = normalize_street(name)
        if query and query in key and key not in seen:
            results.append({"id": f"floresti-{key}", "name": name, "parent_name": "Florești", "type": "street", "count": 0, "buildings": []})
            seen.add(key)
    if not results:
        for item in await photon_streets(q):
            key = normalize_street(item["name"])
            if key not in seen:
                results.append(item)
                seen.add(key)
    return {"results": results, "priority_city": "Florești"}


@api_router.get("/buildings")
async def get_buildings(street_name: str = Query(...), city: str = Query("Florești"), lang: str = Query("ro")):
    if normalize(city) != "floresti":
        raise HTTPException(status_code=400, detail="Only Florești is supported")
    api_street = STREET_NAME_MAPPING.get(street_name, street_name)
    wanted = normalize_street(street_name)
    bare = re.sub(r"^(strada|stradela|str\.?|bulevardul|bd\.?)\s*", "", api_street.strip(), flags=re.IGNORECASE)
    candidates = list(dict.fromkeys((api_street, f"Strada {bare}", f"Stradela {bare}", f"str. {bare}")))
    for query in candidates:
        for item in await mapmd_search(query, city, lang):
            if not isinstance(item, dict) or normalize_street(item.get("name")) != wanted:
                continue
            parent = item.get("parent_name") or item.get("city") or item.get("locality")
            buildings = item.get("buildings", [])
            if (not parent or normalize(parent) == "floresti") and isinstance(buildings, list):
                return {"buildings": buildings}
    return {"buildings": []}


def _geocode_queries(street: str, building: str) -> list[str]:
    api_street = STREET_NAME_MAPPING.get(street, street).strip()
    variants = [api_street]
    variants.extend((api_street.replace("str. ", "Strada "), api_street.replace("Strada ", "str. ")))
    if normalize_street(api_street) == "victoriei":
        variants.extend(("bd. Victoriei", "Bulevardul Victoriei", "Bulevardul Victoriei, Florești"))
    return list(dict.fromkeys(f"{building} {variant}, Florești, Moldova" for variant in variants))


async def _geocode_mapmd(street: str, building: str, queries: list[str]) -> tuple[float, float] | None:
    for query in queries:
        for item in await mapmd_search(query, "Florești", "ro"):
            for candidate in _walk_dicts(item):
                coords = _address_candidate(candidate, street, building)
                if coords:
                    return coords
    return None


@api_router.get("/geocode")
async def geocode(street: str = Query(..., min_length=1), building: str = Query(..., min_length=1), city: str = Query("Florești")):
    if normalize(city) != "floresti":
        raise HTTPException(status_code=400, detail="Only Florești addresses are supported")
    street, building = street.strip(), building.strip()
    key = normalize(f"{street}|{building}|{city}")
    if key in geocode_cache:
        return geocode_cache[key]
    queries = _geocode_queries(street, building)

    # Prefer the configured map.md provider, which also supplies the displayed house list.
    coords = await _geocode_mapmd(street, building, queries)
    if coords:
        lat, lon = coords
        result = {"lat": lat, "lon": lon, "street": street, "building": building, "city": "Florești"}
        geocode_cache[key] = result
        return result

    photon_throttled = False
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            for query in queries:
                try:
                    # Photon supports only default/de/en/fr ("ro" returns 400) and rejects the default httpx user agent.
                    response = await client.get(
                        PHOTON_URL,
                        params={"q": query, "limit": 10},
                        headers=PHOTON_HEADERS,
                    )
                    if response.status_code == 429:
                        photon_throttled = True
                        continue
                    response.raise_for_status()
                    for feature in response.json().get("features", []):
                        if isinstance(feature, dict):
                            coords = photon_coordinates(feature, street, building)
                            if coords:
                                lat, lon = coords
                                result = {"lat": lat, "lon": lon, "street": street, "building": building, "city": "Florești"}
                                geocode_cache[key] = result
                                return result
                except (httpx.HTTPError, ValueError) as exc:
                    logger.info("Photon query failed (%s): %s", query, exc)
    except httpx.HTTPError as exc:
        logger.info("Photon unavailable: %s", exc)

    nominatim_throttled = False
    try:
        async with httpx.AsyncClient(timeout=12) as client:
            for query in queries:
                try:
                    response = await client.get(
                        NOMINATIM_URL,
                        params={"q": query, "format": "jsonv2", "addressdetails": 1, "countrycodes": "md", "limit": 10, "accept-language": "ro"},
                        headers={"User-Agent": "Navigator-MD/1.0 (address lookup)"},
                    )
                    if response.status_code in (429, 629):
                        nominatim_throttled = True
                        continue
                    response.raise_for_status()
                    candidates = response.json()
                    if isinstance(candidates, list):
                        for candidate in candidates:
                            if isinstance(candidate, dict):
                                coords = nominatim_coordinates(candidate, street, building)
                                if coords:
                                    lat, lon = coords
                                    result = {"lat": lat, "lon": lon, "street": street, "building": building, "city": "Florești"}
                                    geocode_cache[key] = result
                                    return result
                except (httpx.HTTPError, ValueError) as exc:
                    logger.info("Nominatim query failed (%s): %s", query, exc)
    except httpx.HTTPError as exc:
        logger.info("Nominatim unavailable: %s", exc)

    if photon_throttled and nominatim_throttled:
        raise HTTPException(status_code=503, detail="Geocoding providers are temporarily busy; try again shortly")
    raise HTTPException(status_code=404, detail="Exact house address not found in Florești")


def build_instruction(step: dict[str, Any]) -> str:
    maneuver = step.get("maneuver") or {}
    kind, modifier, name = maneuver.get("type", ""), maneuver.get("modifier", ""), step.get("name", "")
    directions = {"left": "la stânga", "right": "la dreapta", "sharp left": "brusc la stânga", "sharp right": "brusc la dreapta", "slight left": "ușor la stânga", "slight right": "ușor la dreapta", "straight": "drept înainte", "uturn": "întoarceți-vă"}
    direction = directions.get(modifier, modifier)
    if kind == "depart":
        return f"Începeți deplasarea pe {name}" if name else "Începeți deplasarea"
    if kind == "arrive":
        return "Ați ajuns la destinație"
    if kind == "turn":
        return f"Virați {direction} pe {name}" if name else f"Virați {direction}"
    if kind in ("roundabout", "rotary"):
        exit_number = maneuver.get("exit", 1)
        return f"La sensul giratoriu, luați ieșirea {exit_number} spre {name}" if name else f"La sensul giratoriu, luați ieșirea {exit_number}"
    if kind == "continue":
        return f"Continuați {direction} pe {name}" if name else f"Continuați {direction}"
    return f"Mergeți pe {name}" if name else "Continuați deplasarea"


@api_router.post("/route")
async def get_route(req: RouteRequest):
    profiles = {"driving": "driving", "car": "driving", "walking": "walking", "foot": "walking", "cycling": "cycling"}
    profile = profiles.get(req.profile.lower(), "driving")
    coords = f"{req.from_lon},{req.from_lat};{req.to_lon},{req.to_lat}"
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.get(f"{OSRM_BASE_URL}/route/v1/{profile}/{coords}", params={"steps": "true", "geometries": "geojson", "overview": "full", "annotations": "true"})
            response.raise_for_status()
            data = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        logger.warning("OSRM route request failed: %s", exc)
        raise HTTPException(status_code=502, detail="Routing provider unavailable") from exc
    if data.get("code") != "Ok" or not data.get("routes"):
        raise HTTPException(status_code=404, detail="No route found")
    route = data["routes"][0]
    steps = []
    for leg in route.get("legs", []):
        for step in leg.get("steps", []):
            maneuver = step.get("maneuver") or {}
            steps.append({"distance": step.get("distance", 0), "duration": step.get("duration", 0), "name": step.get("name", ""), "instruction": build_instruction(step), "type": maneuver.get("type"), "modifier": maneuver.get("modifier"), "location": maneuver.get("location"), "geometry": step.get("geometry")})
    return {"distance": route.get("distance", 0), "duration": route.get("duration", 0), "geometry": route.get("geometry"), "steps": steps}


@api_router.post("/search/save")
async def save_search(query: str = Query(..., min_length=1)):
    query = query.strip()
    if not query:
        raise HTTPException(status_code=400, detail="Query cannot be empty")
    record = {"id": str(uuid.uuid4()), "query": query, "timestamp": datetime.now(timezone.utc)}
    search_history.insert(0, record)
    del search_history[100:]
    if mongo_collection is not None:
        try:
            await mongo_collection.insert_one(record.copy())
        except Exception as exc:
            disable_mongo(str(exc))
    return {"message": "Search saved", "id": record["id"]}


@api_router.get("/search/history")
async def get_search_history(limit: int = Query(20, ge=1, le=100)):
    if mongo_collection is not None:
        try:
            cursor = mongo_collection.find({}, {"_id": 0}).sort("timestamp", -1).limit(limit)
            history = []
            async for record in cursor:
                stamp = record.get("timestamp")
                history.append({"id": record.get("id"), "query": record.get("query"), "timestamp": stamp.isoformat() if hasattr(stamp, "isoformat") else stamp})
            return {"history": history}
        except Exception as exc:
            disable_mongo(str(exc))
    return {"history": [{"id": r["id"], "query": r["query"], "timestamp": r["timestamp"].isoformat()} for r in search_history[:limit]]}


@api_router.delete("/search/history/{search_id}")
async def delete_search(search_id: str):
    deleted = False
    if mongo_collection is not None:
        try:
            result = await mongo_collection.delete_one({"id": search_id})
            deleted = result.deleted_count > 0
        except Exception as exc:
            disable_mongo(str(exc))
    old_size = len(search_history)
    search_history[:] = [record for record in search_history if record["id"] != search_id]
    deleted = deleted or len(search_history) < old_size
    if not deleted:
        raise HTTPException(status_code=404, detail="Search not found")
    return {"message": "Search deleted"}


app.include_router(api_router)
