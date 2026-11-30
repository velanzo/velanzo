'use strict';
// Products: add (with sizes × colours), edit, history, stock correction, import from Excel.

const MOVE_NAMES = { purchase: 'Purchased', opening: 'Opening stock', dispatch_out: 'Sent out', dispatch_in: 'Received', sale: 'Sold', return: 'Customer return', adjust: 'Stock correction', void: 'Cancelled' };
const QUICK_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'Free Size'];
const KIDS_SIZES = ['1-2Y', '2-3Y', '3-4Y', '4-5Y', '5-6Y', '6-7Y', '7-8Y', '8-9Y', '9-10Y'];
let productMeta = null;
async function loadMeta(force) {
  if (!productMeta || force) productMeta = await GET('/api/product-meta');
  return productMeta;
}
const splitList = (s) => [...new Set(String(s || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean))];

// opts: { forPurchase, onCreated(list) }
async function openAddProduct({ forPurchase = false, onCreated } = {}) {
  const meta = await loadMeta(true);
  const locs = isAdmin() ? App.locations.filter((l) => l.active) : App.locations.filter((l) => l.id === App.user.location_id);
  const m = modal({
    title: 'Add new item',
    size: 'wide',
    body: `
      <div class="form-grid">
        <label class="field full">Item name *<input class="input" name="name" placeholder="e.g. Lawn Kurta Embroidered" autofocus></label>
        <label class="field">Category<input class="input" name="category" list="dlCat" placeholder="e.g. Kurta, Shirt, Jeans"></label>
        <label class="field">Article number<input class="input mono" name="article_no" placeholder="e.g. W22GGTOWJT-01" autocomplete="off"><span class="hint">Printed on the label. The same for all sizes and colours.</span></label>
        <div class="full price-choice">
          <div class="seg" id="priceMode"><button type="button" data-pm="one" class="on">Same price for all sizes</button><button type="button" data-pm="each">A different price for each size</button></div>
        </div>
        <label class="field" id="saleBox">Sale price<input class="input num" name="sale_price" inputmode="decimal" placeholder="0"></label>
        <div class="field" id="costBox">
          <label class="check" style="margin:0 0 6px"><input type="checkbox" name="cost_known" checked> I know the cost price <span class="hint">(it counts in stock value and profit)</span></label>
          <input class="input num" name="cost_price" inputmode="decimal" placeholder="0">
          <span class="hint" id="costOff" style="display:none">Cost unknown: this stock is left out of stock value at cost and of profit, until a purchase gives it a cost.</span>
        </div>
        <label class="field full">Sizes <span class="hint">— click to add, or type them separated by commas. Leave empty if there are no sizes.</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin:6px 0">${QUICK_SIZES.map((s) => `<button type="button" class="btn sm" data-size="${esc(s)}">${esc(s)}</button>`).join('')}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin:0 0 6px;align-items:center"><span class="muted small">Kids:</span>${KIDS_SIZES.map((s) => `<button type="button" class="btn sm" data-size="${esc(s)}">${esc(s)}</button>`).join('')}<button type="button" class="btn sm primary" id="allKids">All kids sizes</button></div>
          <input class="input" name="sizes" placeholder="e.g. S, M, L, XL   or   28, 30, 32, 34" autocomplete="off"></label>
        <label class="field full">Colours <span class="hint">— separated by commas. Leave empty if there is only one colour.</span>
          <input class="input" name="colors" list="dlColor" placeholder="e.g. Black, Navy Blue, Maroon" autocomplete="off"></label>
      </div>
      <datalist id="dlCat">${meta.categories.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
      <datalist id="dlColor">${meta.colors.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
      <div style="margin-top:18px" id="varBox"></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="apSave">Save item${forPurchase ? ' & add to purchase' : ''}</button>`,
  });
  const keep = new Map(); // remembers typed barcode / qty per variant while sizes change
  let priceMode = 'one';
  const showPriceMode = () => {
    m.$$('#priceMode button').forEach((b) => b.classList.toggle('on', b.dataset.pm === priceMode));
    m.$('#saleBox').style.display = priceMode === 'one' ? '' : 'none';
    renderVariants();
  };
  m.$('#priceMode').addEventListener('click', (e) => { const b = e.target.closest('[data-pm]'); if (b) { priceMode = b.dataset.pm; showPriceMode(); } });
  m.$('[name=cost_known]').addEventListener('change', (e) => { m.$('[name=cost_price]').style.display = e.target.checked ? '' : 'none'; m.$('#costOff').style.display = e.target.checked ? 'none' : ''; });
  const f = () => formValues(m.el);
  function variants() {
    const sizes = splitList(f().sizes), colors = splitList(f().colors);
    const out = [];
    for (const c of colors.length ? colors : ['']) for (const s of sizes.length ? sizes : ['']) out.push({ size: s, color: c, key: `${s}|${c}` });
    return out;
  }
  function renderVariants() {
    const vs = variants();
    m.$('#varBox').innerHTML = `<div class="muted small" style="margin-bottom:6px">This will create <b>${vs.length}</b> item${vs.length > 1 ? 's' : ''}, each with its own barcode:</div>
      <div class="table-wrap" style="max-height:300px;overflow-y:auto;border:1px solid var(--line);border-radius:8px"><table class="tbl"><thead><tr><th>Item</th><th>Barcode <span class="muted" style="text-transform:none">(leave empty = make one)</span></th>${priceMode === 'each' ? '<th class="r">Sale price *</th>' : ''}
      ${forPurchase ? '' : `<th class="r">Opening stock</th>`}</tr></thead><tbody>
      ${vs.map((v) => { const k = keep.get(v.key) || {}; return `<tr data-key="${esc(v.key)}"><td><b>${esc(f().name || 'Item')}</b> <span class="muted">${esc([v.size, v.color].filter(Boolean).join(' / '))}</span></td>
        <td><input class="input sm" data-f="barcode" value="${esc(k.barcode || '')}" placeholder="auto"></td>
        ${priceMode === 'each' ? `<td class="r"><input class="input sm num" style="width:90px" data-f="sale_price" value="${esc(k.sale_price || '')}" placeholder="0" inputmode="decimal"></td>` : ''}
        ${forPurchase ? '' : `<td class="r"><input class="input sm num" style="width:90px" data-f="opening_qty" value="${esc(k.opening_qty || '')}" placeholder="0" inputmode="numeric"></td>`}</tr>`; }).join('')}
      </tbody></table></div>
      ${forPurchase ? '' : `<label class="field" style="margin-top:12px;max-width:300px">Opening stock is at<select class="input" name="opening_location_id">${options(locs, defLoc(locs, locs.find((l) => l.type === 'warehouse')?.id))}</select>
        <span class="hint">Only for stock you already have. New stock from a supplier should be entered as a Purchase.</span></label>`}`;
  }
  m.el.addEventListener('input', (e) => {
    const tr = e.target.closest('tr[data-key]');
    if (tr) { const k = keep.get(tr.dataset.key) || {}; k[e.target.dataset.f] = e.target.value; keep.set(tr.dataset.key, k); return; }
    if (['sizes', 'colors', 'name', 'sale_price'].includes(e.target.name)) renderVariants();
  });
  m.$('#allKids').addEventListener('click', () => { const inp = m.$('[name=sizes]'); inp.value = [...new Set([...splitList(inp.value), ...KIDS_SIZES])].join(', '); renderVariants(); });
  m.$$('[data-size]').forEach((b) => b.addEventListener('click', () => {
    const inp = m.$('[name=sizes]');
    const list = splitList(inp.value);
    const s = b.dataset.size;
    inp.value = (list.includes(s) ? list.filter((x) => x !== s) : [...list, s]).join(', ');
    renderVariants();
  }));
  renderVariants();
  const save = m.$('#apSave');
  save.addEventListener('click', () => busy(save, async () => {
    const v = f();
    if (!v.name) throw new Error('Enter the item name');
    const costKnown = !!m.$('[name=cost_known]').checked;
    const vs = variants().map((x) => ({ size: x.size, color: x.color, ...(keep.get(x.key) || {}) }));
    if (priceMode === 'each') {
      const missing = vs.filter((x) => !(Number(x.sale_price) > 0));
      if (missing.length) throw new Error(`Type the sale price of ${missing.map((x) => [x.size, x.color].filter(Boolean).join(' ') || 'the item').join(', ')}`);
    } else vs.forEach((x) => { delete x.sale_price; });
    const body = {
      name: v.name, category: v.category, article_no: v.article_no, cost_known: costKnown, cost_price: costKnown ? v.cost_price : '',
      sale_price: priceMode === 'one' ? v.sale_price : vs[0]?.sale_price, opening_location_id: v.opening_location_id, variants: vs,
    };
    if (!(await looksRight('product', body))) return;
    const created = await POST('/api/products', body);
    created.forEach((p) => { p.loc_qty = 0; ProductCache.add(p); });
    productMeta = null;
    toast(`${created.length} item${created.length > 1 ? 's' : ''} added`);
    m.close();
    onCreated && onCreated(created);
  }));
}

