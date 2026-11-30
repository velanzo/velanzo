// The website and Velanzo: what Velanzo sends to the website (items switched on, sizes and colours in stock, pictures,
// pieces held back for unpaid orders), hiding items switched off, matching website order lines, one bill per order.
// Run: node --disable-warning=ExperimentalWarning tools/test-website.mjs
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

await E.system.setupLocal({ business_name: 'Web Test', owner_name: 'Owner', pin: '1234' });
const me = await call('GET', '/api/me');
const WH = me.locations.find((l) => l.type === 'warehouse').id;
const STORE = me.locations.find((l) => l.type === 'shop').id;
await call('PUT', '/api/settings', { website_location: String(STORE) });

const tee = await call('POST', '/api/products', { name: 'Sweat Shirt', category: 'Sweat Shirts', cost_price: 680, sale_price: 1699, opening_location_id: STORE,
  variants: [{ size: 'S', color: 'H-Grey', opening_qty: 3 }, { size: 'M', color: 'H-Grey', opening_qty: 2 }, { size: 'L', color: 'H-Grey' }, { size: 'M', color: 'Black', opening_qty: 1 }] });
const [sG, mG, lG, mB] = tee;
const [cap] = await call('POST', '/api/products', { name: 'Cap', sale_price: 500, opening_location_id: STORE, variants: [{ opening_qty: 9 }] });
await call('POST', '/api/stock/add', { product_id: sG.id, location_id: WH, qty: 50 }); // (the warehouse's pieces are not sold online)

let pl = await call('POST', '/api/website/plan', { site_products: [], site_categories: [{ slug: 'caps', name: 'Caps' }] });
ok(pl.create.length === 0 && pl.hide.length === 0 && pl.location.id === STORE, 'nothing goes online until an item is switched on');

await call('PUT', `/api/products/${mG.id}/online`, { on: true });
ok(D.get('SELECT online FROM product_templates WHERE name = ?', 'Sweat Shirt').online === 1 && D.all('SELECT template_id FROM products WHERE name = ?', 'Sweat Shirt').every((r) => r.template_id === sG.template_id), '"Show on website" is switched on for the product (every size and colour of it)');
await call('PUT', `/api/products/${sG.id}/images`, { images: ['https://pics.example/grey-1.jpg', 'https://pics.example/grey-2.jpg'] });
await call('PUT', `/api/products/${mB.id}/images`, { images: ['https://pics.example/black-1.jpg'] });

pl = await call('POST', '/api/website/plan', { site_products: [], site_categories: [] });
const w = pl.create[0];
ok(pl.create.length === 1 && w.name === 'Sweat Shirt' && w.price === 1699, 'one website product for the item, at its price');
ok(w.stock === 6 && !w.sold_out, 'stock: the 6 pieces at Store (not the warehouse\'s 50)');
ok(JSON.stringify(w.sizes) === '["S","M"]', 'sizes: only those in stock (L has 0)');
ok(w.colors.map((c) => c.name).join() === 'H-Grey,Black' && w.colors.find((c) => c.name === 'Black').hex === '#1a1a1a', 'colours in the product\'s order, with a colour code');
ok(w.images.length === 3 && w.images[0] === 'https://pics.example/grey-1.jpg' && w.image_colors[0] === null && w.image_colors[1] === null
  && JSON.stringify(w.image_colors[2]) === '{"color":"Black","main":0}', 'pictures: the first colour\'s are the main ones, the other colour\'s replace them when chosen');
ok(pl.categories.length === 1 && pl.categories[0].slug === 'sweat-shirts' && w.category_slug === 'sweat-shirts', 'a new website category for "Sweat Shirts"');

// pieces in website orders without a bill are held back
pl = await call('POST', '/api/website/plan', { site_products: [], reserved: { 'sweat shirt|m|black': 1, 'sweat shirt|s|h-grey': 1 } });
ok(pl.create[0].stock === 4 && pl.create[0].colors.map((c) => c.name).join() === 'H-Grey', 'held back for unpaid orders: 4 left, Black (all ordered) no longer offered');

// the website already has it: only what is different is sent
const site = { ...w, id: 'u-1', name: 'sweat shirt', active: true, price: 1500, colors: [{ name: 'Black', hex: '#000000' }, { name: 'H-Grey', hex: '#999999' }], description: 'Soft cotton' };
pl = await call('POST', '/api/website/plan', { site_products: [site], site_categories: [{ slug: 'sweat-shirts', name: 'Sweat Shirts' }] });
ok(pl.create.length === 0 && pl.update.length === 1 && Object.keys(pl.update[0].fields).sort().join() === 'colors,name,price', 'an existing website product: the name spelling, the price and the colour order (the product\'s) change');
ok(pl.update[0].fields.colors.map((c) => c.hex).join() === '#999999,#000000' && !('description' in pl.update[0].fields), 'colour codes and the description set on the website are kept');
ok(pl.links.length === 1 && pl.links[0].web_id === 'u-1' && pl.links[0].template_id === sG.template_id, 'found by name: the website product is linked to the product (by its id from now on)');

