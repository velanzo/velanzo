'use strict';
// Products (like the website's admin panel) and their variants.
//   Stock ▸ Products: one row or card per product — its picture, price, variants and pieces.
//   A product's page: its pictures, its website settings, and its variants (one per size × colour) with their stock.
//   The product form has everything the website's admin panel has: name, category, fit, department, badge, price,
//   compare-at price, description, sizes, size chart, colours with their colour codes, sort position.
//   Stock ▸ Product variants is the Stock page (one row per size and colour).

const tplPics = (t) => (Array.isArray(t.images) ? t.images : []);
const priceText = (a, b) => (a == null ? '—' : a === b || b == null ? money(a) : `${money(a)} – ${money(b)}`);
const TPL_VIEW_KEY = 'vz_products_view';

View('products', {
  title: 'Products',
  nav: 'stock',
  async render({ el }) {
    const canItems = can('add_items') || can('buy');
    const meta = await GET('/api/product-meta');
    let view = 'board';
    try { view = localStorage.getItem(TPL_VIEW_KEY) === 'list' ? 'list' : 'board'; } catch { /* default */ }
    const st = { q: '', category: '', online: false, hidden: false };
    setActions(`<a class="btn" href="#/stock">${icon('box')} Product variants</a>${canItems ? `<button class="btn primary" id="newTpl">${icon('plus')} New product</button>` : ''}`);
    el.innerHTML = `<div class="toolbar">
        <input class="input search" id="q" placeholder="Search by name, article no., barcode, colour…" autofocus>
        <select class="input" id="cat">${options(meta.categories, '', { blank: 'All categories' })}</select>
        <label class="check"><input type="checkbox" id="onl"> On the website only</label>
        <label class="check"><input type="checkbox" id="hid"> Hidden too</label>
        <div class="seg" role="group" aria-label="View"><button type="button" data-view="list" class="${view === 'list' ? 'on' : ''}">List</button><button type="button" data-view="board" class="${view === 'board' ? 'on' : ''}">Board</button></div>
      </div><div id="list"><div class="card"><div class="loading">Loading…</div></div></div>`;
    let rows = [];
    async function load() {
      rows = await GET('/api/templates', { q: st.q, category: st.category, online: st.online ? 1 : '', hidden: st.hidden ? 1 : '' });
      if (!el.isConnected) return;
      if (!rows.length) { $('#list', el).innerHTML = `<div class="card empty">${st.q || st.category ? 'No products match.' : `No products yet.${canItems ? ' Press <b>New product</b>.' : ''}`}</div>`; return; }
      $('#list', el).innerHTML = view === 'board'
        ? `<div class="item-board">${rows.map((t) => `<div class="item-card click" data-tpl="${t.id}">
            <div class="ic-pic">${tplPics(t)[0] ? `<img src="${esc(tplPics(t)[0])}" alt="" loading="lazy">` : `<span class="ic-nopic">${icon('box')}</span>`}<span class="ic-total ${qtyClass(t.pieces)}">${t.pieces}</span>${t.online === 1 ? '<span class="ic-online">Online</span>' : ''}</div>
            <div class="ic-body"><b title="${esc(t.name)}">${esc(t.name)}</b><div class="muted small">${esc([t.category, t.web?.fit].filter(Boolean).join(' · ') || ' ')}</div>
              <div class="ic-price">${priceText(t.price_min, t.price_max)}</div>
              <div class="muted small">${t.variants} variant${t.variants === 1 ? '' : 's'}${t.colors.length ? ` · ${t.colors.map((c) => esc(c.name)).join(', ')}` : ''}</div></div></div>`).join('')}</div>`
        : `<div class="card flush"><div class="table-wrap"><table class="tbl stock-tbl"><thead><tr><th></th><th>Product</th><th>Category</th><th>Article no.</th><th class="r">Price</th><th class="r">Variants</th><th class="r">Pieces</th><th>Website</th></tr></thead><tbody>
            ${rows.map((t) => `<tr class="click" data-tpl="${t.id}"><td class="thumb-cell">${thumbHtml(tplPics(t)[0])}</td><td><b>${esc(t.name)}</b>${t.active ? '' : ' <span class="pill">hidden</span>'}<div class="muted small">${esc([t.sizes.join(', '), t.colors.map((c) => c.name).join(', ')].filter(Boolean).join(' · '))}</div></td>
              <td>${esc(t.category || '')}</td><td class="mono small">${esc(t.article_no || '')}</td><td class="r nowrap">${priceText(t.price_min, t.price_max)}</td><td class="r">${t.variants}</td><td class="r ${qtyClass(t.pieces)}"><b>${t.pieces}</b></td>
              <td>${t.online === 1 ? '<span class="pill blue">Online</span>' : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table></div></div>`;
    }
    $('#list', el).addEventListener('click', (e) => { const r = e.target.closest('[data-tpl]'); if (r) go('product/' + r.dataset.tpl); });
    let t;
    $('#q', el).addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { st.q = e.target.value.trim(); load(); }, 250); });
    $('#cat', el).addEventListener('change', (e) => { st.category = e.target.value; load(); });
    $('#onl', el).addEventListener('change', (e) => { st.online = e.target.checked; load(); });
    $('#hid', el).addEventListener('change', (e) => { st.hidden = e.target.checked; load(); });
    $$('[data-view]', el).forEach((b) => b.addEventListener('click', () => {
      view = b.dataset.view;
      try { localStorage.setItem(TPL_VIEW_KEY, view); } catch { /* ignore */ }
      $$('[data-view]', el).forEach((x) => x.classList.toggle('on', x === b));
      load();
    }));
    $('#newTpl')?.addEventListener('click', async () => { const r = await openTemplateForm(null); if (r) go('product/' + r.product.id); });
    await load();
  },
});

View('product/:id', {
  title: 'Product',
  nav: 'stock',
  async render({ el, params }) {
    const d = await GET('/api/templates/' + params.id);
    const t = d.product, canItems = can('add_items') || can('buy');
    const pics = tplPics(t), w = t.web || {};
    setTitle(t.name);
    const online = t.online === 1;
    setActions(`<a class="btn" href="#/products">← Products</a>${canItems ? `<button class="btn${online ? ' ok' : ''}" id="webBtn" title="Show this product (every size and colour) on the website">${online ? '✓ On the website' : 'Show on website'}</button>
      <button class="btn" id="picBtn">Pictures</button><button class="btn" id="varBtn">＋ Variant</button><button class="btn primary" id="editBtn">Edit product</button>` : ''}`);
    const multi = d.locations.length > 1;
    const total = d.variants.reduce((a, v) => a + v.total, 0);
    el.innerHTML = `
      <div class="grid-2" style="margin-top:0">
        <div class="card">${pics.length ? `<div class="item-gallery" style="margin:0"><img class="ig-main" id="igMain" src="${esc(pics[0])}" alt="">
            ${pics.length > 1 ? `<div class="ig-thumbs">${pics.map((u, i) => `<img src="${esc(u)}" data-pic="${i}" class="${i === 0 ? 'on' : ''}" title="${esc(t.image_colors[i] || 'All colours')}" alt="" loading="lazy">`).join('')}</div>` : ''}</div>`
          : `<div class="item-gallery none" style="margin:0"><span class="muted">No pictures yet.</span>${canItems ? ' <button class="btn sm" id="picBtn2">Add pictures</button>' : ''}</div>`}</div>
        <div class="card"><h3 class="sec-h">${icon('box')} In Velanzo</h3><dl class="kv">
          <dt>Category</dt><dd>${esc(t.category || '—')}</dd>${t.article_no ? `<dt>Article no.</dt><dd class="mono">${esc(t.article_no)}</dd>` : ''}
          <dt>Price</dt><dd><b>${money(t.sale_price)}</b>${d.variants.some((v) => v.sale_price !== t.sale_price) ? ' <span class="muted small">(some variants have their own price)</span>' : ''}</dd>
          ${t.cost_price != null && canSeeCost() ? `<dt>Cost price</dt><dd>${money(t.cost_price)}${t.sale_price ? ` <span class="muted small">· profit ${money(t.sale_price - t.cost_price)} a piece</span>` : ''}</dd>` : ''}
          <dt>Sizes</dt><dd>${esc(t.sizes.join(', ') || '—')}</dd>
          <dt>Colours</dt><dd>${t.colors.length ? t.colors.map((c) => `<span class="swatch" style="background:${esc(c.hex || '#ddd')}"></span>${esc(c.name)}`).join(' &nbsp; ') : '—'}</dd>
          <dt>Pieces</dt><dd><b>${total}</b> · ${d.sold} sold</dd>
          <dt>Status</dt><dd>${t.active ? '<span class="pill ok">In use</span>' : '<span class="pill">Hidden</span>'}</dd>
        </dl></div>
      </div>
      <div class="card web-card" style="margin-top:16px"><h3 class="sec-h">${icon('cart')} On the website</h3><dl class="kv">
          <dt>Shown</dt><dd>${online ? '<span class="pill blue">Shown on the website</span>' : '<span class="muted">Not on the website</span>'}${t.web_id ? ' <span class="muted small">(linked)</span>' : ''}</dd>
          <dt>Price</dt><dd><b>${money(Number(w.online_price) > 0 ? w.online_price : t.sale_price)}</b>${Number(w.online_price) > 0 ? ' <span class="pill blue" title="Its own price on the website">online price</span>' : ''}${w.compare_at ? ` <s class="muted">${money(w.compare_at)}</s> <span class="pill">Save ${Math.round((1 - (Number(w.online_price) > 0 ? w.online_price : t.sale_price) / w.compare_at) * 100)}%</span>` : ''}</dd>
          <dt>Fit</dt><dd>${esc(w.fit || '—')}</dd><dt>Department</dt><dd>${esc(w.dept || '—')}</dd>
          <dt>Badge</dt><dd>${w.badge ? `<span class="pill">${esc(w.badge === 'new' ? 'New' : 'Sale')}</span>` : '—'}</dd>
          <dt>Sort position</dt><dd>${t.position || 0}</dd>
          <dt>Description</dt><dd style="white-space:pre-line">${esc(w.description || '—')}</dd>
        </dl></div>
      ${w.size_chart ? `<div class="card flush" style="margin-top:16px"><div style="padding:16px 18px 0"><h3>Size chart <span class="muted small">(inches)</span></h3></div><div class="table-wrap"><table class="tbl"><thead><tr>${w.size_chart.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>
        ${w.size_chart.rows.map((r) => `<tr>${r.map((c, i) => `<td${i ? ' class="r"' : ''}>${i ? esc(c) : `<b>${esc(c)}</b>`}</td>`).join('')}</tr>`).join('')}</tbody></table></div></div>` : ''}
      <div class="card flush" style="margin-top:16px" id="varCard"></div>`;
    // the variants: their price in the shop and on the website, and their pieces at each place;
    // "Edit stock" makes these cells editable right here, saved together
    const tOnline = Number(w.online_price) > 0 ? Number(w.online_price) : null;
    const webPriceOf = (v) => (v.online_price > 0 ? v.online_price : tOnline ?? v.sale_price);
    const canStock = can('correct_stock');
    const mayCount = (l) => canStock && (isAdmin() || l.id === App.user.location_id);
    let editing = false;
    const paintVariants = () => {
      const card = $('#varCard', el);
      card.innerHTML = `<div style="padding:16px 18px 0;display:flex;align-items:center;gap:10px;flex-wrap:wrap"><h3 class="grow" style="margin:0">Variants (${d.variants.length})</h3>
        ${editing ? '<span class="muted small">Change the numbers, then Save.</span><button class="btn sm" id="veCancel">Cancel</button><button class="btn sm primary" id="veSave">✓ Save</button>'
          : `${canItems || canStock ? `<button class="btn sm" id="veEdit">${icon('file')} Edit stock</button>` : ''}${canItems ? '<button class="btn sm ok" id="addStk">＋ Add stock</button>' : ''}`}</div>
        <div class="table-wrap"><table class="tbl var-tbl${editing ? ' editing' : ''}"><thead><tr><th>Colour</th><th>Size</th><th>Barcode</th><th class="r">Price</th><th class="r" title="The price on the website (empty: the product's online price, or the price)">Online price</th>${d.locations.map((l) => `<th class="r">${esc(l.name)}</th>`).join('')}${multi ? '<th class="r">Total</th>' : ''}${canItems && !editing ? '<th></th>' : ''}</tr></thead><tbody>
          ${d.variants.map((v) => `<tr class="${editing ? '' : 'click'}${v.active ? '' : ' void'}" data-var="${v.id}"><td>${esc(v.color || '—')}</td><td><b>${esc(v.size || '—')}</b></td><td class="mono small">${esc(v.barcode)}</td>
            <td class="r nowrap">${editing && canItems ? `<input class="input sm num ve" data-k="sale_price" value="${esc(v.sale_price)}" inputmode="decimal">` : `${money(v.sale_price)}${v.sale_price !== t.sale_price ? ' <span class="pill" title="This variant has its own price">own</span>' : ''}`}</td>
            <td class="r nowrap">${editing && canItems ? `<input class="input sm num ve" data-k="online_price" value="${esc(v.online_price ?? '')}" placeholder="${esc(webPriceOf({ ...v, online_price: null }))}" inputmode="decimal">`
              : v.online_price > 0 ? `<b>${money(v.online_price)}</b>` : `<span class="muted">${money(webPriceOf(v))}</span>`}</td>
            ${d.locations.map((l) => { const q = v.qty[l.id] || 0; return editing && mayCount(l) ? `<td class="r"><input class="input sm num ve" data-k="qty" data-loc="${l.id}" value="${q}" inputmode="numeric"></td>` : `<td class="r ${qtyClass(q)}">${q}</td>`; }).join('')}
            ${multi ? `<td class="r"><b>${v.total}</b></td>` : ''}${canItems && !editing ? `<td class="c">${v.active ? `<button class="icon-btn" data-rmvar="${v.id}" title="Remove this variant">✕</button>` : '<span class="pill">hidden</span>'}</td>` : ''}</tr>`).join('')}
        </tbody></table></div>`;
      $('#veEdit', card)?.addEventListener('click', () => { editing = true; paintVariants(); $('.ve', card)?.focus(); });
      $('#veCancel', card)?.addEventListener('click', () => { editing = false; paintVariants(); });
      $('#addStk', card)?.addEventListener('click', async () => {
        const rows = (await GET('/api/stock', { q: t.name, zero: 1, hidden: 1 })).rows.filter((r) => d.variants.some((v) => v.id === r.id));
        if (rows.length) openAddStock(rows[0], null, () => router(), rows, { all: true });
      });
      $('#veSave', card)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const changes = [];
        let pieces = 0;
        for (const tr of $$('tr[data-var]', card)) {
          const v = d.variants.find((x) => x.id === Number(tr.dataset.var));
          const c = { id: v.id };
          const pr = $('[data-k=sale_price]', tr), on = $('[data-k=online_price]', tr);
          if (pr && pr.value.trim() !== '' && Number(pr.value) !== v.sale_price) c.sale_price = pr.value.trim();
          if (on && (on.value.trim() === '' ? v.online_price != null : Number(on.value) !== v.online_price)) c.online_price = on.value.trim();
          for (const q of $$('[data-k=qty]', tr)) {
            const now = v.qty[q.dataset.loc] || 0;
            if (q.value.trim() !== '' && Number(q.value) !== now) { (c.qty ||= {})[q.dataset.loc] = q.value.trim(); pieces += Math.abs(Number(q.value) - now); }
          }
          if (Object.keys(c).length > 1) changes.push(c);
        }
        if (!changes.length) { editing = false; return paintVariants(); }
        if (pieces >= 10 && !(await confirmBox(`This changes the stock by ${pieces} pieces in all. It is noted in each variant's history (and big changes show on Attention).`, { title: 'Save stock changes', ok: 'Save' }))) return;
        const r = await POST(`/api/templates/${t.id}/variants/edit`, { changes });
        ProductCache.invalidate();
        toast(`Saved${r.prices ? ` — ${r.prices} price${r.prices === 1 ? '' : 's'}` : ''}${r.counts ? `${r.prices ? ',' : ' —'} ${r.counts} count${r.counts === 1 ? '' : 's'}` : ''}`, 'ok');
        after();
      }));
      // Enter goes to the next box
      card.addEventListener('keydown', (ev) => { if (ev.key !== 'Enter' || !ev.target.classList.contains('ve')) return; ev.preventDefault(); const all = $$('.ve', card); all[all.indexOf(ev.target) + 1]?.focus(); });
    };
    paintVariants();
    el.addEventListener('click', (e) => {
      const rm = e.target.closest('[data-rmvar]');
      if (rm) {
        e.stopPropagation();
        const v = d.variants.find((x) => x.id === Number(rm.dataset.rmvar));
        const what = `${t.name} ${variantText(v)}`.trim();
        (async () => {
          if (!(await confirmBox(`Remove ${what}?\n\nIf it was never sold, bought or sent it is deleted${v.total ? ` (its ${v.total} pieces are taken out of stock)` : ''}. Otherwise it is hidden, so old bills still show it.`, { title: 'Remove variant', ok: 'Remove', danger: true }))) return;
          const r = await busy(rm, () => DEL(`/api/templates/${t.id}/variants/${v.id}`));
          if (!r) return;
          ProductCache.invalidate();
          toast(r.deleted ? `${what} removed` : `${what} is hidden (${r.why})`, 'ok', 5000);
          after();
        })();
        return;
      }
      const v = e.target.closest('[data-var]'); if (v && !editing && !e.target.closest('input')) return go('products/' + v.dataset.var);
      const th = e.target.closest('[data-pic]');
      if (th) { $('#igMain', el).src = pics[+th.dataset.pic]; $$('.ig-thumbs img', el).forEach((x) => x.classList.toggle('on', x === th)); }
    });
    const after = () => { if (typeof Website !== 'undefined' && Website.connected()) Website.updateCatalog().catch(() => {}); router(); };
    $('#editBtn')?.addEventListener('click', async () => { if (await openTemplateForm(t, d.variants)) after(); });
    const pick = async () => { if (await manageTemplatePictures(t)) after(); };
    $('#picBtn')?.addEventListener('click', pick);
    $('#picBtn2', el)?.addEventListener('click', pick);
    $('#webBtn')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (online && !(await confirmBox(`Take ${t.name} off the website?`, { ok: 'Take it off' }))) return;
      await PUT(`/api/templates/${t.id}/online`, { on: !online });
      toast(online ? `${t.name} will be hidden on the website` : `${t.name} will be shown on the website${pics.length ? '' : ' — add pictures so customers can see it'}`, 'ok', 5000);
      after();
    }));
    $('#varBtn')?.addEventListener('click', async () => {
      const m = modal({
        title: `New variant of ${t.name}`,
        body: `<div class="form-grid"><label class="field">Size<input class="input" name="size" list="tvSizes"></label><label class="field">Colour<input class="input" name="color" list="tvCols"></label>
          <label class="field">Price<input class="input num" name="sale_price" inputmode="decimal" placeholder="${esc(t.sale_price)}"><span class="hint">Empty: the product's price</span></label>
          <label class="field">Barcode<input class="input mono" name="barcode" placeholder="made by Velanzo"></label></div>
          <datalist id="tvSizes">${t.sizes.map((s) => `<option value="${esc(s)}">`).join('')}</datalist><datalist id="tvCols">${t.colors.map((c) => `<option value="${esc(c.name)}">`).join('')}</datalist>`,
        footer: '<button class="btn" data-close>Cancel</button><button class="btn primary" id="tvGo">Add variant</button>',
      });
      const b = m.$('#tvGo');
      b.addEventListener('click', () => busy(b, async () => { const v = await POST(`/api/templates/${t.id}/variants`, formValues(m.el)); ProductCache.invalidate(); m.close(); toast(`Variant ${variantText(v)} added (barcode ${v.barcode})`, 'ok'); after(); }));
    });
  },
});