async function openEditProduct(p, onSaved) {
  const meta = await loadMeta();
  // the stock at each place this person may correct
  const mayCorrect = can('correct_stock');
  const stock = mayCorrect ? (await GET('/api/products/' + p.id)).stock.filter((s) => isAdmin() || s.location_id === App.user.location_id) : [];
  const m = modal({
    title: 'Edit item',
    body: `<div class="form-grid">
      <label class="field full">Item name<input class="input" name="name" value="${esc(p.name)}"></label>
      <label class="field">Size<input class="input" name="size" value="${esc(p.size || '')}"></label>
      <label class="field">Colour<input class="input" name="color" list="dlColor2" value="${esc(p.color || '')}"></label>
      <label class="field">Category<input class="input" name="category" list="dlCat2" value="${esc(p.category || '')}"></label>
      <label class="field">Article number<input class="input mono" name="article_no" value="${esc(p.article_no || '')}" autocomplete="off"></label>
      <label class="field">Barcode<input class="input mono" name="barcode" value="${esc(p.barcode)}"><span class="hint">Change only if the printed labels are wrong.</span></label>
      <div class="field"><label class="check" style="margin:0 0 6px"><input type="checkbox" name="cost_known" ${p.cost_price != null ? 'checked' : ''}> I know the cost price</label>
        <input class="input num" name="cost_price" value="${esc(p.cost_price ?? '')}" ${p.cost_price != null ? '' : 'style="display:none"'}></div>
      <label class="field">Sale price<input class="input num" name="sale_price" value="${esc(p.sale_price)}"></label>
      <label class="check full"><input type="checkbox" name="active" ${p.active ? 'checked' : ''}> Item is in use (untick to hide old items from lists)</label>
      </div>
      ${stock.length ? `<h3 style="margin:18px 0 6px">Stock</h3><p class="muted small" style="margin:0 0 8px">Type the real count to change it. The change is noted in the stock history.</p>
        <div class="form-grid">${stock.map((s) => `<label class="field">${esc(s.name)}<input class="input num" data-stock="${s.location_id}" value="${s.qty}" inputmode="numeric"></label>`).join('')}</div>` : ''}
      <datalist id="dlCat2">${meta.categories.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
      <datalist id="dlColor2">${meta.colors.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="epSave">Save</button>`,
  });
  m.$('[name=cost_known]').addEventListener('change', (e) => { m.$('[name=cost_price]').style.display = e.target.checked ? '' : 'none'; });
  const save = m.$('#epSave');
  save.addEventListener('click', () => busy(save, async () => {
    const body = formValues(m.el);
    for (const k of Object.keys(body)) if (k.startsWith('stock')) delete body[k];
    body.cost_known = !!m.$('[name=cost_known]').checked;
    if (!(await looksRight('product', { ...body, id: p.id }))) return;
    const out = await PUT('/api/products/' + p.id, body);
    for (const inp of m.$$('[data-stock]')) {
      const s = stock.find((x) => x.location_id === Number(inp.dataset.stock));
      const n = parseInt(inp.value, 10);
      if (s && Number.isFinite(n) && n !== s.qty) await POST('/api/stock/adjust', { product_id: p.id, location_id: s.location_id, mode: 'set', qty: n, reason: 'Changed on the item' });
    }
    ProductCache.invalidate();
    productMeta = null;
    toast('Item saved');
    m.close();
    onSaved && onSaved(out);
  }));
}