// website details typed in Velanzo go to the website (every size and colour gets them)
const wd = await call('PUT', `/api/products/${sG.id}/web`, { description: '  Soft fleece.  ', fit: 'Relaxed Fit', dept: 'men', badge: 'new', compare_at: 2500,
  size_chart: { headers: ['Description', 'M', 'L'], rows: [['Chest', '22', '23'], ['', '', ''], ['Length', '27', '28']] } });
ok(wd.updated >= 2 && JSON.parse(D.get('SELECT web FROM product_templates WHERE name = ?', 'Sweat Shirt').web).fit === 'Relaxed Fit', 'website details saved on the product (every size and colour)');
ok(wd.dept === 'MEN' && wd.description === 'Soft fleece.' && wd.size_chart.rows.length === 2, 'details cleaned: department in capitals, empty size-chart rows dropped');
let badCmp = null; try { await call('PUT', `/api/products/${sG.id}/web`, { compare_at: 10 }); } catch (e) { badCmp = e; }
ok(badCmp && badCmp.status === 400, 'a "was" price below the price is refused');
pl = await call('POST', '/api/website/plan', { site_products: [site], site_categories: [] });
const f = pl.update[0].fields;
ok(f.description === 'Soft fleece.' && f.fit === 'Relaxed Fit' && f.dept === 'MEN' && f.badge === 'new' && f.compare_at === 2500 && f.size_chart.rows[1][0] === 'Length', 'the website gets the description, fit, department, badge, "was" price and size chart');
await call('PUT', `/api/products/${sG.id}/web`, {});
pl = await call('POST', '/api/website/plan', { site_products: [{ ...site, ...f }], site_categories: [] });
ok(pl.update[0] && pl.update[0].fields.description === '' && pl.update[0].fields.size_chart === null, 'details cleared in Velanzo are cleared on the website');
D.run('UPDATE products SET web = NULL WHERE name = ?', 'Sweat Shirt');

// switched off: the website hides it; a website product Velanzo never sent is left alone
await call('PUT', `/api/products/${sG.id}/online`, { on: false });
pl = await call('POST', '/api/website/plan', { site_products: [site, { id: 'u-2', name: 'Website Only Tee', active: true }], site_categories: [] });
ok(pl.hide.length === 1 && pl.hide[0].id === 'u-1' && pl.update.length === 0, 'switched off: hidden on the website; "Website Only Tee" untouched');
await call('PUT', `/api/products/${sG.id}/online`, { on: true });

// ---- a website order: matching its lines, then the bill ----
const m = await call('POST', '/api/online/match', { items: [{ name: 'SWEAT SHIRT', size: 'm', color: 'h-grey' }, { name: 'Cap', size: '', color: '' }, { name: 'Sweat Shirt', size: 'XL', color: 'H-Grey' }, { name: 'Unknown', size: 'M' }] });
ok(m[0].product_id === mG.id && m[1].product_id === cap.id, 'order lines matched to the Velanzo items (any capitals)');
ok(m[2].product_id === null && m[2].choices.length === 4 && m[3].product_id === null && m[3].choices.length === 0, 'a size Velanzo does not have, or an unknown item: to be chosen');

const day = D.today();
const orderDay = `${day.slice(0, 8)}${String(Math.max(1, Number(day.slice(8)) - 1)).padStart(2, '0')}`;
const bill = await call('POST', '/api/sales', { location_id: STORE, online_ref: 'VZ-AB12CD34', date: orderDay, payment_method: 'cash',
  customer_name: 'Basit', customer_phone: '03001234567', items: [{ product_id: mG.id, qty: 1, price: 1599 }, { product_id: cap.id, qty: 2, price: 500 }] });
ok(bill.total === 2599 && bill.round_off === 0 && bill.paid === 2599, 'the bill: the website prices (1,599 not 1,699), paid in full, not rounded');
ok(bill.created_at.slice(0, 10) === orderDay && bill.online_ref === 'VZ-AB12CD34', 'dated the order day, with the website order number');
ok(D.stockQty(mG.id, STORE) === 1 && D.stockQty(cap.id, STORE) === 7, 'the pieces came off Store\'s stock');
let dup = null; try { await call('POST', '/api/sales', { location_id: STORE, online_ref: 'VZ-AB12CD34', items: [{ product_id: cap.id, qty: 1 }] }); } catch (e) { dup = e; }
ok(dup && dup.status === 409 && /already has bill/.test(dup.message), 'a second bill for the same order is refused');
const billed = await call('POST', '/api/online/billed', { refs: ['VZ-AB12CD34', 'VZ-NOPE'] });
ok(billed['VZ-AB12CD34'].bill_no === bill.bill_no && !billed['VZ-NOPE'], 'which orders have a bill');

console.log(`\nAll ${checks} website checks passed.`);
