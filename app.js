// MapTap NL: a MapTap-style daily game for the Netherlands.
// Scoring per round = distance points + municipality bonus + city bonus, times the round multiplier.
// City (woonplaats) and municipality (gemeente) are resolved live via PDOK Locatieserver,
// with a bundled CBS municipality map as an offline fallback for the gemeente check.

const CONFIG = {
  rounds: 5,
  multipliers: [1, 1, 2, 3, 3],   // 10 x 100 = 1000 max
  // Distance curve copied from MapTap: 100 * e^(-3.5 * km / zeroKm), full marks inside fullKm.
  // MapTap uses fullKm 22 / zeroKm 16,250 for the globe; here it's scaled to the Netherlands (~300 km across).
  curve:      { fullKm: 2,   zeroKm: 300 },  // towns and landmarks
  localCurve: { fullKm: 0.5, zeroKm: 40 },   // streets and neighbourhoods inside a city (kind: 'local')
  // MapTap's country/continent floors, mapped to city/municipality: a right guess lifts a bad tap
  // to at least this many points, but can never push a round above floorCap.
  cityFloor: 25,
  municipalityFloor: 10,
  floorCap: 80,
  pdok: 'https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse',
  // Keyless OpenStreetMap vector tiles. All labels are stripped before the map is drawn.
  mapStyle: 'https://tiles.openfreemap.org/styles/liberty',
};

const $ = id => document.getElementById(id);
const state = { mode: null, targets: [], round: 0, results: [], guess: null, layers: [] };
let ALL = [], GEMEENTEN = null, map, guessMarker;

