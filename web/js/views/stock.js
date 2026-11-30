'use strict';
// Stock (and items): every item with how many pieces are at the warehouse and every shop, also items with 0.
// Two ways to look: List (one row per size and colour) and Board (one card per item and colour, with its picture).
// From here: add an item, import items, add stock, correct stock, change prices, print labels, move stock.

const STOCK_VIEW_KEY = 'vz_stock_view';
const stockView = () => { try { return localStorage.getItem(STOCK_VIEW_KEY) === 'board' ? 'board' : 'list'; } catch { return 'list'; } };

View('stock', {
  title: 'Product variants',
  async render({ el, query }) {
    const meta = await GET('/api/product-meta');
    const st = {
      q: '', category: '', location_id: query.location_id || '', show: query.low === '1' ? 'low' : query.neg === '1' ? 'neg' : 'all',
      hidden: false, view: stockView(), sel: new Map(),
    };
    const canItems = can('add_items') || can('buy'); // add items, add stock, pictures, labels (the same people who see Barcodes)
    const canPrice = can('add_items');
    const canMove = isSender() && App.locations.filter((l) => l.active).length > 1;
    const canSel = canItems || canMove;
    const many = App.locations.filter((l) => l.active).length > 1;
    setActions(`${isAdmin() ? `<button class="btn" id="xlStock">${icon('download')} Excel</button>` : ''}${canItems ? `<button class="btn" id="impBtn">${icon('upload')} Import from Excel</button><button class="btn primary" id="addItem">${icon('plus')} Add item</button>` : ''}`);
    $('#xlStock')?.addEventListener('click', () => download('/api/export/stock'));
    el.innerHTML = `
      <div class="toolbar">
        <input class="input search" id="q" placeholder="Search by name, barcode, colour, size… (or scan)" autofocus>
        ${many ? `<select class="input" id="loc">${options(App.locations.filter((l) => l.active), st.location_id, { blank: 'All locations' })}</select>` : ''}
        <select class="input" id="cat">${options(meta.categories, '', { blank: 'All categories' })}</select>
        <select class="input" id="show">${options([['all', 'All items (also with 0)'], ['instock', 'In stock only'], ['low', 'Low stock'], ['neg', 'Negative stock']], st.show)}</select>
        <label class="check"><input type="checkbox" id="hid"> Hidden items too</label>
        <div class="seg" id="viewSeg" role="group" aria-label="View"><button type="button" data-view="list" class="${st.view === 'list' ? 'on' : ''}">List</button><button type="button" data-view="board" class="${st.view === 'board' ? 'on' : ''}">Board</button></div>
      </div>
      ${canSel ? `<div class="toolbar sel-bar hidden" id="selBar"><span class="muted small" id="selInfo"></span><span class="grow"></span>
        ${canMove ? `<button class="btn" id="mvSel">${icon('truck')} Move stock</button>` : ''}
        ${canPrice ? '<button class="btn" id="priceSel">Change price</button>' : ''}
        ${canItems ? `<button class="btn primary" id="addLbl">${icon('printer')} Add to barcode printing</button>` : ''}</div>` : ''}
      <div class="stats" id="sum"></div>
      <div id="list"><div class="card"><div class="loading">Loading…</div></div></div>`;
    let d = null;

    async function load() {
      d = await GET('/api/stock', {
        q: st.q, category: st.category, location_id: st.location_id, hidden: st.hidden ? 1 : '',
        zero: st.show === 'all' ? 1 : '', low: st.show === 'low' ? 1 : '', neg: st.show === 'neg' ? 1 : '',
      });
      if (!el.isConnected) return;
      const showCost = canSeeCost();
      const multi = d.locations.length > 1;
      $('#sum', el).innerHTML = `
        <div class="card stat"><div class="label">Pieces${st.show === 'neg' ? ' (negative items)' : st.show === 'low' ? ' (low items)' : ''}</div><div class="value">${num(d.totals.units)}</div><div class="sub">${d.rows.length} items</div></div>
        ${showCost ? `<div class="card stat"><div class="label">Value at cost</div><div class="value">${money(d.totals.cost_value)}</div></div>` : ''}
        <div class="card stat"><div class="label">Value at sale price</div><div class="value">${money(d.totals.sale_value)}</div></div>
        ${multi ? d.locations.map((l) => `<div class="card stat"><div class="label">${esc(l.name)}</div><div class="value">${num(d.totals.by_location[l.id] || 0)}</div><div class="sub">pieces</div></div>`).join('') : ''}`;
      if (!d.rows.length) {
        $('#list', el).innerHTML = `<div class="card empty">${st.show === 'neg' ? 'No item is below 0 anywhere.' : st.show === 'low' ? `No items at ${d.low_threshold} pieces or fewer.` : st.q || st.category ? 'No items match your search.' : `No items yet.${canItems ? ' Press <b>Add item</b> or <b>Import from Excel</b> to start.' : ''}`}</div>`;
        return paintSel();
      }
      $('#list', el).innerHTML = st.view === 'board' ? boardHtml(d) : listHtml(d, multi);
      paintSel();
    }

    function listHtml(dd, multi) {
      const canAdjust = can('correct_stock');
      return `<div class="card flush"><div class="table-wrap"><table class="tbl stock-tbl"><thead><tr>${canSel ? '<th class="sel"><input type="checkbox" id="selAll" title="Select all shown"></th>' : ''}<th></th><th>Item</th><th>Size</th><th>Colour</th><th>Category</th><th>Barcode</th><th class="r">Price</th>
        ${dd.locations.map((l) => `<th class="r">${esc(l.name)}</th>`).join('')}${multi ? '<th class="r">Total</th>' : ''}${canItems || canAdjust ? '<th></th>' : ''}</tr></thead><tbody>
        ${dd.rows.map((r) => `<tr class="click" data-id="${r.id}">${canSel ? `<td class="sel"><input type="checkbox" data-sel="${r.id}"${st.sel.has(r.id) ? ' checked' : ''}></td>` : ''}
          <td class="thumb-cell">${thumbHtml(itemPics(r)[0])}</td>
          <td><b>${esc(r.name)}</b>${r.active ? '' : ' <span class="pill">hidden</span>'}${r.online === 1 ? ' <span class="pill blue" title="Shown on the website">Online</span>' : ''}</td><td>${esc(r.size || '')}</td><td>${esc(r.color || '')}</td><td>${esc(r.category || '')}</td><td class="mono small">${esc(r.barcode)}</td><td class="r nowrap">${money(r.sale_price)}</td>
          ${dd.locations.map((l) => { const q = r.qty[l.id] || 0; return `<td class="r ${qtyClass(q)}">${q}</td>`; }).join('')}
          ${multi ? `<td class="r"><b class="${qtyClass(r.total)}">${r.total}</b></td>` : ''}
          ${canItems || canAdjust ? `<td class="c nowrap">${canItems ? `<button class="btn sm ok" data-add="${r.id}" title="Add pieces of this item">＋ Add</button> ` : ''}${canAdjust ? `<button class="btn sm" data-adj="${r.id}">Correct</button>` : ''}</td>` : ''}</tr>`).join('')}
        </tbody></table></div></div>`;
    }

    // One card per item and colour: its main picture, price, and the pieces of each size.
    function boardHtml(dd) {
      const groups = new Map();
      for (const r of dd.rows) {
        const k = `${r.name.toLowerCase()}|${(r.color || '').toLowerCase()}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      return `<div class="item-board">${[...groups.values()].map((list) => {
        const first = list[0];
        const pic = list.map((r) => itemPics(r)[0]).find(Boolean);
        const prices = [...new Set(list.map((r) => r.sale_price))].sort((a, b) => a - b);
        const total = list.reduce((a, r) => a + r.total, 0);
        return `<div class="item-card click" data-id="${first.id}">
          <div class="ic-pic">${pic ? `<img src="${esc(pic)}" alt="" loading="lazy">` : `<span class="ic-nopic">${icon('box')}</span>`}<span class="ic-total ${qtyClass(total)}">${total}</span>${first.online === 1 ? '<span class="ic-online">Online</span>' : ''}</div>
          <div class="ic-body"><b title="${esc(first.name)}">${esc(first.name)}</b>
            <div class="muted small">${esc([first.color, first.category].filter(Boolean).join(' · ') || ' ')}</div>
            <div class="ic-price">${prices.length > 1 ? `${money(prices[0])} – ${money(prices[prices.length - 1])}` : money(prices[0])}</div>
            <div class="ic-sizes">${list.map((r) => `<span class="${qtyClass(r.total)}" data-id="${r.id}" title="${esc(variantText(r) || r.name)}: ${r.total}">${esc(r.size || '—')} <b>${r.total}</b></span>`).join('')}</div>
            ${canItems ? `<div class="ic-actions"><button class="btn sm ok" data-add="${first.id}">＋ Add stock</button></div>` : ''}</div></div>`;
      }).join('')}</div>`;
    }

    const paintSel = () => {
      if (!canSel) return;
      const n = st.sel.size;
      $('#selBar', el).classList.toggle('hidden', !n || st.view === 'board');
      $('#selInfo', el).textContent = `${n} selected`;
      const btn = $('#addLbl', el);
      if (btn) btn.lastChild.textContent = ` Add ${n} to barcode printing`;
      const all = $('#selAll', el);
      if (all && d) { all.checked = d.rows.length > 0 && d.rows.every((r) => st.sel.has(r.id)); all.indeterminate = !all.checked && d.rows.some((r) => st.sel.has(r.id)); }
    };

    $('#list', el).addEventListener('click', (e) => {
      if (!d) return;
      // a click anywhere in the tick box's cell ticks it (not the item behind it)
      const cell = e.target.closest('.sel');
      if (cell && e.target.tagName !== 'INPUT') { cell.querySelector('input').click(); return; }
      if (e.target.id === 'selAll') { for (const r of d.rows) (e.target.checked ? st.sel.set(r.id, r) : st.sel.delete(r.id)); $$('[data-sel]', el).forEach((c) => { c.checked = e.target.checked; }); return paintSel(); }
      if (e.target.dataset.sel !== undefined) { const r = d.rows.find((x) => x.id === Number(e.target.dataset.sel)); e.target.checked ? st.sel.set(r.id, r) : st.sel.delete(r.id); return paintSel(); }
      const byId = (id) => d.rows.find((r) => r.id === Number(id));
      const add = e.target.closest('[data-add]');
      if (add) { e.stopPropagation(); return openAddStock(byId(add.dataset.add), st.location_id, load, d.rows); }
      const adj = e.target.closest('[data-adj]');
      if (adj) return openAdjust(byId(adj.dataset.adj), st.location_id || (isAdmin() ? null : App.user.location_id), load);
      const row = e.target.closest('[data-id]');
      if (row) go('products/' + row.dataset.id);
    });

    $('#addLbl', el)?.addEventListener('click', () => {
      // one label per piece shown; items with nothing in stock get none
      const picked = [...st.sel.values()];
      const items = picked.filter((r) => r.total > 0).map((r) => ({ product: { id: r.id, name: r.name, size: r.size, color: r.color, barcode: r.barcode, sale_price: r.sale_price, article_no: r.article_no }, copies: r.total }));
      addToLabelQueue(items, false, true);
      const n = items.length, skipped = picked.length - n, labels = items.reduce((a, x) => a + x.copies, 0);
      st.sel.clear(); load();
      const left = skipped ? ` ${skipped} with no stock left out.` : '';
      if (n) toast(`${n} item${n === 1 ? '' : 's'} added to Barcodes: ${labels} label${labels === 1 ? '' : 's'}, one per piece.${left}`, 'ok', 5000);
      else toast('Nothing added: these items have no stock.', 'warn', 5000);
    });
    $('#mvSel', el)?.addEventListener('click', () => moveSelected([...st.sel.keys()]));
    // e.g. sizes 1-2Y to 4-5Y at 1500 and 5-6Y to 9-10Y at 1900: tick those sizes, press Change price
    $('#priceSel', el)?.addEventListener('click', async () => {
      const list = [...st.sel.values()];
      const v = await promptBox(`New sale price for the ${list.length} ticked item${list.length > 1 ? 's' : ''}: ${list.slice(0, 12).map((p) => `${p.name} ${variantText(p)}`.trim()).join(', ')}${list.length > 12 ? ' …' : ''}`, { title: 'Change price', ok: 'Change price', placeholder: 'e.g. 1900' });
      if (v === null) return;
      const price = Number(String(v).replace(/,/g, ''));
      if (!(price > 0)) return toast('Type a price above 0', 'error');
      for (const p of list) await PUT('/api/products/' + p.id, { sale_price: price });
      toast(`${list.length} item${list.length > 1 ? 's' : ''} now sell for ${money(price)}. Print new labels for them.`, 'ok', 6000);
      ProductCache.invalidate(); st.sel.clear(); load();
    });
    $('#addItem')?.addEventListener('click', () => openAddProduct({ onCreated: (list) => {
      load();
      const inStock = list.filter((p) => p.stock_total > 0); // labels only for what has a quantity
      if (!inStock.length) return;
      addToLabelQueue(inStock.map((p) => ({ product: p, copies: p.stock_total })), false, true);
      askLabels(inStock);
    } }));
    $('#impBtn')?.addEventListener('click', () => openImportProducts(load));

    let t;
    $('#q', el).addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { st.q = e.target.value.trim(); load(); }, 250); });
    $('#cat', el).addEventListener('change', (e) => { st.category = e.target.value; load(); });
    $('#loc', el)?.addEventListener('change', (e) => { st.location_id = e.target.value; load(); });
    $('#show', el).addEventListener('change', (e) => { st.show = e.target.value; load(); });
    $('#hid', el).addEventListener('change', (e) => { st.hidden = e.target.checked; load(); });
    $$('[data-view]', el).forEach((b) => b.addEventListener('click', () => {
      st.view = b.dataset.view;
      try { localStorage.setItem(STOCK_VIEW_KEY, st.view); } catch { /* ignore */ }
      $$('[data-view]', el).forEach((x) => x.classList.toggle('on', x === b));
      load();
    }));
    await load();
  },
});

// Add pieces of an item that are here but not entered yet (or arrived without a purchase). Noted in the item's history.
function openAddStock(p, locId, onDone, rows = [], { all = false } = {}) {
  const places = isAdmin() ? App.locations.filter((l) => l.active) : App.locations.filter((l) => l.id === App.user.location_id);
  const def = Number(locId) || (isAdmin() ? defLoc(places, App.settings.default_location || places[0]?.id) : App.user.location_id);
  // the other sizes of this item in the same colour, to add them in one go
  const sibs = all ? rows : rows.filter((r) => r.name.toLowerCase() === p.name.toLowerCase() && (r.color || '') === (p.color || ''));
  const list = sibs.length > 1 ? sibs : [p];
  const m = modal({
    title: `Add stock: ${p.name}${p.color && !all ? ' · ' + p.color : ''}`,
    body: `<div class="form-grid">
      <label class="field">Where are the pieces?<select class="input" id="asLoc" ${places.length < 2 ? 'disabled' : ''}>${options(places, def)}</select></label>
      <label class="field">Note (optional)<input class="input" id="asNote" placeholder="e.g. found in the back room"></label></div>
      <div class="table-wrap" style="margin-top:12px"><table class="tbl"><thead><tr><th>Size</th><th>Barcode</th><th class="r">Now</th><th class="c">Add pieces</th></tr></thead><tbody>
        ${list.map((r) => `<tr><td><b>${esc(r.size || '—')}</b>${r.color && (list.length === 1 || all) ? ' ' + esc(r.color) : ''}</td><td class="mono small">${esc(r.barcode)}</td><td class="r" data-now="${r.id}">${r.qty ? (r.qty[def] || 0) : '—'}</td>
          <td class="c"><input class="input sm num" style="width:90px;text-align:center" data-asq="${r.id}" inputmode="numeric" placeholder="0" ${r.id === p.id ? 'autofocus' : ''}></td></tr>`).join('')}</tbody></table></div>
      <label class="check" style="margin-top:12px"><input type="checkbox" id="asLbl" checked> Put a barcode label for each added piece on the Barcodes list</label>`,
    footer: '<button class="btn" data-close>Cancel</button><button class="btn ok" id="asGo">＋ Add to stock</button>',
  });
  m.$('#asLoc').addEventListener('change', (e) => { for (const r of list) { const c = m.$(`[data-now="${r.id}"]`); if (c && r.qty) c.textContent = r.qty[e.target.value] || 0; } });
  const go2 = m.$('#asGo');
  go2.addEventListener('click', () => busy(go2, async () => {
    const lines = list.map((r) => ({ r, qty: parseInt(m.$(`[data-asq="${r.id}"]`).value, 10) || 0 })).filter((x) => x.qty > 0);
    if (!lines.length) throw new Error('Type how many pieces to add');
    const loc = m.$('#asLoc').value, note = m.$('#asNote').value.trim();
    for (const x of lines) await POST('/api/stock/add', { product_id: x.r.id, location_id: loc, qty: x.qty, note });
    if (m.$('#asLbl').checked) addToLabelQueue(lines.map((x) => ({ product: { id: x.r.id, name: x.r.name, size: x.r.size, color: x.r.color, barcode: x.r.barcode, sale_price: x.r.sale_price, article_no: x.r.article_no }, copies: x.qty })), false, true);
    const n = lines.reduce((a, x) => a + x.qty, 0), lbl = m.$('#asLbl').checked;
    ProductCache.invalidate();
    m.close();
    toast(`${n} piece${n === 1 ? '' : 's'} added to ${locName(Number(loc))}${lbl ? ' — labels are on the Barcodes list' : ''}`, 'ok', 5000);
    onDone && onDone();
  }));
}
