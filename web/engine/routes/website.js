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
import { ensureTemplates } from './templates.js';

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
// (it is the product's: every size and colour; kept here for the item's page)
const tplOfItem = (id) => {
  const p = get('SELECT * FROM products WHERE id = ?', toInt(id)) || fail(404, 'Item not found');
  if (!p.template_id) ensureTemplates();
  return get('SELECT t.* FROM product_templates t JOIN products p ON p.template_id = t.id WHERE p.id = ?', p.id) || fail(404, 'Product not found');
};
route('PUT', '/api/products/:id/online', ['add_items', 'buy'], ({ params, body }) => tx(() => {
  const t = tplOfItem(params.id);
  const on = body.on ? 1 : 0;
  if (t.online !== on) run('UPDATE product_templates SET online = ?, updated_at = ? WHERE id = ?', on, now(), t.id);
  return { on: !!on, updated: get('SELECT COUNT(*) AS n FROM products WHERE template_id = ?', t.id).n };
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
    // the price on the website, when it is not the shop's (empty: the shop's price)
    online_price: Number(b.online_price) > 0 ? Math.round(Number(b.online_price) * 100) / 100 : null,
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
  const t = tplOfItem(params.id);
  const w = cleanWeb(body || {});
  const price = toInt(t.sale_price) || toInt(get('SELECT MIN(sale_price) AS m FROM products WHERE template_id = ? AND sale_price > 0', t.id)?.m);
  if (w.compare_at && price && w.compare_at <= price) fail(400, `The "was" price must be higher than the price (${price}).`);
  run('UPDATE product_templates SET web = ?, updated_at = ? WHERE id = ?', JSON.stringify(w), now(), t.id);
  return { ...w, updated: get('SELECT COUNT(*) AS n FROM products WHERE template_id = ?', t.id).n };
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

// One website product for every product (template) that is switched on (or was, to hide it).
// reserved: { "name|size|colour": pieces in website orders without a bill }.
const parseJ = (v, d) => { try { const x = JSON.parse(v ?? 'null'); return x ?? d; } catch { return d; } };
export function catalog(reserved = {}) {
  ensureTemplates();
  const loc = websiteLocation();
  const out = [];
  for (const t of all('SELECT * FROM product_templates WHERE online IS NOT NULL ORDER BY position, id')) {
    if (t.online !== 1 || !t.active) { out.push({ template_id: t.id, web_id: t.web_id || null, name: t.name, show: false }); continue; }
    const live = sortProducts(all(`SELECT p.*, COALESCE((SELECT qty FROM stock s WHERE s.product_id = p.id AND s.location_id = ?), 0) AS qty
      FROM products p WHERE p.template_id = ? AND p.active = 1`, loc ? loc.id : 0, t.id));
    for (const r of live) r.free = Math.max(0, r.qty - (Number(reserved[key(r.name, r.size, r.color)]) || 0));
    const inStock = live.filter((r) => r.free > 0);
    const uniq = (xs) => [...new Set(xs.filter(Boolean))];
    const tSizes = parseJ(t.sizes, []), tColors = parseJ(t.colors, []);
    const has = new Set((inStock.length ? inStock : live).flatMap((r) => [`s:${String(r.size || '').toLowerCase()}`, `c:${String(r.color || '').toLowerCase()}`]));
    // in the product's order; then any a variant has that the product's list has not
    const sizes = uniq([...tSizes, ...(inStock.length ? inStock : live).map((r) => r.size).sort((a, b) => sizeRank(a) - sizeRank(b))]).filter((x) => has.has(`s:${x.toLowerCase()}`));
    const colorNames = uniq([...tColors.map((c) => c.name), ...(inStock.length ? inStock : live).map((r) => r.color)]).filter((x) => has.has(`c:${x.toLowerCase()}`));
    const hexOf = new Map(tColors.map((c) => [String(c.name).toLowerCase(), c.hex]));
    const prices = live.map((r) => r.sale_price).filter((x) => x > 0);
    // pictures: those for all colours are the main ones (or, when there are none, the first colour's); a colour's own
    // pictures replace the main ones when that colour is chosen on the website
    const imgs = parseJ(t.images, []), cols = parseJ(t.image_colors, []);
    const byCol = new Map();
    imgs.forEach((u, i) => { const c = cols[i] || ''; if (!byCol.has(c)) byCol.set(c, []); byCol.get(c).push(u); });
    const mainKey = byCol.has('') ? '' : [...byCol.keys()][0];
    const images = [], imageColors = [];
    if (mainKey !== undefined) {
      const main = byCol.get(mainKey);
      for (const u of main) { images.push(u); imageColors.push(null); }
      for (const [c, list] of byCol) if (c !== mainKey) list.forEach((u, j) => { images.push(u); imageColors.push({ color: c, main: Math.min(j, main.length - 1) }); });
    }
    // the website's prices: a variant's online price, else the product's online price, else the shop's price
    const tOnline = Number(parseJ(t.web, {})?.online_price) > 0 ? Number(parseJ(t.web, {}).online_price) : null;
    const onlinePrice = (r) => (r.online_price > 0 ? r.online_price : tOnline ?? r.sale_price);
    const webPrice = tOnline ?? (t.sale_price > 0 ? t.sale_price : prices.length ? Math.min(...prices) : 0);
    const stock = inStock.reduce((a, r) => a + r.free, 0);
    out.push({
      template_id: t.id, web_id: t.web_id || null, name: t.name, show: true, category: t.category || '', position: t.position || 0,
      price: webPrice, web: parseJ(t.web, null),
      sizes, colors: colorNames.map((name) => ({ name, hex: hexOf.get(name.toLowerCase()) || null })), images, image_colors: imageColors, stock,
      variants: live.map((r) => ({ id: r.id, size: r.size || '', color: r.color || '', price: onlinePrice(r), shop_price: r.sale_price, qty: r.qty, free: r.free, barcode: r.barcode })),
    });
  }
  return { location: loc ? { id: loc.id, name: loc.name } : null, products: out };
}

// What to change on the website, from what it has now (its products and categories, as the website's database gives them).
// site_variants: the website's products have a "variants" column (its per-variant price and stock, website part 15):
// then each product's variants go too — size, colour, price, pieces free to sell and barcode.
export function plan({ site_products = [], site_categories = [], reserved = {}, site_variants = false } = {}) {
  const cat = catalog(reserved);
  const byName = new Map(site_products.map((p) => [String(p.name || '').trim().toLowerCase(), p]));
  const byId = new Map(site_products.map((p) => [String(p.id), p]));
  const links = []; // products found on the website by name: remember the website's product id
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
    const site = (p.web_id && byId.get(String(p.web_id))) || byName.get(p.name.trim().toLowerCase());
    if (site && String(site.id) !== String(p.web_id || '')) links.push({ template_id: p.template_id, web_id: String(site.id) });
    if (!p.show) { if (site && site.active) hide.push({ id: site.id, name: site.name }); continue; }
    const oldHex = new Map((Array.isArray(site?.colors) ? site.colors : []).map((c) => [String(c.name).toLowerCase(), c.hex]));
    const want = {
      name: p.name, category_slug: site?.category_slug && !p.category ? site.category_slug : catFor(p.category), price: Math.round(p.price),
      sizes: p.sizes, colors: p.colors.map((c) => ({ name: c.name, hex: c.hex || oldHex.get(c.name.toLowerCase()) || hexFor(c.name) })),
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
    if (p.position) want.position = p.position;
    if (site_variants) want.variants = p.variants.map((v) => ({ size: v.size, color: v.color, price: Math.round(v.price), stock: v.free, sku: v.barcode }));
    if (!site) { create.push({ ...want, _template_id: p.template_id }); continue; }
    const fields = {};
    for (const [k, v] of Object.entries(want)) if (!same(site[k], v)) fields[k] = v;
    if (Object.keys(fields).length) update.push({ id: site.id, name: site.name, fields });
  }
  return { location: cat.location, categories: newCats, create, update, hide, links };
}
route('POST', '/api/website/plan', ['add_items', 'buy', 'sell'], ({ body }) => plan(body || {}));
route('POST', '/api/website/links', ['add_items', 'buy', 'sell'], ({ body }) => tx(() => {
  let n = 0;
  for (const l of (Array.isArray(body.links) ? body.links : []).slice(0, 2000)) {
    const id = toInt(l.template_id), web = str(l.web_id, 60);
    if (!id || !web) continue;
    // (one website product belongs to one product)
    run('UPDATE product_templates SET web_id = NULL, updated_at = ? WHERE web_id = ? AND id <> ?', now(), web, id);
    n += get('SELECT COUNT(*) AS n FROM product_templates WHERE id = ? AND IFNULL(web_id, \'\') <> ?', id, web).n;
    run('UPDATE product_templates SET web_id = ?, updated_at = ? WHERE id = ? AND IFNULL(web_id, \'\') <> ?', web, now(), id, web);
  }
  return { linked: n };
}));

// ---------- Website orders ----------
// Which Velanzo item each line of a website order is (same name, size and colour; an item without sizes or colours by name).
export function matchLines(items = []) {
  return items.map((it) => {
    const t = it.product_id ? get('SELECT id FROM product_templates WHERE web_id = ?', str(it.product_id, 60)) : null;
    const list = t ? all('SELECT id, name, size, color, sale_price, barcode FROM products WHERE template_id = ? ORDER BY active DESC, id', t.id)
      : all('SELECT id, name, size, color, sale_price, barcode FROM products WHERE name = ? COLLATE NOCASE ORDER BY active DESC, id', str(it.name, 120));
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
