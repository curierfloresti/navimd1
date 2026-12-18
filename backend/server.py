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

app = FastAPI(title="Navigator MD Backend", version="0.8.0")
api_router = APIRouter(prefix="/api")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

MAPMD_HOST = "https://map.md"
MAPMD_SEARCH_URL = MAPMD_HOST + "/api/companies/webmap/map_company_search"
MAPMD_BUILDINGS_URL = MAPMD_HOST + "/api/companies/webmap/map_get_buildings_mobile"
MAPMD_ROUTE_URL = MAPMD_HOST + "/api/routing/route/v1"
OSRM_BASE_URL = "https://project-osrm.org"
FLORESTI_CENTER = (47.89286, 28.29854)
MAX_FLORESTI_DISTANCE_METERS = 5000

MAPMD_HEADERS = {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
    "Referer": "https://map.md",
    "Accept": "application/json",
}

STREET_NAME_MAPPING = {
    "Strada 9 Mai": "str. 9 Mai",
    "Strada Alexandru Donnici": "str. Alexandru Donnici",
    "Strada Constantin Stamati": "str. Constantin Stamati",
    "Strada Boris Glavan": "str. Boris Glavan",
    "Strada Libertății": "str. Libertății",
}
STREET_REVERSE_MAPPING = {value: key for key, value in STREET_NAME_MAPPING.items()}
FLORESTI_STREETS = [
    "Strada 1 Mai", "Strada Mihai Viteazul", "Strada 9 Mai",
    "Strada Alexandru Donnici", "Strada Constantin Stamati",
    "Strada Boris Glavan", "Strada Libertății", "Strada Crinilor", "Strada Decebal",
    "Bulevardul Victoriei",
]
geocode_cache: dict[str, dict[str, Any]] = {}
buildings_cache: dict[str, list[dict[str, Any]]] = {}
search_history: list[dict[str, Any]] = []

MONGO_URL = os.getenv("MONGO_URL", "").strip()
DB_NAME = os.getenv("DB_NAME", "navigator_md")
mongo_client = None
mongo_collection = None


def is_render_local_mongo(uri: str) -> bool:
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


def _is_floresti_parent(parent: Any) -> bool:
    return "floresti" in normalize(parent)


async def mapmd_search(query: str) -> list[dict[str, Any]]:
    clean_q = re.sub(r"^(strada|str\.?|bulevardul|bd\.?)\s+", "", query.strip(), flags=re.IGNORECASE)
    if not clean_q:
        clean_q = query.strip()
    try:
        async with httpx.AsyncClient(timeout=12, headers=MAPMD_HEADERS) as client:
            response = await client.get(MAPMD_SEARCH_URL, params={"q": clean_q})
            response.raise_for_status()
            data = response.json()
        if isinstance(data, dict):
            items = data.get("list") or data.get("results") or data.get("data") or []
            return items if isinstance(items, list) else []
        return data if isinstance(data, list) else []
    except (httpx.HTTPError, ValueError):
        logger.warning("map.md search failed", exc_info=True)
        return []


async def mapmd_buildings_by_street_id(street_id: str) -> list[dict[str, Any]]:
    if not street_id or str(street_id).startswith("floresti-"):
        return []
    if street_id in buildings_cache:
        return buildings_cache[street_id]
    try:
        async with httpx.AsyncClient(timeout=12, headers=MAPMD_HEADERS) as client:
            response = await client.get(MAPMD_BUILDINGS_URL, params={"street_id": street_id})
            response.raise_for_status()
            data = response.json()
        if isinstance(data, list):
            buildings_cache[street_id] = data
            return data
    except (httpx.HTTPError, ValueError):
        logger.warning("map.md buildings fetch failed for street_id=%s", street_id, exc_info=True)
    return []


@api_router.get("/")
async def root():
    return {"message": "Navigator MD API", "status": "ok"}


@api_router.get("/map_style")
async def map_style():
    osm_tiles = "https://openstreetmap.org{z}/{x}/{y}.png"
    return {
        "version": 8,
        "name": "osm-style",
        "sources": {
            "osm": {
                "type": "raster",
                "tiles": [osm_tiles],
                "tileSize": 256,
                "attribution": "© OpenStreetMap contributors",
            }
        },
        "layers": [{"id": "osm-tiles", "type": "raster", "source": "osm", "minzoom": 0, "maxzoom": 19}],
    }


@api_router.get("/search")
async def search(q: str = Query(..., min_length=2), location: str = Query("Florești"), lang: str = Query("ro")):
    if not _is_floresti_parent(location):
        raise HTTPException(status_code=400, detail="Only Florești is supported")
    results: list[dict[str, Any]] = []
    seen: set[str] = set()

    for item in await mapmd_search(q):
        if not isinstance(item, dict) or item.get("type") not in (None, "street"):
            continue
        parent = item.get("parent_name") or item.get("city") or item.get("locality") or ""
        if not _is_floresti_parent(parent):
            continue
        api_name = str(item.get("name") or "").strip()
        if not api_name:
            continue
        name = STREET_REVERSE_MAPPING.get(api_name, api_name)
        key = normalize_street(name)
        if key in seen:
            continue
        result = dict(item)
        buildings = result.get("buildings")
        if not isinstance(buildings, list):
            buildings = []
        result.update({
            "id": str(item.get("id") or f"floresti-{key}"),
            "name": name,
            "parent_name": "Florești",
            "type": "street",
            "buildings": buildings,
            "count": len(buildings),
        })
        results.append(result)
        seen.add(key)

    query = normalize_street(q)
    for name in FLORESTI_STREETS:
        key = normalize_street(name)
        if query and query in key and key not in seen:
            results.append({"id": f"floresti-{key}", "name": name, "parent_name": "Florești", "type": "street", "count": 0, "buildings": []})
            seen.add(key)

    return {"results": results, "priority_city": "Florești"}


