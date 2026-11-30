// Products, stock, suppliers, purchases and dispatches (warehouse → shop, or between any places).
import * as D from '../db.js';
import { ensureTemplates } from './templates.js';
import { route, fail, toInt, toMoney, str, need, isDate, userLocation, canSeeCost } from '../util.js';

const { all, get, run, tx, now, today, round2 } = D;

const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', 'XXXL', '3XL', '4XL', '5XL'];
export function sizeRank(s) {
  const u = String(s || '').toUpperCase().trim();
  const i = SIZE_ORDER.indexOf(u);
  if (i >= 0) return i;
  const n = parseFloat(u);
  return Number.isFinite(n) ? 100 + n : 10000;
}
export function sortProducts(rows) {
  return rows.sort((a, b) =>
    a.name.localeCompare(b.name) ||
    String(a.color || '').localeCompare(String(b.color || '')) ||
    sizeRank(a.size) - sizeRank(b.size) ||
    String(a.size || '').localeCompare(String(b.size || '')));
}
// Every word typed must match the name, barcode, article number, category, colour or size.
function searchWhere(q, where, params) {
  for (const w of str(q, 100).split(/\s+/).filter(Boolean)) {
    where.push('(p.name LIKE ? OR p.barcode LIKE ? OR p.article_no LIKE ? OR p.category LIKE ? OR p.color LIKE ? OR p.size = ? COLLATE NOCASE)');
    const like = `%${w}%`;
    params.push(like, like, like, like, like, w);
  }
}
const hideCost = (user, rows) => {
  if (!canSeeCost(user)) for (const r of rows) delete r.cost_price;
  return rows;
};
export const label = (p) => p.name + ([p.size, p.color].filter(Boolean).length ? ` (${[p.size, p.color].filter(Boolean).join(', ')})` : '');

export function defaultWarehouseId() {
  // (no warehouse: the first open shop)
  const w = get("SELECT id FROM locations WHERE active = 1 ORDER BY type = 'warehouse' DESC, id LIMIT 1");
  return w ? w.id : fail(400, 'Add a shop or warehouse first (Settings → Shops & warehouse)');
}
function location(id) {
  return get('SELECT * FROM locations WHERE id = ?', id) || fail(400, 'Unknown shop/warehouse');
}

// ---------- Products ----------
route('GET', '/api/products', 'any', ({ query, user }) => {
  const where = [], params = [];
  if (query.active !== 'all') where.push('p.active = 1');
  if (query.category) { where.push('p.category = ?'); params.push(query.category); }
  searchWhere(query.q, where, params);
  const limit = query.all ? 200000 : Math.min(toInt(query.limit, 1000), 5000);
  const rows = all(
    `SELECT p.*,
       COALESCE((SELECT SUM(qty) FROM stock s WHERE s.product_id = p.id), 0) AS stock_total,
       COALESCE((SELECT qty FROM stock s WHERE s.product_id = p.id AND s.location_id = ?), 0) AS loc_qty
     FROM products p ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY p.name LIMIT ?`,
    toInt(query.location_id, 0), ...params, limit
  );
  return hideCost(user, sortProducts(rows));
});

route('GET', '/api/products/lookup', 'any', ({ query, user }) => {
  const code = need(str(query.code, 80), 'Barcode');
  // the same printed code can arrive as 12 digits (UPC) or 13 with a 0 in front (EAN)
  const alt = /^\d{12}$/.test(code) ? '0' + code : /^0\d{12}$/.test(code) ? code.slice(1) : code;
  const p = get(
    `SELECT p.*, COALESCE((SELECT qty FROM stock s WHERE s.product_id = p.id AND s.location_id = ?), 0) AS loc_qty
     FROM products p WHERE p.barcode = ? COLLATE NOCASE OR p.barcode = ? COLLATE NOCASE ORDER BY p.barcode = ? DESC LIMIT 1`, toInt(query.location_id, 0), code, alt, code);
  if (!p) fail(404, `No item with barcode ${code}`);
  return hideCost(user, [p])[0];
});

route('GET', '/api/product-meta', 'any', () => ({
  categories: all("SELECT DISTINCT category AS v FROM products WHERE category <> '' ORDER BY category").map((r) => r.v),
  sizes: all("SELECT DISTINCT size AS v FROM products WHERE size <> ''").map((r) => r.v).sort((a, b) => sizeRank(a) - sizeRank(b)),
  colors: all("SELECT DISTINCT color AS v FROM products WHERE color <> '' ORDER BY color").map((r) => r.v),
}));

route('GET', '/api/products/:id', 'any', ({ params, user }) => {
  const id = toInt(params.id);
  const p = get('SELECT * FROM products WHERE id = ?', id) || fail(404, 'Item not found');
  // the pictures of its product: those of its colour first, then those for all colours
  const t = p.template_id ? get('SELECT images, image_colors FROM product_templates WHERE id = ?', p.template_id) : null;
  if (t && t.images) {
    let imgs = [], cols = [];
    try { imgs = JSON.parse(t.images) || []; cols = JSON.parse(t.image_colors || '[]') || []; } catch { imgs = []; }
    const mine = imgs.filter((u, i) => p.color && String(cols[i] || '').toLowerCase() === p.color.toLowerCase());
    const allc = imgs.filter((u, i) => !cols[i]);
    p.images = JSON.stringify([...mine, ...allc].length ? [...mine, ...allc] : imgs);
  }
  const stock = all(
    `SELECT l.id AS location_id, l.name, l.type, COALESCE(s.qty, 0) AS qty
     FROM locations l LEFT JOIN stock s ON s.location_id = l.id AND s.product_id = ?
     WHERE l.active = 1 OR s.qty <> 0 ORDER BY l.type DESC, l.id`, id);
  const movements = all(
    `SELECT m.*, l.name AS location_name, u.name AS user_name,
       CASE m.ref_type
         WHEN 'sale' THEN (SELECT bill_no FROM sales WHERE id = m.ref_id)
         WHEN 'purchase' THEN (SELECT purchase_no FROM purchases WHERE id = m.ref_id)
         WHEN 'dispatch' THEN (SELECT dispatch_no FROM dispatches WHERE id = m.ref_id)
       END AS ref_no
     FROM movements m JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.user_id
     WHERE m.product_id = ? ${user.owner ? '' : 'AND m.location_id = ' + Number(user.location_id)} ORDER BY m.created_at DESC, m.id DESC LIMIT 500`, id);
  const sold = get(
    `SELECT COALESCE(SUM(i.qty), 0) AS qty FROM sale_items i JOIN sales s ON s.id = i.sale_id
     WHERE i.product_id = ? AND s.status = 'done'`, id).qty;
  return { product: hideCost(user, [p])[0], stock, movements, sold };
});

