// Products (templates) and their variants: every size × colour made at once, a variant's own price, rename, new
// sizes and colours, items that join their product, pictures per colour, and the link to the website's product.
// Run: node --disable-warning=ExperimentalWarning tools/test-templates.mjs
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

await E.system.setupLocal({ business_name: 'Tpl Test', owner_name: 'Owner', pin: '1234' });
const me = await call('GET', '/api/me');
const STORE = me.locations.find((l) => l.type === 'shop').id;

// ---- a new product: every size × colour ----
let r = await call('POST', '/api/templates', { name: "Men's Premium Hoodie", category: 'Hoodies', article_no: 'HD-01', sale_price: 2500, cost_price: 1200,
  sizes: 'S, M, L', colors: [{ name: 'Black', hex: '#111111' }, { name: 'Rust brown', hex: '#b5543a' }], web: { description: 'Warm fleece', fit: 'Regular Fit', dept: 'men', badge: 'new', compare_at: 3000,
    size_chart: { headers: ['Description', 'S', 'M', 'L'], rows: [['Chest', '19', '20', '21']] } } });
const T = r.product;
ok(r.made === 6 && T.sizes.join() === 'S,M,L' && T.colors[1].hex === '#b5543a', 'a product with 3 sizes × 2 colours: 6 variants made');
let d = await call('GET', `/api/templates/${T.id}`);
ok(d.variants.length === 6 && new Set(d.variants.map((v) => v.barcode)).size === 6 && d.variants.every((v) => v.sale_price === 2500 && v.cost_price === 1200 && v.template_id === T.id),
  'each variant has its own barcode, the product\'s price and cost');
ok(d.variants.map((v) => `${v.color} ${v.size}`).join() === 'Black S,Black M,Black L,Rust brown S,Rust brown M,Rust brown L', 'in the product\'s colour and size order');
ok(d.product.web.dept === 'MEN' && d.product.web.size_chart.rows[0][0] === 'Chest', 'the website settings are on the product (department, size chart …)');
await fails(409, () => call('POST', '/api/templates', { name: "men's premium hoodie", sale_price: 1 }), 'a second product with the same name is refused');

// ---- a variant's own price; changing the product's price ----
const xl = d.variants.find((v) => v.color === 'Black' && v.size === 'L');
await call('PUT', `/api/products/${xl.id}`, { sale_price: 2800 });
r = await call('PUT', `/api/templates/${T.id}`, { sale_price: 2600, sizes: 'S, M, L, XL', name: "Men's Premium Hoodie 2" });
d = await call('GET', `/api/templates/${T.id}`);
ok(r.made === 2 && d.variants.length === 8, 'a new size (XL): its 2 variants are made, nothing removed');
ok(d.variants.find((v) => v.id === xl.id).sale_price === 2800 && d.variants.filter((v) => v.id !== xl.id).every((v) => v.sale_price === 2600), 'new price 2,600 for the variants at the product\'s price; Black L keeps its own 2,800');
ok(d.variants.every((v) => v.name === "Men's Premium Hoodie 2"), 'renamed: every variant has the new name');
r = await call('PUT', `/api/templates/${T.id}`, { sizes: 'S, M' });
ok(r.made === 0 && (await call('GET', `/api/templates/${T.id}`)).variants.length === 8, 'a size taken off the list removes no variant (they keep their stock and history)');
await fails(400, () => call('PUT', `/api/templates/${T.id}`, { web: { compare_at: 2000 } }), 'a compare-at price under the price is refused');

// ---- removing variants ----
{
  const { product: rt } = await call('POST', '/api/templates', { name: 'Remove Test', sale_price: 100, sizes: 'S, M', colors: [{ name: 'Red' }, { name: 'Blue' }] });
  let vs = (await call('GET', `/api/templates/${rt.id}`)).variants;
  const mRed = vs.find((v) => v.size === 'M' && v.color === 'Red'), sBlue = vs.find((v) => v.size === 'S' && v.color === 'Blue');
  let r2 = await call('DELETE', `/api/templates/${rt.id}/variants/${mRed.id}`);
  ok(r2.deleted && !D.get('SELECT id FROM products WHERE id = ?', mRed.id), 'a variant with no history is deleted');
  await call('POST', '/api/sales', { location_id: STORE, items: [{ product_id: sBlue.id, qty: 1 }] });
  r2 = await call('DELETE', `/api/templates/${rt.id}/variants/${sBlue.id}`);
  ok(r2.hidden && D.get('SELECT active FROM products WHERE id = ?', sBlue.id).active === 0, 'a variant that was sold is hidden instead (old bills keep it)');
  await call('PUT', `/api/templates/${rt.id}`, { sale_price: 120 });
  vs = (await call('GET', `/api/templates/${rt.id}`)).variants;
  ok(vs.length === 3 && !vs.some((v) => v.size === 'M' && v.color === 'Red'), 'saving the product does not bring the removed one back');
  await call('PUT', `/api/templates/${rt.id}`, { sizes: 'S, M, L' });
  ok((await call('GET', `/api/templates/${rt.id}`)).variants.filter((v) => v.size === 'L').length === 2, 'a new size still makes its variants (L Red, L Blue)');
}

