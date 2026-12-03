// Products (templates) and their variants, like the website's admin panel: a product has what the website shows
// (name, category, price, compare-at price, description, fit, department, badge, sizes, size chart, colours with their
// colour codes, pictures, show on website, sort position); each variant (one size and colour) has its own barcode,
// stock and price (the product's price unless it was changed on the variant).
import * as D from '../db.js';
import { route, fail, toInt, toMoney, str, need, canSeeCost } from '../util.js';
import { sizeRank, label } from './inventory.js';
import { cleanWeb } from './website.js';

const { all, get, run, tx, now } = D;
const parse = (v, d) => { try { const x = JSON.parse(v ?? 'null'); return x ?? d; } catch { return d; } };
const sortSizes = (list) => [...list].sort((a, b) => sizeRank(a) - sizeRank(b) || String(a).localeCompare(String(b), undefined, { numeric: true }));
const key = (s) => String(s || '').trim().toLowerCase();

// A product as the screens use it (lists parsed).
export function tplOut(t, user) {
  if (!t) return null;
  const out = { ...t, sizes: parse(t.sizes, []), colors: parse(t.colors, []), images: parse(t.images, []), image_colors: parse(t.image_colors, []), web: parse(t.web, null) };
  if (user && !canSeeCost(user)) delete out.cost_price;
  return out;
}