function openAdjust(p, locId, onDone) {
  const locs = isAdmin() ? App.locations.filter((l) => l.active) : App.locations.filter((l) => l.id === App.user.location_id);
  const m = modal({
    title: 'Correct stock',
    body: `<div style="margin-bottom:12px"><b>${esc(p.name)}</b> <span class="muted">${esc(variantText(p))} · ${esc(p.barcode)}</span></div>
      <div class="form-grid">
        <label class="field">Location<select class="input" name="location_id">${options(locs, locId || defLoc(locs, locs[0]?.id))}</select></label>
        <label class="field">What happened?<select class="input" name="mode">
          <option value="set">I counted it — set the exact number</option><option value="remove">Remove pieces (damaged / lost)</option><option value="add">Add pieces (found)</option></select></label>
        <label class="field">Quantity<input class="input num big" name="qty" inputmode="numeric" autofocus></label>
        <label class="field">Reason<input class="input" name="reason" list="dlReason" placeholder="e.g. Counted in stock check"></label>
      </div>
      <datalist id="dlReason"><option value="Stock count"><option value="Damaged"><option value="Lost / stolen"><option value="Found extra"><option value="Given as gift / sample"></datalist>
      <div class="alert info" id="adjNow" style="margin:14px 0 0"></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="adjSave">Save correction</button>`,
  });
  const showNow = async () => {
    const lid = Number(m.$('[name=location_id]').value);
    try {
      const d = await GET('/api/products/' + p.id);
      const q = d.stock.find((s) => s.location_id === lid)?.qty ?? 0;
      m.$('#adjNow').innerHTML = `The system currently shows <b>${q}</b> at ${esc(locName(lid))}.`;
    } catch { /* ignore */ }
  };
  m.$('[name=location_id]').addEventListener('change', showNow);
  showNow();
  const save = m.$('#adjSave');
  save.addEventListener('click', () => busy(save, async () => {
    const v = formValues(m.el);
    const n = parseInt(v.qty, 10);
    if (!Number.isFinite(n) || n < 0) throw new Error('Enter a quantity (0 or more)');
    const body = { product_id: p.id, location_id: v.location_id, reason: v.reason, mode: v.mode === 'set' ? 'set' : 'add', qty: v.mode === 'remove' ? -n : n };
    if (!(await looksRight('adjust', body))) return;
    const r = await POST('/api/stock/adjust', body);
    ProductCache.invalidate();
    toast(`Stock is now ${r.qty} (${r.change >= 0 ? '+' : ''}${r.change})`);
    m.close();
    onDone && onDone();
  }));
}

