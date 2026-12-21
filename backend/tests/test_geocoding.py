from server import (
    _address_candidate,
    _coordinates,
    _geocode_queries,
    _is_street_feature,
    _photon_street_queries,
    FLORESTI_STREETS,
    in_floresti,
    is_render_local_mongo,
    normalize_street,
)


def test_render_local_mongo_is_ignored_only_on_render(monkeypatch):
    monkeypatch.setenv("RENDER", "true")
    assert is_render_local_mongo("mongodb://localhost:27017/navigator")
    assert is_render_local_mongo("mongodb://127.0.0.1:27017/navigator")
    assert not is_render_local_mongo("mongodb+srv://cluster.example.net/navigator")
    monkeypatch.setenv("RENDER", "false")
    assert not is_render_local_mongo("mongodb://localhost:27017/navigator")


def test_geocode_queries_include_victoriei_variants():
    queries = _geocode_queries("bd. Victoriei", "4/a")
    assert any("Bulevardul Victoriei" in query for query in queries)
    assert all("Florești, Moldova" in query for query in queries)


def test_coordinates_accepts_geojson_order_and_checks_area():
    assert _coordinates({"geometry": {"coordinates": [28.29, 47.89]}}) == (47.89, 28.29)
    assert in_floresti(47.89, 28.29)
    assert not in_floresti(46.0, 28.0)


def test_exact_house_geocode_requires_house_street_and_floresti():
    feature = {
        "properties": {"housenumber": "4/a", "street": "Bulevardul Victoriei", "city": "Florești"},
        "geometry": {"coordinates": [28.29854, 47.89286]},
    }
    assert _address_candidate(feature, "bd. Victoriei", "4/a") == (47.89286, 28.29854)
    assert _address_candidate(feature, "bd. Victoriei", "4") is None
    feature["properties"]["city"] = "Bălți"
    assert _address_candidate(feature, "bd. Victoriei", "4/a") is None


def test_boulevard_alias_normalizes():
    assert normalize_street("bd. Victoriei") == normalize_street("Bulevardul Victoriei")


def test_photon_street_queries_expand_partial_names():
    assert _photon_street_queries("Serg") == ["Serg, Florești, Moldova", "Strada Serg, Florești"]
    assert _photon_street_queries("str. Serg")[1] == "Strada Serg, Florești"
    assert _photon_street_queries("Strada Serghei") == ["Strada Serghei, Florești, Moldova"]
    assert _photon_street_queries("S") == []


def test_local_street_list_supports_partial_names():
    from server import search

    assert "Strada Serghei Ciobanu" in FLORESTI_STREETS
    matches = [name for name in FLORESTI_STREETS if "serg" in normalize_street(name)]
    assert matches == ["Strada Serghei Ciobanu", "Strada Serghei Lazo"]
    assert callable(search)


def test_photon_street_features_only_accept_streets():
    assert _is_street_feature({"properties": {"osm_key": "highway", "osm_value": "residential", "name": "Strada Serghei Ciobanu"}})
    assert _is_street_feature({"properties": {"name": "Strada Serghei Ciobanu"}})
    assert not _is_street_feature({"properties": {"osm_key": "highway", "osm_value": "bus_stop", "name": "Strada Serghei Ciobanu"}})
    assert not _is_street_feature({"properties": {"osm_key": "amenity", "name": "Serghenal"}})