// ---------- The product form: everything the website's admin panel has ----------
// → the saved product ({ product, made }) or null
function openTemplateForm(t, variants = []) {
  return new Promise((resolve) => {
    let saved = null;
    const w = (t && t.web) || {};
    let colors = t ? t.colors.map((c) => ({ ...c })) : [];
    const sizesOf = () => (m.$('[name=sizes]').value || '').split(',').map((s) => s.trim()).filter(Boolean);
    let chart = w.size_chart ? w.size_chart.rows.map((r) => ({ label: r[0] || '', vals: Object.fromEntries(w.size_chart.headers.slice(1).map((h, i) => [h, r[i + 1] || ''])) })) : [];
    const m = modal({
      title: t ? `Edit product: ${t.name}` : 'New product', size: 'wide',
      body: `<form id="tf" class="form-grid" autocomplete="off">
        <div class="full tf-sec"><h3>${icon('box')} In Velanzo</h3><span class="muted small">The shop: barcodes, stock, prices, cost and profit.</span></div>
        <label class="field full">Name *<input class="input" name="name" maxlength="120" value="${esc(t?.name || '')}" required><span class="hint">Every variant has this name (also on the website).</span></label>
        <label class="field">Category<input class="input" name="category" maxlength="60" list="tfCats" value="${esc(t?.category || '')}"></label>
        <label class="field">Article no.<input class="input mono" name="article_no" maxlength="40" value="${esc(t?.article_no || '')}" placeholder="the style code, printed on labels"></label>
        <label class="field">Price (${esc(App.settings.currency || 'Rs')}) *<input class="input num" name="sale_price" inputmode="decimal" value="${esc(t ? t.sale_price : '')}" required>
          <span class="hint">${t && variants.some((v) => v.sale_price !== t.sale_price) ? 'Variants with their own price keep it. ' : ''}Also the website's price.</span></label>
        ${canSeeCost() ? `<label class="field">Cost price<input class="input num" name="cost_price" inputmode="decimal" value="${esc(t?.cost_price ?? '')}"><span class="hint">Only in Velanzo (profit). Never on the website.</span></label>` : ''}
        <label class="field full">Sizes (comma separated)<input class="input" name="sizes" value="${esc(t ? t.sizes.join(', ') : 'S, M, L, XL, XXL')}" placeholder="S, M, L, XL, XXL">
          <span class="hint">Every size × colour becomes a variant with its own barcode. Taking a size off the list never deletes a variant.</span></label>
        <div class="field full"><b>Colours</b> <span class="muted small">(the colour code is the swatch on the website)</span><div id="tfCols" class="tf-cols"></div><button type="button" class="btn sm" id="tfColAdd">＋ Add colour</button></div>
        <label class="check full"><input type="checkbox" name="active" ${!t || t.active ? 'checked' : ''}> In use (untick to hide the product and its variants in Velanzo)</label>

        <div class="full tf-sec web"><h3>${icon('cart')} On the website</h3><span class="muted small">What customers see. Nothing here changes stock, prices or bills in Velanzo.</span></div>
        <label class="check full"><input type="checkbox" name="online" ${t?.online === 1 ? 'checked' : ''}> Show on the website</label>
        <label class="field">Fit / subtitle<input class="input" name="fit" maxlength="60" value="${esc(w.fit || '')}" placeholder="Regular Fit"></label>
        <label class="field">Department<input class="input" name="dept" maxlength="20" value="${esc(w.dept || (t ? '' : 'MEN'))}" placeholder="MEN"></label>
        <label class="field">Badge<select class="input" name="badge">${options([['', 'None'], ['new', 'New'], ['sale', 'Sale']], w.badge || '')}</select></label>
        <label class="field">Online price<input class="input num" name="online_price" inputmode="decimal" value="${esc(w.online_price || '')}" placeholder="${esc(t ? t.sale_price : 'the shop price')}"><span class="hint">The price on the website. Empty: the shop's price. A variant can have its own (Edit stock).</span></label>
        <label class="field">Compare-at price<input class="input num" name="compare_at" inputmode="decimal" value="${esc(w.compare_at || '')}" placeholder="Higher than the price"><span class="hint">Above the price: the website shows “Save X%”.</span></label>
        <label class="field">Sort position<input class="input num" name="position" inputmode="numeric" value="${esc(t?.position ?? 0)}"><span class="hint">Lower comes first on the website.</span></label>
        <label class="field full">Description<textarea class="input" name="description" rows="3" maxlength="2000" placeholder="Shown on the product page">${esc(w.description || '')}</textarea></label>
        <div class="field full"><b>Size chart</b> <span class="muted small">(optional, inches — the columns are the sizes above)</span><div class="sc-wrap" id="tfSc"></div><button type="button" class="btn sm" id="tfScAdd">＋ Add row</button></div>
      </form><datalist id="tfCats"></datalist>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="tfSave">${t ? 'Save product' : 'Make the product'}</button>`,
      onClose: () => resolve(saved),
    });
    GET('/api/product-meta').then((meta) => { m.$('#tfCats').innerHTML = meta.categories.map((c) => `<option value="${esc(c)}">`).join(''); }).catch(() => {});
    // size chart: one row per measurement, a column per size
    const readChart = () => m.$$('#tfSc tr[data-r]').forEach((tr) => { const r = chart[+tr.dataset.r]; tr.querySelectorAll('input').forEach((i) => { if (i.dataset.k === '#') r.label = i.value; else r.vals[i.dataset.k] = i.value; }); });
    const paintChart = () => {
      const cols = sizesOf().length ? sizesOf() : ['Size'];
      m.$('#tfSc').innerHTML = chart.length ? `<table class="tbl sc-tbl"><thead><tr><th>Description</th>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}<th></th></tr></thead><tbody>
        ${chart.map((r, i) => `<tr data-r="${i}"><td><input class="input sm" data-k="#" value="${esc(r.label)}" placeholder="e.g. Chest" maxlength="40"></td>${cols.map((c) => `<td><input class="input sm num" data-k="${esc(c)}" value="${esc(r.vals[c] || '')}" maxlength="10"></td>`).join('')}<td><button type="button" class="icon-btn" data-scdel="${i}" title="Remove this row">✕</button></td></tr>`).join('')}</tbody></table>`
        : '<p class="muted small" style="margin:4px 0 8px">No size chart. “Add row” makes one (Length, Chest, Shoulder, Sleeve…).</p>';
    };
    m.$('#tfScAdd').addEventListener('click', () => { readChart(); chart.push({ label: '', vals: {} }); paintChart(); m.$$('#tfSc tr[data-r]').pop()?.querySelector('input')?.focus(); });
    m.$('#tfSc').addEventListener('click', (e) => { const b = e.target.closest('[data-scdel]'); if (b) { readChart(); chart.splice(+b.dataset.scdel, 1); paintChart(); } });
    m.$('[name=sizes]').addEventListener('change', () => { readChart(); paintChart(); });
    // colours: a name and its colour code (the swatch on the website)
    const readCols = () => m.$$('#tfCols [data-c]').forEach((row) => { const c = colors[+row.dataset.c]; c.name = row.querySelector('[data-f=name]').value.trim(); c.hex = row.querySelector('[data-f=hex]').value; });
    const paintCols = () => {
      m.$('#tfCols').innerHTML = colors.map((c, i) => `<div class="tf-col" data-c="${i}"><input type="color" data-f="hex" value="${esc(c.hex || '#999999')}" title="Colour code"><input class="input" data-f="name" value="${esc(c.name)}" placeholder="e.g. Black" maxlength="40"><button type="button" class="icon-btn" data-cdel="${i}" title="Remove">✕</button></div>`).join('')
        || '<p class="muted small" style="margin:4px 0 8px">No colours: one variant per size.</p>';
    };
    m.$('#tfColAdd').addEventListener('click', () => { readCols(); colors.push({ name: '', hex: '#999999' }); paintCols(); m.$$('#tfCols [data-f=name]').pop()?.focus(); });
    m.$('#tfCols').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cdel]'); if (!b) return;
      readCols();
      const c = colors[+b.dataset.cdel];
      if (t && variants.some((v) => (v.color || '').toLowerCase() === c.name.toLowerCase())) toast(`${c.name} stays on the variants that have it (variants are never deleted here)`, 'warn', 5000);
      colors.splice(+b.dataset.cdel, 1); paintCols();
    });
    paintChart(); paintCols();
    const b = m.$('#tfSave');
    b.addEventListener('click', () => busy(b, async () => {
      readChart(); readCols();
      const v = formValues(m.$('#tf'));
      if (!v.name) throw new Error('Type the product name');
      if (!(Number(v.sale_price) >= 0) || v.sale_price === '') throw new Error('Type the price');
      const cols = sizesOf().length ? sizesOf() : ['Size'];
      const rows = chart.map((r) => [r.label.trim(), ...cols.map((c) => String(r.vals[c] || '').trim())]).filter((r) => r.some(Boolean));
      const body = {
        name: v.name, category: v.category, article_no: v.article_no, sale_price: v.sale_price, position: v.position, active: v.active,
        sizes: sizesOf(), colors: colors.filter((c) => c.name),
        web: { description: v.description, fit: v.fit, dept: v.dept, badge: v.badge, compare_at: v.compare_at, online_price: v.online_price, size_chart: rows.length ? { headers: ['Description', ...cols], rows } : null },
      };
      if (canSeeCost()) body.cost_price = v.cost_price;
      const r = t ? await PUT('/api/templates/' + t.id, body) : await POST('/api/templates', body);
      if ((t?.online === 1) !== !!v.online && (t || v.online)) r.product.online = (await PUT(`/api/templates/${r.product.id}/online`, { on: !!v.online })).on ? 1 : 0;
      ProductCache.invalidate();
      saved = r; m.close();
      toast(`${t ? 'Saved' : 'Product made'}${r.made ? ` — ${r.made} new variant${r.made === 1 ? '' : 's'} with ${r.made === 1 ? 'its' : 'their'} barcode` : ''}`, 'ok', 5000);
    }));
  });
}