// ---- a variant by hand ----
const nv = await call('POST', `/api/templates/${T.id}/variants`, { size: 'XXL', color: 'Navy', sale_price: 2900 });
d = await call('GET', `/api/templates/${T.id}`);
ok(nv.template_id === T.id && nv.sale_price === 2900 && d.product.colors.some((c) => c.name === 'Navy') && d.product.sizes.includes('XXL'), 'a variant added by hand: Navy XXL at 2,900, Navy and XXL on the product\'s lists');
await fails(409, () => call('POST', `/api/templates/${T.id}/variants`, { size: 'XXL', color: 'navy' }), 'the same variant twice is refused');

// ---- items made the old way join their product ----
const [cap1, cap2] = await call('POST', '/api/products', { name: 'Cap', sale_price: 500, variants: [{ color: 'Red' }, { color: 'Blue' }] });
ok(cap1.template_id && cap1.template_id === cap2.template_id && cap1.template_id === Math.min(cap1.id, cap2.id), 'items added with "Add item" get a product (numbered like its first item)');
const [cap3] = await call('POST', '/api/products', { name: 'cap', sale_price: 500, variants: [{ color: 'Green' }] });
ok(cap3.template_id === cap1.template_id && (await call('GET', `/api/templates/${cap1.template_id}`)).product.colors.map((c) => c.name).join() === 'Red,Blue,Green', 'another colour of it joins the same product, on its colour list');
await fails(400, () => call('PUT', `/api/products/${cap3.id}`, { name: 'Bucket Hat' }), 'a variant\'s name is locked (changed on the product)');
await call('PUT', `/api/products/${cap3.id}`, { name: 'CAP', sale_price: 550 });
ok(D.get('SELECT template_id, name, sale_price FROM products WHERE id = ?', cap3.id).template_id === cap1.template_id && D.get('SELECT name FROM products WHERE id = ?', cap3.id).name === 'cap', 'other changes to a variant still work; it stays in its product');

// ---- the product list ----
await call('POST', '/api/stock/add', { product_id: xl.id, location_id: STORE, qty: 4 });
const list = await call('GET', '/api/templates', null, { q: 'hoodie' });
ok(list.length === 1 && list[0].variants === 9 && list[0].pieces === 4 && list[0].price_min === 2600 && list[0].price_max === 2900, 'the product list: 9 variants, 4 pieces, prices 2,600 – 2,900');

// ---- pictures per colour, Show on website, the website's product ----
await call('PUT', `/api/templates/${T.id}/images`, { images: ['https://p/all.jpg', 'https://p/rust.jpg', 'https://p/black.jpg', 'bad'], colors: [null, 'rust BROWN', 'Black'] });
d = await call('GET', `/api/templates/${T.id}`);
ok(d.product.images.length === 3 && d.product.image_colors.join() === ',Rust brown,Black', 'pictures: one for all colours, one for Rust brown, one for Black');
await call('PUT', `/api/templates/${T.id}/online`, { on: true });
let pl = await call('POST', '/api/website/plan', { site_products: [], site_categories: [] });
const w = pl.create.find((x) => x._template_id === T.id);
ok(w && w.price === 2600 && w.stock === 4 && w.sizes.join() === 'L' && w.colors.map((c) => `${c.name} ${c.hex}`).join() === 'Black #111111', 'the website: the product\'s price, the 4 pieces (Black L only), with its colour code');
ok(w.images[0] === 'https://p/all.jpg' && JSON.stringify(w.image_colors) === '[null,{"color":"Rust brown","main":0},{"color":"Black","main":0}]', 'its pictures: the main one, and one per colour');
ok(w.description === 'Warm fleece' && w.fit === 'Regular Fit' && w.dept === 'MEN' && w.badge === 'new' && w.compare_at === 3000 && w.size_chart.rows.length === 1, 'and its website settings');
await call('POST', '/api/website/links', { links: [{ template_id: T.id, web_id: 'site-uuid-1' }] });
pl = await call('POST', '/api/website/plan', { site_products: [{ id: 'site-uuid-1', name: 'Old name on the site', active: true, category_slug: 'hoodies' }], site_categories: [{ slug: 'hoodies', name: 'Hoodies' }] });
ok(pl.create.length === 0 && pl.update.length === 1 && pl.update[0].fields.name === "Men's Premium Hoodie 2", 'linked by the website\'s id: a renamed product updates its website product (no copy made)');
const pv = await call('POST', '/api/website/plan', { site_products: [{ id: 'site-uuid-1', name: 'x', active: true, variants: null }], site_categories: [], site_variants: true });
const vv = pv.update[0].fields.variants;
ok(vv.length === 9 && vv.find((v) => v.size === 'L' && v.color === 'Black').price === 2800 && vv.find((v) => v.size === 'L' && v.color === 'Black').stock === 4 && vv.find((v) => v.size === 'XXL').price === 2900 && vv.every((v) => v.sku),
  'once the website has a variants column: every variant goes with its own price, pieces and barcode');