const IMPORT_FIELDS = {
  barcode: ['barcode', 'code', 'bar_code'],
  name: ['name', 'item', 'item_name', 'product', 'product_name', 'article'],
  category: ['category', 'type'],
  size: ['size'],
  color: ['color', 'colour'],
  cost_price: ['cost_price', 'cost', 'purchase_price'],
  sale_price: ['sale_price', 'price', 'retail_price', 'selling_price'],
  qty: ['qty', 'quantity', 'stock', 'opening_stock', 'total_stock'],
};
function mapImportRow(r) {
  const out = {};
  for (const [k, names] of Object.entries(IMPORT_FIELDS)) { const n = names.find((x) => r[x] !== undefined); if (n) out[k] = r[n]; }
  return out;
}

function openImportProducts(onDone) {
  const locs = isAdmin() ? App.locations.filter((l) => l.active) : App.locations.filter((l) => l.id === App.user.location_id);
  let rows = [];
  const m = modal({
    title: 'Import items from Excel',
    size: 'wide',
    body: `<ol style="margin:0 0 14px;padding-left:20px;line-height:1.7">
        <li><a href="#" id="tplLink">Download the template</a> and open it in Excel.</li>
        <li>Fill one row per item (per size/colour). Columns: <b>name</b>, category, article_no, size, color, cost_price, sale_price, qty, barcode.<br>
          <span class="muted small">Leave <b>barcode</b> empty to make new barcodes. Items with an existing barcode get updated; <b>qty</b> is added to stock.</span></li>
        <li>In Excel choose <b>File → Save As → CSV UTF-8</b>, then pick that file below.</li></ol>
      <div class="form-grid">
        <label class="field">CSV file<input class="input" type="file" id="impFile" accept=".csv,text/csv" style="padding-top:7px"></label>
        <label class="field">Put the quantities into stock at<select class="input" id="impLoc">${options(locs, defLoc(locs, locs.find((l) => l.type === 'warehouse')?.id))}</select></label>
      </div>
      <div id="impPrev" style="margin-top:14px"></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="impGo" disabled>Import</button>`,
  });
  m.$('#tplLink').addEventListener('click', (e) => {
    e.preventDefault();
    downloadText('velanzo-items-template.csv', 'name,category,size,color,cost_price,sale_price,qty,barcode\r\nLawn Kurta,Kurta,M,Blue,1200,2450,10,\r\nLawn Kurta,Kurta,L,Blue,1200,2450,8,\r\n');
  });
  m.$('#impFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      rows = parseCsv(await readFileText(file)).map(mapImportRow).filter((r) => r.name || r.barcode);
    } catch (err) { rows = []; toast(err.message, 'error'); }
    const qty = rows.reduce((a, r) => a + (parseInt(r.qty, 10) || 0), 0);
    m.$('#impPrev').innerHTML = rows.length ? `<div class="alert info">Found <b>${rows.length}</b> rows and <b>${qty}</b> pieces. First rows:</div>
      <div class="table-wrap"><table class="tbl"><thead><tr><th>Name</th><th>Category</th><th>Size</th><th>Colour</th><th class="r">Cost</th><th class="r">Price</th><th class="r">Qty</th><th>Barcode</th></tr></thead><tbody>
      ${rows.slice(0, 6).map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.category)}</td><td>${esc(r.size)}</td><td>${esc(r.color)}</td><td class="r">${esc(r.cost_price)}</td><td class="r">${esc(r.sale_price)}</td><td class="r">${esc(r.qty)}</td><td>${esc(r.barcode || 'new')}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="alert danger">No rows found. Check that the first row has the column names (name, size, …).</div>';
    m.$('#impGo').disabled = !rows.length;
  });
  const go2 = m.$('#impGo');
  go2.addEventListener('click', () => busy(go2, async () => {
    const r = await POST('/api/import/products', { rows, location_id: m.$('#impLoc').value });
    ProductCache.invalidate();
    productMeta = null;
    m.close();
    modal({ title: 'Import finished', body: `<p><b>${r.created}</b> new items added, <b>${r.updated}</b> existing items updated, <b>${r.stocked}</b> pieces added to stock.</p><p class="muted">New items need barcode labels — go to <b>Barcode labels</b> to print them.</p>`, footer: '<button class="btn primary" data-close>OK</button>' });
    onDone && onDone();
  }));
}

// ---------- Pictures of an item ----------
// An item can have several pictures (saved online); the first one is the main picture (on the Board, the website …).
function itemPics(p) {
  if (!p || !p.images) return [];
  if (Array.isArray(p.images)) return p.images;
  try { const v = JSON.parse(p.images); return Array.isArray(v) ? v : []; } catch { return []; }
}
const thumbHtml = (url) => (url ? `<img class="thumb" src="${esc(url)}" alt="" loading="lazy">` : '<span class="thumb none"></span>');

// A photo from the phone or camera is made smaller (at most 1400 px, JPEG) before it goes online.
async function shrinkImage(file, max = 1400) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => no(new Error(`${file.name} is not a picture`)); i.src = url; });
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); // (a see-through PNG gets a white background)
    g.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
  } finally { URL.revokeObjectURL(url); }
}

// Add, remove and choose the main picture of an item. Resolves true when saved.
function managePictures(p) {
  return new Promise((resolve) => {
    let pics = itemPics(p).slice(), saved = false, uploading = 0;
    const m = modal({
      title: `Pictures: ${p.name}${p.color ? ' · ' + p.color : ''}`,
      size: 'wide',
      body: `<p class="muted" style="margin:0 0 10px">Add as many as you like. The one marked <b>Main</b> is shown first (on the Board and on the website). Click ★ on another picture to make it the main one.</p>
        <div class="pic-grid" id="picGrid"></div>
        <input type="file" id="picFile" accept="image/*" multiple hidden>
        <label class="check" style="margin-top:12px"><input type="checkbox" id="picSame" checked> Use these pictures for every size of ${esc(p.name)}${p.color ? ` in ${esc(p.color)}` : ''}</label>`,
      footer: '<button class="btn" data-close>Cancel</button><button class="btn primary" id="picSave">Save pictures</button>',
      onClose: () => resolve(saved),
    });
    const paint = () => {
      m.$('#picGrid').innerHTML = pics.map((u, i) => `<div class="pic${i === 0 ? ' main' : ''}"><img src="${esc(u)}" alt="">
          ${i === 0 ? '<span class="pic-main">Main</span>' : `<button type="button" class="pic-star" data-main="${i}" title="Make this the main picture">★</button>`}
          <button type="button" class="pic-x" data-rm="${i}" title="Remove this picture">✕</button></div>`).join('')
        + `${uploading ? `<div class="pic up"><small>Uploading ${uploading}…</small></div>` : ''}<button type="button" class="pic add" id="picAdd">${icon('plus')}<span>Add pictures</span></button>`;
      m.$('#picAdd').addEventListener('click', () => m.$('#picFile').click());
    };
    m.$('#picGrid').addEventListener('click', (e) => {
      const mn = e.target.closest('[data-main]'), rm = e.target.closest('[data-rm]');
      if (mn) { const [x] = pics.splice(+mn.dataset.main, 1); pics.unshift(x); paint(); }
      if (rm) { pics.splice(+rm.dataset.rm, 1); paint(); }
    });
    m.$('#picFile').addEventListener('change', async (e) => {
      const files = [...e.target.files].slice(0, 12 - pics.length);
      e.target.value = '';
      uploading += files.length; paint();
      for (const f of files) {
        try { pics.push(await Cloud.uploadImage(await shrinkImage(f))); } catch (err) { toast(err.message, 'error', 7000); }
        uploading--; paint();
      }
    });
    const save = m.$('#picSave');
    save.addEventListener('click', () => busy(save, async () => {
      if (uploading) throw new Error('Wait until the pictures have uploaded');
      const r = await PUT(`/api/products/${p.id}/images`, { images: pics, same: m.$('#picSame').checked });
      toast(r.updated > 1 ? `Pictures saved for ${r.updated} sizes` : 'Pictures saved', 'ok');
      saved = true; ProductCache.invalidate(); m.close();
    }));
    paint();
  });
}

View('products', {
  title: 'Products',
  // (Items and Stock are one page now)
  render: () => go('stock'),
});

async function askLabels(list) {
  if (await confirmBox(`Print barcode labels for the ${list.length} new item${list.length > 1 ? 's' : ''} now?\nThey were added to the label list.`, { title: 'Barcode labels', ok: 'Go to labels' })) go('labels');
}

// "Website details": what the website shows besides name, price, sizes, colours and pictures.
// Saved on every size and colour of the item; sent to the website with the next update.
async function openWebDetails(p, done) {
  let w = {};
  try { w = JSON.parse(p.web || '{}') || {}; } catch { w = {}; }
  const rows = (await GET('/api/stock', { q: p.name, zero: 1, hidden: 1 })).rows.filter((r) => r.name.toLowerCase() === p.name.toLowerCase());
  const order = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', 'XXXL', '4XL'];
  const rank = (s) => { const i = order.indexOf(String(s).toUpperCase()); return i < 0 ? 100 : i; };
  const sizes = [...new Set(rows.map((r) => r.size).filter(Boolean))].sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b), undefined, { numeric: true }));
  const cols = sizes.length ? sizes : ['Size'];
  const old = w.size_chart && Array.isArray(w.size_chart.rows) ? w.size_chart : null;
  let sc = old ? old.rows.map((r) => ({ label: r[0] || '', vals: Object.fromEntries(old.headers.slice(1).map((h, i) => [h, r[i + 1] || ''])) })) : [];
  const scHtml = () => sc.length ? `<table class="tbl sc-tbl"><thead><tr><th>Description</th>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}<th></th></tr></thead><tbody>
    ${sc.map((r, i) => `<tr data-r="${i}"><td><input class="input sm" data-k="label" value="${esc(r.label)}" placeholder="e.g. Chest" maxlength="40"></td>${cols.map((c) => `<td><input class="input sm" data-k="${esc(c)}" value="${esc(r.vals[c] || '')}" maxlength="12"></td>`).join('')}<td><button type="button" class="btn sm danger" data-del="${i}" title="Remove row">✕</button></td></tr>`).join('')}
    </tbody></table>` : '<p class="muted small" style="margin:4px 0 8px">No size chart. Press “Add row” to make one (Length, Chest, Shoulder…).</p>';
  const m = modal({
    title: `Website details — ${p.name}`, size: 'wide',
    body: `<p class="muted small" style="margin-top:0">Shown on the website for every size and colour of ${esc(p.name)}. Name, price, sizes, colours, stock and pictures come from Velanzo by themselves.</p>
      <form id="wdForm" class="form-grid">
        <label class="field full">Description<textarea class="input" name="description" rows="4" maxlength="2000" placeholder="Shown on the product page">${esc(w.description || '')}</textarea></label>
        <label class="field">Fit / subtitle<input class="input" name="fit" maxlength="60" placeholder="Regular Fit" value="${esc(w.fit || '')}"></label>
        <label class="field">Department<input class="input" name="dept" maxlength="20" placeholder="MEN" value="${esc(w.dept || '')}"></label>
        <label class="field">Badge<select class="input" name="badge">${options([['', 'None'], ['new', 'New arrival'], ['sale', 'Sale']], w.badge || '')}</select></label>
        <label class="field">Compare-at price (was)<input class="input" name="compare_at" type="number" min="0" step="1" placeholder="Higher than the price" value="${w.compare_at || ''}"><span class="muted small">Above the price shows a “Save X%” badge.</span></label>
        <div class="field full"><b>Size chart</b> <span class="muted small">(optional, inches — columns are this item's sizes)</span>
          <div class="sc-wrap" id="wdSc">${scHtml()}</div>
          <button type="button" class="btn sm" id="wdAdd">＋ Add row</button></div>
      </form>`,
    footer: '<button class="btn" data-close>Cancel</button><button class="btn primary" id="wdSave">Save</button>',
  });
  const read = () => { m.$$('#wdSc tr[data-r]').forEach((tr) => { const r = sc[+tr.dataset.r]; tr.querySelectorAll('input').forEach((inp) => { if (inp.dataset.k === 'label') r.label = inp.value; else r.vals[inp.dataset.k] = inp.value; }); }); };
  const paint = () => { m.$('#wdSc').innerHTML = scHtml(); };
  m.$('#wdAdd').addEventListener('click', () => { read(); sc.push({ label: '', vals: {} }); paint(); const ins = m.$$('#wdSc tr[data-r]'); ins[ins.length - 1]?.querySelector('input')?.focus(); });
  m.$('#wdSc').addEventListener('click', (e) => { const d = e.target.closest('[data-del]'); if (!d) return; read(); sc.splice(+d.dataset.del, 1); paint(); });
  m.$('#wdSave').addEventListener('click', (e) => busy(e.currentTarget, async () => {
    read();
    const v = formValues(m.$('#wdForm'));
    const chartRows = sc.map((r) => [r.label.trim(), ...cols.map((c) => String(r.vals[c] || '').trim())]).filter((r) => r.some(Boolean));
    await PUT(`/api/products/${p.id}/web`, { ...v, size_chart: chartRows.length ? { headers: ['Description', ...cols], rows: chartRows } : null });
    m.close();
    toast(`Website details saved for ${p.name}${p.online === 1 ? '' : ' — switch on “Show on website” to show it'}`, 'ok', 5000);
    if (typeof Website !== 'undefined' && Website.connected()) Website.updateCatalog().catch(() => {});
    done && done();
  }));
}

View('products/:id', {
  title: 'Item details',
  nav: 'stock',
  allow: () => can('add_items') || can('buy') || isAdmin(),
  async render({ el, params }) {
    const d = await GET('/api/products/' + params.id);
    const p = d.product;
    setTitle(p.name + (variantText(p) ? ` — ${variantText(p)}` : ''));
    const pics = itemPics(p);
    const canItems = can('add_items') || can('buy');
    const online = p.online === 1;
    setActions(`<a class="btn" href="#/stock">← Stock</a>${canItems ? `<button class="btn${online ? ' ok' : ''}" id="webBtn" title="Show this item (every size and colour) on the website">${online ? '✓ On the website' : 'Show on website'}</button>` : ''}${canItems ? '<button class="btn" id="webDetBtn" title="Description, fit, size chart … shown on the website">Website details</button><button class="btn" id="picBtn">Pictures</button><button class="btn ok" id="addStk">＋ Add stock</button>' : ''}<button class="btn" id="adjBtn">Correct stock</button><button class="btn" id="lblBtn">${icon('printer')} Labels</button><button class="btn primary" id="editBtn">Edit</button>`);
    el.innerHTML = `
      ${pics.length ? `<div class="card item-gallery"><img class="ig-main" id="igMain" src="${esc(pics[0])}" alt="">
        ${pics.length > 1 ? `<div class="ig-thumbs">${pics.map((u, i) => `<img src="${esc(u)}" data-pic="${i}" class="${i === 0 ? 'on' : ''}" alt="" loading="lazy">`).join('')}</div>` : ''}</div>`
        : canItems ? '<div class="card item-gallery none"><span class="muted">No pictures yet.</span> <button class="btn sm" id="picBtn2">Add pictures</button></div>' : ''}
      <div class="grid-2" style="margin-top:0">
        <div class="card"><div style="display:flex;gap:18px;flex-wrap:wrap">
          <dl class="kv grow"><dt>Barcode</dt><dd class="mono">${esc(p.barcode)}</dd>${p.article_no ? `<dt>Article number</dt><dd class="mono">${esc(p.article_no)}</dd>` : ''}<dt>Category</dt><dd>${esc(p.category || '—')}</dd><dt>Size</dt><dd>${esc(p.size || '—')}</dd><dt>Colour</dt><dd>${esc(p.color || '—')}</dd>
            <dt>Cost price</dt><dd>${money(p.cost_price)}</dd><dt>Sale price</dt><dd><b>${money(p.sale_price)}</b></dd>
            <dt>Profit per piece</dt><dd>${money(p.sale_price - p.cost_price)} ${p.sale_price ? `<span class="muted">(${Math.round(((p.sale_price - p.cost_price) / p.sale_price) * 100)}%)</span>` : ''}</dd>
            <dt>Total sold</dt><dd>${d.sold} pieces</dd>${(() => { let w = null; try { w = JSON.parse(p.web || 'null'); } catch { /* none */ } return w && (w.description || w.fit || w.size_chart) ? `<dt>On the website</dt><dd>${esc([w.fit, w.dept, w.badge === 'new' ? 'New arrival' : w.badge === 'sale' ? 'Sale' : '', w.compare_at ? `was ${money(w.compare_at)}` : '', w.size_chart ? 'size chart' : ''].filter(Boolean).join(' · ') || 'description')}</dd>` : ''; })()}<dt>Status</dt><dd>${p.active ? '<span class="pill ok">In use</span>' : '<span class="pill">Hidden</span>'}</dd></dl>
          <div>${labelPreviewHtml(p)}</div></div></div>
        <div class="card flush"><div style="padding:18px 18px 0"><h3>Stock now</h3></div><table class="tbl"><thead><tr><th>Location</th><th class="r">Pieces</th></tr></thead><tbody>
          ${d.stock.map((s) => `<tr><td>${esc(s.name)} <span class="pill">${s.type}</span></td><td class="r ${qtyClass(s.qty)}"><b>${s.qty}</b></td></tr>`).join('')}</tbody>
          <tfoot><tr><td>Total</td><td class="r">${d.stock.reduce((a, s) => a + s.qty, 0)}</td></tr></tfoot></table></div>
      </div>
      <div class="card flush" style="margin-top:16px"><div style="padding:18px 18px 0"><h3>History — where this item moved</h3></div>
        ${d.movements.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>Date & time</th><th>What</th><th>Location</th><th class="r">Change</th><th>Reference</th><th>By</th><th>Note</th></tr></thead><tbody>
        ${d.movements.map((mv) => `<tr><td class="nowrap">${esc(fmtDT(mv.created_at))}</td><td>${esc(MOVE_NAMES[mv.type] || mv.type)}</td><td>${esc(mv.location_name)}</td>
          <td class="r"><b class="${mv.qty < 0 ? 'neg' : 'plus'}">${mv.qty > 0 ? '+' : ''}${mv.qty}</b></td>
          <td>${mv.ref_no ? (mv.ref_type === 'purchase' ? `<a href="#/purchases/${mv.ref_id}">${esc(mv.ref_no)}</a>` : mv.ref_type === 'dispatch' ? `<a href="#/dispatch/${mv.ref_id}">${esc(mv.ref_no)}</a>` : `<a href="#" data-bill="${mv.ref_id}">${esc(mv.ref_no)}</a>`) : ''}</td>
          <td>${esc(mv.user_name || '')}</td><td class="muted">${esc(mv.note || '')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No movements yet.</div>'}
      </div>`;
    el.addEventListener('click', (e) => { const b = e.target.closest('[data-bill]'); if (b) { e.preventDefault(); showBill(+b.dataset.bill); } });
    $('#editBtn').addEventListener('click', () => openEditProduct(p, () => router()));
    const pick = async () => { if (await managePictures(p)) router(); };
    $('#webBtn')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (online && !(await confirmBox(`Take ${p.name} (every size and colour) off the website?`, { ok: 'Take it off' }))) return;
      await PUT(`/api/products/${p.id}/online`, { on: !online });
      toast(online ? `${p.name} will be hidden on the website` : `${p.name} will be shown on the website${pics.length ? '' : ' — add pictures so customers can see it'}`, 'ok', 5000);
      if (typeof Website !== 'undefined' && Website.connected()) Website.updateCatalog().catch(() => {});
      router();
    }));
    $('#webDetBtn')?.addEventListener('click', () => openWebDetails(p, () => router()));
    $('#picBtn')?.addEventListener('click', pick);
    $('#picBtn2', el)?.addEventListener('click', pick);
    $('.ig-thumbs', el)?.addEventListener('click', (e) => {
      const t = e.target.closest('[data-pic]');
      if (!t) return;
      $('#igMain', el).src = pics[+t.dataset.pic];
      $$('.ig-thumbs img', el).forEach((x) => x.classList.toggle('on', x === t));
    });
    $('#addStk')?.addEventListener('click', async () => {
      const rows = (await GET('/api/stock', { q: p.name, zero: 1, hidden: 1 })).rows;
      openAddStock(rows.find((r) => r.id === p.id) || { ...p, qty: null }, null, () => router(), rows);
    });
    $('#adjBtn').addEventListener('click', () => openAdjust(p, isAdmin() ? null : App.user.location_id, () => router()));
    $('#lblBtn').addEventListener('click', () => { addToLabelQueue([{ product: p, copies: 1 }]); go('labels'); });
  },
});
