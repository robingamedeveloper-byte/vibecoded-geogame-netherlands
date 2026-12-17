# MapTap NL

A MapTap-style daily geography game for the Netherlands. You get five places a day and tap where you think each one is.

Scoring copies MapTap's rules, scaled from the globe down to the Netherlands:

- **Distance** gives up to 100 points: `100 · e^(−3.5 · km / 300)`, with a full 100 within 2 km and 0 beyond 300 km. That's 94 at 5 km, 89 at 10 km and 56 at 50 km. Streets and neighbourhoods inside a city use a tighter version: full marks within 500 m, 0 beyond 40 km.
- **Right city (woonplaats)** lifts a bad tap to at least 25, and **right municipality (gemeente)** to at least 10. Like MapTap's country and continent floors, they use `max(raw, min(floor + raw · (100 − floor) / 100, 80))`, so they never push a round above 80.

Rounds are weighted ×1, ×1, ×2, ×3, ×3, so the maximum is 1000. All of these numbers sit in `CONFIG` at the top of `app.js`.

## Deploy on GitHub Pages

1. Create a new repository and upload everything in this folder (keep the `data/` and `vendor/` folders).
2. Go to **Settings → Pages**, choose **Deploy from a branch**, select `main` and `/ (root)`, and save.
3. After a minute the game is live at `https://<user>.github.io/<repo>/`.

There's no build step. The site is plain HTML, CSS and JS.

## How the city and municipality checks work

When you confirm a tap, the browser asks PDOK Locatieserver (the Dutch government's free geocoding API, no key needed) which woonplaats and gemeente contain that point. Both use the official BAG/CBS boundaries, and a reply of `afstand = 0` means the point is inside the polygon. If PDOK can't be reached, the municipality check falls back to the bundled CBS 2026 boundaries in `data/gemeente.geojson`, and the city bonus is skipped.

## Adding places

Add an entry to `data/targets.json`:

```json
{"name": "Giethoorn", "hint": "Village canals", "lat": 52.74, "lon": 6.0786,
 "woonplaats": "Giethoorn", "gemeente": "Steenwijkerland", "kind": "place"}
```

`kind` is `place` (landmarks, famous towns), `town`, or `local` (a street, square or neighbourhood inside a city; the hint shows the city and the tighter `localCurve` applies). A day never contains two targets from the same woonplaats.

For a street or neighbourhood, PDOK's search gives you the coordinates directly:

`https://api.pdok.nl/bzk/locatieserver/search/v3_1/free?q=Rapenburg Leiden&fq=type:weg&fl=straatnaam,woonplaatsnaam,gemeentenaam,centroide_ll`

(use `type:buurt` or `type:wijk` for neighbourhoods).

`woonplaats` and `gemeente` must match PDOK's spelling exactly (for example `'s-Gravenhage`, not "Den Haag"). To check a point, open:

`https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse?lat=52.74&lon=6.0786&type=woonplaats&rows=1&fl=woonplaatsnaam,gemeentenaam,afstand`

`afstand` should be `0`. The daily set is picked from the list with a seed taken from the Amsterdam date, so everyone gets the same five places on the same day. Editing the list changes the picks for future days.

## Credits

- Base map: [OpenFreeMap](https://openfreemap.org) (no API key), © OpenMapTiles, © OpenStreetMap contributors, drawn with MapLibre GL (BSD-3) with all labels removed. You can change the colours in `addStyledBasemap()` in `app.js`.
- Fallback map (used if OpenFreeMap is unreachable): drawn locally from the boundary files; neighbouring countries from Natural Earth via [geo-maps](https://github.com/simonepri/geo-maps)
- Province and municipality boundaries: CBS/PDOK, via [cartomap/nl](https://github.com/cartomap/nl)
- City and municipality lookup: PDOK Locatieserver (BAG)
- Map library: Leaflet 1.9.4 (BSD-2), bundled in `vendor/`