// ---------- utilities ----------
function amsterdamDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date()); // YYYY-MM-DD
}
function mulberry32(a) {
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function hash(str) { let h = 2166136261; for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
function pick(list, n, rand) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  // at most one target per city in a day (e.g. not Rapenburg and Breestraat together)
  const out = [], cities = new Set();
  for (const t of a) {
    if (cities.has(t.woonplaats)) continue;
    cities.add(t.woonplaats); out.push(t);
    if (out.length === n) break;
  }
  return out;
}
function haversineKm(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const norm = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------- location lookup ----------
async function pdok(lat, lon, type) {
  const fl = type === 'woonplaats' ? 'woonplaatsnaam,gemeentenaam,afstand' : 'gemeentenaam,afstand';
  const url = `${CONFIG.pdok}?lat=${lat}&lon=${lon}&type=${type}&rows=1&fl=${fl}`;
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    const doc = (await r.json()).response.docs[0];
    return doc && doc.afstand === 0 ? doc : null;   // afstand 0 = point lies inside the polygon
  } finally { clearTimeout(t); }
}
function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function localGemeente(lat, lon) {
  if (!GEMEENTEN) return null;
  for (const f of GEMEENTEN.features) {
    const g = f.geometry, polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    for (const p of polys) if (pointInRing(lon, lat, p[0]) && !p.slice(1).some(h => pointInRing(lon, lat, h))) return f.properties.statnaam;
  }
  return null;
}
async function whereIs(lat, lon) {
  try {
    const [wp, gm] = await Promise.all([pdok(lat, lon, 'woonplaats'), pdok(lat, lon, 'gemeente')]);
    return { woonplaats: wp ? wp.woonplaatsnaam : null, gemeente: gm ? gm.gemeentenaam : (wp ? wp.gemeentenaam : null), live: true };
  } catch {
    return { woonplaats: null, gemeente: localGemeente(lat, lon), live: false };
  }
}

// ---------- scoring ----------
function scoreRound(target, guess, where) {
  const km = haversineKm(target, guess);
  const c = target.kind === 'local' ? CONFIG.localCurve : CONFIG.curve;
  const raw = km <= c.fullKm ? 100 : km >= c.zeroKm ? 0 : 100 * Math.exp(-3.5 * km / c.zeroKm);
  const munOk = !!where.gemeente && norm(where.gemeente) === norm(target.gemeente);
  const cityOk = !!where.woonplaats && norm(where.woonplaats) === norm(target.woonplaats);
  const floor = cityOk ? CONFIG.cityFloor : munOk ? CONFIG.municipalityFloor : 0;
  // MapTap's floor rule: max(raw, min(floor + raw * (100 - floor) / 100, cap))
  const lifted = floor ? Math.max(raw, Math.min(floor + raw * (100 - floor) / 100, CONFIG.floorCap)) : raw;
  const dist = Math.round(raw), base = Math.round(lifted);
  return { km, dist, munOk, cityOk, base, floorUsed: base > dist };
}

// ---------- map ----------
function initMap() {
  map = L.map('map', {
    center: [52.2, 5.3], zoom: 7, minZoom: 7, maxZoom: 15, zoomControl: false, preferCanvas: true,
    maxBounds: [[50.2, 2.6], [54.0, 7.9]], maxBoundsViscosity: 0.8, attributionControl: true,
  });
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  map.attributionControl.setPrefix(false);
  fitNL();
  map.on('click', e => {
    if (state.mode === null || state.guess === 'locked') return;
    state.guess = { lat: e.latlng.lat, lon: e.latlng.lng };
    if (guessMarker) guessMarker.setLatLng(e.latlng);
    else guessMarker = L.marker(e.latlng, { icon: pinIcon('guess'), interactive: false }).addTo(map);
    $('confirm').disabled = false; $('confirm').textContent = 'Confirm';
  });
}
function fitNL() {
  const narrow = window.innerWidth < 600;
  map.fitBounds([[50.75, 3.35], [53.55, 7.22]], { paddingTopLeft: [10, narrow ? 90 : 80], paddingBottomRight: [10, 80] });
}
const pinIcon = kind => L.divIcon({ className: '', html: `<div class="pin ${kind}"></div>`, iconSize: [18, 18], iconAnchor: [9, 9] });
function clearRoundLayers() {
  state.layers.forEach(l => map.removeLayer(l)); state.layers = [];
  if (guessMarker) { map.removeLayer(guessMarker); guessMarker = null; }
}

// Styled base map without labels (towns, forest, water, roads, rail).
async function addStyledBasemap() {
  if (!window.maplibregl || !L.maplibreGL) return false;
  try {
    const style = await fetch(CONFIG.mapStyle).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); });
    style.layers = style.layers.filter(l => l.type !== 'symbol' && l.type !== 'fill-extrusion'); // no names, no 3D
    const paint = (id, key, val) => { const l = style.layers.find(x => x.id === id); if (l) (l.paint = l.paint || {})[key] = val; };
    for (const l of style.layers) {
      if (l['source-layer'] === 'transportation' && l.type === 'line') (l.paint = l.paint || {})['line-opacity'] = 0.45;
      if (l.id.startsWith('waterway')) (l.paint = l.paint || {})['line-color'] = '#a9cbe0';
    }
    paint('background', 'background-color', '#f2eee4');
    paint('water', 'fill-color', '#a9cbe0');
    paint('landcover_wood', 'fill-color', '#b7d09b');
    paint('landcover_wood', 'fill-opacity', 0.8);
    paint('park', 'fill-color', '#c9ddb0');
    paint('landuse_residential', 'fill-color', '#dcc9ae');
    L.maplibreGL({ style, interactive: false }).addTo(map);
    map.attributionControl.addAttribution('<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>');
    return true;
  } catch (e) {
    console.warn('Styled map unavailable, using local outline map:', e);
    return false;
  }
}