// ---------- Pictures of a product: several, the first ones for all colours, others for one colour ----------
function manageTemplatePictures(t) {
  return new Promise((resolve) => {
    let pics = tplPics(t).map((u, i) => ({ u, c: t.image_colors[i] || '' })), saved = false, uploading = 0;
    const cols = t.colors.map((c) => c.name);
    const m = modal({
      title: `Pictures: ${t.name}`, size: 'wide',
      body: `<p class="muted" style="margin:0 0 10px">The first picture is the main one. Choose a colour under a picture when it shows that colour: on the website it replaces the main pictures when that colour is chosen. Click ★ to move a picture first.</p>
        <div class="pic-grid" id="picGrid"></div><input type="file" id="picFile" accept="image/*" multiple hidden>`,
      footer: '<button class="btn" data-close>Cancel</button><button class="btn primary" id="picSave">Save pictures</button>',
      onClose: () => resolve(saved),
    });
    const paint = () => {
      m.$('#picGrid').innerHTML = pics.map((p, i) => `<div class="pic-wrap"><div class="pic${i === 0 ? ' main' : ''}"><img src="${esc(p.u)}" alt="">
          ${i === 0 ? '<span class="pic-main">Main</span>' : `<button type="button" class="pic-star" data-main="${i}" title="Move first">★</button>`}
          <button type="button" class="pic-x" data-rm="${i}" title="Remove">✕</button></div>
          ${cols.length ? `<select class="input sm" data-col="${i}">${options([['', 'All colours'], ...cols.map((c) => [c, c])], p.c)}</select>` : ''}</div>`).join('')
        + `${uploading ? `<div class="pic up"><small>Uploading ${uploading}…</small></div>` : ''}<button type="button" class="pic add" id="picAdd">${icon('plus')}<span>Add pictures</span></button>`;
      m.$('#picAdd').addEventListener('click', () => m.$('#picFile').click());
    };
    m.$('#picGrid').addEventListener('click', (e) => {
      const mn = e.target.closest('[data-main]'), rm = e.target.closest('[data-rm]');
      if (mn) { const [x] = pics.splice(+mn.dataset.main, 1); pics.unshift(x); paint(); }
      if (rm) { pics.splice(+rm.dataset.rm, 1); paint(); }
    });
    m.$('#picGrid').addEventListener('change', (e) => { const s = e.target.closest('[data-col]'); if (s) pics[+s.dataset.col].c = s.value; });
    m.$('#picFile').addEventListener('change', async (e) => {
      const files = [...e.target.files].slice(0, 30 - pics.length);
      e.target.value = '';
      uploading += files.length; paint();
      for (const f of files) {
        try { pics.push({ u: await Cloud.uploadImage(await shrinkImage(f)), c: '' }); } catch (err) { toast(err.message, 'error', 7000); }
        uploading--; paint();
      }
    });
    const save = m.$('#picSave');
    save.addEventListener('click', () => busy(save, async () => {
      if (uploading) throw new Error('Wait until the pictures have uploaded');
      await PUT(`/api/templates/${t.id}/images`, { images: pics.map((p) => p.u), colors: pics.map((p) => p.c || null) });
      toast('Pictures saved', 'ok');
      saved = true; ProductCache.invalidate(); m.close();
    }));
    paint();
  });
}
