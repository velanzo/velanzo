'use strict';
// Online orders: the orders placed on the website, newest first. Their status is changed here and the website (and the
// customer's tracking page) shows it. Website customers pay the full amount (cash on delivery or card); when an order
// is paid, "Paid — make the bill" makes a confirmed bill at the website's place, dated the order day.

const ON_TABS = [['open', 'To do'], ['pending', 'New'], ['confirmed', 'Confirmed'], ['shipped', 'Shipped'], ['delivered', 'Delivered'], ['cancelled', 'Cancelled'], ['all', 'All']];
const onStatusPill = (s) => {
  const [, label] = Website.STATUSES.find(([k]) => k === s) || [s, s];
  return `<span class="pill ${s === 'pending' ? 'warn' : s === 'cancelled' ? 'red' : s === 'delivered' ? 'ok' : 'blue'}">${esc(label)}</span>`;
};
const onPay = (o) => (o.payment_method === 'card' ? 'Card' : 'Cash on delivery');
const onDay = (iso) => { const d = new Date(iso); return isNaN(d) ? todayStr() : ymd(d); };
const onWhen = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : fmtDT(`${ymd(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:00`); };
const onItemsTotal = (o) => (o.order_items || []).reduce((a, i) => a + i.qty * i.price, 0);

// The steps of a website order: New -> Confirmed -> Shipped -> Delivered (Cancel and Delete at any time).
const ON_NEXT = { pending: ['confirmed', '✓ Confirm'], confirmed: ['shipped', 'Mark shipped'], shipped: ['delivered', 'Mark delivered'] };
const onBillLoc = () => App.locations.find((l) => l.id === Number(App.settings.website_location)) || App.locations.find((l) => l.active && l.type === 'shop');
async function onSetStatus(o, to, bill) {
  const billed = bill && bill.status === 'done';
  const loc = onBillLoc();
  if (to === 'cancelled') {
    if (!(await confirmBox(`Cancel order ${o.order_number}?${billed ? `\n\nIts bill ${bill.bill_no} is cancelled too: the pieces go back into ${loc?.name || 'stock'}.` : ''}`, { title: 'Cancel the order', ok: 'Cancel order', danger: true }))) return false;
    if (billed) await POST(`/api/sales/${bill.id}/void`, { reason: `Website order ${o.order_number} cancelled` });
  }
  await Website.setOrder(o.id, { status: to });
  toast(`Order ${o.order_number}: ${Website.STATUSES.find(([k]) => k === to)[1]}`, 'ok');
  Website.updateCatalog().catch(() => {});
  return true;
}
async function onDelete(o, bill) {
  const billed = bill && bill.status === 'done';
  const loc = onBillLoc();
  if (!(await confirmBox(`Delete order ${o.order_number} for good?\n\nIt is removed from the website${billed ? ` and its bill ${bill.bill_no} is cancelled: the pieces go back into ${loc?.name || 'stock'}` : ''}. This cannot be undone.`, { title: 'Delete the order', ok: 'Delete order', danger: true }))) return false;
  if (billed) await POST(`/api/sales/${bill.id}/void`, { reason: `Website order ${o.order_number} deleted` });
  await Website.deleteOrder(o.id);
  toast(`Order ${o.order_number} deleted`, 'ok');
  Website.updateCatalog().catch(() => {});
  return true;
}

// Connecting this computer to the website (Settings → Website, or the Online orders page when it is not connected yet).
function websiteConnectHtml() {
  return `<form id="wcForm" class="form-grid" autocomplete="on">
    <label class="field full">Your website's address<input class="input" name="site" placeholder="e.g. https://lunowear.com" value="${esc(Website.conf()?.site || '')}"></label>
    <label class="field">Website admin email<input class="input" name="email" type="email" autocomplete="username"></label>
    <label class="field">Password<input class="input" name="password" type="password" autocomplete="current-password"></label>
    <div class="full"><button class="btn primary">Connect this computer</button> <span class="muted small">The login of your website's admin panel (admin.html). It is kept on this computer only.</span></div></form>`;
}
function bindWebsiteConnect(root, done) {
  const f = $('#wcForm', root);
  f?.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = formValues(f);
    busy(f.querySelector('button'), async () => {
      await Website.connect(v.site, v.email, v.password);
      toast('Connected to the website', 'ok');
      done && done();
    });
  });
}