ok(!('variants' in pl.update[0].fields), 'before that, no variants are sent');
const m = await call('POST', '/api/online/match', { items: [{ product_id: 'site-uuid-1', name: 'Old name on the site', size: 'L', color: 'Black' }] });
ok(m[0].product_id === xl.id, 'a website order line (by the website\'s product id, size and colour) finds the exact variant');


// ---- online prices; editing the variants table in place ----
{
  const { product: op } = await call('POST', '/api/templates', { name: 'Online Price Tee', sale_price: 1500, sizes: 'M, L', colors: [{ name: 'White', hex: '#ffffff' }] });
  const vs = (await call('GET', `/api/templates/${op.id}`)).variants;
  const vm = vs.find((v) => v.size === 'M'), vl = vs.find((v) => v.size === 'L');
  let r3 = await call('POST', `/api/templates/${op.id}/variants/edit`, { changes: [
    { id: vm.id, qty: { [STORE]: '5' } }, { id: vl.id, sale_price: '1600', online_price: '1450', qty: { [STORE]: '3' } }] });
  ok(r3.prices === 1 && r3.counts === 2 && D.stockQty(vm.id, STORE) === 5 && D.stockQty(vl.id, STORE) === 3, 'Edit stock: counts and prices changed in one go');
  ok(D.get('SELECT sale_price, online_price FROM products WHERE id = ?', vl.id).online_price === 1450, 'L has its own online price (1,450) and shop price (1,600)');
  await call('PUT', `/api/templates/${op.id}/online`, { on: true });
  let pp = await call('POST', '/api/website/plan', { site_products: [], site_categories: [], site_variants: true });
  let wp = pp.create.find((x) => x._template_id === op.id);
  ok(wp.price === 1500 && wp.variants.find((v) => v.size === 'M').price === 1500 && wp.variants.find((v) => v.size === 'L').price === 1450, 'no online price on the product: the website shows the shop price, L its own 1,450');
  await call('PUT', `/api/templates/${op.id}`, { web: { online_price: 1399, compare_at: 1800 } });
  pp = await call('POST', '/api/website/plan', { site_products: [], site_categories: [], site_variants: true });
  wp = pp.create.find((x) => x._template_id === op.id);
  ok(wp.price === 1399 && wp.compare_at === 1800 && wp.variants.find((v) => v.size === 'M').price === 1399 && wp.variants.find((v) => v.size === 'L').price === 1450, 'online price 1,399 on the product: the website shows 1,399 (L keeps its own 1,450)');
  ok(D.get('SELECT sale_price FROM products WHERE id = ?', vm.id).sale_price === 1500, 'the shop price does not change');
  await fails(400, () => call('PUT', `/api/templates/${op.id}`, { web: { online_price: 1399, compare_at: 1300 } }), 'a compare-at price under the online price is refused');
  r3 = await call('POST', `/api/templates/${op.id}/variants/edit`, { changes: [{ id: vl.id, online_price: '' }] });
  ok(D.get('SELECT online_price FROM products WHERE id = ?', vl.id).online_price === null, 'emptied: L uses the product\'s online price again');
  await fails(404, () => call('POST', `/api/templates/${op.id}/variants/edit`, { changes: [{ id: cap1.id, sale_price: '1' }] }), 'a variant of another product is refused');
}

console.log(`\nAll ${checks} product and variant checks passed.`);
