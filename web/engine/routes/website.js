// The website (the online store) and Velanzo: Velanzo is the master.
// - Items switched on ("Show on website") go to the website: name, category, price, the sizes and colours in stock,
//   pictures (main first, per colour) and the pieces available at the website's place (Settings → Website).
//   Pieces in website orders that have no bill yet are held back, so they cannot be sold twice.
// - A website order that is paid becomes a confirmed bill at that place (POST /api/sales with online_ref).
// The browser talks to the website's own database (js/website.js); these routes only work out what to send,
// and which Velanzo item an order line is.
import * as D from '../db.js';
import { route, fail, toInt, str } from '../util.js';
import { sortProducts, sizeRank } from './inventory.js';

const { all, get, run, tx, now } = D;
const key = (name, size, color) => `${String(name || '').trim().toLowerCase()}|${String(size || '').trim().toLowerCase()}|${String(color || '').trim().toLowerCase()}`;
const pics = (p) => { try { const v = JSON.parse(p.images || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

// Which place's stock the website sells (Settings → Website); otherwise the first open shop.
export function websiteLocation() {
  const id = toInt(D.getSettings().website_location);
  const loc = id ? get('SELECT * FROM locations WHERE id = ? AND active = 1', id) : null;
  return loc || get("SELECT * FROM locations WHERE active = 1 AND type = 'shop' ORDER BY id LIMIT 1") || null;
}

// "Show on website" for an item: every size and colour of it (the website has one product per item name).
// (online: null = never shown, 1 = shown, 0 = was shown and switched off: then the website hides it)
route('PUT', '/api/products/:id/online', ['add_items', 'buy'], ({ params, body }) => tx(() => {
  const p = get('SELECT * FROM products WHERE id = ?', toInt(params.id)) || fail(404, 'Item not found');
  const on = body.on ? 1 : 0;
  const ids = all('SELECT id FROM products WHERE name = ? COLLATE NOCASE', p.name).map((r) => r.id);
  for (const id of ids) run('UPDATE products SET online = ?, updated_at = ? WHERE id = ? AND IFNULL(online, -1) <> ?', on, now(), id, on);
  return { on: !!on, updated: ids.length };
}));

// "Website details" of an item: what the website shows besides name, price, sizes, colours and pictures.
const BADGES = ['', 'new', 'sale'];
export function cleanWeb(b = {}) {
  const txt = (v, n) => String(v ?? '').replace(/\s+$/g, '').slice(0, n);
  const cmp = Math.round(Number(b.compare_at) || 0);
  const out = {
    description: txt(b.description, 2000).trim(),
    fit: txt(b.fit, 60).trim(),
    dept: txt(b.dept, 20).trim().toUpperCase(),
    badge: BADGES.includes(String(b.badge || '')) ? String(b.badge || '') : '',
    compare_at: cmp > 0 ? cmp : null,
    size_chart: null,
  };
  const sc = b.size_chart;
  if (sc && Array.isArray(sc.headers) && Array.isArray(sc.rows)) {
    const headers = sc.headers.slice(0, 13).map((h) => txt(h, 20).trim());
    const rows = sc.rows.slice(0, 30).map((r) => headers.map((_, i) => txt(Array.isArray(r) ? r[i] : '', 40).trim()))
      .filter((r) => r.some(Boolean));
    if (rows.length && headers.length > 1) out.size_chart = { headers, rows };
  }
  return out;
}
export const webOf = (p) => { try { const v = JSON.parse(p.web || 'null'); return v && typeof v === 'object' ? v : null; } catch { return null; } };
route('PUT', '/api/products/:id/web', ['add_items', 'buy'], ({ params, body }) => tx(() => {
  const p = get('SELECT * FROM products WHERE id = ?', toInt(params.id)) || fail(404, 'Item not found');
  const w = cleanWeb(body || {});
  const price = toInt(get('SELECT MIN(sale_price) AS m FROM products WHERE name = ? COLLATE NOCASE AND sale_price > 0', p.name)?.m);
  if (w.compare_at && price && w.compare_at <= price) fail(400, `The "was" price must be higher than the price (${price}).`);
  const json = JSON.stringify(w);
  const ids = all('SELECT id FROM products WHERE name = ? COLLATE NOCASE', p.name).map((r) => r.id);
  for (const id of ids) run('UPDATE products SET web = ?, updated_at = ? WHERE id = ? AND IFNULL(web, \'\') <> ?', json, now(), id, json);
  return { ...w, updated: ids.length };
}));

// ---------- What the website should show ----------
const HEX = {
  black: '#1a1a1a', white: '#f5f5f5', grey: '#8a8d93', gray: '#8a8d93', 'h-grey': '#9a9ca1', 'heather grey': '#9a9ca1', charcoal: '#3a3d42',
  red: '#c62828', maroon: '#6d1b2a', pink: '#e91e63', orange: '#ef6c00', yellow: '#f9d34a', mustard: '#c99a2e', green: '#2e7d32', olive: '#6b6b2a',
  'bottle green': '#0b4d2c', blue: '#1e4fb8', navy: '#1b2a4a', 'navy blue': '#1b2a4a', 'sky blue': '#8ec5ef', 'light blue': '#a9cdef', teal: '#00796b',
  purple: '#6a1b9a', brown: '#6d4c41', beige: '#d8c7a7', khaki: '#b8a878', cream: '#f1e9d2', 'off white': '#f2efe6', camel: '#b58a55',
};
const hexFor = (name) => HEX[String(name || '').trim().toLowerCase()] || '#999999';
const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// One website product for every item name that is switched on (or was, to hide it).
// reserved: { "name|size|colour": pieces in website orders without a bill }.
export function catalog(reserved = {}) {
  const loc = websiteLocation();
  const rows = sortProducts(all(
    `SELECT p.*, COALESCE((SELECT qty FROM stock s WHERE s.product_id = p.id AND s.location_id = ?), 0) AS qty
     FROM products p WHERE p.online IS NOT NULL`, loc ? loc.id : 0));
  const groups = new Map();
  for (const r of rows) {
    const k = r.name.trim().toLowerCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const out = [];
  for (const list of groups.values()) {
    const on = list.some((r) => r.online === 1 && r.active);
    const first = list[0];
    if (!on) { out.push({ name: first.name, show: false }); continue; }
    const live = list.filter((r) => r.active && r.online === 1);
    for (const r of live) r.free = Math.max(0, r.qty - (Number(reserved[key(r.name, r.size, r.color)]) || 0));
    const inStock = live.filter((r) => r.free > 0);
    const uniq = (xs) => [...new Set(xs.filter(Boolean))];
    const sizes = uniq((inStock.length ? inStock : live).map((r) => r.size)).sort((a, b) => sizeRank(a) - sizeRank(b) || a.localeCompare(b));
    const colors = uniq((inStock.length ? inStock : live).map((r) => r.color));
    const prices = live.map((r) => r.sale_price).filter((x) => x > 0);
    // pictures: those of the first colour with pictures are the main ones; another colour's replace them when it is chosen
    const byColor = [];
    for (const c of uniq(live.map((r) => r.color || ''))) {
      const p = live.find((r) => (r.color || '') === c && pics(r).length);
      if (p) byColor.push({ color: c, list: pics(p) });
    }
    if (!byColor.length && live.some((r) => pics(r).length)) byColor.push({ color: '', list: pics(live.find((r) => pics(r).length)) });
    const images = [], imageColors = [];
    if (byColor.length) {
      const [main, ...rest] = byColor;
      for (const u of main.list) { images.push(u); imageColors.push(null); }
      for (const c of rest) c.list.forEach((u, j) => { images.push(u); imageColors.push({ color: c.color, main: Math.min(j, main.list.length - 1) }); });
    }
    const stock = inStock.reduce((a, r) => a + r.free, 0);
    const web = webOf(live.find((r) => webOf(r)) || {}) ;
    out.push({
      name: first.name, show: true, category: first.category || '', price: prices.length ? Math.min(...prices) : 0, web,
      sizes, colors, images, image_colors: imageColors, stock,
      variants: live.map((r) => ({ id: r.id, size: r.size || '', color: r.color || '', price: r.sale_price, qty: r.qty, free: r.free })),
    });
  }
  return { location: loc ? { id: loc.id, name: loc.name } : null, products: out };
}

// What to change on the website, from what it has now (its products and categories, as the website's database gives them).
export function plan({ site_products = [], site_categories = [], reserved = {} } = {}) {
  const cat = catalog(reserved);
  const byName = new Map(site_products.map((p) => [String(p.name || '').trim().toLowerCase(), p]));
  const cats = new Map();
  for (const c of site_categories) { cats.set(String(c.slug).toLowerCase(), c.slug); cats.set(String(c.name || '').trim().toLowerCase(), c.slug); }
  const newCats = [];
  const catFor = (name) => {
    const n = String(name || '').trim();
    if (!n) return site_categories[0]?.slug || (newCats.find((c) => c.slug === 'other') || (newCats.push({ slug: 'other', name: 'Other' }), { slug: 'other' })).slug;
    const hit = cats.get(n.toLowerCase()) || cats.get(slugify(n));
    if (hit) return hit;
    const slug = slugify(n) || 'other';
    if (!newCats.some((c) => c.slug === slug)) newCats.push({ slug, name: n });
    cats.set(n.toLowerCase(), slug);
    return slug;
  };
  const create = [], update = [], hide = [];
  for (const p of cat.products) {
    const site = byName.get(p.name.trim().toLowerCase());
    if (!p.show) { if (site && site.active) hide.push({ id: site.id, name: site.name }); continue; }
    const oldHex = new Map((Array.isArray(site?.colors) ? site.colors : []).map((c) => [String(c.name).toLowerCase(), c.hex]));
    const want = {
      name: p.name, category_slug: site?.category_slug && !p.category ? site.category_slug : catFor(p.category), price: Math.round(p.price),
      sizes: p.sizes, colors: p.colors.map((c) => ({ name: c, hex: oldHex.get(c.toLowerCase()) || hexFor(c) })),
      stock: p.stock, sold_out: p.stock <= 0, active: true,
    };
    // website details only when they were filled in Velanzo (otherwise what was typed on the website stays)
    if (p.web) {
      const w = p.web;
      Object.assign(want, { description: w.description || '', fit: w.fit || '', badge: w.badge || null, size_chart: w.size_chart || null });
      if (w.dept) want.dept = w.dept;
      want.compare_at = w.compare_at && w.compare_at > want.price ? w.compare_at : null;
    }
    // pictures only when Velanzo has some (a product with pictures added on the website keeps them)
    if (p.images.length) { want.images = p.images; want.image_colors = p.image_colors; }
    if (!site) { create.push(want); continue; }
    const fields = {};
    for (const [k, v] of Object.entries(want)) if (!same(site[k], v)) fields[k] = v;
    if (Object.keys(fields).length) update.push({ id: site.id, name: site.name, fields });
  }
  return { location: cat.location, categories: newCats, create, update, hide };
}
route('POST', '/api/website/plan', ['add_items', 'buy', 'sell'], ({ body }) => plan(body || {}));

// ---------- Website orders ----------
// Which Velanzo item each line of a website order is (same name, size and colour; an item without sizes or colours by name).
export function matchLines(items = []) {
  return items.map((it) => {
    const list = all('SELECT id, name, size, color, sale_price, barcode FROM products WHERE name = ? COLLATE NOCASE ORDER BY active DESC, id', str(it.name, 120));
    const s = String(it.size || '').trim().toLowerCase(), c = String(it.color || '').trim().toLowerCase();
    const exact = list.filter((p) => String(p.size || '').toLowerCase() === s && String(p.color || '').toLowerCase() === c);
    const loose = exact.length ? exact : list.filter((p) => (!s || String(p.size || '').toLowerCase() === s) && (!c || String(p.color || '').toLowerCase() === c));
    const pick = exact.length === 1 ? exact[0] : loose.length === 1 ? loose[0] : null;
    return { product_id: pick ? pick.id : null, choices: list };
  });
}
route('POST', '/api/online/match', 'sell', ({ body }) => matchLines(Array.isArray(body.items) ? body.items.slice(0, 50) : []));

// Which website orders already have a bill (and which).
route('POST', '/api/online/billed', 'any', ({ body }) => {
  const refs = (Array.isArray(body.refs) ? body.refs : []).slice(0, 1000).map((r) => str(r, 40)).filter(Boolean);
  const out = {};
  for (const r of refs) {
    const s = get("SELECT id, bill_no, status, total FROM sales WHERE online_ref = ? ORDER BY status = 'done' DESC, id DESC LIMIT 1", r);
    if (s) out[r] = s;
  }
  return out;
});