View('online', {
  title: 'Online orders',
  allow: () => isAdmin() || can('sell'),
  async render({ el, query }) {
    if (!Website.connected()) {
      el.innerHTML = `<div class="card" style="max-width:760px"><h3>Connect this computer to your website</h3>
        <p class="muted">Orders from your website come here. You change their status here, and when an order is paid Velanzo makes its bill.</p>
        ${websiteConnectHtml()}</div>`;
      return bindWebsiteConnect(el, () => router());
    }
    const st = { tab: query.tab || 'open' };
    setActions(`<span class="muted small" id="wsInfo"></span><button class="btn" id="wsSync">⟳ Update website now</button>`);
    const info = () => {
      const s = Website.status();
      $('#wsInfo').textContent = s.problem ? `Website: ${s.problem}` : s.lastSync ? `Website updated ${fmtTime(`2000-01-01 ${s.lastSync.toTimeString().slice(0, 8)}`)}` : '';
    };
    info();
    $('#wsSync').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const r = await Website.updateCatalog();
      info();
      toast(`Website up to date: ${r.created} new, ${r.updated} changed, ${r.hidden} hidden (stock from ${r.place})`, 'ok', 6000);
    }));
    el.innerHTML = `<div class="tabs" id="onTabs">${ON_TABS.map(([k, l]) => `<a href="#" data-t="${k}">${l}</a>`).join('')}</div>
      <div class="card flush" id="onList"><div class="loading">Loading orders from the website…</div></div>`;
    async function load() {
      $$('#onTabs a', el).forEach((a) => a.classList.toggle('active', a.dataset.t === st.tab));
      let list;
      try { list = await Website.orders({ status: ['open', 'all'].includes(st.tab) ? '' : st.tab }); }
      catch (e) { if (el.isConnected) $('#onList', el).innerHTML = `<div class="empty error">${esc(e.message)}</div>`; return; }
      if (st.tab === 'open') list = list.filter((o) => Website.OPEN.includes(o.status));
      const bills = list.length ? await Website.billed(list) : {};
      if (!el.isConnected) return;
      shown = list; shownBills = bills;
      $('#onList', el).innerHTML = list.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>Order</th><th>Placed</th><th>Customer</th><th class="r">Pieces</th><th class="r">Total</th><th>Payment</th><th>Bill</th><th>Status</th><th></th></tr></thead><tbody>
        ${list.map((o) => { const b = bills[o.order_number]; return `<tr class="click" data-id="${esc(o.id)}"><td><b>${esc(o.order_number)}</b></td><td class="nowrap">${esc(onWhen(o.created_at))}</td>
          <td>${esc(o.customer_name)}<div class="muted small">${esc([o.city, o.phone].filter(Boolean).join(' · '))}</div></td>
          <td class="r">${(o.order_items || []).reduce((a, i) => a + i.qty, 0)}</td><td class="r"><b>${money(o.total)}</b></td>
          <td>${onPay(o)} ${o.paid ? '<span class="pill ok">Paid</span>' : '<span class="pill">Not paid</span>'}</td>
          <td>${b && b.status === 'done' ? `<span class="pill ok">${esc(b.bill_no)}</span>` : '<span class="muted">—</span>'}</td><td>${onStatusPill(o.status)}</td><td class="r nowrap">${ON_NEXT[o.status] ? `<button class="btn sm ${o.status === 'pending' ? 'ok' : ''}" data-next="${esc(o.id)}">${ON_NEXT[o.status][1]}</button>` : ''}</td></tr>`; }).join('')}
        </tbody></table></div>`
        : `<div class="empty">${st.tab === 'open' ? 'Nothing to do: no new, confirmed or shipped orders.' : 'No orders here.'}</div>`;
    }
    $('#onTabs', el).addEventListener('click', (e) => { const a = e.target.closest('[data-t]'); if (a) { e.preventDefault(); st.tab = a.dataset.t; load(); } });
    let shown = [], shownBills = {};
    $('#onList', el).addEventListener('click', async (e) => {
      const n = e.target.closest('[data-next]');
      if (n) {
        e.stopPropagation();
        const o = shown.find((x) => String(x.id) === n.dataset.next);
        if (!o || !ON_NEXT[o.status]) return;
        await busy(n, () => onSetStatus(o, ON_NEXT[o.status][0], shownBills[o.order_number]));
        return load();
      }
      const r = e.target.closest('[data-id]'); if (r) go('online/' + r.dataset.id);
    });
    await load();
  },
});

View('online/:id', {
  title: 'Online order',
  nav: 'online',
  allow: () => isAdmin() || can('sell'),
  async render({ el, params }) {
    if (!Website.connected()) return go('online');
    const o = await Website.order(params.id);
    const bill = (await Website.billed([o]))[o.order_number];
    const billed = bill && bill.status === 'done';
    const items = o.order_items || [];
    // (the website's product id finds the product; its size and colour the exact variant)
    const match = await POST('/api/online/match', { items: items.map((i) => ({ product_id: i.product_id, name: i.name, size: i.size, color: i.color })) });
    const loc = onBillLoc();
    const canBill = can('sell') && (isAdmin() || App.user.location_id === loc?.id);
    setTitle(`Online order ${o.order_number}`);
    const next = ON_NEXT[o.status];
    setActions(`<a class="btn" href="#/online">← Online orders</a>
      ${next ? `<button class="btn ${o.status === 'pending' ? 'ok' : 'primary'}" id="onNext">${next[1]}</button>` : ''}
      ${o.status !== 'cancelled' ? '<button class="btn" id="onCancel">Cancel order</button>' : ''}
      <button class="btn danger" id="onDelete">${icon('trash')} Delete</button>
      <select class="input" id="onStatus" style="width:auto" title="Set the status by hand (to correct a mistake)">${options(Website.STATUSES, o.status)}</select>
      ${billed ? `<button class="btn" id="onBill">${icon('file')} Bill ${esc(bill.bill_no)}</button>` : o.status !== 'cancelled' && canBill ? `<button class="btn ok" id="onPaid">✓ Paid — make the bill</button>` : ''}`);
    const fee = o.shipping_fee || 0, sub = onItemsTotal(o);
    el.innerHTML = `
      ${flowBar(['New', 'Confirmed', 'Shipped', 'Delivered'], { pending: 'New', confirmed: 'Confirmed', shipped: 'Shipped', delivered: 'Delivered' }[o.status] || 'New', { cancelled: o.status === 'cancelled' })}
      ${billed ? `<div class="alert ok">✓ Paid. Bill <b>${esc(bill.bill_no)}</b> was made in Velanzo${loc ? ` at ${esc(loc.name)}` : ''}: its pieces came off the stock.</div>`
        : o.status === 'cancelled' ? '<div class="alert danger">This order was cancelled.</div>'
        : `<div class="alert info">When the customer has paid the full amount (${onPay(o).toLowerCase()}), press <b>Paid — make the bill</b>. The pieces then come off ${esc(loc?.name || 'the shop')}'s stock.</div>`}
      <div class="grid-2" style="margin-top:0">
        <div class="card"><dl class="kv"><dt>Customer</dt><dd><b>${esc(o.customer_name)}</b></dd><dt>Phone</dt><dd>${o.phone ? `<a href="tel:${esc(o.phone)}">${esc(o.phone)}</a>` : '—'}</dd><dt>Email</dt><dd>${esc(o.email || '—')}</dd>
          <dt>Address</dt><dd>${esc(o.address || '')}${o.city ? `, ${esc(o.city)}` : ''}</dd></dl></div>
        <div class="card"><dl class="kv"><dt>Placed</dt><dd>${esc(onWhen(o.created_at))}</dd><dt>Payment</dt><dd>${onPay(o)} ${o.paid ? '<span class="pill ok">Paid</span>' : '<span class="pill">Not paid yet</span>'}</dd>
          <dt>Items</dt><dd>${money(sub)}</dd><dt>Delivery</dt><dd>${money(fee)}</dd><dt>Total</dt><dd><b>${money(o.total)}</b></dd></dl></div>
      </div>
      <div class="card flush" style="margin-top:16px"><div class="table-wrap"><table class="tbl"><thead><tr><th></th><th>Item on the website</th><th>Size</th><th>Colour</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Amount</th><th>Velanzo item</th></tr></thead><tbody>
        ${items.map((it, i) => { const mm = match[i]; return `<tr><td class="thumb-cell">${thumbHtml(it.image)}</td><td><b>${esc(it.name)}</b></td><td>${esc(it.size || '')}</td><td>${esc(it.color || '')}</td><td class="r">${it.qty}</td><td class="r">${money(it.price)}</td><td class="r">${money(it.qty * it.price)}</td>
          <td>${billed ? (mm.product_id ? '✓' : '') : mm.choices.length || !mm.product_id ? `<select class="input sm" data-line="${i}"><option value="">${mm.choices.length ? 'Choose the item…' : 'Not in Velanzo'}</option>${mm.choices.map((c) => `<option value="${c.id}"${c.id === mm.product_id ? ' selected' : ''}>${esc(c.name)} ${esc(variantText(c))} · ${esc(c.barcode)}</option>`).join('')}</select>` : '✓'}</td></tr>`; }).join('')}
      </tbody><tfoot><tr><td colspan="4">Total</td><td class="r">${items.reduce((a, i) => a + i.qty, 0)}</td><td></td><td class="r">${money(sub)}</td><td></td></tr></tfoot></table></div></div>`;

    $('#onStatus').addEventListener('change', async (e) => {
      const to = e.target.value;
      try { if (!(await onSetStatus(o, to, bill))) { e.target.value = o.status; return; } }
      catch (err) { e.target.value = o.status; return toast(err.message, 'error'); }
      router();
    });
    $('#onNext')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { if (await onSetStatus(o, next[0], bill)) router(); }));
    $('#onCancel')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { if (await onSetStatus(o, 'cancelled', bill)) router(); }));
    $('#onDelete').addEventListener('click', (e) => busy(e.currentTarget, async () => { if (await onDelete(o, bill)) go('online'); }));
    $('#onBill')?.addEventListener('click', () => showBill(bill.id));
    $('#onPaid')?.addEventListener('click', async () => {
      const lines = items.map((it, i) => ({ it, pid: Number($(`[data-line="${i}"]`, el)?.value || match[i].product_id) || null }));
      const missing = lines.filter((l) => !l.pid);
      if (missing.length) return toast(`Choose the Velanzo item for: ${missing.map((l) => `${l.it.name} ${[l.it.size, l.it.color].filter(Boolean).join(' ')}`).join(', ')}`, 'error', 7000);
      const day = onDay(o.created_at) > todayStr() ? todayStr() : onDay(o.created_at);
      if (!(await confirmBox(`Order ${o.order_number} is paid in full?\n\nA bill is made at ${loc?.name || 'the shop'} dated ${fmtDate(day)}: ${lines.reduce((a, l) => a + l.it.qty, 0)} pieces, ${money(sub)}${fee ? ` (the delivery fee ${money(fee)} is not on the bill)` : ''}. The pieces come off the stock.`, { title: 'Paid — make the bill', ok: 'Yes, it is paid' }))) return;
      await busy($('#onPaid'), async () => {
        // the customer: found by phone, or added
        let cust = null;
        if (o.phone) {
          const digits = (s) => String(s || '').replace(/\D/g, '').slice(-10);
          cust = (await GET('/api/customers', { q: digits(o.phone).slice(-4) })).find((c) => digits(c.phone) && digits(c.phone) === digits(o.phone)) || null;
        }
        if (!cust) cust = await POST('/api/customers', { name: o.customer_name, phone: o.phone || '', address: [o.address, o.city].filter(Boolean).join(', '), notes: o.email ? `Website: ${o.email}` : 'Website customer' });
        const sale = await POST('/api/sales', {
          location_id: loc?.id, online_ref: o.order_number, date: day, payment_method: o.payment_method === 'card' ? 'card' : 'cash',
          customer_id: cust.id, customer_name: o.customer_name, customer_phone: o.phone || '',
          items: lines.map((l) => ({ product_id: l.pid, qty: l.it.qty, price: l.it.price })),
        });
        try { await Website.setOrder(o.id, { paid: true, paid_at: new Date().toISOString(), ...(o.status === 'pending' ? { status: 'confirmed' } : {}) }); }
        catch (err) { toast(`Bill ${sale.bill_no} made, but the website could not be told it is paid: ${err.message}`, 'warn', 8000); }
        ProductCache.invalidate();
        toast(`Paid. Bill ${sale.bill_no} made — ${money(sale.total)}`, 'ok', 6000);
        Website.updateCatalog().catch(() => {});
        router();
      });
    });
  },
});
