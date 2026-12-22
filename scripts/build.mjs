// Builds the site into _site/: the hand-written pages as they are, plus one
// page per city with the day's fuel prices, one per city with its chargers for
// electric cars, their indexes, the Hoy No Circula page and the sitemap.
// The deploy workflow runs it on every push and once a day. No dependencies.
//
//   node scripts/build.mjs                      real data, with the public key
//   FIXTURE=file.json node scripts/build.mjs    offline, from a saved answer
//
// Why city pages: the sites that rank for "precio de la gasolina hoy en
// <ciudad>" all have one page per city with the price in it (checked
// 2026-11-30). The home page alone ranks for nothing but the brand.
import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { CITIES } from './cities.mjs';

const ORIGIN = 'https://gasolana.com.mx';
const REST = 'https://syhltfokuuabypyyyvzq.supabase.co/rest/v1/';
const API = REST + 'rpc/';
const OUT = '_site';
const STATIC = ['index.html', 'admin.html', 'privacidad.html', 'eliminar-datos.html', '404.html', 'robots.txt', 'app-ads.txt', 'CNAME', 'visit.js', 'img'];
const FUELS = [['regular', 'Magna'], ['premium', 'Premium'], ['diesel', 'Diésel']];
const TANK_L = 40;
// Same labels and fast-charge line as the app (src/services/ev.ts, evRank.ts).
const CONNECTOR = { j1772: 'J1772', tesla: 'Tesla', ccs1: 'CCS1', ccs2: 'CCS2', chademo: 'CHAdeMO', gbt: 'GB/T', nema: 'NEMA', wall: 'Wall', dc: 'DC' };
const FAST_KW = 40;
const MIN_CHARGERS = 3; // fewer than this is not worth a page of its own
const NAMES = 'scripts/names.json';
// Trial since 2026-12-22: only these price pages carry PROFECO totals, price
// changes and brand averages. The other cities stay as they were, to compare
// in Search Console before extending it (search traffic fell on Dec 8).
const TRIAL = ['pachuca', 'puebla', 'torreon', 'guadalajara', 'veracruz'];
const SPANS = [30, 60, 90]; // days

