// A stand-in for the website's own database (the online store's Supabase project), for the preview and tests:
// sign-in of a website admin, is_admin(), and the tables Velanzo reads and changes (categories, products, orders with
// their order_items) with the bits of the Supabase REST API that js/website.js uses (select, eq, in, order, limit,
// count, single, insert, update). Its data is kept in .dev-cloud/site.json.
//   GET  /site/assets/js/supabase-config.js   the website's settings file (points at /site-cloud)
//   POST /site-cloud/dev/seed                  { admins: [{ email, password }], categories, products, orders } (replaces all)
//   GET  /site-cloud/dev/data                  everything (for tests)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function siteStandin(root) {
  const file = path.join(root, '.dev-cloud', 'site.json');
  let db = { admins: [], categories: [], products: [], orders: [], order_items: [] };
  try { db = { ...db, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* new */ }
  const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(db)); };
  const TABLES = ['categories', 'products', 'orders', 'order_items'];
  const send = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(data === undefined ? '' : JSON.stringify(data));
  };
  const token = (email) => {
    const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b({ alg: 'none' })}.${b({ sub: crypto.createHash('md5').update(email).digest('hex'), email, exp: Math.floor(Date.now() / 1000) + 3600 })}.x`;
  };
  const who = (req) => {
    const t = String(req.headers.authorization || '').replace(/^Bearer /, '').split('.');
    try { const p = JSON.parse(Buffer.from(t[1], 'base64url').toString()); return db.admins.find((a) => a.email === p.email) ? p : null; } catch { return null; }
  };
  const val = (v) => (v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : v);
  function rowsFor(table, params) {
    let rows = db[table].slice();
    for (const [k, v] of params) {
      if (['select', 'order', 'limit', 'offset', 'columns'].includes(k)) continue;
      const m = String(v).match(/^(eq|neq|in)\.(.*)$/);
      if (!m) continue;
      if (m[1] === 'eq') rows = rows.filter((r) => String(r[k]) === String(val(m[2])));
      if (m[1] === 'neq') rows = rows.filter((r) => String(r[k]) !== String(val(m[2])));
      if (m[1] === 'in') { const set = m[2].replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')); rows = rows.filter((r) => set.includes(String(r[k]))); }
    }
    const order = params.get('order');
    if (order) { const [col, dir] = order.split('.'); rows.sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (dir === 'desc' ? -1 : 1)); }
    const limit = Number(params.get('limit')) || 0;
    if (limit) rows = rows.slice(0, limit);
    return rows;
  }
  const shape = (table, rows, select) => (table === 'orders' && /order_items/.test(select || '')
    ? rows.map((o) => ({ ...o, order_items: db.order_items.filter((i) => i.order_id === o.id) })) : rows);
  const now = () => new Date().toISOString();
  const fresh = (table, r) => {
    const base = { id: crypto.randomUUID(), created_at: now(), updated_at: now() };
    if (table === 'products') return { ...base, description: '', fit: '', dept: 'MEN', compare_at: null, badge: null, colors: [], sizes: [], images: [], image_colors: [], sold_out: false, active: true, position: 0, stock: null, ...r };
    if (table === 'orders') return { ...base, status: 'pending', total: 0, shipping_fee: 0, payment_method: 'cod', paid: false, paid_at: null, ...r };
    return { ...base, ...r };
  };

  return async function handle(req, res, url, raw) {
    const p = url.pathname;
    if (p === '/site/assets/js/supabase-config.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Access-Control-Allow-Origin': '*' });
      return res.end("window.LUNA_SUPABASE = {\n  url: '/site-cloud',\n  anonKey: 'site-dev-anon-key',\n};\n"), true;
    }
    if (!p.startsWith('/site-cloud/')) return false;
    let body = null;
    try { body = raw.length ? JSON.parse(raw.toString()) : null; } catch { /* none */ }
    if (p === '/site-cloud/dev/seed' && req.method === 'POST') {
      db = { admins: [], categories: [], products: [], orders: [], order_items: [], ...body };
      db.products = db.products.map((r) => fresh('products', r));
      const items = [];
      db.orders = db.orders.map((o) => { const { order_items: its = [], ...rest } = o; const row = fresh('orders', rest); for (const it of its) items.push({ id: crypto.randomUUID(), order_id: row.id, image: '', ...it }); return row; });
      db.order_items = items;
      save();
      return send(res, 200, { ok: true }), true;
    }
    if (p === '/site-cloud/dev/data') return send(res, 200, db), true;
    if (p.startsWith('/site-cloud/auth/v1/token')) {
      const a = db.admins.find((x) => x.email === String(body?.email || '').toLowerCase() && x.password === body?.password);
      if (!a) return send(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials', error: 'invalid_grant', error_description: 'Invalid login credentials' }), true;
      const user = { id: crypto.createHash('md5').update(a.email).digest('hex'), aud: 'authenticated', role: 'authenticated', email: a.email, app_metadata: {}, user_metadata: {}, created_at: now() };
      return send(res, 200, { access_token: token(a.email), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r-' + a.email, user }), true;
    }
    if (p === '/site-cloud/auth/v1/logout') return send(res, 204), true;
    if (p === '/site-cloud/auth/v1/user') { const u = who(req); return send(res, u ? 200 : 401, u ? { id: u.sub, email: u.email, aud: 'authenticated' } : { msg: 'not signed in' }), true; }
    if (p === '/site-cloud/rest/v1/rpc/is_admin') return send(res, 200, !!who(req)), true;
    const m = p.match(/^\/site-cloud\/rest\/v1\/(\w+)$/);
    if (!m || !TABLES.includes(m[1])) return send(res, 404, { message: 'Not found' }), true;
    const table = m[1], params = url.searchParams, admin = !!who(req);
    const single = /vnd\.pgrst\.object/.test(String(req.headers.accept || ''));
    const out = (rows) => (single ? (rows.length === 1 ? send(res, 200, rows[0]) : send(res, 406, { message: 'JSON object requested, multiple (or no) rows returned' })) : send(res, 200, rows));
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (['orders', 'order_items'].includes(table) && !admin) return send(res, 200, []), true;
      let rows = rowsFor(table, params);
      if (table === 'products' && !admin) rows = rows.filter((r) => r.active);
      if (req.method === 'HEAD') return send(res, 200, undefined, { 'Content-Range': `0-${Math.max(0, rows.length - 1)}/${rows.length}` }), true;
      return out(shape(table, rows, params.get('select'))), true;
    }
    if (!admin) return send(res, 401, { message: 'new row violates row-level security policy' }), true;
    const wantRows = /return=representation/.test(String(req.headers.prefer || ''));
    if (req.method === 'POST') {
      const list = (Array.isArray(body) ? body : [body]).map((r) => fresh(table, r));
      db[table].push(...list); save();
      return (wantRows ? out(list) : send(res, 201)), true;
    }
    if (req.method === 'PATCH') {
      const rows = rowsFor(table, params);
      for (const r of rows) Object.assign(r, body, { updated_at: now() });
      save();
      return (wantRows ? out(shape(table, rows, params.get('select'))) : send(res, 204)), true;
    }
    return send(res, 405, { message: 'Not allowed' }), true;
  };
}