// ---------- game flow ----------
function start(mode) {
  state.mode = mode; state.round = 0; state.results = [];
  const today = amsterdamDate();
  const seed = mode !== 'practice' ? hash('maptap-nl:' + today) : (Math.random() * 2 ** 32) >>> 0;
  state.targets = pick(ALL, CONFIG.rounds, mulberry32(seed));
  $('intro').classList.add('hidden'); $('end').classList.add('hidden');
  $('bar').classList.remove('hidden');
  showRound();
}
function showRound() {
  clearRoundLayers(); fitNL();
  const t = state.targets[state.round];
  state.guess = null;
  $('roundNo').textContent = state.round + 1;
  $('mult').textContent = '×' + CONFIG.multipliers[state.round];
  $('tName').textContent = t.name; $('tHint').textContent = t.hint;
  $('total').textContent = state.results.reduce((s, r) => s + r.points, 0);
  $('result').classList.add('hidden');
  const c = $('confirm'); c.classList.remove('hidden'); c.disabled = true; c.textContent = 'Tap the map';
}
async function confirmGuess() {
  if (!state.guess || state.guess === 'locked') return;
  const guess = state.guess; state.guess = 'locked';
  const c = $('confirm'); c.disabled = true; c.textContent = 'Checking…';
  const t = state.targets[state.round];
  const where = await whereIs(guess.lat, guess.lon);
  const s = scoreRound(t, guess, where);
  const mult = CONFIG.multipliers[state.round];
  const points = s.base * mult;
  state.results.push({ target: t, guess, where, ...s, mult, points });

  const answer = L.marker([t.lat, t.lon], { icon: pinIcon('answer'), interactive: false }).addTo(map);
  const line = L.polyline([[guess.lat, guess.lon], [t.lat, t.lon]], { color: '#1b1f2a', weight: 2, dashArray: '6 6' }).addTo(map);
  state.layers.push(answer, line);
  map.fitBounds(line.getBounds(), { padding: [80, 80], maxZoom: 14, paddingBottomRight: [80, 260] });

  c.classList.add('hidden');
  $('rPts').textContent = points;
  $('rMult').textContent = mult > 1 ? `${s.base} × ${mult}` : '';
  const kmText = s.km < 1 ? Math.round(s.km * 1000) + ' m' : s.km.toFixed(1) + ' km';
  $('rDist').textContent = s.floorUsed
    ? `${kmText} away · ${s.dist} pts, lifted to ${s.base} by the ${s.cityOk ? 'city' : 'municipality'}`
    : `${kmText} away`;
  setCheck($('rMun'), s.munOk, `Municipality: ${t.gemeente}`, `Municipality: ${t.gemeente}`);
  setCheck($('rCity'), s.cityOk, `City: ${t.woonplaats}`, `City: ${t.woonplaats}`);
  $('rWhere').textContent = where.live
    ? `You tapped ${where.woonplaats ? 'in ' + where.woonplaats : 'outside any city'}${where.gemeente ? ', gemeente ' + where.gemeente : ''}.`
    : 'City lookup unavailable (offline?): only the municipality was checked, against a bundled map.';
  $('next').textContent = state.round + 1 < CONFIG.rounds ? 'Next' : 'See score';
  $('result').classList.remove('hidden');
  $('total').textContent = state.results.reduce((a, r) => a + r.points, 0);
}
function setCheck(el, ok, okText, noText) { el.className = ok ? 'ok' : 'no'; el.textContent = ok ? '✓ ' + okText : '✗ ' + noText; }
function next() {
  state.round++;
  if (state.round < CONFIG.rounds) showRound(); else finish();
}
function finish() {
  clearRoundLayers();
  $('result').classList.add('hidden'); $('bar').classList.add('hidden');
  const total = state.results.reduce((a, r) => a + r.points, 0);
  const max = CONFIG.multipliers.reduce((a, m) => a + m, 0) * 100;
  $('eTotal').textContent = total; $('eMax').textContent = max;
  $('eTable').innerHTML = state.results.map(r => `<tr><td>${esc(r.target.name)}<div class="sub">${r.km.toFixed(1)} km ${r.munOk ? '· gemeente ✓' : ''} ${r.cityOk ? '· city ✓' : ''}</div></td><td>${r.points}</td></tr>`).join('');
  // show all rounds on the map
  state.results.forEach(r => {
    state.layers.push(
      L.marker([r.target.lat, r.target.lon], { icon: pinIcon('answer'), interactive: false }).addTo(map),
      L.marker([r.guess.lat, r.guess.lon], { icon: pinIcon('guess'), interactive: false }).addTo(map),
      L.polyline([[r.guess.lat, r.guess.lon], [r.target.lat, r.target.lon]], { color: '#1b1f2a', weight: 2, dashArray: '6 6' }).addTo(map));
  });
  fitNL();
  const share = shareText(total);
  $('share').dataset.text = share;
  if (state.mode === 'daily') store.set('maptapnl:' + amsterdamDate(), { total, share });
  state.mode = null;
  $('end').classList.remove('hidden');
}
const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function shareText(total) {
  const marks = state.results.map(r => (r.cityOk ? '🏙️' : r.munOk ? '🟧' : '⬜') + ' ' + r.points).join('  ');
  const label = state.mode === 'practice' ? 'practice' : amsterdamDate();
  return `MapTap NL ${label}\n${marks}\nTotal ${total}\n${location.href.split('#')[0]}`;
}