// Every item belongs to a product. Items without one (made by an older version, or just now) join the product with
// their name, or a new one is made from them; its number is that of its first item, so two computers doing this at
// the same time make the same product.
export function ensureTemplates() {
  const loose = all('SELECT * FROM products WHERE template_id IS NULL ORDER BY id');
  if (!loose.length) return 0;
  const groups = new Map();
  for (const p of loose) { const k = key(p.name); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
  for (const [k, list] of groups) {
    let t = get('SELECT * FROM product_templates WHERE LOWER(TRIM(name)) = ? ORDER BY id LIMIT 1', k);
    if (!t) {
      const f = list[0];
      const prices = list.map((p) => p.sale_price).filter((x) => x > 0);
      const sizes = sortSizes([...new Set(list.map((p) => p.size).filter(Boolean))]);
      const colors = [...new Set(list.map((p) => p.color).filter(Boolean))].map((name) => ({ name, hex: null }));
      run(`INSERT INTO product_templates(id, name, category, article_no, sale_price, cost_price, sizes, colors, images, web, online, active, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      f.id, f.name.trim(), f.category, f.article_no, prices.length ? Math.min(...prices) : 0, f.cost_price, JSON.stringify(sizes), JSON.stringify(colors),
      list.find((p) => p.images)?.images ?? null, list.find((p) => p.web)?.web ?? null,
      list.some((p) => p.online === 1) ? 1 : list.some((p) => p.online === 0) ? 0 : null, 1, f.created_at, now());
      t = get('SELECT * FROM product_templates WHERE id = ?', f.id);
    } else {
      // new sizes or colours of an existing product go on its lists
      const sizes = parse(t.sizes, []), colors = parse(t.colors, []);
      const ns = sortSizes([...new Set([...sizes, ...list.map((p) => p.size).filter(Boolean)])]);
      const nc = [...colors]; for (const c of list.map((p) => p.color).filter(Boolean)) if (!nc.some((x) => key(x.name) === key(c))) nc.push({ name: c, hex: null });
      if (ns.length !== sizes.length || nc.length !== colors.length) run('UPDATE product_templates SET sizes = ?, colors = ?, updated_at = ? WHERE id = ?', JSON.stringify(ns), JSON.stringify(nc), now(), t.id);
    }
    for (const p of list) run('UPDATE products SET template_id = ? WHERE id = ?', t.id, p.id);
  }
  return loose.length;
}

// The variants every size × colour should have that are not there yet (never removes one).
// (only: the sizes and colours just added — so a variant removed on purpose does not come back when the product is saved)
function makeVariants(t, { price, cost, only = null } = {}) {
  const sizes = parse(t.sizes, []), colors = parse(t.colors, []).map((c) => c.name);
  const have = all('SELECT size, color FROM products WHERE template_id = ?', t.id);
  const has = (s, c) => have.some((v) => key(v.size) === key(s) && key(v.color) === key(c));
  const made = [];
  for (const c of colors.length ? colors : ['']) {
    for (const s of sizes.length ? sizes : ['']) {
      if (has(s, c)) continue;
      if (only && !only.sizes.some((x) => key(x) === key(s)) && !only.colors.some((x) => key(x) === key(c))) continue;
      const dup = get("SELECT name FROM products WHERE name = ? COLLATE NOCASE AND IFNULL(size, '') = ? COLLATE NOCASE AND IFNULL(color, '') = ? COLLATE NOCASE", t.name, s, c);
      if (dup) continue;
      const id = D.newId();
      run('INSERT INTO products(id, barcode, name, category, size, color, cost_price, sale_price, article_no, template_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, D.newBarcode(), t.name, t.category, s, c, cost ?? t.cost_price, price ?? t.sale_price, t.article_no, t.id, now());
      made.push(id);
    }
  }
  return made;
}

function fields(body, old = {}) {
  const sizes = Array.isArray(body.sizes) ? body.sizes : body.sizes !== undefined ? String(body.sizes).split(',') : parse(old.sizes, []);
  const colors = Array.isArray(body.colors) ? body.colors : parse(old.colors, []);
  const cleanSizes = [...new Set(sizes.map((s) => str(s, 30)).filter(Boolean))];
  if (cleanSizes.length > 40) fail(400, 'At most 40 sizes');
  const cleanColors = [];
  for (const c of colors) {
    const name = str(typeof c === 'string' ? c : c?.name, 40);
    if (!name || cleanColors.some((x) => key(x.name) === key(name))) continue;
    const hex = typeof c === 'object' && /^#[0-9a-f]{6}$/i.test(String(c.hex || '')) ? c.hex.toLowerCase() : null;
    cleanColors.push({ name, hex });
  }
  if (cleanColors.length > 30) fail(400, 'At most 30 colours');
  return {
    name: need(str(body.name ?? old.name, 120), 'Product name'),
    category: str(body.category ?? old.category, 60),
    article_no: str(body.article_no ?? old.article_no, 40) || null,
    sale_price: toMoney(body.sale_price ?? body.price ?? old.sale_price ?? 0),
    cost_price: body.cost_price === undefined ? (old.cost_price ?? null) : body.cost_price === '' || body.cost_price === null ? null : toMoney(body.cost_price),
    sizes: JSON.stringify(cleanSizes),
    colors: JSON.stringify(cleanColors),
    position: body.position === undefined ? (old.position ?? 0) : toInt(body.position, 0),
    active: body.active === undefined ? (old.active ?? 1) : (body.active ? 1 : 0),
  };
}

// ---------- Lists ----------
route('GET', '/api/templates', 'any', ({ query, user }) => {
  ensureTemplates();
  const where = ['1 = 1'], params = [];
  if (query.hidden !== '1') where.push('t.active = 1');
  if (query.category) { where.push('t.category = ?'); params.push(query.category); }
  if (query.online === '1') where.push('t.online = 1');
  for (const w of str(query.q, 100).split(/\s+/).filter(Boolean)) {
    where.push('(t.name LIKE ? OR t.article_no LIKE ? OR t.category LIKE ? OR EXISTS (SELECT 1 FROM products v WHERE v.template_id = t.id AND (v.barcode = ? OR v.color LIKE ?)))');
    params.push(`%${w}%`, `%${w}%`, `%${w}%`, w, `%${w}%`);
  }
  const loc = toInt(query.location_id);
  return all(`SELECT t.*,
      (SELECT COUNT(*) FROM products v WHERE v.template_id = t.id) AS variants,
      (SELECT MIN(sale_price) FROM products v WHERE v.template_id = t.id AND v.active = 1) AS price_min,
      (SELECT MAX(sale_price) FROM products v WHERE v.template_id = t.id AND v.active = 1) AS price_max,
      COALESCE((SELECT SUM(s.qty) FROM stock s JOIN products v ON v.id = s.product_id WHERE v.template_id = t.id${loc ? ' AND s.location_id = ' + loc : ''}), 0) AS pieces
    FROM product_templates t WHERE ${where.join(' AND ')} ORDER BY t.position, LOWER(t.name) LIMIT 2000`, ...params).map((t) => tplOut(t, user));
});

route('GET', '/api/templates/:id', 'any', ({ params, user }) => {
  ensureTemplates();
  const t = get('SELECT * FROM product_templates WHERE id = ?', toInt(params.id)) || fail(404, 'Product not found');
  const locs = all('SELECT id, name, type FROM locations WHERE active = 1 ORDER BY type DESC, id');
  const variants = all('SELECT * FROM products WHERE template_id = ?', t.id);
  for (const v of variants) {
    v.qty = Object.fromEntries(all('SELECT location_id, qty FROM stock WHERE product_id = ?', v.id).map((s) => [s.location_id, s.qty]));
    v.total = Object.values(v.qty).reduce((a, b) => a + b, 0);
    if (!canSeeCost(user)) delete v.cost_price;
  }
  const sizes = parse(t.sizes, []), colors = parse(t.colors, []).map((c) => key(c.name));
  variants.sort((a, b) => (colors.indexOf(key(a.color)) - colors.indexOf(key(b.color))) || (sizes.indexOf(a.size) - sizes.indexOf(b.size)) || sizeRank(a.size) - sizeRank(b.size));
  const sold = get(`SELECT COALESCE(SUM(i.qty), 0) AS n FROM sale_items i JOIN sales s ON s.id = i.sale_id JOIN products v ON v.id = i.product_id
    WHERE v.template_id = ? AND s.status = 'done'`, t.id).n;
  return { product: tplOut(t, user), variants, locations: locs, sold };
});

// ---------- Making and changing products ----------
route('POST', '/api/templates', ['add_items', 'buy'], ({ body, user }) => tx(() => {
  const f = fields(body);
  if (get('SELECT id FROM product_templates WHERE LOWER(TRIM(name)) = ?', key(f.name))) fail(409, `There is already a product "${f.name}". Open it and add sizes or colours there.`);
  if (!canSeeCost(user)) f.cost_price = null;
  const id = D.newId();
  run(`INSERT INTO product_templates(id, name, category, article_no, sale_price, cost_price, sizes, colors, web, online, position, active, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, f.name, f.category, f.article_no, f.sale_price, f.cost_price, f.sizes, f.colors,
  body.web ? JSON.stringify(cleanWeb(body.web)) : null, body.online ? 1 : null, f.position, f.active, now(), now());
  const made = makeVariants(get('SELECT * FROM product_templates WHERE id = ?', id));
  return { product: tplOut(get('SELECT * FROM product_templates WHERE id = ?', id), user), made: made.length };
}));

route('PUT', '/api/templates/:id', ['add_items', 'buy'], ({ params, body, user }) => tx(() => {
  const t = get('SELECT * FROM product_templates WHERE id = ?', toInt(params.id)) || fail(404, 'Product not found');
  const f = fields(body, t);
  if (key(f.name) !== key(t.name) && get('SELECT id FROM product_templates WHERE LOWER(TRIM(name)) = ? AND id <> ?', key(f.name), t.id)) fail(409, `There is already a product "${f.name}"`);
  if (!canSeeCost(user)) f.cost_price = t.cost_price;
  const web = body.web === undefined ? t.web : body.web === null ? null : JSON.stringify(cleanWeb(body.web));
  // (the compare-at price is the website's: above the online price when there is one)
  if (web) { const w = JSON.parse(web); const shown = w.online_price || f.sale_price; if (w.compare_at && shown && w.compare_at <= shown) fail(400, `The compare-at price must be higher than the price on the website (${shown}).`); }
  run(`UPDATE product_templates SET name = ?, category = ?, article_no = ?, sale_price = ?, cost_price = ?, sizes = ?, colors = ?, web = ?, position = ?, active = ?, updated_at = ? WHERE id = ?`,
    f.name, f.category, f.article_no, f.sale_price, f.cost_price, f.sizes, f.colors, web, f.position, f.active, now(), t.id);
  // what every variant shares follows the product; a variant's own price stays (only those at the old price change)
  for (const v of all('SELECT * FROM products WHERE template_id = ?', t.id)) {
    const price = v.sale_price === t.sale_price ? f.sale_price : v.sale_price;
    const cost = canSeeCost(user) && (v.cost_price ?? null) === (t.cost_price ?? null) ? f.cost_price : v.cost_price;
    if (v.name !== f.name || (v.category || '') !== (f.category || '') || (v.article_no || null) !== f.article_no || price !== v.sale_price || cost !== v.cost_price || (body.active !== undefined && v.active !== f.active)) {
      run('UPDATE products SET name = ?, category = ?, article_no = ?, sale_price = ?, cost_price = ?, active = ?, updated_at = ? WHERE id = ?',
        f.name, f.category, f.article_no, price, cost, body.active !== undefined ? f.active : v.active, now(), v.id);
    }
  }
  const oldS = parse(t.sizes, []).map(key), oldC = parse(t.colors, []).map((c) => key(c.name));
  const only = { sizes: JSON.parse(f.sizes).filter((x) => !oldS.includes(key(x))), colors: JSON.parse(f.colors).map((c) => c.name).filter((x) => !oldC.includes(key(x))) };
  const made = body.make_variants === false ? [] : makeVariants(get('SELECT * FROM product_templates WHERE id = ?', t.id), { only });
  return { product: tplOut(get('SELECT * FROM product_templates WHERE id = ?', t.id), user), made: made.length };
}));

// Pictures of a product: the first are its main pictures; a picture can be for one colour (shown when that colour is
// chosen on the website). colors: a list as long as images, with a colour name or null (all colours).
route('PUT', '/api/templates/:id/images', ['add_items', 'buy'], ({ params, body }) => tx(() => {
  const t = get('SELECT * FROM product_templates WHERE id = ?', toInt(params.id)) || fail(404, 'Product not found');
  const list = Array.isArray(body.images) ? body.images : fail(400, 'Pictures must be a list');
  const names = parse(t.colors, []).map((c) => c.name);
  const seen = new Set(), images = [], cols = [];
  list.forEach((u, i) => {
    const url = str(u, 600);
    if (!/^(https?:\/\/|\/)/.test(url) || seen.has(url)) return;
    seen.add(url); images.push(url);
    const c = Array.isArray(body.colors) ? str(body.colors[i], 40) : '';
    cols.push(names.find((n) => key(n) === key(c)) || null);
  });
  if (images.length > 30) fail(400, 'At most 30 pictures per product');
  run('UPDATE product_templates SET images = ?, image_colors = ?, updated_at = ? WHERE id = ?', images.length ? JSON.stringify(images) : null, images.length ? JSON.stringify(cols) : null, now(), t.id);
  return { images, colors: cols };
}));

// "Show on website" (null never, 1 shown, 0 switched off: the website hides it)
route('PUT', '/api/templates/:id/online', ['add_items', 'buy'], ({ params, body }) => tx(() => {
  const t = get('SELECT * FROM product_templates WHERE id = ?', toInt(params.id)) || fail(404, 'Product not found');
  const on = body.on ? 1 : 0;
  if (t.online !== on) run('UPDATE product_templates SET online = ?, updated_at = ? WHERE id = ?', on, now(), t.id);
  return { on: !!on };
}));

// A new variant by hand (a size or colour that is not on the product's lists yet is added to them).
route('POST', '/api/templates/:id/variants', ['add_items', 'buy'], ({ params, body, user }) => tx(() => {
  const t = get('SELECT * FROM product_templates WHERE id = ?', toInt(params.id)) || fail(404, 'Product not found');
  const size = str(body.size, 30), color = str(body.color, 40);
  const dup = get("SELECT * FROM products WHERE template_id = ? AND IFNULL(size, '') = ? COLLATE NOCASE AND IFNULL(color, '') = ? COLLATE NOCASE", t.id, size, color);
  if (dup) fail(409, `${label(dup)} is already a variant (barcode ${dup.barcode})`);
  const sizes = parse(t.sizes, []), colors = parse(t.colors, []);
  if (size && !sizes.some((s) => key(s) === key(size))) sizes.push(size);
  if (color && !colors.some((c) => key(c.name) === key(color))) colors.push({ name: color, hex: null });
  run('UPDATE product_templates SET sizes = ?, colors = ?, updated_at = ? WHERE id = ?', JSON.stringify(sortSizes(sizes)), JSON.stringify(colors), now(), t.id);
  let barcode = str(body.barcode, 60);
  if (barcode && get('SELECT 1 AS x FROM products WHERE barcode = ?', barcode)) fail(409, `Barcode ${barcode} is already used by another item`);
  if (!barcode) barcode = D.newBarcode();
  const id = D.newId();
  run('INSERT INTO products(id, barcode, name, category, size, color, cost_price, sale_price, article_no, template_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, barcode, t.name, t.category, size, color, canSeeCost(user) && body.cost_price !== undefined && body.cost_price !== '' ? toMoney(body.cost_price) : t.cost_price,
    body.sale_price !== undefined && body.sale_price !== '' ? toMoney(body.sale_price) : t.sale_price, t.article_no, t.id, now());
  return get('SELECT * FROM products WHERE id = ?', id);
}));

// Remove a variant. One that is on no bill, purchase or transfer is deleted (its stock, if any, is taken out first,
// so every place's count stays right); one with history is hidden instead (old bills keep showing it).
route('DELETE', '/api/templates/:id/variants/:vid', ['add_items', 'buy'], ({ params, user }) => tx(() => {
  const v = get('SELECT * FROM products WHERE id = ? AND template_id = ?', toInt(params.vid), toInt(params.id)) || fail(404, 'Variant not found');
  const used = get('SELECT 1 AS x FROM sale_items WHERE product_id = ? UNION ALL SELECT 1 FROM purchase_items WHERE product_id = ? UNION ALL SELECT 1 FROM dispatch_items WHERE product_id = ? LIMIT 1', v.id, v.id, v.id);
  const stock = all('SELECT * FROM stock WHERE product_id = ? AND qty <> 0', v.id);
  if (used) {
    run('UPDATE products SET active = 0, updated_at = ? WHERE id = ?', now(), v.id);
    return { hidden: true, why: 'it is on bills, purchases or transfers' };
  }
  if (stock.length && !user.owner) fail(400, `${label(v)} still has ${stock.reduce((a, s) => a + s.qty, 0)} pieces: correct its stock to 0 first, or ask the owner.`);
  for (const s2 of stock) D.moveStock(v.id, s2.location_id, -s2.qty, 'adjust', null, null, user.id, 'Variant removed');
  run('DELETE FROM products WHERE id = ?', v.id);
  return { deleted: true };
}));

// The variants table, edited in place on the product page: price, online price and the pieces at each place.
// changes: [{ id, sale_price?, online_price? ('' = none), qty?: { location_id: count } }]
route('POST', '/api/templates/:id/variants/edit', ['add_items', 'buy', 'correct_stock'], ({ params, body, user }) => tx(() => {
  const t = get('SELECT * FROM product_templates WHERE id = ?', toInt(params.id)) || fail(404, 'Product not found');
  let prices = 0, counts = 0;
  for (const c of (Array.isArray(body.changes) ? body.changes : []).slice(0, 500)) {
    const v = get('SELECT * FROM products WHERE id = ? AND template_id = ?', toInt(c.id), t.id) || fail(404, 'A variant is not part of this product');
    const priceSet = c.sale_price !== undefined, onlineSet = c.online_price !== undefined;
    if (priceSet || onlineSet) {
      if (!(user.owner || user.perms.includes('add_items') || user.perms.includes('buy'))) fail(403, 'Changing prices is switched off for you');
      const price = priceSet ? toMoney(c.sale_price) : v.sale_price;
      if (price < 0) fail(400, 'A price cannot be negative');
      const online = onlineSet ? (c.online_price === '' || c.online_price === null || !(Number(c.online_price) > 0) ? null : toMoney(c.online_price)) : v.online_price;
      if (price !== v.sale_price || (online ?? null) !== (v.online_price ?? null)) {
        run('UPDATE products SET sale_price = ?, online_price = ?, updated_at = ? WHERE id = ?', price, online, now(), v.id);
        prices++;
      }
    }
    if (c.qty && typeof c.qty === 'object') {
      for (const [loc, val] of Object.entries(c.qty)) {
        if (val === '' || val === null || val === undefined) continue;
        if (!(user.owner || user.perms.includes('correct_stock'))) fail(403, 'Correcting stock is switched off for you');
        const lid = user.owner ? toInt(loc) : (toInt(loc) === user.location_id ? user.location_id : fail(403, 'You can only change the stock of your own place'));
        get('SELECT id FROM locations WHERE id = ?', lid) || fail(400, 'Unknown place');
        const n = toInt(val, NaN);
        if (!Number.isFinite(n) || Math.abs(n) > 100000) fail(400, `“${val}” is not a number of pieces`);
        const cur = D.stockQty(v.id, lid);
        if (n !== cur) { D.moveStock(v.id, lid, n - cur, 'adjust', null, null, user.id, str(body.reason, 200) || 'Changed on the product page'); counts++; }
      }
    }
  }
  return { prices, counts };
}));
