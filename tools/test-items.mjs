// Stock and items on one page: pictures of items (the first is the main one), adding stock, items with 0 and hidden items.
// Run: node --disable-warning=ExperimentalWarning tools/test-items.mjs
import assert from 'node:assert/strict';
import * as E from '../web/engine/index.js';
import { nodeAdapter } from '../web/engine/node-adapter.js';
import * as D from '../web/engine/db.js';

E.init(nodeAdapter());
const call = async (method, path, body, query) => {
  const r = await E.handle({ method, path, body: body || {}, query: query || {} });
  if (r.status !== 200) { const e = new Error(`${method} ${path} → ${r.status} ${r.body.error}`); e.status = r.status; throw e; }
  return r.body;
};
let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; console.log('  ✓ ' + msg); };
const refused = async (fn, msg) => { let e = null; try { await fn(); } catch (x) { e = x; } ok(e && e.status === 400, `${msg}: ${e?.message}`); };

await E.system.setupLocal({ business_name: 'Items Test', owner_name: 'Owner', pin: '1234' });
const me = await call('GET', '/api/me');
const S1 = me.locations.find((l) => l.type === 'shop').id;

const made = await call('POST', '/api/products', { name: 'Dry Fit Trouser', category: 'Kids', cost_price: 517, sale_price: 699, opening_location_id: S1,
  variants: [{ size: '6-7Y', color: 'Green' }, { size: '8-9Y', color: 'Green' }, { size: '6-7Y', color: 'Black' }] });
const [g67, g89, b67] = made;

// ---- items with 0 are on the Stock page by default (zero=1), and can be left out ----
let st = await call('GET', '/api/stock', null, { zero: '1' });
ok(st.rows.length === 3 && st.rows.every((r) => r.total === 0), 'all three new items show with 0 pieces');
ok((await call('GET', '/api/stock', null, {})).rows.length === 0, '"In stock only" leaves them out');

// ---- adding stock ----
const a = await call('POST', '/api/stock/add', { product_id: g67.id, location_id: S1, qty: 5, note: 'found in the back' });
ok(a.qty === 5 && D.stockQty(g67.id, S1) === 5, 'Add stock: 5 pieces at the shop');
const mv = D.get('SELECT * FROM movements WHERE product_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', g67.id);
ok(mv.type === 'opening' && mv.qty === 5 && mv.note === 'Stock added: found in the back', 'it is in the item history as "Stock added", with the note');
await refused(() => call('POST', '/api/stock/add', { product_id: g67.id, location_id: S1, qty: 0 }), 'adding 0 pieces is refused');
await refused(() => call('POST', '/api/stock/add', { product_id: g67.id, location_id: S1, qty: -3 }), 'adding a negative number is refused');
const unusual = (await call('GET', '/api/reports/unusual', null, {})).items;
ok(!unusual.some((i) => i.kind === 'Big stock correction'), 'adding stock is not a "big stock correction" on Attention');

// ---- pictures ----
const pics = ['https://cloud.example/storage/v1/object/public/item-images/items/a.jpg', 'https://cloud.example/storage/v1/object/public/item-images/items/b.jpg'];
let r = await call('PUT', `/api/products/${g67.id}/images`, { images: pics });
ok(r.updated === 2 && r.images[0] === pics[0], 'pictures saved for both Green sizes (not the Black one)');
const imgs = (id) => JSON.parse(D.get('SELECT images FROM products WHERE id = ?', id).images || '[]');
ok(imgs(g89.id).length === 2 && imgs(b67.id).length === 0, 'the 8-9Y Green has them too; Black has none');
r = await call('PUT', `/api/products/${g67.id}/images`, { images: [pics[1], pics[0], pics[1], 'javascript:alert(1)'], same: false });
ok(r.updated === 1 && imgs(g67.id).join() === [pics[1], pics[0]].join() && imgs(g89.id)[0] === pics[0], 'main picture changed on one size only; duplicates and bad addresses dropped');
await refused(() => call('PUT', `/api/products/${g67.id}/images`, { images: Array.from({ length: 13 }, (_, i) => `https://x.example/${i}.jpg`) }), 'more than 12 pictures is refused');
st = await call('GET', '/api/stock', null, { zero: '1' });
ok(JSON.parse(st.rows.find((x) => x.id === g67.id).images)[0] === pics[1], 'the Stock list has the pictures (main first)');
await call('PUT', `/api/products/${b67.id}/images`, { images: [] });
ok(D.get('SELECT images FROM products WHERE id = ?', b67.id).images === null, 'no pictures: empty');

// ---- hidden items ----
await call('PUT', `/api/products/${b67.id}`, { active: false });
ok(!(await call('GET', '/api/stock', null, { zero: '1' })).rows.some((x) => x.id === b67.id), 'a hidden item is not on the Stock page…');
ok((await call('GET', '/api/stock', null, { zero: '1', hidden: '1' })).rows.some((x) => x.id === b67.id), '…unless "Hidden items too" is ticked');

console.log(`\nAll ${checks} stock, items and pictures checks passed.`);