// ---------- boot ----------
async function boot() {
  initMap();
  const [targets, gem, prov, nb] = await Promise.all([
    fetch('data/targets.json').then(r => r.json()),
    fetch('data/gemeente.geojson').then(r => r.json()).catch(() => null),
    fetch('data/provincie.geojson').then(r => r.json()).catch(() => null),
    fetch('data/neighbours.geojson').then(r => r.json()).catch(() => null),
  ]);
  ALL = targets; GEMEENTEN = gem;
  const styled = await addStyledBasemap();
  if (!styled) {
    // Fallback: local outline map, no network needed. Water is simply the gaps between land shapes.
    if (nb) L.geoJSON(nb, { interactive: false, style: { color: '#c9c3b6', weight: 1, fillColor: '#e4dfd4', fillOpacity: 1 } }).addTo(map);
    if (gem) L.geoJSON(gem, { interactive: false, style: { color: '#fbf8f1', weight: 1.5, fillColor: '#fbf8f1', fillOpacity: 1 } }).addTo(map);
  }
  map.attributionControl.addAttribution('Boundaries © CBS/PDOK' + (styled ? '' : ' · Natural Earth'));
  if (prov) L.geoJSON(prov, { interactive: false, style: { color: '#6b7587', weight: 1.2, fill: false, opacity: styled ? 0.55 : 1 } }).addTo(map);

  const today = amsterdamDate();
  $('today').textContent = new Date(today + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('ruleFull').textContent = CONFIG.curve.fullKm;
  $('ruleTen').textContent = Math.round(100 * Math.exp(-3.5 * 10 / CONFIG.curve.zeroKm));
  $('ruleMun').textContent = CONFIG.municipalityFloor;
  $('ruleCity').textContent = CONFIG.cityFloor;
  $('ruleMult').textContent = CONFIG.multipliers.map(m => '×' + m).join(', ');
  const done = store.get('maptapnl:' + today);
  if (done) {
    $('playDaily').textContent = 'Replay today (unscored)';
    $('doneNote').textContent = `You scored ${done.total} today. New places tomorrow.`;
    $('doneNote').classList.remove('hidden');
  }
  $('playDaily').onclick = () => start(done ? 'replay' : 'daily');
  $('playPractice').onclick = () => start('practice');
  $('again').onclick = () => start('practice');
  $('confirm').onclick = confirmGuess;
  $('next').onclick = next;
  $('share').onclick = async () => {
    const saved = store.get('maptapnl:' + today);
    const text = $('share').dataset.text || (saved && saved.share) || '';
    try { await navigator.clipboard.writeText(text); $('share').textContent = 'Copied'; }
    catch { prompt('Copy your result:', text); }
    setTimeout(() => $('share').textContent = 'Copy result', 1500);
  };
}
boot();
