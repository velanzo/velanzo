// Online orders, case by case: what happens in Velanzo for each kind of website order.
// Run: node --disable-warning=ExperimentalWarning tools/test-online-orders.mjs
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
const fails = async (status, fn, msg) => { let e = null; try { await fn(); } catch (x) { e = x; } ok(e && e.status === status, `${msg}: ${e?.message}`); };
const scenario = (t) => console.log('\n' + t);

await E.system.setupLocal({ business_name: 'Online Test', owner_name: 'Owner', pin: '1234' });
const me = await call('GET', '/api/me');
const WH = me.locations.find((l) => l.type === 'warehouse').id;
const STORE = me.locations.find((l) => l.type === 'shop').id;
await call('PUT', '/api/settings', { website_location: String(STORE) });
const today = D.today();
const yesterday = D.now(new Date(Date.now() - 864e5)).slice(0, 10);

// the catalogue: a hoodie (2 colours × 3 sizes, XL costs more) on the website, linked to website product "site-hoodie"
const { product: H } = await call('POST', '/api/templates', { name: 'Premium Hoodie', category: 'Hoodies', sale_price: 2500, cost_price: 1200,
  sizes: 'M, L, XL', colors: [{ name: 'Black', hex: '#111111' }, { name: 'Grey', hex: '#999999' }] });
let vars = (await call('GET', `/api/templates/${H.id}`)).variants;
const V = (size, color) => vars.find((v) => v.size === size && v.color === color);
await call('PUT', `/api/products/${V('XL', 'Black').id}`, { sale_price: 2800 });
for (const v of vars) await call('POST', '/api/stock/add', { product_id: v.id, location_id: STORE, qty: 2 });
await call('POST', '/api/stock/add', { product_id: V('M', 'Black').id, location_id: WH, qty: 10 }); // (the warehouse's are not sold online)
await call('PUT', `/api/templates/${H.id}/online`, { on: true });
await call('POST', '/api/website/links', { links: [{ template_id: H.id, web_id: 'site-hoodie' }] });
const stockAt = (id) => D.stockQty(id, STORE);
const bill = (order, lines, extra = {}) => call('POST', '/api/sales', {
  location_id: STORE, online_ref: order, date: extra.date || today, payment_method: extra.method || 'cash',
  customer_id: extra.customer_id, customer_name: extra.name || 'Website customer', customer_phone: extra.phone || '',
  items: lines.map(([v, qty, price]) => ({ product_id: v.id, qty, price })),
});
const match = (items) => call('POST', '/api/online/match', { items });
const plan = (reserved = {}) => call('POST', '/api/website/plan', { site_products: [{ id: 'site-hoodie', name: 'Premium Hoodie', active: true, category_slug: 'hoodies' }], site_categories: [{ slug: 'hoodies', name: 'Hoodies' }], reserved, site_variants: true });

scenario('1. Cash on delivery: the order arrives, is delivered and paid');
let m = await match([{ product_id: 'site-hoodie', name: 'Premium Hoodie', size: 'M', color: 'Black' }]);
ok(m[0].product_id === V('M', 'Black').id, 'the order line finds the exact variant (website product + size + colour)');
let p = await plan({ 'premium hoodie|m|black': 1 });
ok(p.update[0].fields.stock === 11 && p.update[0].fields.variants.find((v) => v.size === 'M' && v.color === 'Black').stock === 1, 'not paid yet: its piece is held back on the website (12 → 11; M Black 2 → 1)');
const c1 = await call('POST', '/api/customers', { name: 'Basit Khan', phone: '03007654321', address: 'House 5, Karachi', notes: 'Website: basit@example.com' });
let b1 = await bill('VZ-COD001', [[V('M', 'Black'), 1, 2500]], { date: yesterday, customer_id: c1.id, name: 'Basit Khan', phone: '03007654321' });
ok(b1.total === 2500 && b1.payment_method === 'cash' && b1.paid === 2500 && b1.round_off === 0, 'paid: a cash bill for the full amount, not rounded');
ok(b1.created_at.slice(0, 10) === yesterday && b1.customer.name === 'Basit Khan', 'dated the order day, for the customer');
ok(stockAt(V('M', 'Black').id) === 1, 'the piece came off Store (2 → 1)');
p = await plan({});
ok(p.update[0].fields.variants.find((v) => v.size === 'M' && v.color === 'Black').stock === 1, 'billed: nothing held back any more, the website shows the 1 left');

scenario('2. Card order (paid on the website by Safepay)');
const b2 = await bill('VZ-CARD01', [[V('L', 'Grey'), 1, 2500]], { method: 'card' });
ok(b2.payment_method === 'card' && b2.total === 2500, 'a card bill');

scenario('3. The same customer orders again');
const found = (await call('GET', '/api/customers', null, { q: '4321' })).filter((c) => c.phone.replace(/\D/g, '').slice(-10) === '+92 300 7654321'.replace(/\D/g, '').slice(-10));
ok(found.length === 1 && found[0].id === c1.id, 'found by the last digits of the phone, even typed "+92 300 7654321" on the website');
await fails(409, () => call('POST', '/api/customers', { name: 'Basit', phone: '03007654321' }), 'the same phone is not added twice');

scenario('4. Paid twice by mistake (a double click, or two people)');
await fails(409, () => bill('VZ-COD001', [[V('M', 'Black'), 1, 2500]]), 'a second bill for the same order is refused');
ok(stockAt(V('M', 'Black').id) === 1, 'stock did not change');

