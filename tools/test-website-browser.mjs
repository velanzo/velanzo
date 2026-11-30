// In a real (headless) browser, with the preview's stand-in of the website's database (tools/site-standin.mjs):
// switch an item on with a picture, connect Velanzo to the website, send the items, then a website order arrives:
// it shows under Online orders, is marked paid (a bill at the website's shop, dated the order day, the customer added,
// the website told it is paid), shipped (the website shows it), and the website's stock goes down.
// Needs the preview with demo data (npm run dev + node tools/demo-data.mjs).
//   node --disable-warning=ExperimentalWarning tools/test-website-browser.mjs [--shots folder]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from './shot.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const demo = JSON.parse(fs.readFileSync(path.join(ROOT, '.dev-cloud', 'demo.json'), 'utf8'));
const BASE = demo.base;
const args = process.argv.slice(2);
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log('  ✓ ' + m); };
const ORDER_NO = 'VZ-T' + Date.now().toString(36).toUpperCase(); // (each run its own order)
const siteData = async () => (await fetch(`${BASE}/site-cloud/dev/data`)).json();

// the website: one admin, its categories, a product Velanzo does not know
await fetch(`${BASE}/site-cloud/dev/seed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
  admins: [{ email: 'admin@lunowear.test', password: 'site-pw-1' }],
  categories: [{ id: 'c1', slug: 'shirts', name: 'Shirts', position: 1 }],
  products: [{ name: 'Website Only Tee', category_slug: 'shirts', price: 999, active: true }],
}) });

const H = `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(100); } throw new Error('timed out'); };
  const click = (sel) => { const e = typeof sel === 'string' ? document.querySelector(sel) : sel; if (!e) throw new Error('missing ' + sel); e.click(); };
  const set = (s, v) => { const e = document.querySelector(s); if (!e) throw new Error('missing ' + s); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
  const go = async (h) => { location.hash = h; await sleep(900); };`;

fs.rmSync(path.join(os.tmpdir(), 'velanzo-test-website'), { recursive: true, force: true });
const b = await openBrowser({ profile: path.join(os.tmpdir(), 'velanzo-test-website-' + Date.now()), width: 1366, height: 900 });
const p = b.page;
const run = (code) => p.js(H + code);
try {
  await p.goto(BASE + '/', 1500);
  await run("await until(() => document.querySelector('#cOwner'), 30000);");
  await run(`click('#cOwner'); await sleep(200); set('#f [name=email]', ${JSON.stringify(demo.owner_email)}); set('#f [name=password]', ${JSON.stringify(demo.owner_password)}); click('#f button'); await until(() => document.querySelector('.people'), 60000);
    click([...document.querySelectorAll('.person')].find((x) => x.textContent.includes('Owner'))); await sleep(200);
    for (const d of ${JSON.stringify(demo.owner_pin)}) click('.pin-pad [data-k="' + d + '"]'); await until(() => document.querySelector('#shell')); await sleep(1500);`);

  // ---- an item switched on, with a picture ----
  const item = await run(`const rows = (await GET('/api/stock', { q: 'Cotton Shirt Formal', zero: 1 })).rows.filter((r) => r.color === 'Sky Blue'); return rows.map((r) => ({ id: r.id, size: r.size, price: r.sale_price }));`);
  const m = item.find((x) => x.size === 'M');
  await run(`await PUT('/api/products/${m.id}/online', { on: false }); try { localStorage.removeItem('vz_site'); } catch {}
    const tid = (await GET('/api/products/${m.id}')).product.template_id;
    await go('#/products/${m.id}'); await until(() => document.querySelector('a[href="#/product/' + tid + '"]')); click('a[href="#/product/' + tid + '"]');
    await until(() => document.querySelector('#webBtn')); click('#webBtn'); await sleep(1500);`);
  ok(await run(`return location.hash.startsWith('#/product/') && document.querySelector('#webBtn').textContent.includes('On the website');`), 'the variant page leads to its product; there “Show on website” is switched on');
  await run(`await PUT('/api/products/${m.id}/images', { images: ['${BASE}/icons/icon-192.png'] });`);
  ok(await run(`return [...document.querySelectorAll('#nav a')].some((a) => a.textContent.includes('Online orders'));`), 'the menu has Online orders');

  // ---- connect this computer to the website ----
  await run(`await go('#/settings/website'); await until(() => document.querySelector('#wcForm'));
    set('#wcForm [name=site]', '${BASE}/site'); set('#wcForm [name=email]', 'admin@lunowear.test'); set('#wcForm [name=password]', 'wrong'); click('#wcForm button'); await sleep(1500);`);
  const msg = await run(`return Website.connected() + ' | ' + [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' || ');`);
  ok(/^false \|.*Wrong email or password/.test(msg), 'a wrong website password is refused: ' + msg);
  await run(`set('#wcForm [name=password]', 'site-pw-1'); click('#wcForm button'); await until(() => Website.connected() && document.querySelector('#wsNow')); await sleep(2500);`);
  if (SHOTS) await p.shot(path.join(SHOTS, 'web-settings.png'));
  ok(await run(`return document.body.innerText.includes('connected to') && document.body.innerText.includes('admin@lunowear.test');`), 'connected: Settings → Website says so');
  await run(`click('#wsNow'); await sleep(2500);`);
  let site = await siteData();
  const sp = site.products.find((x) => x.name === 'Cotton Shirt Formal');
  const storeId = await run(`return Number(App.settings.website_location) || App.locations.find((l) => l.active && l.type === 'shop').id;`);
  const storeQty = await run(`const r = (await GET('/api/stock', { q: 'Cotton Shirt Formal', zero: 1, location_id: ${storeId} })).rows; return r.reduce((a, x) => a + x.total, 0);`); // (one website product: every colour)
  ok(sp && sp.active && sp.price === m.price && sp.stock === storeQty, `the website got the item: price ${sp?.price}, stock ${sp?.stock} (the shop's ${storeQty}, both colours)`);
  ok(sp && sp.images[0] === `${BASE}/icons/icon-192.png` && sp.colors.some((c) => c.name === 'Sky Blue') && sp.sizes.includes('M'), 'with its picture, colours and sizes');
  ok(site.products.find((x) => x.name === 'Website Only Tee').active, 'the website\'s own product is left alone');
  const linked = await run(`const tid = (await GET('/api/products/${m.id}')).product.template_id; return (await GET('/api/templates/' + tid)).product.web_id;`);
  ok(linked === sp.id, 'the Velanzo product remembers its website product (linked by its id)');

  // ---- an order on the website ----
  const placed = new Date(Date.now() - 86400000).toISOString(); // yesterday
  await fetch(`${BASE}/site-cloud/dev/seed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...site, orders: [{
    order_number: ORDER_NO, customer_name: 'Basit Khan', email: 'basit@example.com', phone: '+92 300 7654321', address: 'House 5, Street 2', city: 'Karachi',
    status: 'pending', payment_method: 'cod', shipping_fee: 0, total: 2 * m.price, created_at: placed,
    order_items: [{ product_id: sp.id, name: 'Cotton Shirt Formal', price: m.price, color: 'Sky Blue', size: 'M', qty: 2 }] }] }) });
  await run(`await refreshBadges(); await sleep(400);`);
  ok(await run(`return document.querySelector('[data-badge="online"]')?.textContent === '1';`), 'the Online orders tab shows 1 new order');
  await run(`await go('#/online'); await until(() => document.querySelector('#onList tr[data-id]'));`);
  if (SHOTS) await p.shot(path.join(SHOTS, 'web-orders.png'));
  ok(await run(`return document.querySelector('#onList').innerText.includes(${JSON.stringify(ORDER_NO)}) && document.querySelector('#onList').innerText.includes('Basit Khan');`), 'Online orders lists it');
  await run(`click('#onList tr[data-id]'); await until(() => document.querySelector('#onPaid'));`);
  if (SHOTS) await p.shot(path.join(SHOTS, 'web-order.png'));
  const before = await run(`return (await GET('/api/stock', { q: 'Cotton Shirt Formal', zero: 1, location_id: ${storeId} })).rows.find((x) => x.id === ${m.id}).total;`);
  await run(`click('#onPaid'); await until(() => document.querySelector('#cOk')); click('#cOk'); await until(() => document.querySelector('#onBill'), 20000); await sleep(800);`);
  if (SHOTS) await p.shot(path.join(SHOTS, 'web-paid.png'));
  const after = await run(`return (await GET('/api/stock', { q: 'Cotton Shirt Formal', zero: 1, location_id: ${storeId} })).rows.find((x) => x.id === ${m.id}).total;`);
  ok(after === before - 2, `paid: 2 pieces came off the shop's stock (${before} → ${after})`);
  const bill = await run(`const r = await POST('/api/online/billed', { refs: [${JSON.stringify(ORDER_NO)}] }); return GET('/api/sales/' + r[${JSON.stringify(ORDER_NO)}].id);`);
  const yday = await run(`return ymd(new Date(Date.now() - 86400000));`);
  ok(bill.total === 2 * m.price && bill.created_at.slice(0, 10) === yday && bill.customer && bill.customer.name === 'Basit Khan', 'the bill: the order\'s amount, dated the order day, for the new customer Basit Khan');
  site = await siteData();
  let so = site.orders.find((x) => x.order_number === ORDER_NO);
  ok(so.paid === true && so.status === 'confirmed' && so.paid_at, 'the website was told: paid, confirmed');
  await run(`set('#onStatus', 'shipped'); await sleep(2000);`);
  site = await siteData();
  so = site.orders.find((x) => x.order_number === ORDER_NO);
  ok(so.status === 'shipped', 'status changed to Shipped on the website');
  ok(site.products.find((x) => x.name === 'Cotton Shirt Formal').stock === storeQty - 2, 'the website\'s stock went down by the 2 sold pieces');
  console.log(`\nAll ${checks} website checks passed.`);
} finally {
  await b.close();
}
process.exit(0);