@api_router.get("/buildings")
async def get_buildings(street_name: str = Query(...), city: str = Query("Florești"), lang: str = Query("ro")):
    if not _is_floresti_parent(city):
        raise HTTPException(status_code=400, detail="Only Florești is supported")
    wanted = normalize_street(street_name)
    for item in await mapmd_search(street_name):
        if not isinstance(item, dict):
            continue
        parent = item.get("parent_name") or item.get("city") or item.get("locality") or ""
        if not _is_floresti_parent(parent):
            continue
        if normalize_street(item.get("name")) != wanted:
            continue
        buildings = item.get("buildings")
        if isinstance(buildings, list) and buildings:
            return {"buildings": buildings}
        street_id = str(item.get("id") or "")
        if street_id:
            detailed = await mapmd_buildings_by_street_id(street_id)
            if detailed:
                return {"buildings": [str(b.get("name")) for b in detailed if b.get("name")]}
    return {"buildings": []}


async def _geocode_via_mapmd_mobile(street: str, building: str) -> tuple[float, float] | None:
    wanted_street = normalize_street(street)
    wanted_building = normalize(building)

    for item in await mapmd_search(street):

        if not isinstance(item, dict):
            continue
        parent = item.get("parent_name") or item.get("city") or item.get("locality") or ""
        if not _is_floresti_parent(parent):
            continue
        if normalize_street(item.get("name")) != wanted_street:
            continue
        street_id = str(item.get("id") or "")
        if not street_id:
            continue
        buildings = await mapmd_buildings_by_street_id(street_id)
        for b in buildings:
            if normalize(b.get("name")) == wanted_building:
                lat_lon = b.get("lat_lon")
                if isinstance(lat_lon, list) and len(lat_lon) >= 2:
                    lat = float(lat_lon.pop(0))
                    lon = float(lat_lon.pop(0))
                    if in_floresti(lat, lon):
                        return lat, lon
    return None


@api_router.get("/geocode")
async def geocode(street: str = Query(..., min_length=1), building: str = Query(..., min_length=1), city: str = Query("Florești")):
    if not _is_floresti_parent(city):
        raise HTTPException(status_code=400, detail="Only Florești addresses are supported")
    street, building = street.strip(), building.strip()
    key = normalize(f"{street}|{building}|{city}")
    if key in geocode_cache:
        return geocode_cache[key]

    coords = await _geocode_via_mapmd_mobile(street, building)
    if coords:
        lat, lon = coords
        result = {"lat": lat, "lon": lon, "street": street, "building": building, "city": "Florești"}
        geocode_cache[key] = result
        return result

    raise HTTPException(status_code=404, detail="Numărul casei nu a fost găsit pe această stradă în Florești")


def build_instruction(step: dict[str, Any]) -> str:
    maneuver = step.get("maneuver") or {}
    kind, modifier, name = maneuver.get("type", ""), maneuver.get("modifier", ""), step.get("name", "")
    directions = {
        "left": "налево",
        "right": "направо",
        "sharp left": "резко налево",
        "sharp right": "резко направо",
        "slight left": "слегка налево",
        "slight right": "слегка направо",
        "straight": "прямо",
        "uturn": "развернитесь",
    }
    direction = directions.get(modifier, modifier)
    if kind == "depart":
        return f"Начните движение по {name}" if name else "Начните движение"
    if kind == "arrive":
        return "Вы прибыли в пункт назначения"
    if kind == "turn":
        return f"Поверните {direction} на {name}" if name else f"Поверните {direction}"
    if kind in ("roundabout", "rotary"):
        exit_number = maneuver.get("exit", 1)
        return f"На круговом движении {exit_number}-й съезд на {name}" if name else f"На кругу {exit_number}-й съезд"
    if kind == "continue":
        return f"Продолжайте {direction} по {name}" if name else f"Продолжайте {direction}"
    return f"Двигайтесь по {name}" if name else "Продолжайте движение"


@api_router.post("/route")
async def get_route(req: RouteRequest):
    profiles = {"driving": "driving", "car": "driving", "walking": "walking", "foot": "walking", "cycling": "cycling"}
    profile = profiles.get(req.profile.lower(), "driving")
    coords = f"{req.from_lon},{req.from_lat};{req.to_lon},{req.to_lat}"
    params = {"steps": "true", "geometries": "geojson", "overview": "full", "annotations": "true"}

    data = None
    for base_url in (MAPMD_ROUTE_URL, f"{OSRM_BASE_URL}/route/v1"):
        try:
            async with httpx.AsyncClient(timeout=20, headers=MAPMD_HEADERS) as client:
                response = await client.get(f"{base_url}/{profile}/{coords}", params=params)
                response.raise_for_status()
                candidate = response.json()
                routes_list = candidate.get("routes")
                if candidate.get("code") == "Ok" and isinstance(routes_list, list) and len(routes_list) > 0:
                    data = candidate
                    break
        except (httpx.HTTPError, ValueError) as exc:
            logger.warning("Route provider %s failed: %s", base_url, exc)

    if not data:
        raise HTTPException(status_code=502, detail="Routing provider unavailable")

    route = data["routes"].pop(0)
    steps = list()
    for leg in route.get("legs", list()):
        for step in leg.get("steps", list()):
            maneuver = step.get("maneuver") or {}
            steps.append({
                "distance": step.get("distance", 0),
                "duration": step.get("duration", 0),
                "name": step.get("name", ""),
                "instruction": build_instruction(step),
                "type": maneuver.get("type"),
                "modifier": maneuver.get("modifier"),
                "location": maneuver.get("location"),
                "geometry": step.get("geometry"),
            })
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
            history = list()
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