const money = (n) => '$' + Number(n).toFixed(2);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const km = (a, b) => {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
assert.equal(money('23.5'), '$23.50');
assert.equal(new Set(CITIES.map((c) => c.slug)).size, CITIES.length, 'two cities share a slug');
assert.ok(Math.abs(km(CITIES[0], CITIES[1]) - 461) < 15, 'CDMX to Guadalajara is about 461 km');

const home = await readFile('index.html', 'utf8');
// The public key the pages already ship; read from one of them, not copied here.
const KEY = (await readFile('admin.html', 'utf8')).match(/const KEY = '([^']+)'/)[1];
const CONTACT = home.match(/mailto:([^"?]+)/)[1];
const STORES = home.match(/<div class="stores">[\s\S]*?<\/a>\s*<\/div>/)[0];

async function rpc(name, body) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(API + name, {
        method: 'POST',
        headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`${name} ${res.status} ${(await res.text()).slice(0, 200)}`);
      return await res.json();
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

async function loadEv() {
  const all = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(REST + 'ev_stations?select=id,name,address,lat,lng,chargers&geo_ok=is.true&order=id', {
      headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, Range: `${from}-${from + 999}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`ev_stations ${res.status}`);
    const page = await res.json();
    all.push(...page);
    if (page.length < 1000) return all;
  }
}

// Every row of a public table for these stations.
async function rowsFor(table, select, ids, filter = '') {
  const all = [];
  for (let i = 0; i < ids.length; i += 80) {
    for (let from = 0; ; from += 1000) {
      const url = `${REST}${table}?select=${select}&station_id=in.(${ids.slice(i, i + 80).join(',')})${filter}`;
      const got = await getRows(url, from);
      all.push(...got);
      if (got.length < 1000) break;
    }
  }
  return all;
}
async function getRows(url, from) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { apikey: KEY, Authorization: 'Bearer ' + KEY, Range: `${from}-${from + 999}` }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`${url.slice(REST.length, REST.length + 40)} ${res.status}`);
      return await res.json();
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
// Same 15% band as web_city_prices: a typo in the feed, or its correction, is
// not a price change.
const inBand = (v) => { const m = median(v); return (x) => Math.abs(x - m) <= m * 0.15; };

// How the average moved. history holds only the changes, so the price on a past
// day is the last change before it. A station with none that old is left out:
// what it charged then is unknown.
function priceChange(now, history, at) {
  const old = {};
  for (const h of history) if (Date.parse(h.recorded_at) <= at) old[h.station_id] = Number(h.price);
  const pairs = Object.keys(old).filter((id) => id in now).map((id) => [old[id], now[id]]);
  if (pairs.length < 10) return null;
  const a = inBand(pairs.map((p) => p[0])), b = inBand(pairs.map((p) => p[1]));
  const ok = pairs.filter((p) => a(p[0]) && b(p[1]));
  return { diff: mean(ok.map((p) => p[1] - p[0])), n: ok.length, moved: ok.filter((p) => p[0] !== p[1]).length };
}
{
  const ids = [...Array(12).keys()].map(String), now = Object.fromEntries(ids.map((i) => [i, 24]));
  const history = ids.flatMap((i) => [{ station_id: i, price: 23, recorded_at: '2026-01-01' }, { station_id: i, price: 24, recorded_at: '2026-03-01' }]);
  assert.deepEqual(priceChange(now, history, Date.parse('2026-02-01')), { diff: 1, n: 12, moved: 12 });
  assert.equal(priceChange(now, history, Date.parse('2026-03-02')).diff, 0);
  assert.equal(priceChange(now, history, Date.parse('2025-12-01')), null, 'unknown past prices are not guessed');
}

async function loadExtra(c) {
  const dLat = c.km / 110.5, dLng = c.km / (111.3 * Math.cos(c.lat * Math.PI / 180));
  const box = await getRows(`${REST}stations?select=id,brand,lat,lng&closed_at=is.null&lat=gte.${c.lat - dLat}&lat=lte.${c.lat + dLat}&lng=gte.${c.lng - dLng}&lng=lte.${c.lng + dLng}&order=id`, 0);
  assert.ok(box.length < 1000, `${c.slug}: more stations than one answer holds`);
  const near = box.filter((s) => km(c, s) <= c.km), ids = near.map((s) => s.id);
  const since = new Date(Date.now() - 3 * 864e5).toISOString();
  const [prices, seals, history] = await Promise.all([
    rowsFor('prices', 'station_id,fuel_type,price', ids, `&source=eq.official&verified_at=gt.${since}&order=station_id,fuel_type`),
    rowsFor('station_profeco', 'station_id,status,last_acta', ids, '&order=station_id'),
    rowsFor('price_history', 'id,station_id,fuel_type,price,recorded_at', ids, '&source=eq.official&order=id'),
  ]);
  const selling = new Set(prices.map((p) => p.station_id));
  const checked = seals.filter((s) => selling.has(s.station_id));
  const count = (st) => checked.filter((s) => s.status === st).length;
  const changes = {};
  for (const [k] of FUELS) {
    const now = Object.fromEntries(prices.filter((p) => p.fuel_type === k).map((p) => [p.station_id, Number(p.price)]));
    const h = history.filter((x) => x.fuel_type === k);
    changes[k] = SPANS.map((d) => priceChange(now, h, Date.now() - d * 864e5));
  }
  const magna = prices.filter((p) => p.fuel_type === 'regular').map((p) => ({ brand: near.find((s) => s.id === p.station_id).brand, price: Number(p.price) }));
  const ok = inBand(magna.map((p) => p.price)), byBrand = {};
  for (const p of magna) if (p.brand && ok(p.price)) (byBrand[p.brand] ??= []).push(p.price);
  const brands = Object.entries(byBrand).filter(([, v]) => v.length >= 3).map(([name, v]) => ({ name, n: v.length, avg: mean(v) })).sort((a, b) => a.avg - b.avg);
  return { seals: { n: checked.length, green: count('green'), yellow: count('yellow'), red: count('red'), last: checked.map((s) => s.last_acta).sort().at(-1) }, changes, brands };
}

async function load() {
  if (process.env.FIXTURE) return JSON.parse(await readFile(process.env.FIXTURE, 'utf8'));
  const ev = await loadEv();
  const cities = {};
  for (const c of CITIES) cities[c.slug] = await rpc('web_city_prices', { p_lat: c.lat, p_lng: c.lng, p_km: c.km });
  const extra = {};
  for (const c of CITIES.filter((c) => TRIAL.includes(c.slug))) extra[c.slug] = await loadExtra(c);
  // Short names are cached in names.json: the database function takes about
  // 100 ms a name and the public role is cut at 3 s, so asking for a thousand
  // of them every day is slow and fragile. Only ids not seen before are asked,
  // five at a time. A local run saves what it learned; the daily run does not
  // commit, so it asks again for the few new ones.
  // ponytail: a cached name goes stale if short_station_name changes. Delete
  // names.json and run the build locally to refresh them all (about 3 minutes).
  const names = JSON.parse(await readFile(NAMES, 'utf8').catch(() => '{}'));
  const ids = [...new Set(Object.values(cities).flatMap((c) => Object.values(c.cheapest).flat().map((e) => e.id)))].filter((id) => !(id in names));
  for (let i = 0; i < ids.length; i += 5) Object.assign(names, await rpc('web_station_names', { p_ids: ids.slice(i, i + 5) }));
  if (ids.length) {
    console.log(`asked for ${ids.length} new station names`);
    await writeFile(NAMES, JSON.stringify(names, null, 0).replace(/","/g, '",\n"') + '\n');
  }
  return { cities, names, ev, extra };
}

assert.ok(TRIAL.every((t) => CITIES.some((c) => c.slug === t)), 'a trial city does not exist');
const { cities: answers, names, ev = [], extra = {} } = await load();
const live = CITIES.map((c) => ({ ...c, d: answers[c.slug] }))
  .filter((c) => c.d && c.d.stations >= 5 && c.d.fuels.regular && c.d.cheapest.regular?.length);
// A site with most cities missing means the data is broken: fail, and the
// version already published stays up.
assert.ok(live.length >= CITIES.length * 0.8, `only ${live.length} of ${CITIES.length} cities have prices`);
for (const c of CITIES) if (!live.some((l) => l.slug === c.slug)) console.warn('no page for', c.slug);

// Same clean-up as the app: charger names are not registry legal names, so
// only a trailing "S.A. de C.V." goes and the rest is title-cased.
const evName = (n) => n.replace(/[\s,]+S\.?A\.? DE C\.?V\.?\s*$/i, '').toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase()).trim();
const maxKw = (s) => Math.max(0, ...s.chargers.map((g) => g.kw ?? 0));
const plugs = (list) => {
  const n = {};
  for (const s of list) for (const g of s.chargers) n[g.type] = (n[g.type] ?? 0) + g.count;
  return Object.entries(n).sort((a, b) => b[1] - a[1]);
};
const evLive = CITIES.map((c) => {
  const list = ev.filter((s) => km(c, s) <= c.km).sort((a, b) => maxKw(b) - maxKw(a) || a.name.localeCompare(b.name, 'es'));
  return { ...c, list, fast: list.filter((s) => maxKw(s) >= FAST_KW).length };
}).filter((c) => c.list.length >= MIN_CHARGERS);
assert.ok(evLive.length >= CITIES.length * 0.5, `only ${evLive.length} cities have chargers`);
const hasGas = (slug) => live.some((c) => c.slug === slug);
const hasEv = (slug) => evLive.some((c) => c.slug === slug);

const updated = new Date(Math.max(...live.map((c) => Date.parse(c.d.updated))));
const dateLong = new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Mexico_City' }).format(updated);
const dateIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(updated);
const byMagna = [...live].sort((a, b) => a.d.fuels.regular.avg - b.d.fuels.regular.avg);

const CSS = `
:root{--bg:#0A0E14;--surface:#121821;--elevated:#1A222D;--outline:#2A3544;--fg:#F4F6F8;--secondary:#9AA8B8;--accent:#39FF14}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Inter,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:920px;margin:0 auto;padding:0 20px}
header{display:flex;align-items:center;justify-content:space-between;padding:18px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:18px;color:var(--fg)}
.brand img{width:34px;height:34px;border-radius:9px}
nav a{color:var(--secondary);font-size:14px;margin-left:18px}
.crumbs{color:var(--secondary);font-size:13px;margin:10px 0 0}.crumbs a{color:var(--secondary);text-decoration:underline}
h1{font-size:clamp(28px,4.6vw,44px);line-height:1.1;letter-spacing:-.02em;margin:14px 0 10px}
h2{font-size:clamp(20px,2.8vw,26px);letter-spacing:-.01em;margin:44px 0 8px}
.lead{color:var(--secondary);font-size:17px;margin:0 0 22px;max-width:62ch}
p{max-width:68ch}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.stat{border:1px solid var(--outline);background:var(--surface);border-radius:16px;padding:16px 18px}
.stat span{color:var(--secondary);font-size:13px;display:block}
.stat b{display:block;font-size:30px;letter-spacing:-.02em;color:var(--accent);font-variant-numeric:tabular-nums}
.tablewrap{border:1px solid var(--outline);background:var(--surface);border-radius:16px;overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:15px}
th,td{text-align:left;padding:11px 16px;border-top:1px solid var(--outline)}
thead th{border-top:0;color:var(--secondary);font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td small{display:block;color:var(--secondary);font-size:12px}
td.price{font-weight:700}tr:first-child td.price{color:var(--accent)}
.cta{border:1px solid rgba(57,255,20,.35);background:var(--surface);border-radius:18px;padding:22px;margin-top:44px}
.cta h2{margin-top:0}.cta p{color:var(--secondary);margin:0 0 16px}
.stores{display:flex;flex-wrap:wrap;gap:10px}
.store{display:inline-flex;align-items:center;gap:10px;border:1px solid var(--outline);background:var(--elevated);color:var(--fg);border-radius:12px;padding:10px 16px;font-size:14px;line-height:1.1}
.store:hover{text-decoration:none;border-color:var(--secondary)}
.store small{display:block;color:var(--secondary);font-size:11px;margin-bottom:2px}.store b{font-size:15px}
.store svg{width:22px;height:22px;fill:var(--fg);flex:none}
.links{display:flex;flex-wrap:wrap;gap:8px;padding:0;margin:12px 0 0;list-style:none}
.links a{display:block;border:1px solid var(--outline);background:var(--surface);color:var(--fg);border-radius:999px;padding:7px 14px;font-size:14px}
.fine{color:var(--secondary);font-size:13px;margin-top:44px;border-top:1px solid var(--outline);padding-top:20px}
footer{margin-top:28px;padding:22px 0 40px;border-top:1px solid var(--outline);color:var(--secondary);font-size:13px;display:flex;flex-wrap:wrap;gap:10px 22px;justify-content:space-between}
footer a{color:var(--secondary);margin-right:16px}
td.plugs{white-space:nowrap}
.alert{border:1px solid #F59E0B;background:rgba(245,158,11,.12);border-radius:16px;padding:14px 18px;margin:0 0 18px}.alert a{color:#FBBF24;text-decoration:underline}
.today{border:1px solid var(--outline);background:var(--surface);border-radius:16px;padding:16px 18px;margin:0 0 12px}.today span{color:var(--secondary);font-size:13px;display:block}.today b{font-size:18px}
details{border-top:1px solid var(--outline);padding:12px 0}summary{cursor:pointer;font-weight:600}
.ev{--accent:#60A5FA}.ev .cta{border-color:rgba(59,130,246,.45)}
.tag{display:inline-block;border:1px solid rgba(59,130,246,.45);background:rgba(59,130,246,.14);color:#93C5FD;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:600;margin-left:6px;vertical-align:middle}
@media(max-width:640px){.stats{grid-template-columns:1fr}nav .hide{display:none}th,td{padding:10px 9px}table{font-size:14px}td.plugs{white-space:normal}}
`.trim();

const GAS_CTA = ['¿Y la que te queda más cerca?', 'La app de Gasolana te muestra las 3 gasolineras más baratas alrededor de donde estás, con el precio corregido por otros conductores desde la bomba. Gratis y sin registro para consultar.'];
const EV_CTA = ['Llévalo en el coche', 'En la app de Gasolana eliges «Eléctrico» en Perfil y ves los cargadores más cercanos a donde estás, filtrados por tu conector, y dónde cargar rápido en un viaje. Gratis y sin registro para consultar.'];

function page({ path, title, description, crumbs, body, ev: isEv = false, cta, fine: ownFine, ld: moreLd = [], script = '' }) {
  const [ctaTitle, ctaText] = cta ?? (isEv ? EV_CTA : GAS_CTA);
  const fine = ownFine ?? (isEv
    ? 'Ubicación de los cargadores: padrón público de la Comisión Federal de Electricidad (CFE), licencia CC BY 4.0. La disponibilidad y el precio pueden cambiar; confirma antes de salir. Gasolana es una aplicación independiente: no está afiliada a la CFE ni a ninguna entidad del Gobierno de México.'
    : `Precios oficiales que las gasolineras reportan a la Comisión Nacional de Energía (CNE), actualizados el ${dateLong}. Pueden variar respecto a la bomba. Gasolana es una aplicación independiente: no está afiliada a la CNE ni a ninguna entidad del Gobierno de México.`);
  const ld = {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: crumbs.map(([name, href], i) => ({ '@type': 'ListItem', position: i + 1, name, item: ORIGIN + href })),
  };
  return `<!doctype html>
<html lang="es-MX">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${ORIGIN}${path}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Gasolana">
<meta property="og:locale" content="es_MX">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${ORIGIN}${path}">
<meta property="og:image" content="${ORIGIN}/img/og.jpg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="apple-itunes-app" content="app-id=6795410826">
<meta name="theme-color" content="#0A0E14">
<link rel="icon" href="/img/icon.png">
<link rel="apple-touch-icon" href="/img/icon.png">
<style>${CSS}</style>
<script type="application/ld+json">${JSON.stringify([ld, ...moreLd])}</script>
</head>
<body${isEv ? ' class="ev"' : ''}>
<div class="wrap">
  <header>
    <a class="brand" href="/"><img src="/img/icon.png" alt="" width="34" height="34">Gasolana</a>
    <nav><a class="hide" href="/precio-gasolina/">Precio de la gasolina</a><a class="hide" href="/cargadores/">Cargadores</a><a class="hide" href="/hoy-no-circula/">Hoy No Circula</a><a href="/">La app</a></nav>
  </header>
  <main>
  <p class="crumbs">${crumbs.map(([name, href], i) => (i < crumbs.length - 1 ? `<a href="${href}">${esc(name)}</a> › ` : esc(name))).join('')}</p>
${body}
  <div class="cta">
    <h2>${ctaTitle}</h2>
    <p>${ctaText}</p>
    ${STORES}
  </div>
  <p class="fine">${fine}</p>
  </main>
  <footer>
    <div><a href="/">Gasolana</a><a href="/precio-gasolina/">Precio de la gasolina</a><a href="/cargadores/">Cargadores</a><a href="/hoy-no-circula/">Hoy No Circula</a><a href="/privacidad.html">Privacidad</a></div>
    <div>© ${updated.getUTCFullYear()} Gasolana · Hecha en México</div>
  </footer>
</div>
<script src="/visit.js" defer></script>${script}
</body>
</html>
`;
}

const rows = (list) => list.map((e, i) => `<tr><td>${i + 1}</td><td>${esc(names[e.id] ?? 'Gasolinera')}${e.brand ? `<small>${esc(e.brand)}</small>` : ''}</td><td class="n price">${money(e.price)}</td><td class="n"><a href="https://www.google.com/maps/search/?api=1&amp;query=${e.lat},${e.lng}" rel="nofollow noopener">Mapa</a></td></tr>`).join('\n');
const table = (list) => `<div class="tablewrap"><table>
<thead><tr><th>#</th><th>Gasolinera</th><th class="n">Por litro</th><th class="n">Ver</th></tr></thead>
<tbody>
${rows(list)}
</tbody></table></div>`;

const monthYear = (iso) => new Intl.DateTimeFormat('es-MX', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(iso));
const cents = (x) => (Math.abs(x) < 0.005 ? 'igual' : `${x > 0 ? '+' : '−'}${money(Math.abs(x))}`);

function extraSections(c) {
  const x = extra[c.slug];
  if (!x) return '';
  const { seals: s, changes, brands } = x, name = esc(c.name), m = changes.regular[0];
  const fuels = FUELS.filter(([k]) => changes[k].some(Boolean));
  const word = m && (Math.abs(m.diff) < 0.005 ? 'se mantuvo igual' : `${m.diff > 0 ? 'subió' : 'bajó'} ${money(Math.abs(m.diff))} por litro`);
  const out = [];
  if (m) out.push(`  <h2>¿Subió o bajó la gasolina en ${name}?</h2>
  <p>En los últimos ${SPANS[0]} días la Magna ${word} en promedio. De ${m.n} gasolineras comparadas, ${m.moved} ${m.moved === 1 ? 'tiene' : 'tienen'} hoy un precio distinto al de hace un mes.</p>
  <div class="tablewrap"><table>
<thead><tr><th>Cambio por litro</th>${SPANS.map((d) => `<th class="n">${d} días</th>`).join('')}</tr></thead>
<tbody>
${fuels.map(([k, n]) => `<tr><td>${n}</td>${changes[k].map((v) => `<td class="n">${v ? cents(v.diff) : '–'}</td>`).join('')}</tr>`).join('\n')}
</tbody></table></div>`);
  if (brands.length >= 2) out.push(`  <h2>¿Qué marca vende la Magna más barata en ${name}?</h2>
  <p>${brands.at(-1).avg - brands[0].avg < 0.02 ? 'Hoy no hay diferencia entre marcas: todas tienen casi el mismo promedio.' : `Hoy ${esc(brands[0].name)} tiene el promedio más bajo, ${money(brands[0].avg)}, y ${esc(brands.at(-1).name)} el más alto, ${money(brands.at(-1).avg)}.`} Solo cuentan las marcas con tres gasolineras o más.</p>
  <div class="tablewrap"><table>
<thead><tr><th>Marca</th><th class="n">Gasolineras</th><th class="n">Magna, promedio</th></tr></thead>
<tbody>
${brands.map((b) => `<tr><td>${esc(b.name)}</td><td class="n">${b.n}</td><td class="n">${money(b.avg)}</td></tr>`).join('\n')}
</tbody></table></div>`);
  if (s.n >= 10) out.push(`  <h2>¿Dan litros de a litro en ${name}?</h2>
  <p>PROFECO revisa las bombas y publica el resultado. De las ${c.d.stations} gasolineras de ${name}, encontramos verificaciones de ${s.n}; la más reciente es de ${monthYear(s.last)}.</p>
  <div class="stats">
    <div class="stat"><span>Sin faltante medido</span><b>${s.green}</b><span>en ninguna de sus verificaciones</span></div>
    <div class="stat"><span>Con faltante antiguo</span><b>${s.yellow}</b><span>de hace más de tres años</span></div>
    <div class="stat"><span>Con faltante reciente</span><b>${s.red}</b><span>en los últimos tres años</span></div>
  </div>
  <p>El dato habla del día de la verificación, no de hoy. En la app puedes ver el resultado de cada gasolinera. <a href="/acerca/">Cómo hacemos estas cuentas</a>.</p>`);
  return '\n' + out.join('\n');
}

function aboutPage() {
  const body = `  <h1>Qué es Gasolana y de dónde salen los datos</h1>
  <p class="lead">Gasolana es una app independiente hecha en México para encontrar la gasolina más barata cerca de ti.</p>
  <h2>Precios</h2>
  <p>Las gasolineras reportan sus precios a la <a href="https://www.cne.gob.mx/ConsultaPrecios/Index.html" rel="noopener">Comisión Nacional de Energía (CNE)</a>. La app consulta ese reporte cada 6 horas y las páginas de este sitio se arman una vez al día. En la app, quien está en la gasolinera puede corregir un precio que no coincide con la bomba; este sitio solo usa los oficiales.</p>
  <p>Dejamos fuera los precios que casi seguro son un error de captura: los que se alejan más de 15 % del precio típico de su ciudad, salvo que varias gasolineras coincidan.</p>
  <h2>Cambios de precio</h2>
  <p>Guardamos cada cambio desde agosto de 2026. Para saber si la gasolina subió, comparamos las mismas gasolineras hoy y en la fecha anterior, y sacamos el promedio de la diferencia. Si no sabemos qué precio tenía una gasolinera en esa fecha, no la contamos.</p>
  <h2>Litros de a litro</h2>
  <p>Usamos las verificaciones publicadas por <a href="https://combustibles.profeco.gob.mx/" rel="noopener">PROFECO</a> y las unimos con cada gasolinera por su ubicación. Contamos como faltante solo lo que PROFECO midió en la bomba, no las faltas administrativas. No todas las gasolineras tienen verificación, y el resultado describe el día en que se hizo.</p>
  <h2>Cargadores para autos eléctricos</h2>
  <p>La ubicación, los conectores y la potencia vienen del padrón público de la Comisión Federal de Electricidad (CFE).</p>
  <h2>Quién la hace y cómo se sostiene</h2>
  <p>Gasolana no pertenece a ninguna gasolinera ni al gobierno. Se sostiene con anuncios y con la suscripción Gasolana Pro. Ninguna gasolinera paga por aparecer primero.</p>
  <p>¿Viste un dato equivocado? Escríbenos a <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>`;
  return page({
    path: '/acerca/', body,
    title: 'Qué es Gasolana y de dónde salen sus datos',
    description: 'Cómo obtiene Gasolana los precios de la gasolina, cómo calcula si subieron o bajaron, y de dónde salen las verificaciones de PROFECO y los cargadores eléctricos.',
    crumbs: [['Gasolana', '/'], ['Acerca de', '/acerca/']],
    fine: 'Gasolana es una aplicación independiente: no está afiliada a la CNE, a PROFECO, a la CFE ni a ninguna entidad del Gobierno de México.',
  });
}

function cityPage(c) {
  const f = c.d.fuels, m = f.regular, gap = m.max - m.min;
  const rank = byMagna.indexOf(c) + 1;
  const near = live.filter((o) => o !== c).sort((a, b) => km(c, a) - km(c, b)).slice(0, 8);
  const others = FUELS.slice(1).filter(([k]) => f[k] && c.d.cheapest[k]?.length);
  const title = `Precio de la gasolina hoy en ${c.name}: Magna desde ${money(m.min)}`;
  const description = `Gasolina Magna en ${c.name} hoy: promedio ${money(m.avg)}, la más barata ${money(m.min)}.${others.map(([k, n]) => ` ${n} ${money(f[k].avg)}.`).join('')} Las ${c.d.cheapest.regular.length} gasolineras más baratas de ${c.d.stations}, con precios oficiales.`;
  const body = `  <h1>Precio de la gasolina hoy en ${esc(c.name)}</h1>
  <p class="lead">Actualizado el ${dateLong}. Precios oficiales de ${c.d.stations} gasolineras de ${esc(c.name)}${c.state === c.name ? '' : ', ' + esc(c.state)}.</p>
  <div class="stats">
${FUELS.filter(([k]) => f[k]).map(([k, n]) => `    <div class="stat"><span>${n} · promedio</span><b>${money(f[k].avg)}</b><span>De ${money(f[k].min)} a ${money(f[k].max)} por litro</span></div>`).join('\n')}
  </div>
  <p>${gap >= 0.1
    ? `En ${esc(c.name)} la Magna cuesta en promedio ${money(m.avg)} por litro. La gasolinera más barata la vende en ${money(m.min)} y la más cara en ${money(m.max)}: ${money(gap)} de diferencia por litro, que en un tanque de ${TANK_L} litros son ${money(gap * TANK_L)}.`
    : `En ${esc(c.name)} la Magna cuesta en promedio ${money(m.avg)} por litro y casi todas las gasolineras la venden al mismo precio.`}
  De las ${live.length} ciudades que seguimos, ${esc(c.name)} es la número ${rank} con la Magna más barata.</p>
  <h2>Las ${c.d.cheapest.regular.length} gasolineras con la Magna más barata en ${esc(c.name)}</h2>
  ${table(c.d.cheapest.regular)}
${others.map(([k, n]) => `  <h2>${n} más barata en ${esc(c.name)}</h2>
  ${table(c.d.cheapest[k])}`).join('\n')}${extraSections(c)}
  <h2>Precio de la gasolina en ciudades cercanas</h2>
  <ul class="links">
${near.map((o) => `    <li><a href="/precio-gasolina/${o.slug}/">${esc(o.name)} · ${money(o.d.fuels.regular.avg)}</a></li>`).join('\n')}
    <li><a href="/precio-gasolina/">Todas las ciudades</a></li>
  </ul>${hasEv(c.slug) ? `
  <p>¿Manejas eléctrico? Mira los <a href="/cargadores/${c.slug}/">cargadores para autos eléctricos en ${esc(c.name)}</a>.</p>` : ''}`;
  return page({ path: `/precio-gasolina/${c.slug}/`, title, description, body, crumbs: [['Gasolana', '/'], ['Precio de la gasolina', '/precio-gasolina/'], [c.name, `/precio-gasolina/${c.slug}/`]] });
}

function indexPage() {
  const cheap = byMagna[0], dear = byMagna.at(-1);
  const avg = (k) => { const v = live.filter((c) => c.d.fuels[k]); return v.reduce((s, c) => s + Number(c.d.fuels[k].avg), 0) / v.length; };
  const cell = (c, k) => (c.d.fuels[k] ? money(c.d.fuels[k].avg) : '–');
  const body = `  <h1>Precio de la gasolina hoy en México, por ciudad</h1>
  <p class="lead">Actualizado el ${dateLong}. Precio promedio de Magna, Premium y Diésel en ${live.length} ciudades, con las gasolineras más baratas de cada una.</p>
  <div class="stats">
${FUELS.map(([k, n]) => `    <div class="stat"><span>${n} · promedio de las ${live.length} ciudades</span><b>${money(avg(k))}</b><span>por litro</span></div>`).join('\n')}
  </div>
  <p>Hoy la Magna más barata en promedio está en <a href="/precio-gasolina/${cheap.slug}/">${esc(cheap.name)}</a> (${money(cheap.d.fuels.regular.avg)}) y la más cara en <a href="/precio-gasolina/${dear.slug}/">${esc(dear.name)}</a> (${money(dear.d.fuels.regular.avg)}). Toca una ciudad para ver sus gasolineras más baratas.</p>
  <h2>Precio promedio por ciudad</h2>
  <div class="tablewrap"><table>
<thead><tr><th>Ciudad</th><th class="n">Magna</th><th class="n">Magna más barata</th><th class="n">Premium</th><th class="n">Diésel</th></tr></thead>
<tbody>
${[...live].sort((a, b) => a.name.localeCompare(b.name, 'es')).map((c) => `<tr><td><a href="/precio-gasolina/${c.slug}/">${esc(c.name)}</a><small>${esc(c.state)}</small></td><td class="n">${cell(c, 'regular')}</td><td class="n">${money(c.d.fuels.regular.min)}</td><td class="n">${cell(c, 'premium')}</td><td class="n">${cell(c, 'diesel')}</td></tr>`).join('\n')}
</tbody></table></div>`;
  return page({
    path: '/precio-gasolina/', body,
    title: `Precio de la gasolina hoy en México por ciudad: Magna ${money(avg('regular'))}`,
    description: `Precio de la gasolina hoy en ${live.length} ciudades de México: Magna ${money(avg('regular'))}, Premium ${money(avg('premium'))} y Diésel ${money(avg('diesel'))} en promedio, y las gasolineras más baratas de cada ciudad.`,
    crumbs: [['Gasolana', '/'], ['Precio de la gasolina', '/precio-gasolina/']],
  });
}

function evCityPage(c) {
  const p = plugs(c.list), top = c.list[0], total = p.reduce((s, [, n]) => s + n, 0);
  const near = evLive.filter((o) => o !== c).sort((a, b) => km(c, a) - km(c, b)).slice(0, 8);
  const labels = p.map(([t]) => CONNECTOR[t] ?? t);
  const title = `Cargadores para autos eléctricos en ${c.name}: ${c.list.length} estaciones de carga`;
  const description = `${c.list.length} estaciones de carga para autos eléctricos en ${c.name}${c.fast ? `, ${c.fast} de carga rápida` : ''}. Conectores ${labels.slice(0, 4).join(', ')}. Dirección, potencia en kW y mapa de cada una.`;
  const body = `  <h1>Cargadores para autos eléctricos en ${esc(c.name)}</h1>
  <p class="lead">${c.list.length} estaciones de carga públicas en ${esc(c.name)}${c.state === c.name ? '' : ', ' + esc(c.state)}, con su conector, su potencia y cómo llegar.</p>
  <div class="stats">
    <div class="stat"><span>Estaciones de carga</span><b>${c.list.length}</b><span>${total} conectores en total</span></div>
    <div class="stat"><span>Con carga rápida</span><b>${c.fast}</b><span>${FAST_KW} kW o más</span></div>
    <div class="stat"><span>Más potente</span><b>${maxKw(top)} kW</b><span>${esc(evName(top.name))}</span></div>
  </div>
  <p>En ${esc(c.name)} hay ${c.list.length} estaciones de carga para autos eléctricos con ${total} conectores. ${c.fast
    ? `${c.fast === 1 ? 'Una ofrece' : c.fast + ' ofrecen'} carga rápida, de ${FAST_KW} kW o más; el resto es carga lenta o media, para dejar el coche unas horas.`
    : 'Ninguna es de carga rápida todavía: son de carga lenta o media, para dejar el coche unas horas.'}
  El conector más común es ${labels[0]} (${p[0][1]})${p[1] ? `, seguido de ${labels[1]} (${p[1][1]})` : ''}.</p>
  <h2>Estaciones de carga en ${esc(c.name)}</h2>
  <div class="tablewrap"><table>
<thead><tr><th>Estación</th><th>Conector</th><th class="n">Potencia</th><th class="n">Ver</th></tr></thead>
<tbody>
${c.list.map((s) => `<tr><td>${esc(evName(s.name))}${maxKw(s) >= FAST_KW ? '<span class="tag">Rápida</span>' : ''}${s.address ? `<small>${esc(s.address)}</small>` : ''}</td><td class="plugs">${plugs([s]).map(([t, n]) => `${n}× ${CONNECTOR[t] ?? esc(t)}`).join('<br>')}</td><td class="n">${maxKw(s) ? maxKw(s) + ' kW' : '–'}</td><td class="n"><a href="https://www.google.com/maps/search/?api=1&amp;query=${s.lat},${s.lng}" rel="nofollow noopener">Mapa</a></td></tr>`).join('\n')}
</tbody></table></div>
  <h2>Cargadores en ciudades cercanas</h2>
  <ul class="links">
${near.map((o) => `    <li><a href="/cargadores/${o.slug}/">${esc(o.name)} · ${o.list.length}</a></li>`).join('\n')}
    <li><a href="/cargadores/">Todas las ciudades</a></li>
  </ul>${hasGas(c.slug) ? `
  <p>¿También buscas gasolina? Mira el <a href="/precio-gasolina/${c.slug}/">precio de la gasolina hoy en ${esc(c.name)}</a>.</p>` : ''}`;
  return page({ ev: true, path: `/cargadores/${c.slug}/`, title, description, body, crumbs: [['Gasolana', '/'], ['Cargadores', '/cargadores/'], [c.name, `/cargadores/${c.slug}/`]] });
}

function evIndexPage() {
  const fast = ev.filter((s) => maxKw(s) >= FAST_KW).length, p = plugs(ev);
  const body = `  <h1>Cargadores para autos eléctricos en México, por ciudad</h1>
  <p class="lead">${ev.length.toLocaleString('en-US')} estaciones de carga públicas en todo el país. Elige tu ciudad para ver dónde están, qué conector tienen y qué potencia dan.</p>
  <div class="stats">
    <div class="stat"><span>Estaciones de carga en México</span><b>${ev.length.toLocaleString('en-US')}</b><span>${p.reduce((s, [, n]) => s + n, 0).toLocaleString('en-US')} conectores</span></div>
    <div class="stat"><span>Con carga rápida</span><b>${fast}</b><span>${FAST_KW} kW o más</span></div>
    <div class="stat"><span>Conector más común</span><b>${CONNECTOR[p[0][0]]}</b><span>${p[0][1].toLocaleString('en-US')} conectores${p[1] ? `, luego ${CONNECTOR[p[1][0]]} (${p[1][1].toLocaleString('en-US')})` : ''}</span></div>
  </div>
  <h2>Estaciones de carga por ciudad</h2>
  <div class="tablewrap"><table>
<thead><tr><th>Ciudad</th><th class="n">Estaciones</th><th class="n">Carga rápida</th><th class="n">Más potente</th></tr></thead>
<tbody>
${[...evLive].sort((a, b) => a.name.localeCompare(b.name, 'es')).map((c) => `<tr><td><a href="/cargadores/${c.slug}/">${esc(c.name)}</a><small>${esc(c.state)}</small></td><td class="n">${c.list.length}</td><td class="n">${c.fast}</td><td class="n">${maxKw(c.list[0])} kW</td></tr>`).join('\n')}
</tbody></table></div>`;
  return page({
    ev: true, path: '/cargadores/', body,
    title: `Cargadores para autos eléctricos en México: ${ev.length.toLocaleString('en-US')} estaciones por ciudad`,
    description: `Dónde cargar un auto eléctrico en México: ${ev.length.toLocaleString('en-US')} estaciones de carga públicas en ${evLive.length} ciudades, ${fast} de carga rápida, con conector, potencia en kW y mapa.`,
    crumbs: [['Gasolana', '/'], ['Cargadores', '/cargadores/']],
  });
}

// Hoy No Circula. Same fixed calendar as the app (src/services/hncRules.ts):
// change them together. The daily build runs hours late and at no fixed time
// (GitHub's schedule), so the day written at build time is only a fallback:
// the page works out today and tomorrow again when it is opened, with these
// same functions, and its title carries no date. A contingency cannot be
// computed and can start any afternoon, so the page asks for that too.
const HNC = { 1: ['amarillo', 5, 6, 'enero y febrero', 'julio y agosto'], 2: ['rosa', 7, 8, 'febrero y marzo', 'agosto y septiembre'], 3: ['rojo', 3, 4, 'marzo y abril', 'septiembre y octubre'], 4: ['verde', 1, 2, 'abril y mayo', 'octubre y noviembre'], 5: ['azul', 9, 0, 'mayo y junio', 'noviembre y diciembre'] };
const HNC_DAY = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
// d: a date at noon UTC standing for that calendar day in Mexico City.
function hncWho(d) {
  const dow = d.getUTCDay();
  if (dow === 0) return 'circulan todos los autos: los domingos no hay Hoy No Circula';
  if (dow < 6) { const [color, a, b] = HNC[dow]; return `no circulan los autos con engomado ${color} (placa terminada en ${a} o ${b}) y holograma 1 o 2`; }
  const nth = Math.ceil(d.getUTCDate() / 7);
  if (nth === 5) return 'no circulan los autos con holograma 2; los de holograma 1 sí circulan por ser quinto sábado del mes';
  return `no circulan los autos con holograma 2 ni los de holograma 1 con placa terminada en número ${nth % 2 ? 'impar (1, 3, 5, 7, 9)' : 'par (0, 2, 4, 6, 8)'}`;
}
const mxDay = (plus = 0) => { const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date()).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + plus, 12)); };
const dayName = (d) => new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(d).replace(',', '');
assert.match(hncWho(new Date(Date.UTC(2026, 11, 8, 12))), /rosa \(placa terminada en 7 o 8\)/);
assert.match(hncWho(new Date(Date.UTC(2026, 11, 12, 12))), /número par/);
assert.match(hncWho(new Date(Date.UTC(2026, 11, 5, 12))), /número impar/);
assert.match(hncWho(new Date(Date.UTC(2026, 9, 31, 12))), /quinto sábado/);
assert.match(hncWho(new Date(Date.UTC(2026, 11, 13, 12))), /domingos/);

function hncPage() {
  const today = mxDay(), tomorrow = mxDay(1);
  const cap = (t) => t[0].toUpperCase() + t.slice(1);
  const faq = [
    ['¿A qué hora aplica el Hoy No Circula?', 'De las 5:00 a las 22:00 horas, de lunes a sábado. Los domingos circulan todos los autos.'],
    ['¿Qué autos están exentos del Hoy No Circula?', 'Los que tienen holograma 00 o 0 circulan todos los días, igual que los eléctricos y los híbridos con holograma exento. Los de holograma 1 descansan un día entre semana y dos sábados al mes; los de holograma 2, un día entre semana y todos los sábados.'],
    ['¿Qué sábados descansa el holograma 1?', 'El primer y el tercer sábado del mes descansan las placas terminadas en número impar; el segundo y el cuarto, las terminadas en número par. Si el mes tiene quinto sábado, ese día el holograma 1 circula.'],
    ['¿Dónde aplica el Hoy No Circula?', 'En las 16 alcaldías de la Ciudad de México y en los municipios conurbados del Estado de México. El Valle de Toluca y Santiago Tianguistenco usan el mismo calendario.'],
    ['¿Qué cambia cuando hay contingencia ambiental?', 'La Comisión Ambiental de la Megalópolis (CAMe) amplía las restricciones y pueden descansar también autos con holograma 0 y 00. La lista cambia en cada contingencia y no se puede saber de antemano: hay que leer el comunicado oficial del día.'],
    ['¿El Hoy No Circula aplica en días festivos?', 'La autoridad puede suspenderlo en algunos días festivos y lo anuncia unos días antes. Si es festivo, confirma en la fuente oficial.'],
  ];
  const who = [hncWho(today), hncWho(tomorrow)];
  const body = `  <h1>Hoy No Circula: quién no circula hoy y mañana</h1>
  <p class="lead">Calendario del Hoy No Circula en la Ciudad de México y el Estado de México, por engomado, terminación de placa y holograma.</p>
  <div class="alert" id="contingencia" hidden><b>Contingencia ambiental.</b> <span></span> <a href="https://www.gob.mx/comisionambiental" rel="noopener">Ver el comunicado oficial</a></div>
  <div class="today" id="hoy"><span>Hoy, ${dayName(today)}</span><b>${cap(who[0])}.</b></div>
  <div class="today" id="manana"><span>Mañana, ${dayName(tomorrow)}</span><b>${cap(who[1])}.</b></div>
  <p>La restricción aplica de las 5:00 a las 22:00 horas. Los autos con holograma 00 y 0, los eléctricos y los híbridos circulan todos los días, salvo que haya contingencia ambiental.</p>
  <h2>Calendario del Hoy No Circula por día</h2>
  <div class="tablewrap"><table>
<thead><tr><th>Día</th><th>Engomado</th><th>Placa termina en</th><th>Holograma</th></tr></thead>
<tbody>
${[1, 2, 3, 4, 5].map((d) => `<tr><td>${HNC_DAY[d]}</td><td>${cap(HNC[d][0])}</td><td>${HNC[d][1]} y ${HNC[d][2]}</td><td>1 y 2</td></tr>`).join('\n')}
<tr><td>Sábado<small>1.º y 3.º del mes</small></td><td>Todos</td><td>Impar: 1, 3, 5, 7 y 9</td><td>1 (el 2 descansa todos los sábados)</td></tr>
<tr><td>Sábado<small>2.º y 4.º del mes</small></td><td>Todos</td><td>Par: 0, 2, 4, 6 y 8</td><td>1 (el 2 descansa todos los sábados)</td></tr>
<tr><td>Domingo</td><td colspan="3">Circulan todos</td></tr>
</tbody></table></div>
  <h2>Hoy No Circula y contingencia ambiental</h2>
  <p>Cuando la Comisión Ambiental de la Megalópolis activa una contingencia, al día siguiente descansan más autos que los del calendario normal, incluidos algunos con holograma 0 y 00. Esa lista cambia en cada contingencia, así que ninguna tabla fija sirve: lo que vale es el comunicado oficial. Si hay una contingencia vigente, esta página la muestra arriba con el enlace al comunicado.</p>
  <h2>Calendario de verificación vehicular</h2>
  <div class="tablewrap"><table>
<thead><tr><th>Engomado</th><th>Placa termina en</th><th>Primer semestre</th><th>Segundo semestre</th></tr></thead>
<tbody>
${[1, 2, 3, 4, 5].map((d) => `<tr><td>${cap(HNC[d][0])}</td><td>${HNC[d][1]} y ${HNC[d][2]}</td><td>${cap(HNC[d][3])}</td><td>${cap(HNC[d][4])}</td></tr>`).join('\n')}
</tbody></table></div>
  <h2>Preguntas frecuentes</h2>
${faq.map(([q, a]) => `  <details><summary>${q}</summary><p>${a}</p></details>`).join('\n')}
  <p>¿Vas a cargar gasolina? Mira el <a href="/precio-gasolina/ciudad-de-mexico/">precio de la gasolina hoy en Ciudad de México</a> y en <a href="/precio-gasolina/">otras ciudades</a>.</p>`;
  // The alert in force for the Zócalo, straight from the database the app uses.
  const script = `
<script>
const HNC = ${JSON.stringify(HNC)};
${hncWho}
const mxDay = ${mxDay};
const dayName = ${dayName};
[['hoy', 'Hoy', 0], ['manana', 'Mañana', 1]].forEach(([id, label, plus]) => {
  const d = mxDay(plus), who = hncWho(d), box = document.getElementById(id);
  box.querySelector('span').textContent = label + ', ' + dayName(d);
  box.querySelector('b').textContent = who[0].toUpperCase() + who.slice(1) + '.';
});
fetch('${API}contingency_current', { method: 'POST', headers: { apikey: '${KEY}', Authorization: 'Bearer ${KEY}', 'Content-Type': 'application/json' }, body: '{"lat":19.4326,"lng":-99.1332}' })
  .then((r) => r.json()).then(([n]) => {
    if (!n) return;
    const box = document.getElementById('contingencia');
    box.querySelector('span').textContent = n.body;
    if (String(n.url).startsWith('https://www.gob.mx/')) box.querySelector('a').href = n.url;
    box.hidden = false;
  }).catch(() => {});
</script>`;
  return page({
    path: '/hoy-no-circula/', body, script,
    title: 'Hoy No Circula: qué autos no circulan hoy y mañana en CDMX y Edomex',
    description: 'Consulta qué autos no circulan hoy y mañana según su engomado, placa y holograma. Calendario del Hoy No Circula, sábados, verificación y contingencia en CDMX y Edomex.',
    crumbs: [['Gasolana', '/'], ['Hoy No Circula', '/hoy-no-circula/']],
    cta: ['Que te lo recuerde tu teléfono', 'En la app de Gasolana pones el último número de tu placa y tu holograma, y te avisa la noche anterior a tu descanso, cuando te toca verificar y cuando se activa una contingencia. Gratis, sin cuenta, y tu placa no sale de tu teléfono.'],
    fine: 'Calendario del programa Hoy No Circula de la <a href="https://www.sedema.cdmx.gob.mx/programas/programa/hoy-no-circula" rel="noopener">Secretaría del Medio Ambiente de la Ciudad de México (SEDEMA)</a>; las contingencias las declara la <a href="https://www.gob.mx/comisionambiental" rel="noopener">Comisión Ambiental de la Megalópolis (CAMe)</a>. En días festivos y contingencias las restricciones pueden cambiar: confirma en la fuente oficial. Gasolana es una aplicación independiente: no está afiliada a la SEDEMA, a la CAMe ni a ninguna entidad del Gobierno de México.',
    ld: [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }],
  });
}

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
for (const f of STATIC) await cp(f, `${OUT}/${f}`, { recursive: true });
// December wears the app's Santa hat. The site rebuilds every morning, so the
// plain icon comes back on January 1 with nothing to undo.
if (mxDay().getUTCMonth() === 11) await cp('img/icon-navidad.png', `${OUT}/img/icon.png`);
await mkdir(`${OUT}/precio-gasolina`, { recursive: true });
await writeFile(`${OUT}/precio-gasolina/index.html`, indexPage());
for (const c of live) {
  await mkdir(`${OUT}/precio-gasolina/${c.slug}`, { recursive: true });
  await writeFile(`${OUT}/precio-gasolina/${c.slug}/index.html`, cityPage(c));
}
await mkdir(`${OUT}/cargadores`, { recursive: true });
await writeFile(`${OUT}/cargadores/index.html`, evIndexPage());
for (const c of evLive) {
  await mkdir(`${OUT}/cargadores/${c.slug}`, { recursive: true });
  await writeFile(`${OUT}/cargadores/${c.slug}/index.html`, evCityPage(c));
}
await mkdir(`${OUT}/acerca`, { recursive: true });
await writeFile(`${OUT}/acerca/index.html`, aboutPage());
await mkdir(`${OUT}/hoy-no-circula`, { recursive: true });
await writeFile(`${OUT}/hoy-no-circula/index.html`, hncPage());
const urls = ['/', '/hoy-no-circula/', '/precio-gasolina/', ...live.map((c) => `/precio-gasolina/${c.slug}/`), '/cargadores/', ...evLive.map((c) => `/cargadores/${c.slug}/`), '/acerca/', '/privacidad.html'];
// Only pages that do change every day carry a date: Google ignores lastmod on
// sites where it is not true.
await writeFile(`${OUT}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${ORIGIN}${u}</loc>${/^\/(precio-gasolina|hoy-no-circula)\//.test(u) ? `<lastmod>${dateIso}</lastmod>` : ''}</url>`).join('\n')}
</urlset>
`);
console.log(`built ${live.length} price pages (prices of ${dateIso}) and ${evLive.length} charger pages`);
