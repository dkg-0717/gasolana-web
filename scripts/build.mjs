// Builds the site into _site/: the hand-written pages as they are, plus one
// page per city with the day's fuel prices, their index and the sitemap.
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
const API = 'https://syhltfokuuabypyyyvzq.supabase.co/rest/v1/rpc/';
const OUT = '_site';
const STATIC = ['index.html', 'admin.html', 'privacidad.html', 'eliminar-datos.html', '404.html', 'robots.txt', 'app-ads.txt', 'CNAME', 'visit.js', 'img'];
const FUELS = [['regular', 'Magna'], ['premium', 'Premium'], ['diesel', 'Diésel']];
const TANK_L = 40;
const NAMES = 'scripts/names.json';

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

async function load() {
  if (process.env.FIXTURE) return JSON.parse(await readFile(process.env.FIXTURE, 'utf8'));
  const cities = {};
  for (const c of CITIES) cities[c.slug] = await rpc('web_city_prices', { p_lat: c.lat, p_lng: c.lng, p_km: c.km });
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
  return { cities, names };
}

const { cities: answers, names } = await load();
const live = CITIES.map((c) => ({ ...c, d: answers[c.slug] }))
  .filter((c) => c.d && c.d.stations >= 5 && c.d.fuels.regular && c.d.cheapest.regular?.length);
// A site with most cities missing means the data is broken: fail, and the
// version already published stays up.
assert.ok(live.length >= CITIES.length * 0.8, `only ${live.length} of ${CITIES.length} cities have prices`);
for (const c of CITIES) if (!live.some((l) => l.slug === c.slug)) console.warn('no page for', c.slug);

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
@media(max-width:640px){.stats{grid-template-columns:1fr}nav .hide{display:none}th,td{padding:10px 9px}table{font-size:14px}}
`.trim();

function page({ path, title, description, crumbs, body }) {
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
<script type="application/ld+json">${JSON.stringify(ld)}</script>
</head>
<body>
<div class="wrap">
  <header>
    <a class="brand" href="/"><img src="/img/icon.png" alt="" width="34" height="34">Gasolana</a>
    <nav><a class="hide" href="/precio-gasolina/">Precios por ciudad</a><a class="hide" href="/#electrico">Eléctricos</a><a href="/">La app</a></nav>
  </header>
  <main>
  <p class="crumbs">${crumbs.map(([name, href], i) => (i < crumbs.length - 1 ? `<a href="${href}">${esc(name)}</a> › ` : esc(name))).join('')}</p>
${body}
  <div class="cta">
    <h2>¿Y la que te queda más cerca?</h2>
    <p>La app de Gasolana te muestra las 3 gasolineras más baratas alrededor de donde estás, con el precio corregido por otros conductores desde la bomba. Gratis y sin registro para consultar.</p>
    ${STORES}
  </div>
  <p class="fine">Precios oficiales que las gasolineras reportan a la Comisión Nacional de Energía (CNE), actualizados el ${dateLong}. Pueden variar respecto a la bomba. Gasolana es una aplicación independiente: no está afiliada a la CNE ni a ninguna entidad del Gobierno de México.</p>
  </main>
  <footer>
    <div><a href="/">Gasolana</a><a href="/precio-gasolina/">Precios por ciudad</a><a href="/privacidad.html">Privacidad</a></div>
    <div>© ${updated.getUTCFullYear()} Gasolana · Hecha en México</div>
  </footer>
</div>
<script src="/visit.js" defer></script>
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
  ${table(c.d.cheapest[k])}`).join('\n')}
  <h2>Precio de la gasolina en ciudades cercanas</h2>
  <ul class="links">
${near.map((o) => `    <li><a href="/precio-gasolina/${o.slug}/">${esc(o.name)} · ${money(o.d.fuels.regular.avg)}</a></li>`).join('\n')}
    <li><a href="/precio-gasolina/">Todas las ciudades</a></li>
  </ul>`;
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

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
for (const f of STATIC) await cp(f, `${OUT}/${f}`, { recursive: true });
await mkdir(`${OUT}/precio-gasolina`, { recursive: true });
await writeFile(`${OUT}/precio-gasolina/index.html`, indexPage());
for (const c of live) {
  await mkdir(`${OUT}/precio-gasolina/${c.slug}`, { recursive: true });
  await writeFile(`${OUT}/precio-gasolina/${c.slug}/index.html`, cityPage(c));
}
const urls = ['/', '/precio-gasolina/', ...live.map((c) => `/precio-gasolina/${c.slug}/`), '/privacidad.html'];
await writeFile(`${OUT}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${ORIGIN}${u}</loc><lastmod>${dateIso}</lastmod></url>`).join('\n')}
</urlset>
`);
console.log(`built ${live.length} city pages, prices of ${dateIso}`);