route('POST', '/api/products', ['add_items', 'buy'], ({ body, user }) => tx(() => {
  const name = need(str(body.name, 120), 'Item name');
  const category = str(body.category, 60);
  const article = str(body.article_no, 40) || null;
  // cost unknown: it stays empty, so this stock is left out of stock value at cost and of profit (a purchase gives it a cost later)
  const cost = body.cost_known === false ? null : canSeeCost(user) ? toMoney(body.cost_price) : 0;
  const price = toMoney(body.sale_price);
  const variants = Array.isArray(body.variants) && body.variants.length ? body.variants : [{}];
  if (variants.length > 300) fail(400, 'Too many sizes × colours at once (max 300)');
  const openingLoc = userLocation(user, body.opening_location_id) || defaultWarehouseId();
  const created = [];
  for (const v of variants) {
    const size = str(v.size, 30), color = str(v.color, 40);
    const dup = get("SELECT * FROM products WHERE name = ? COLLATE NOCASE AND IFNULL(size, '') = ? COLLATE NOCASE AND IFNULL(color, '') = ? COLLATE NOCASE", name, size, color);
    if (dup) fail(409, `"${label(dup)}" already exists (barcode ${dup.barcode}). Search for it instead of adding it again.`);
    let barcode = str(v.barcode, 60);
    if (barcode && get('SELECT 1 FROM products WHERE barcode = ?', barcode)) fail(409, `Barcode ${barcode} is already used by another item`);
    if (!barcode) barcode = D.newBarcode();
    const id = D.newId();
    run(
      'INSERT INTO products(id, barcode, name, category, size, color, cost_price, sale_price, article_no, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, barcode, name, category, size, color, cost, v.sale_price !== undefined && v.sale_price !== '' && v.sale_price !== null ? toMoney(v.sale_price) : price, str(v.article_no, 40) || article, now());
    const opening = toInt(v.opening_qty, 0);
    if (opening) D.moveStock(id, openingLoc, opening, 'opening', null, null, user.id, 'Opening stock');
    created.push({ id, stock_total: opening });
  }
  ensureTemplates(); // (they join the product with their name, or make one)
  return hideCost(user, created.map((c) => ({ ...get('SELECT * FROM products WHERE id = ?', c.id), stock_total: c.stock_total })));
}));

route('PUT', '/api/products/:id', 'add_items', ({ params, body, user }) => {
  const id = toInt(params.id);
  const p = get('SELECT * FROM products WHERE id = ?', id) || fail(404, 'Item not found');
  if (p.template_id && body.name !== undefined && str(body.name, 120).trim().toLowerCase() !== p.name.trim().toLowerCase()) fail(400, 'The name is changed on the product (Stock → Products): then every variant gets it.');
  const f = {
    // a variant's name is its product's: it is changed on the product (then every variant follows)
    name: p.template_id ? p.name : need(str(body.name ?? p.name, 120), 'Item name'),
    category: str(body.category ?? p.category, 60),
    article: str(body.article_no ?? p.article_no, 40) || null,
    size: str(body.size ?? p.size, 30),
    color: str(body.color ?? p.color, 40),
    barcode: need(str(body.barcode ?? p.barcode, 60), 'Barcode'),
    cost: !canSeeCost(user) ? p.cost_price : body.cost_known === false ? null : body.cost_price === undefined && body.cost_known === undefined ? p.cost_price : toMoney(body.cost_price ?? p.cost_price),
    price: toMoney(body.sale_price ?? p.sale_price),
    active: body.active === undefined ? p.active : (body.active ? 1 : 0),
  };
  run('UPDATE products SET name = ?, category = ?, article_no = ?, size = ?, color = ?, barcode = ?, cost_price = ?, sale_price = ?, active = ?, updated_at = ? WHERE id = ?',
    f.name, f.category, f.article, f.size, f.color, f.barcode, f.cost, f.price, f.active, now(), id);
  // a variant given another name moves to the product with that name (or a new one)
  if (f.name.trim().toLowerCase() !== p.name.trim().toLowerCase()) { run('UPDATE products SET template_id = NULL WHERE id = ?', id); ensureTemplates(); }
  else ensureTemplates();
  return hideCost(user, [get('SELECT * FROM products WHERE id = ?', id)])[0];
});

// Pictures of an item (the first is the main one). same: also every size of this item in the same colour.
export function cleanImages(list) {
  if (!Array.isArray(list)) fail(400, 'Pictures must be a list');
  const out = [...new Set(list.map((u) => str(u, 600)).filter((u) => /^(https?:\/\/|\/)/.test(u)))];
  if (out.length > 12) fail(400, 'At most 12 pictures per item');
  return out.length ? JSON.stringify(out) : null;
}
route('PUT', '/api/products/:id/images', ['add_items', 'buy'], ({ params, body }) => tx(() => {
  const p = get('SELECT * FROM products WHERE id = ?', toInt(params.id)) || fail(404, 'Item not found');
  const images = cleanImages(body.images);
  // (pictures belong to the product: for one colour when the item has a colour and "same" is not switched off)
  ensureTemplates();
  const tid = get('SELECT template_id FROM products WHERE id = ?', p.id).template_id;
  const t = get('SELECT * FROM product_templates WHERE id = ?', tid);
  if (t) {
    let list = [], cols = [];
    try { list = JSON.parse(t.images || '[]') || []; cols = JSON.parse(t.image_colors || '[]') || []; } catch { list = []; cols = []; }
    const mine = (c) => (p.color ? (c || '').toLowerCase() === p.color.toLowerCase() : !c);
    const keep = list.map((u, i) => [u, cols[i] ?? null]).filter(([, c]) => !mine(c));
    const add = (images ? JSON.parse(images) : []).map((u) => [u, p.color || null]);
    const all2 = p.color ? [...keep.filter(([, c]) => !c), ...add, ...keep.filter(([, c]) => c)] : [...add, ...keep];
    // pictures for all colours first, then each colour's in the product's colour order
    // (when no picture is for all colours, the website shows the first colour's as the main ones)
    let order = [];
    try { order = (JSON.parse(t.colors || '[]') || []).map((c) => String(c.name).toLowerCase()); } catch { order = []; }
    const rank = (c) => (c ? 1 + (order.indexOf(c.toLowerCase()) + 1 || order.length + 1) : 0);
    const final = all2.map((x, i) => [x, i]).sort((a, b) => rank(a[0][1]) - rank(b[0][1]) || a[1] - b[1]).map(([x]) => x);
    run('UPDATE product_templates SET images = ?, image_colors = ?, updated_at = ? WHERE id = ?', final.length ? JSON.stringify(final.map((x) => x[0])) : null, final.length ? JSON.stringify(final.map((x) => x[1])) : null, now(), t.id);
  }
  const ids = body.same === false ? [p.id] : all("SELECT id FROM products WHERE name = ? COLLATE NOCASE AND IFNULL(color, '') = ? COLLATE NOCASE", p.name, p.color || '').map((r) => r.id);
  for (const id of ids) run('UPDATE products SET images = ?, updated_at = ? WHERE id = ?', images, now(), id);
  return { updated: ids.length, images: images ? JSON.parse(images) : [] };
}));

// Stock added on the Stock page (pieces that were there but not entered yet, or arrived without a purchase).
// It is noted like opening stock, with who added it.
route('POST', '/api/stock/add', ['add_items', 'buy'], ({ body, user }) => tx(() => {
  const loc = userLocation(user, body.location_id) || fail(400, 'Choose where the pieces are');
  location(loc);
  const pid = toInt(body.product_id);
  get('SELECT id FROM products WHERE id = ?', pid) || fail(404, 'Item not found');
  const qty = toInt(body.qty);
  if (qty <= 0) fail(400, 'Type how many pieces to add');
  if (qty > 100000) fail(400, `${qty} pieces looks wrong`);
  D.moveStock(pid, loc, qty, 'opening', null, null, user.id, ['Stock added', str(body.note, 200)].filter(Boolean).join(': '));
  return { qty: D.stockQty(pid, loc), added: qty };
}));

// ---------- Stock ----------
route('GET', '/api/stock', 'any', ({ query, user }) => {
  let locs = all('SELECT id, name, code, type FROM locations WHERE active = 1 ORDER BY type DESC, id');
  if (toInt(query.location_id)) locs = locs.filter((l) => l.id === toInt(query.location_id));
  const locIds = new Set(locs.map((l) => l.id));
  const where = ['1 = 1'], params = [];
  if (query.category) { where.push('p.category = ?'); params.push(query.category); }
  searchWhere(query.q, where, params);
  if (query.hidden !== '1') where.push('p.active = 1');
  const products = all(`SELECT p.id, p.barcode, p.name, p.category, p.size, p.color, p.cost_price, p.sale_price, p.active, p.article_no, p.images, p.online FROM products p WHERE ${where.join(' AND ')}`, ...params);
  const byProduct = new Map();
  const everStocked = new Set();
  for (const s of all('SELECT location_id, product_id, qty FROM stock')) {
    if (!locIds.has(s.location_id)) continue;
    everStocked.add(s.product_id);
    if (!s.qty) continue;
    let m = byProduct.get(s.product_id);
    if (!m) byProduct.set(s.product_id, (m = {}));
    m[s.location_id] = s.qty;
  }
  const low = toInt(D.getSettings().low_stock, 2);
  let rows = products.map((p) => {
    const qty = byProduct.get(p.id) || {};
    return { ...p, qty, total: Object.values(qty).reduce((a, b) => a + b, 0) };
  });
  // negative: a place shows fewer than 0 pieces (sold or sent before the stock was entered)
  if (query.neg === '1') rows = rows.filter((r) => Object.values(r.qty).some((q) => q < 0));
  else if (query.low === '1') rows = rows.filter((r) => r.active && everStocked.has(r.id) && r.total <= low);
  else if (query.zero !== '1') rows = rows.filter((r) => r.total !== 0);
  sortProducts(rows);
  const totals = { units: 0, cost_value: 0, sale_value: 0, by_location: {} };
  for (const r of rows) {
    totals.units += r.total;
    totals.cost_value += r.total * r.cost_price;
    totals.sale_value += r.total * r.sale_price;
    for (const [l, q] of Object.entries(r.qty)) totals.by_location[l] = (totals.by_location[l] || 0) + q;
  }
  totals.cost_value = round2(totals.cost_value);
  totals.sale_value = round2(totals.sale_value);
  if (!canSeeCost(user)) delete totals.cost_value;
  return { locations: locs, rows: hideCost(user, rows), totals, low_threshold: low };
});

route('POST', '/api/stock/adjust', 'correct_stock', ({ body, user }) => tx(() => {
  const loc = userLocation(user, body.location_id) || fail(400, 'Choose a location');
  location(loc);
  const pid = toInt(body.product_id);
  get('SELECT id FROM products WHERE id = ?', pid) || fail(404, 'Item not found');
  const current = D.stockQty(pid, loc);
  const n = toInt(body.qty, NaN);
  if (!Number.isFinite(n)) fail(400, 'Enter a quantity');
  const diff = body.mode === 'set' ? n - current : n;
  const reason = str(body.reason, 200) || 'Stock correction';
  D.moveStock(pid, loc, diff, 'adjust', null, null, user.id, reason);
  return { qty: current + diff, change: diff };
}));

route('GET', '/api/movements', 'any', ({ query, user }) => {
  const where = ['1 = 1'], params = [];
  if (!user.owner) { where.push('m.location_id = ?'); params.push(user.location_id); }
  if (toInt(query.product_id)) { where.push('m.product_id = ?'); params.push(toInt(query.product_id)); }
  if (toInt(query.location_id)) { where.push('m.location_id = ?'); params.push(toInt(query.location_id)); }
  if (query.type) { where.push('m.type = ?'); params.push(query.type); }
  if (isDate(query.from)) { where.push('m.created_at >= ?'); params.push(query.from + ' 00:00:00'); }
  if (isDate(query.to)) { where.push('m.created_at <= ?'); params.push(query.to + ' 23:59:59'); }
  return all(
    `SELECT m.*, p.name, p.size, p.color, p.barcode, l.name AS location_name, u.name AS user_name
     FROM movements m JOIN products p ON p.id = m.product_id JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.user_id
     WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC, m.id DESC LIMIT 1000`, ...params);
});

// ---------- Suppliers ----------
const SUPPLIER_TOTALS = `
  COALESCE((SELECT SUM(total) FROM purchases WHERE supplier_id = s.id AND status = 'done'), 0) AS purchased,
  COALESCE((SELECT SUM(paid) FROM purchases WHERE supplier_id = s.id AND status = 'done'), 0)
    + COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE supplier_id = s.id), 0) AS paid`;

function withDue(user, rows) {
  for (const r of rows) {
    r.purchased = round2(r.purchased); r.paid = round2(r.paid); r.due = round2(r.purchased - r.paid);
    if (!canSeeCost(user)) { delete r.paid; delete r.due; }
  }
  return rows;
}

route('GET', '/api/suppliers', 'buy', ({ user }) =>
  withDue(user, all(`SELECT s.*, ${SUPPLIER_TOTALS} FROM suppliers s ORDER BY s.name`)));

route('GET', '/api/suppliers/:id', 'buy', ({ params, user }) => {
  const id = toInt(params.id);
  const s = get(`SELECT s.*, ${SUPPLIER_TOTALS} FROM suppliers s WHERE s.id = ?`, id) || fail(404, 'Supplier not found');
  return {
    supplier: withDue(user, [s])[0],
    purchases: all('SELECT * FROM purchases WHERE supplier_id = ? ORDER BY id DESC', id),
    payments: canSeeCost(user) ? all('SELECT sp.*, u.name AS user_name FROM supplier_payments sp LEFT JOIN users u ON u.id = sp.user_id WHERE supplier_id = ? ORDER BY date DESC, id DESC', id) : [],
  };
});

route('POST', '/api/suppliers', 'buy', ({ body }) => {
  const id = D.newId();
  run('INSERT INTO suppliers(id, name, phone, address, notes, created_at) VALUES(?, ?, ?, ?, ?, ?)',
    id, need(str(body.name, 100), 'Supplier name'), str(body.phone, 40), str(body.address, 200), str(body.notes, 500), now());
  return get('SELECT * FROM suppliers WHERE id = ?', id);
});

route('PUT', '/api/suppliers/:id', 'buy', ({ params, body }) => {
  const id = toInt(params.id);
  const s = get('SELECT * FROM suppliers WHERE id = ?', id) || fail(404, 'Supplier not found');
  run('UPDATE suppliers SET name = ?, phone = ?, address = ?, notes = ? WHERE id = ?',
    need(str(body.name ?? s.name, 100), 'Supplier name'), str(body.phone ?? s.phone, 40), str(body.address ?? s.address, 200), str(body.notes ?? s.notes, 500), id);
  return get('SELECT * FROM suppliers WHERE id = ?', id);
});

route('POST', '/api/suppliers/:id/payments', 'buy', ({ params, body, user }) => {
  const id = toInt(params.id);
  get('SELECT id FROM suppliers WHERE id = ?', id) || fail(404, 'Supplier not found');
  const amount = toMoney(body.amount);
  if (amount <= 0) fail(400, 'Enter the amount paid');
  run('INSERT INTO supplier_payments(id, supplier_id, date, amount, method, note, user_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    D.newId(), id, isDate(body.date) ? body.date : today(), amount, str(body.method, 30) || 'cash', str(body.note, 200), user.id, now());
});

// ---------- Purchases (stock coming in from suppliers) ----------
// What a received purchase still owes: its total − paid when it arrived − the payments made for it later.
const PAID_LATER = 'COALESCE((SELECT SUM(sp.amount) FROM supplier_payments sp WHERE sp.purchase_id = p.id), 0)';
function withPurchaseDue(p) {
  p.paid_later = round2(p.paid_later || 0);
  p.paid_total = round2(p.paid + p.paid_later);
  p.due = p.status === 'done' ? Math.max(0, round2(p.total - p.paid_total)) : 0;
  return p;
}
route('GET', '/api/purchases', 'buy', ({ query, user }) => {
  const where = ['1 = 1'], params = [];
  if (!user.owner) { where.push('p.location_id = ?'); params.push(user.location_id); }
  if (isDate(query.from)) { where.push('p.date >= ?'); params.push(query.from); }
  if (isDate(query.to)) { where.push('p.date <= ?'); params.push(query.to); }
  if (['draft', 'ordered', 'done', 'void'].includes(query.status)) { where.push('p.status = ?'); params.push(query.status); }
  if (toInt(query.supplier_id)) { where.push('p.supplier_id = ?'); params.push(toInt(query.supplier_id)); }
  if (query.q) { where.push('(p.purchase_no LIKE ? OR p.invoice_no LIKE ? OR s.name LIKE ?)'); const l = `%${str(query.q, 60)}%`; params.push(l, l, l); }
  return all(
    `SELECT p.*, s.name AS supplier_name, l.name AS location_name, u.name AS user_name, ${PAID_LATER} AS paid_later
     FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id JOIN locations l ON l.id = p.location_id LEFT JOIN users u ON u.id = p.user_id
     WHERE ${where.join(' AND ')} ORDER BY p.id DESC LIMIT 500`, ...params).map(withPurchaseDue);
});

route('GET', '/api/purchases/:id', 'buy', ({ params, user }) => {
  const id = toInt(params.id);
  const p = get(
    `SELECT p.*, s.name AS supplier_name, s.phone AS supplier_phone, l.name AS location_name, u.name AS user_name
     FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id JOIN locations l ON l.id = p.location_id LEFT JOIN users u ON u.id = p.user_id
     WHERE p.id = ?`, id) || fail(404, 'Purchase not found');
  if (!user.owner && p.location_id !== user.location_id) fail(403, 'This purchase is from another place');
  p.items = all(
    `SELECT i.*, pr.name, pr.size, pr.color, pr.barcode, pr.category, pr.sale_price
     FROM purchase_items i JOIN products pr ON pr.id = i.product_id WHERE i.purchase_id = ? ORDER BY i.id`, id);
  p.payments = all('SELECT sp.*, u.name AS user_name FROM supplier_payments sp LEFT JOIN users u ON u.id = sp.user_id WHERE sp.purchase_id = ? ORDER BY sp.date, sp.created_at', id);
  p.paid_later = p.payments.reduce((a, x) => a + x.amount, 0);
  return withPurchaseDue(p);
});

// Paying a received purchase later (all of what it owes, or part of it). It counts as a payment to its supplier too.
route('POST', '/api/purchases/:id/payments', 'buy', ({ params, body, user }) => tx(() => {
  const p = ownPurchase(user, params.id);
  if (p.status !== 'done') fail(400, 'Only a purchase whose goods arrived can be paid here');
  const owed = withPurchaseDue({ ...p, paid_later: get(`SELECT ${PAID_LATER} AS n FROM purchases p WHERE p.id = ?`, p.id).n }).due;
  const amount = toMoney(body.amount);
  if (amount <= 0) fail(400, 'Enter the amount paid');
  if (amount > owed + 0.001) fail(400, owed > 0 ? `This purchase owes only ${round2(owed)}` : 'This purchase is already fully paid');
  run('INSERT INTO supplier_payments(id, supplier_id, purchase_id, date, amount, method, note, user_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
    D.newId(), p.supplier_id || 0, p.id, isDate(body.date) ? body.date : today(), amount, str(body.method, 30) || 'cash', str(body.note, 200) || `For ${p.purchase_no}`, user.id, now());
  return { paid: amount, due: round2(owed - amount) };
}));

function purchaseItems(body) {
  const items = (Array.isArray(body.items) ? body.items : []).map((it) => {
    const p = get('SELECT * FROM products WHERE id = ?', toInt(it.product_id)) || fail(400, 'An item in the list no longer exists');
    const qty = toInt(it.qty);
    if (qty <= 0) fail(400, `Enter a quantity for ${label(p)}`);
    if (qty > 100000) fail(400, `Quantity ${qty} for ${label(p)} looks wrong`);
    const cost = toMoney(it.cost);
    if (cost < 0) fail(400, `Cost cannot be negative (${label(p)})`);
    return { p, qty, cost, sale: it.sale_price === undefined || it.sale_price === '' ? null : toMoney(it.sale_price) };
  });
  if (!items.length) fail(400, 'Add at least one item');
  return items;
}
const purchaseLine = (id, i) => run('INSERT INTO purchase_items(id, purchase_id, product_id, qty, cost, ordered_qty, planned_price) VALUES(?, ?, ?, ?, ?, ?, ?)', D.newId(), id, i.p.id, i.qty, i.cost, i.qty, i.sale);

// A purchase: a draft (nothing happens yet), an order (confirmed with the supplier; stock only when it arrives)
// or goods that arrived now (stock is added at once).
route('POST', '/api/purchases', 'buy', ({ body, user }) => tx(() => {
  const loc = userLocation(user, body.location_id) || defaultWarehouseId();
  location(loc);
  const supplierId = toInt(body.supplier_id) || null;
  if (supplierId) get('SELECT id FROM suppliers WHERE id = ?', supplierId) || fail(400, 'Unknown supplier');
  const items = purchaseItems(body);
  const total = round2(items.reduce((a, i) => a + i.qty * i.cost, 0));
  const qty = items.reduce((a, i) => a + i.qty, 0);
  const status = body.draft ? 'draft' : body.order ? 'ordered' : 'done';
  const order = status !== 'done';
  const paid = order ? 0 : Math.max(0, toMoney(body.paid));
  const no = D.deviceNo('P-', 'purchase');
  const id = D.newId();
  run(
    "INSERT INTO purchases(id, purchase_no, supplier_id, location_id, invoice_no, date, total, paid, total_qty, notes, status, expected_date, user_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id, no, supplierId, loc, str(body.invoice_no, 60), isDate(body.date) ? body.date : today(), total, paid, qty, str(body.notes, 500),
    status, order && isDate(body.expected_date) ? body.expected_date : null, user.id, now());
  if (order) {
    for (const i of items) purchaseLine(id, i);
    return { id, purchase_no: no, status };
  }
  for (const i of items) {
    run('INSERT INTO purchase_items(id, purchase_id, product_id, qty, cost) VALUES(?, ?, ?, ?, ?)', D.newId(), id, i.p.id, i.qty, i.cost);
    D.moveStock(i.p.id, loc, i.qty, 'purchase', 'purchase', id, user.id, null);
    run('UPDATE products SET cost_price = ?, sale_price = COALESCE(?, sale_price), active = 1, updated_at = ? WHERE id = ?', i.cost, i.sale, now(), i.p.id);
  }
  return { id, purchase_no: no, status };
}));

const ownPurchase = (user, id) => {
  const p = get('SELECT * FROM purchases WHERE id = ?', toInt(id)) || fail(404, 'Purchase not found');
  if (!user.owner && p.location_id !== user.location_id) fail(403, 'This purchase is for another place');
  return p;
};

// Change a draft: its supplier, dates, notes and lines (the lines are written again).
route('PUT', '/api/purchases/:id', 'buy', ({ params, body, user }) => tx(() => {
  const p = ownPurchase(user, params.id);
  if (p.status !== 'draft') fail(400, 'Only a draft can be changed. Use Reset to draft first.');
  const supplierId = toInt(body.supplier_id) || null;
  if (supplierId) get('SELECT id FROM suppliers WHERE id = ?', supplierId) || fail(400, 'Unknown supplier');
  const items = purchaseItems(body);
  const loc = user.owner ? (toInt(body.location_id) || p.location_id) : p.location_id;
  if (loc !== p.location_id) location(loc);
  for (const l of all('SELECT id FROM purchase_items WHERE purchase_id = ?', p.id)) run('DELETE FROM purchase_items WHERE id = ?', l.id);
  for (const i of items) purchaseLine(p.id, i);
  run('UPDATE purchases SET supplier_id = ?, location_id = ?, invoice_no = ?, date = ?, expected_date = ?, notes = ?, total = ?, total_qty = ? WHERE id = ?',
    supplierId, loc, str(body.invoice_no, 60), isDate(body.date) ? body.date : p.date, isDate(body.expected_date) ? body.expected_date : null, str(body.notes, 500),
    round2(items.reduce((a, i) => a + i.qty * i.cost, 0)), items.reduce((a, i) => a + i.qty, 0), p.id);
  return { id: p.id, purchase_no: p.purchase_no, status: 'draft' };
}));

// Draft → confirmed order (sent to the supplier). Stock still comes only when the goods arrive.
route('POST', '/api/purchases/:id/confirm', 'buy', ({ params, user }) => tx(() => {
  const p = ownPurchase(user, params.id);
  if (p.status !== 'draft') fail(400, 'This purchase is not a draft');
  if (!get('SELECT 1 FROM purchase_items WHERE purchase_id = ?', p.id)) fail(400, 'Add at least one item');
  run("UPDATE purchases SET status = 'ordered' WHERE id = ?", p.id);
}));

// Back to draft. A confirmed order: by whoever may buy there. Received goods: only the owner, and the pieces come
// out of stock again (they go back in when it is received again).
route('POST', '/api/purchases/:id/reset', 'buy', ({ params, user }) => tx(() => {
  const p = ownPurchase(user, params.id);
  if (p.status === 'draft') fail(400, 'This is already a draft');
  if (p.status === 'void') fail(400, 'This purchase was cancelled');
  if (p.status === 'done') {
    if (!user.owner) fail(403, 'Only the owner can reset a purchase whose goods arrived');
    for (const l of all('SELECT * FROM purchase_items WHERE purchase_id = ?', p.id)) {
      if (l.qty) D.moveStock(l.product_id, p.location_id, -l.qty, 'void', 'purchase', p.id, user.id, 'Reset to draft');
      if (l.ordered_qty == null) run('UPDATE purchase_items SET ordered_qty = ? WHERE id = ?', l.qty, l.id);
    }
  }
  run("UPDATE purchases SET status = 'draft', received_at = NULL WHERE id = ?", p.id);
}));

// The goods of a purchase order arrived: count them, and only now the pieces are added to stock.
route('POST', '/api/purchases/:id/receive', 'buy', ({ params, body, user }) => tx(() => {
  const id = toInt(params.id);
  const p = get('SELECT * FROM purchases WHERE id = ?', id) || fail(404, 'Purchase order not found');
  if (!user.owner && p.location_id !== user.location_id) fail(403, 'This order is for another place');
  if (p.status === 'done') fail(400, 'This order was already received');
  if (p.status === 'draft') fail(400, 'This is still a draft: confirm the order first');
  if (p.status !== 'ordered') fail(400, 'This order was cancelled');
  const counted = new Map((Array.isArray(body.items) ? body.items : []).map((i) => [toInt(i.id), i]));
  let total = 0, got = 0;
  for (const l of all('SELECT * FROM purchase_items WHERE purchase_id = ?', id)) {
    const c = counted.get(l.id);
    const qty = c && c.qty !== undefined && c.qty !== '' ? toInt(c.qty) : l.qty;
    if (qty < 0) fail(400, 'A quantity cannot be negative');
    if (qty > 100000) fail(400, `Quantity ${qty} looks wrong`);
    const cost = c && c.cost !== undefined && c.cost !== '' ? toMoney(c.cost) : l.cost;
    if (cost < 0) fail(400, 'Cost cannot be negative');
    run('UPDATE purchase_items SET qty = ?, cost = ?, ordered_qty = COALESCE(ordered_qty, ?) WHERE id = ?', qty, cost, l.qty, l.id);
    if (qty > 0) {
      D.moveStock(l.product_id, p.location_id, qty, 'purchase', 'purchase', id, user.id, qty !== (l.ordered_qty ?? l.qty) ? `Received ${qty} (ordered ${l.ordered_qty ?? l.qty})` : null);
      run('UPDATE products SET cost_price = ?, sale_price = COALESCE(?, sale_price), active = 1, updated_at = ? WHERE id = ?', cost, l.planned_price, now(), l.product_id);
    }
    total += qty * cost; got += qty;
  }
  if (!got) fail(400, 'Nothing arrived, so there is nothing to add. If the order will not come, cancel it instead.');
  const paid = Math.max(0, toMoney(body.paid));
  run("UPDATE purchases SET status = 'done', total = ?, total_qty = ?, paid = ?, invoice_no = COALESCE(NULLIF(?, ''), invoice_no), date = ?, received_at = ?, notes = COALESCE(NULLIF(?, ''), notes) WHERE id = ?",
    // (the purchase keeps the date it was given; when the goods arrived is received_at)
    round2(total), got, paid, str(body.invoice_no, 60), isDate(body.date) ? body.date : p.date, now(), str(body.notes, 500), id);
  return { id, received_qty: got };
}));

// Cancel an order that has not arrived. Nothing was in stock, so nothing changes in stock.
route('POST', '/api/purchases/:id/cancel-order', 'buy', ({ params, body, user }) => tx(() => {
  const id = toInt(params.id);
  const p = get('SELECT * FROM purchases WHERE id = ?', id) || fail(404, 'Purchase order not found');
  if (!user.owner && p.location_id !== user.location_id) fail(403, 'This order is for another place');
  if (!['ordered', 'draft'].includes(p.status)) fail(400, 'Only a draft or an order that has not arrived can be cancelled this way');
  run("UPDATE purchases SET status = 'void', notes = TRIM(IFNULL(notes, '') || ' [' || ? || ': ' || ? || ']') WHERE id = ?", p.status === 'draft' ? 'Draft cancelled' : 'Order cancelled', str(body.reason, 200), id);
}));

route('POST', '/api/purchases/:id/void', 'owner', ({ params, body, user }) => tx(() => {
  const id = toInt(params.id);
  const p = get('SELECT * FROM purchases WHERE id = ?', id) || fail(404, 'Purchase not found');
  if (p.status !== 'done') fail(400, 'This purchase is already cancelled');
  for (const i of all('SELECT * FROM purchase_items WHERE purchase_id = ?', id)) {
    D.moveStock(i.product_id, p.location_id, -i.qty, 'void', 'purchase', id, user.id, 'Purchase cancelled: ' + str(body.reason, 200));
  }
  run("UPDATE purchases SET status = 'void', notes = TRIM(IFNULL(notes, '') || ' [Cancelled: ' || ? || ']') WHERE id = ?", str(body.reason, 200), id);
}));

// ---------- Dispatches (warehouse → shop, or shop → warehouse) ----------
function canSeeDispatch(user, d) {
  return user.owner || d.from_location_id === user.location_id || d.to_location_id === user.location_id;
}

route('GET', '/api/dispatches', 'any', ({ query, user }) => {
  const where = ['1 = 1'], params = [];
  if (query.status) { where.push('d.status = ?'); params.push(query.status); }
  if (!user.owner) { where.push("(d.from_location_id = ? OR (d.to_location_id = ? AND d.status <> 'draft'))"); params.push(user.location_id, user.location_id); }
  if (query.direction === 'incoming' && !user.owner) { where.push('d.to_location_id = ?'); params.push(user.location_id); }
  if (query.direction === 'outgoing' && !user.owner) { where.push('d.from_location_id = ?'); params.push(user.location_id); }
  if (toInt(query.location_id)) { where.push('(d.from_location_id = ? OR d.to_location_id = ?)'); params.push(toInt(query.location_id), toInt(query.location_id)); }
  if (query.q) { where.push('d.dispatch_no LIKE ?'); params.push(`%${str(query.q, 40)}%`); }
  return all(
    `SELECT d.*, f.name AS from_name, t.name AS to_name, u.name AS created_by_name, r.name AS received_by_name
     FROM dispatches d JOIN locations f ON f.id = d.from_location_id JOIN locations t ON t.id = d.to_location_id
     LEFT JOIN users u ON u.id = d.created_by LEFT JOIN users r ON r.id = d.received_by
     WHERE ${where.join(' AND ')} ORDER BY d.status = 'in_transit' DESC, d.id DESC LIMIT 500`, ...params);
});

route('GET', '/api/dispatches/:id', 'any', ({ params, user }) => {
  const id = toInt(params.id);
  const d = get(
    `SELECT d.*, f.name AS from_name, t.name AS to_name, u.name AS created_by_name, r.name AS received_by_name
     FROM dispatches d JOIN locations f ON f.id = d.from_location_id JOIN locations t ON t.id = d.to_location_id
     LEFT JOIN users u ON u.id = d.created_by LEFT JOIN users r ON r.id = d.received_by WHERE d.id = ?`, id) || fail(404, 'Dispatch not found');
  if (!canSeeDispatch(user, d) || (d.status === 'draft' && !user.owner && d.from_location_id !== user.location_id)) fail(403, 'This dispatch is not for your shop');
  d.items = all(
    `SELECT i.*, p.name, p.size, p.color, p.barcode, p.category FROM dispatch_items i JOIN products p ON p.id = i.product_id
     WHERE i.dispatch_id = ? ORDER BY p.name, p.color, i.id`, id);
  if (!canSeeCost(user)) for (const i of d.items) delete i.cost;
  return d;
});

function dispatchTo(from, to) {
  const toLoc = location(to);
  if (!toLoc.active) fail(400, `${toLoc.name} is switched off`);
  if (from === to) fail(400, 'Choose a different destination');
  return toLoc;
}
// the lines of a dispatch (repeated scans of the same item become one line)
function dispatchLines(body) {
  const merged = new Map();
  for (const it of Array.isArray(body.items) ? body.items : []) {
    const pid = toInt(it.product_id), qty = toInt(it.qty);
    if (qty <= 0) continue;
    if (qty > 100000) fail(400, `Quantity ${qty} looks wrong`);
    merged.set(pid, (merged.get(pid) || 0) + qty);
  }
  if (!merged.size) fail(400, 'Add at least one item');
  return [...merged].map(([pid, qty]) => ({ p: get('SELECT * FROM products WHERE id = ?', pid) || fail(400, 'An item in the list no longer exists'), qty }));
}
function checkShortages(lines, from, force) {
  const shortages = lines.filter((l) => l.qty > D.stockQty(l.p.id, from)).map((l) => ({ name: label(l.p), barcode: l.p.barcode, want: l.qty, have: D.stockQty(l.p.id, from) }));
  if (shortages.length && !force) fail(409, 'Not enough stock for some items', { shortages });
}
const dispatchTotals = (lines) => [lines.reduce((a, l) => a + l.qty, 0), round2(lines.reduce((a, l) => a + l.qty * l.p.sale_price, 0))];

// A new dispatch: a draft (nothing leaves yet) or sent now (the pieces leave stock at once).
route('POST', '/api/dispatches', 'send', ({ body, user }) => tx(() => {
  const from = userLocation(user, body.from_location_id) || defaultWarehouseId();
  const to = toInt(body.to_location_id);
  location(from);
  const toLoc = dispatchTo(from, to);
  const lines = dispatchLines(body);
  const draft = !!body.draft;
  if (!draft) checkShortages(lines, from, body.force);
  const no = D.deviceNo('D-', 'dispatch');
  const [totalQty, totalValue] = dispatchTotals(lines);
  const id = D.newId();
  run(
    'INSERT INTO dispatches(id, dispatch_no, from_location_id, to_location_id, status, total_qty, total_value, notes, created_by, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, no, from, to, draft ? 'draft' : 'in_transit', totalQty, totalValue, str(body.notes, 500), user.id, now());
  for (const l of lines) {
    run('INSERT INTO dispatch_items(id, dispatch_id, product_id, qty, price, cost) VALUES(?, ?, ?, ?, ?, ?)', D.newId(), id, l.p.id, l.qty, l.p.sale_price, l.p.cost_price);
    if (!draft) D.moveStock(l.p.id, from, -l.qty, 'dispatch_out', 'dispatch', id, user.id, `Sent to ${toLoc.name}`);
  }
  return { id, dispatch_no: no, status: draft ? 'draft' : 'in_transit' };
}));

const ownDispatch = (user, id) => {
  const d = get('SELECT * FROM dispatches WHERE id = ?', toInt(id)) || fail(404, 'Dispatch not found');
  if (!user.owner && user.location_id !== d.from_location_id) fail(403, 'Only the sending place can change this dispatch');
  return d;
};

// Change a draft dispatch: where it goes, the note and the lines.
route('PUT', '/api/dispatches/:id', 'send', ({ params, body, user }) => tx(() => {
  const d = ownDispatch(user, params.id);
  if (d.status !== 'draft') fail(400, 'Only a draft can be changed. Use Reset to draft first.');
  const to = toInt(body.to_location_id) || d.to_location_id;
  dispatchTo(d.from_location_id, to);
  const lines = dispatchLines(body);
  const [totalQty, totalValue] = dispatchTotals(lines);
  for (const l of all('SELECT id FROM dispatch_items WHERE dispatch_id = ?', d.id)) run('DELETE FROM dispatch_items WHERE id = ?', l.id);
  for (const l of lines) run('INSERT INTO dispatch_items(id, dispatch_id, product_id, qty, price, cost) VALUES(?, ?, ?, ?, ?, ?)', D.newId(), d.id, l.p.id, l.qty, l.p.sale_price, l.p.cost_price);
  run('UPDATE dispatches SET to_location_id = ?, notes = ?, total_qty = ?, total_value = ? WHERE id = ?', to, str(body.notes, 500), totalQty, totalValue, d.id);
  return { id: d.id, dispatch_no: d.dispatch_no, status: 'draft' };
}));

// Draft → sent: the pieces leave stock now and the other place sees it under Receive stock.
route('POST', '/api/dispatches/:id/send', 'send', ({ params, body, user }) => tx(() => {
  const d = ownDispatch(user, params.id);
  if (d.status !== 'draft') fail(400, 'This dispatch is not a draft');
  const toLoc = dispatchTo(d.from_location_id, d.to_location_id);
  const items = all('SELECT * FROM dispatch_items WHERE dispatch_id = ?', d.id);
  const lines = items.map((i) => ({ i, p: get('SELECT * FROM products WHERE id = ?', i.product_id), qty: i.qty }));
  if (!lines.length) fail(400, 'Add at least one item');
  checkShortages(lines, d.from_location_id, body.force);
  // today's prices, first (the lines can only change while it is still a draft)
  for (const l of lines) if (l.i.price !== l.p.sale_price) run('UPDATE dispatch_items SET price = ? WHERE id = ?', l.p.sale_price, l.i.id);
  for (const l of lines) D.moveStock(l.p.id, d.from_location_id, -l.qty, 'dispatch_out', 'dispatch', d.id, user.id, `Sent to ${toLoc.name}`);
  run("UPDATE dispatches SET status = 'in_transit', total_value = ?, created_at = ? WHERE id = ?", dispatchTotals(lines)[1], now(), d.id);
  return { id: d.id, dispatch_no: d.dispatch_no };
}));

// Back to draft. On the way: by the sender, the pieces go back into the sender's stock. Already received: only the
// owner; the pieces leave the receiving place and go back to the sender.
route('POST', '/api/dispatches/:id/reset', 'send', ({ params, user }) => tx(() => {
  const d = ownDispatch(user, params.id);
  if (d.status === 'draft') fail(400, 'This is already a draft');
  if (d.status === 'cancelled') fail(400, 'This dispatch was cancelled');
  if (d.status === 'received' && !user.owner) fail(403, 'Only the owner can reset a dispatch that was received');
  for (const i of all('SELECT * FROM dispatch_items WHERE dispatch_id = ?', d.id)) {
    if (d.status === 'received' && i.received_qty) D.moveStock(i.product_id, d.to_location_id, -i.received_qty, 'void', 'dispatch', d.id, user.id, 'Reset to draft');
    D.moveStock(i.product_id, d.from_location_id, i.qty, 'void', 'dispatch', d.id, user.id, 'Reset to draft');
    if (i.received_qty !== null) run('UPDATE dispatch_items SET received_qty = NULL WHERE id = ?', i.id);
  }
  run("UPDATE dispatches SET status = 'draft', received_qty = NULL, received_by = NULL, received_at = NULL WHERE id = ?", d.id);
}));

route('POST', '/api/dispatches/:id/receive', 'receive', ({ params, body, user }) => tx(() => {
  const id = toInt(params.id);
  const d = get('SELECT * FROM dispatches WHERE id = ?', id) || fail(404, 'Dispatch not found');
  if (!user.owner && user.location_id !== d.to_location_id) fail(403, 'Only the receiving place can receive this dispatch');
  if (d.status === 'draft') fail(400, 'This dispatch has not been sent yet');
  if (d.status !== 'in_transit') fail(400, 'This dispatch was already ' + (d.status === 'received' ? 'received' : 'cancelled'));
  const counted = new Map((Array.isArray(body.items) ? body.items : []).map((i) => [toInt(i.id), Math.max(0, toInt(i.received_qty))]));
  const fromLoc = location(d.from_location_id);
  let total = 0;
  for (const i of all('SELECT * FROM dispatch_items WHERE dispatch_id = ?', id)) {
    const rq = counted.has(i.id) ? counted.get(i.id) : i.qty;
    run('UPDATE dispatch_items SET received_qty = ? WHERE id = ?', rq, i.id);
    D.moveStock(i.product_id, d.to_location_id, rq, 'dispatch_in', 'dispatch', id, user.id, `Received from ${fromLoc.name}` + (rq !== i.qty ? ` (sent ${i.qty})` : ''));
    total += rq;
  }
  run("UPDATE dispatches SET status = 'received', received_qty = ?, received_by = ?, received_at = ? WHERE id = ?", total, user.id, now(), id);
  return { received_qty: total, sent_qty: d.total_qty };
}));

route('POST', '/api/dispatches/:id/cancel', 'send', ({ params, user }) => tx(() => {
  const id = toInt(params.id);
  const d = get('SELECT * FROM dispatches WHERE id = ?', id) || fail(404, 'Dispatch not found');
  if (!user.owner && user.location_id !== d.from_location_id) fail(403, 'Only the sender can cancel this dispatch');
  if (d.status === 'draft') { run("UPDATE dispatches SET status = 'cancelled' WHERE id = ?", id); return; } // nothing had moved
  if (d.status !== 'in_transit') fail(400, 'Only dispatches that are still on the way can be cancelled');
  for (const i of all('SELECT * FROM dispatch_items WHERE dispatch_id = ?', id)) {
    D.moveStock(i.product_id, d.from_location_id, i.qty, 'void', 'dispatch', id, user.id, 'Dispatch cancelled');
  }
  run("UPDATE dispatches SET status = 'cancelled' WHERE id = ?", id);
}));