scenario('5. A variant with its own price, and a website price that differs');
const b5 = await bill('VZ-PRICE1', [[V('XL', 'Black'), 1, 2800], [V('M', 'Grey'), 1, 2299]]);
ok(b5.total === 5099 && b5.items.find((i) => i.product_id === V('M', 'Grey').id).price === 2299, 'the bill uses what the customer paid on the website (XL Black 2,800, a sale price 2,299)');

scenario('6. Two pieces of one variant and one of another');
const b6 = await bill('VZ-MULTI1', [[V('L', 'Black'), 2, 2500], [V('XL', 'Grey'), 1, 2500]]);
ok(b6.items_qty === 3 && stockAt(V('L', 'Black').id) === 0 && stockAt(V('XL', 'Grey').id) === 1, '3 pieces billed, Store\'s count follows');
p = await plan({});
const lb = p.update[0].fields.variants.find((v) => v.size === 'L' && v.color === 'Black');
ok(lb.stock === 0, 'L Black is sold out on the website now');

scenario('7. Sold more than Store had (the website and the shop sold the last piece at the same time)');
await bill('VZ-LAST01', [[V('L', 'Black'), 1, 2500]]);
ok(stockAt(V('L', 'Black').id) === -1, 'the bill is still made (the customer paid): Store shows −1');
const att = (await call('GET', '/api/attention')).open;
ok(att.some((i) => i.kind === 'Stock below zero' && i.title.includes('Premium Hoodie')), 'and it is on Attention: “Stock below zero” — count and correct it');

scenario('8. Cancelled before it was paid');
p = await plan({ 'premium hoodie|xl|grey': 1 });
ok(p.update[0].fields.variants.find((v) => v.size === 'XL' && v.color === 'Grey').stock === 0, 'while open: held back');
p = await plan({});
ok(p.update[0].fields.variants.find((v) => v.size === 'XL' && v.color === 'Grey').stock === 1, 'cancelled (no longer open): the piece is free again; nothing to undo in Velanzo');

scenario('9. Cancelled after the bill (returned, or refunded)');
const before = stockAt(V('L', 'Grey').id);
await call('POST', `/api/sales/${b2.id}/void`, { reason: 'Website order VZ-CARD01 cancelled' });
ok(stockAt(V('L', 'Grey').id) === before + 1, 'its bill is cancelled: the piece is back at Store');
let billed = await call('POST', '/api/online/billed', { refs: ['VZ-CARD01'] });
ok(billed['VZ-CARD01'].status === 'void', 'the order shows its cancelled bill');
const again = await bill('VZ-CARD01', [[V('L', 'Grey'), 1, 2500]], { method: 'card' });
ok(again.total === 2500, 'put back (not cancelled after all): it can be billed again');

scenario('10. A size or colour Velanzo does not have, or a product Velanzo never sent');
m = await match([{ product_id: 'site-hoodie', name: 'Premium Hoodie', size: 'XXL', color: 'Black' }, { product_id: 'site-other', name: 'Website Only Tee', size: 'M', color: 'White' }]);
ok(m[0].product_id === null && m[0].choices.length === vars.length, 'XXL: no variant — the person chooses one of the hoodie\'s variants');
ok(m[1].product_id === null && m[1].choices.length === 0, 'a website-only product: nothing to choose (add it to Velanzo first)');

scenario('11. The product was renamed in Velanzo after the order');
await call('PUT', `/api/templates/${H.id}`, { name: 'Premium Fleece Hoodie' });
m = await match([{ product_id: 'site-hoodie', name: 'Premium Hoodie', size: 'L', color: 'Grey' }]);
ok(m[0].product_id === V('L', 'Grey').id, 'the old name on the order still finds the variant (linked by the website\'s product id)');

scenario('12. A variant was removed after the order');
const xlBlack = V('XL', 'Black');
await call('DELETE', `/api/templates/${H.id}/variants/${xlBlack.id}`);
m = await match([{ product_id: 'site-hoodie', name: 'x', size: 'XL', color: 'Black' }]);
ok(m[0].product_id === xlBlack.id && D.get('SELECT active FROM products WHERE id = ?', xlBlack.id).active === 0, 'it was sold before, so it is hidden, not deleted: the order still finds it');

scenario('13. The product is taken off the website');
await call('PUT', `/api/templates/${H.id}/online`, { on: false });
p = await plan({});
ok(p.hide.length === 1 && p.hide[0].id === 'site-hoodie' && !p.update.length, 'the website hides it; open orders for it can still be billed');
await call('PUT', `/api/templates/${H.id}/online`, { on: true });

scenario('14. Order dates');
await fails(400, () => bill('VZ-FUTURE', [[V('M', 'Grey'), 1, 2500]], { date: D.now(new Date(Date.now() + 2 * 864e5)).slice(0, 10) }), 'a date after today is refused (the screen uses today then)');
const old = D.now(new Date(Date.now() - 20 * 864e5)).slice(0, 10);
const b14 = await bill('VZ-OLD001', [[V('M', 'Grey'), 1, 2500]], { date: old });
ok(b14.created_at.slice(0, 10) === old && D.get("SELECT created_at FROM movements WHERE ref_type = 'sale' AND ref_id = ?", b14.id).created_at.slice(0, 10) === old, 'an order paid weeks later counts on its order day (bill and stock change)');

scenario('15. Reports');
const day = await call('GET', '/api/reports/day', null, { from: today, to: today });
ok(day.totals.bills === 4 && day.sales.some((s) => s.bill_no === b6.bill_no), 'website bills are in the day\'s sales like any bill');

console.log(`\nAll ${checks} online order checks passed.`);
