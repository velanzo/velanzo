'use strict';
// Settings (owner): business details, printing, shops (with their switches), people (PIN + switches),
// devices, backup & data. Plus "My passcode" for everyone.

const SETTINGS_TABS = [
  ['business', 'Business'], ['printing', 'Bills & labels'], ['locations', 'Shops & warehouse'], ['shopconfig', 'Shop configuration'], ['users', 'Users'],
  ['website', 'Website'], ['backup', 'Backup & data'], ['sync', 'Sync'], ['hardware', 'Hardware', '#/hardware'], ['queue', 'Print queue', '#/hardware/queue'],
];
// Staff (the gear beside their name): only what belongs to their own computer.
const STAFF_SETTINGS_TABS = [['sync', 'Sync'], ['backup', 'Backup'], ['hardware', 'Printers & scanner', '#/hardware'], ['account', 'My passcode', '#/account']];
const settingsTabs = () => (isAdmin() ? SETTINGS_TABS : STAFF_SETTINGS_TABS);

async function saveSettings(values, btn) {
  return busy(btn, async () => {
    App.settings = withPrint(await PUT('/api/settings', values), App.device);
    toast('Saved');
  });
}

View('settings', { title: 'Settings', render: () => go(isAdmin() ? 'settings/business' : 'settings/sync') });

View('settings/:tab', {
  title: 'Settings',
  nav: 'settings',
  async render({ el, params }) {
    const tabs = settingsTabs();
    const tab = tabs.some(([k, , href]) => !href && k === params.tab) ? params.tab : tabs[0][0];
    el.innerHTML = `<div class="tabs">${tabs.map(([k, t, href]) => `<a href="${href || '#/settings/' + k}" class="${k === tab ? 'active' : ''}">${t}</a>`).join('')}</div><div id="tab"></div>`;
    await SETTINGS_RENDER[tab]($('#tab', el));
  },
});

// On/off switches for what a place or person may do, in groups (Selling, Stock, Money).
function permSwitchesHtml(selected, { allowed = null } = {}) {
  const groups = {};
  for (const [k, label, group] of App.permsCatalog) (groups[group] = groups[group] || []).push([k, label]);
  return Object.entries(groups).map(([g, list]) => `<div class="sw-group"><div class="sw-title">${esc(g)}</div>
    ${list.map(([k, label]) => {
      const off = allowed && !allowed.includes(k);
      return `<label class="sw-row${off ? ' disabled' : ''}"><input type="checkbox" class="switch" data-perm="${k}" ${selected.includes(k) && !off ? 'checked' : ''} ${off ? 'disabled' : ''}>
        <span>${esc(label)}${off ? ' <small class="muted">(off for this place)</small>' : ''}</span></label>`;
    }).join('')}</div>`).join('');
}
// "Reports only" (see isReporter in core.js): only these two switches on
const REPORT_PERMS = ['reports', 'see_cost'];
const isReportsOnly = (u) => !!u?.perms && Object.keys(u.perms).filter((k) => u.perms[k]).sort().join() === 'reports,see_cost';
const readSwitches = (root) => $$('[data-perm]', root).filter((c) => c.checked && !c.disabled).map((c) => c.dataset.perm);
const permLabel = (k) => (App.permsCatalog.find((p) => p[0] === k) || [k, k])[1];
const DEFAULT_PLACE_PERMS = {
  shop: ['sell', 'returns', 'discount', 'receive', 'expenses'],
  warehouse: ['receive', 'buy', 'send', 'add_items', 'correct_stock', 'expenses', 'see_cost'],
};

const SETTINGS_RENDER = {
  // The website (online store): this computer's connection, and which place's stock it sells.
  async website(el) {
    const c = Website.conf(), s = Website.status();
    const shops = App.locations.filter((l) => l.active);
    const cur = Number(App.settings.website_location) || shops.find((l) => l.type === 'shop')?.id || '';
    el.innerHTML = `<div class="card" style="max-width:760px"><h3>Your website</h3>
        ${c ? `<p>This computer is connected to <b>${esc(c.site)}</b>${c.email ? ` as <b>${esc(c.email)}</b>` : ''}.</p>
          <p class="muted small">${s.problem ? `Last try: ${esc(s.problem)}` : s.lastSync ? `Brought up to date at ${esc(s.lastSync.toLocaleTimeString())}` : 'It is brought up to date every 10 minutes while Velanzo is open here.'}</p>
          <div class="flex" style="gap:8px"><button class="btn primary" id="wsNow">⟳ Update website now</button><a class="btn" href="#/online">Online orders</a><button class="btn danger" id="wsOff">Disconnect this computer</button></div>`
        : `<p class="muted">Connect the computer that handles your online orders. Velanzo then sends the items you switch on (<b>Show on website</b> on an item) to the website, and the website's orders come to <b>Online orders</b>.</p>${websiteConnectHtml()}`}
      </div>
      <div class="card" style="max-width:760px;margin-top:16px"><h3>What the website shows</h3>
        <label class="field" style="max-width:360px">The website sells the stock of<select class="input" id="wsLoc">${options(shops.map((l) => [l.id, `${l.name} (${l.type === 'shop' ? 'shop' : 'warehouse'})`]), cur)}</select></label>
        <ul class="muted small" style="margin:10px 0 0;padding-left:18px">
          <li>Only items with <b>Show on website</b> switched on (on the item's page). Switching it off later hides the item on the website.</li>
          <li>For each item: its name, category, price, the sizes and colours in stock at that place, its pictures (the main one first), and how many pieces there are.</li>
          <li>Pieces in website orders that are not paid yet are held back, so they are not sold twice.</li>
          <li>The description, size chart and other details stay as you set them on the website. Products the website has that Velanzo never sent are left alone.</li>
        </ul></div>`;
    bindWebsiteConnect(el, () => { Website.updateCatalog().catch(() => {}); router(); });
    $('#wsNow', el)?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const r = await Website.updateCatalog();
      toast(`Website up to date: ${r.created} new, ${r.updated} changed, ${r.hidden} hidden`, 'ok', 6000);
      router();
    }));
    $('#wsOff', el)?.addEventListener('click', async () => {
      if (!(await confirmBox('Disconnect this computer from the website? Online orders will not show here until it is connected again.', { ok: 'Disconnect', danger: true }))) return;
      await Website.disconnect(); router();
    });
    $('#wsLoc', el).addEventListener('change', (e) => saveSettings({ website_location: e.target.value }, null));
  },

  async business(el) {
    const S = App.settings;
    el.innerHTML = `<div class="card" style="max-width:760px"><form id="f" class="form-grid">
      <label class="field full">Business name<input class="input" name="business_name" value="${esc(S.business_name)}"><span class="hint">Shown on bills, labels and at the top of the screen.</span></label>
      <label class="field">Phone<input class="input" name="business_phone" value="${esc(S.business_phone)}"></label>
      <label class="field">Currency sign<input class="input" name="currency" value="${esc(S.currency)}" placeholder="Rs"></label>
      <label class="field full">Address<input class="input" name="business_address" value="${esc(S.business_address)}"><span class="hint">Each shop can also have its own address (Shops & warehouse) — that one is printed on its bills.</span></label>
      <label class="field">"Low stock" means this many or fewer<input class="input num" name="low_stock" value="${esc(S.low_stock)}" inputmode="numeric"></label>
      <div class="full"><h3 style="margin:8px 0 2px">Warnings</h3><div class="hint" style="margin:0">Before saving something unusual, Velanzo asks "Please check this" (for example a price of ${esc(S.currency || 'Rs')} 0 or selling below cost). You decide when these two warn:</div></div>
      <label class="field">Warn when a discount is more than (%)<input class="input num" name="warn_discount" value="${esc(S.warn_discount)}" inputmode="numeric"></label>
      <label class="field">Warn when one expense is more than<input class="input num" name="warn_expense" value="${esc(S.warn_expense)}" inputmode="numeric"></label>
      <div class="full"><h3 style="margin:8px 0 2px">Purchases</h3></div>
      <label class="sw-row full"><input type="checkbox" class="switch" name="pay_on_receive" ${S.pay_on_receive === '1' ? 'checked' : ''}>
        <span>Pay the supplier when goods arrive<small class="muted" style="display:block">On: receiving stock asks "Amount paid to supplier now", filled in with the bill total. Off: nothing is asked then; pay a purchase later with the <b>Pay</b> button on it.</small></span></label>
      <div class="full"><button class="btn primary">Save</button></div></form></div>`;
    $('#f', el).addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = formValues(e.target);
      v.pay_on_receive = v.pay_on_receive ? '1' : '0';
      await saveSettings(v, e.target.querySelector('button'));
      const b = $('.brand-text b'); if (b) b.textContent = App.settings.business_name;
    });
  },

  // Bills & labels: only what the whole business shares. The printers, paper sizes and scanner belong to each computer
  // (a shop and a warehouse use different printers), so they are on the Hardware page.
  async printing(el) {
    const S = App.settings;
    el.innerHTML = `<div class="card" style="max-width:760px"><h3>Bills</h3><form id="fb" class="form-grid">
        <label class="field full">Message at the bottom of the bill<textarea class="input" name="bill_footer">${esc(S.bill_footer)}</textarea><span class="hint">The same on every computer.</span></label>
        <div class="full"><button class="btn primary">Save</button></div></form></div>
      <div class="alert info" style="max-width:760px;margin-top:16px">The <b>printers, paper width, sticker size and barcode scanner</b> are set on each computer, not here: open <a href="#/hardware"><b>Hardware</b></a> on that computer. It also has the drivers, the steps, the checks and the Windows tools.</div>`;
    $('#fb', el).addEventListener('submit', (e) => { e.preventDefault(); saveSettings(formValues(e.target), e.target.querySelector('button')); });
  },
  // Choices that belong to this computer (like the printers): which place comes up first in the forms.
  async shopconfig(el) {
    const places = App.locations.filter((l) => l.active);
    el.innerHTML = `<div class="alert info">These choices are for <b>this computer</b> only (${esc(App.device.label || 'this device')}). Other computers have their own.</div>
      <div class="card" style="max-width:640px"><h3>Default place</h3>
        <p class="muted small" style="margin-top:0">Pick the shop or warehouse you work with most. It is chosen for you when you <b>add or receive stock</b>, make a <b>purchase</b>, <b>correct stock</b>, import quantities, <b>send a parcel from</b> it, and <b>sell</b> (when it is a shop). You can still change it in each form.</p>
        <label class="field">Default place<select class="input" id="defLoc">${options(places.map((l) => [l.id, `${l.name} (${l.type === 'shop' ? 'shop' : 'warehouse'})`]), App.settings.default_location || '', { blank: 'None: choose each time' })}</select></label>
        <div style="margin-top:14px"><button class="btn primary" id="saveDef">Save for this computer</button></div></div>`;
    $('#saveDef', el).addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await savePrintSettings({ default_location: $('#defLoc', el).value });
      toast('Saved');
    }));
  },
  async locations(el) {
    const locs = await GET('/api/locations');
    App.locations = locs;
    el.innerHTML = `<div class="alert info">Add a shop here when you open one. Each place has its own stock, bill numbers and people. Use the switches to choose what each place may do.</div>
      <div class="card-head"><h3 style="margin:0">Shops & warehouses</h3><div class="actions"><button class="btn primary" id="add">${icon('plus')} Add a place</button></div></div>
      <div class="place-grid">${locs.map((l) => `<button class="card place-card${l.active ? '' : ' closed'}" data-id="${l.id}">
        <div class="pc-head"><b>${esc(l.name)}</b><span class="pill">${l.type === 'shop' ? 'Shop' : 'Warehouse'} · ${esc(l.code)}</span>${l.active ? '' : '<span class="pill">Closed</span>'}</div>
        <div class="pc-perms">${l.perms.length ? l.perms.map((k) => `<span class="pill ok">${esc(permLabel(k))}</span>`).join('') : '<span class="muted">Can\'t do anything yet</span>'}</div>
        ${l.address ? `<div class="muted small">${esc(l.address)}</div>` : ''}</button>`).join('')}</div>`;
    const open = (l) => {
      const nextCode = 'S' + (locs.filter((x) => x.type === 'shop').length + 1);
      const m = modal({
        title: l ? l.name : 'Add a shop or warehouse',
        size: 'wide',
        body: `<div class="form-grid">
          <label class="field">Name<input class="input" name="name" value="${esc(l?.name || '')}" placeholder="Shop 2 — Mall Road"></label>
          <label class="field">Short code<input class="input mono" name="code" value="${esc(l?.code || nextCode)}" maxlength="4"><span class="hint">Starts its bill numbers, e.g. ${esc(l?.code || nextCode)}-A0001</span></label>
          <label class="field">Type<select class="input" name="type">${options([['shop', 'Shop'], ['warehouse', 'Warehouse']], l?.type || 'shop')}</select></label>
          <label class="field">Phone<input class="input" name="phone" value="${esc(l?.phone || '')}"></label>
          <label class="field full">Address (printed on this shop's bills)<input class="input" name="address" value="${esc(l?.address || '')}"></label>
          ${l ? `<label class="check full"><input type="checkbox" name="active" ${l.active ? 'checked' : ''}> Open (untick if this place is closed — its history is kept)</label>` : ''}</div>
          <h3 style="margin:18px 0 4px">What this place can do</h3>
          <p class="muted small" style="margin:0 0 6px">People who work here can only do what is switched on. You can also switch things off for one person (Settings → People).</p>
          <div id="sw">${permSwitchesHtml(l ? l.perms : DEFAULT_PLACE_PERMS.shop)}</div>
          <a href="#" id="usual" class="small">Use the usual switches for a ${l?.type === 'warehouse' ? 'warehouse' : 'shop'}</a>`,
        footer: `${l ? '<button class="btn danger" id="ldel" style="margin-right:auto">Delete</button>' : ''}<button class="btn" data-close>Cancel</button><button class="btn primary" id="ls">Save</button>`,
      });
      const ldel = m.$('#ldel');
      if (ldel) ldel.addEventListener('click', async () => {
        if (!(await confirmBox(`Delete ${l.name}? This cannot be undone. A place that has bills, stock or purchases in its history cannot be deleted: close it instead.`, { title: 'Delete place', ok: 'Delete', danger: true }))) return;
        await busy(ldel, async () => { await DEL('/api/locations/' + l.id); await loadMe(); toast('Deleted'); m.close(); SETTINGS_RENDER.locations(el); });
      });
      const typeSel = m.$('[name=type]');
      const usual = () => { m.$('#sw').innerHTML = permSwitchesHtml(DEFAULT_PLACE_PERMS[typeSel.value]); m.$('#usual').textContent = `Use the usual switches for a ${typeSel.value}`; };
      m.$('#usual').addEventListener('click', (e) => { e.preventDefault(); usual(); });
      if (!l) typeSel.addEventListener('change', usual);
      const b = m.$('#ls');
      b.addEventListener('click', () => busy(b, async () => {
        const v = formValues(m.el);
        for (const k of Object.keys(v)) if (k.startsWith('perm')) delete v[k];
        v.perms = readSwitches(m.$('#sw'));
        if (l) await PUT('/api/locations/' + l.id, v); else await POST('/api/locations', v);
        await loadMe();
        toast('Saved');
        m.close();
        SETTINGS_RENDER.locations(el);
      }));
    };
    $('#add', el).addEventListener('click', () => open(null));
    $$('.place-card', el).forEach((c) => c.addEventListener('click', () => open(locs.find((l) => l.id === +c.dataset.id))));
  },

  // One list: each person with their user ID, place, computer and passcode. (Computers used to be a separate list.)
  async users(el) {
    const cloud = Cloud.enabled && App.device.mode === 'cloud';
    const users = await GET('/api/users');
    let devs = [], logins = {};
    if (cloud) {
      devs = await GET('/api/devices');
      try { logins = await Cloud.listUserLogins(); } catch { /* offline: the IDs are shown when the internet is back */ }
    }
    const computerOf = (u) => devs.filter((d) => d.active && d.last_user_id === u.id && d.location_id != null).sort((a, b) => (b.last_seen_at || '').localeCompare(a.last_seen_at || ''))[0];
    const lastSeen = (d) => (d && d.last_seen_at ? fmtDT(d.last_seen_at) : 'never');
    const what = (u) => {
      if (u.role === 'admin') return 'Everything, everywhere';
      if (isReportsOnly(u)) return '<b>Reports only</b> (sales and stock)';
      const loc = locById(u.location_id);
      if (!u.perms) return `Same as ${esc(loc?.name || 'their place')}`;
      const list = (loc?.perms || []).filter((k) => u.perms[k]);
      return list.length ? list.map((k) => esc(permLabel(k))).join(', ') : 'Nothing switched on';
    };
    el.innerHTML = `<div class="alert info">You make a <b>user ID and password</b> for each person. They sign in with it once on their computer, then choose their own 4-digit passcode. The computer stays signed in and asks the passcode every time Velanzo opens.</div>
      <div class="card flush"><div class="card-head pad"><h3>Users</h3><div class="actions"><button class="btn primary" id="add">${icon('plus')} Add a user</button></div></div>
      <div class="table-wrap"><table class="tbl"><thead><tr><th>Name</th><th>User ID</th><th>Works at</th><th>Can do</th><th>Computer</th><th>Passcode</th><th></th></tr></thead><tbody>
      ${users.map((u) => { const d = computerOf(u); return `<tr class="click" data-id="${u.id}"><td><b>${esc(u.name)}</b>${u.id === App.user.id ? ' <span class="pill blue">you</span>' : ''}${u.active ? '' : ' <span class="pill">Switched off</span>'}</td>
        <td>${u.role === 'admin' ? '<span class="muted small">email sign-in</span>' : logins[u.id] ? `<span class="mono">${esc(logins[u.id])}</span>` : '<span class="pill red">No user ID yet</span>'}</td>
        <td>${u.role === 'admin' ? '<span class="pill blue">Owner</span>' : esc(locName(u.location_id))}</td><td class="small">${what(u)}</td>
        <td class="small">${u.role === 'admin' ? 'Owner computers' : d ? `${esc(d.label || 'Computer')}<br><span class="muted">online ${esc(lastSeen(d))}</span>` : '<span class="muted">not signed in yet</span>'}</td>
        <td>${u.has_pin ? '<span class="pill ok">Chosen</span>' : '<span class="muted small">chosen at first sign-in</span>'}</td>
        <td class="r">${d && u.role !== 'admin' ? `<button class="btn sm danger" data-rm="${d.id}" data-name="${esc(u.name)}">Remove computer</button>` : ''}</td></tr>`; }).join('')}</tbody></table></div></div>
      ${cloud ? '' : '<div class="alert" style="margin-top:16px">Velanzo keeps its data on this computer only (no cloud), so people do not sign in with an ID here. Connect it to the cloud to use several computers.</div>'}`;

    const open = (u) => {
      const places = App.locations.filter((l) => l.active);
      const isOwnerRow = u?.role === 'admin';
      const m = modal({
        title: u ? u.name : 'Add a user',
        size: 'wide',
        body: `<div class="form-grid">
          <label class="field">Name<input class="input" name="name" value="${esc(u?.name || '')}" placeholder="Ahmed"></label>
          ${isOwnerRow ? '' : `<label class="field" id="locF">Works at<select class="input" name="location_id">${options(places, u?.location_id || places.find((l) => l.type === 'shop')?.id)}</select></label>`}
          ${isOwnerRow || !cloud ? '' : `<label class="field">User ID<input class="input" name="login" value="${esc(u ? (logins[u.id] || '') : '')}" placeholder="ahmed.shop1" autocapitalize="none" autocomplete="off" spellcheck="false"><span class="hint">3 or more letters or numbers, no spaces. They type this to sign in.</span></label>
          <label class="field">${u && logins[u.id] ? 'New password (leave empty to keep)' : 'Password'}<input class="input" name="password" type="text" autocomplete="off" placeholder="at least 6 characters"><span class="hint">Tell them the password.</span></label>`}
          ${isOwnerRow ? '' : `<label class="field">${u ? 'New passcode (leave empty to keep)' : 'Passcode (optional)'}<input class="input pin-input" name="pin" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="4 numbers"><span class="hint">${cloud ? 'Leave empty and the person chooses it themselves when they first sign in (then only they know it).' : '4 numbers.'}</span></label>`}
          ${u ? `<label class="check full"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Can sign in (untick when someone leaves)</label>` : ''}</div>
          ${isOwnerRow ? '<p class="muted small">The owner signs in with their email. They choose their own passcode on each owner computer.</p>' : `<div id="permBox"><h3 style="margin:18px 0 4px">What this person can do</h3>
          <label class="check"><input type="checkbox" id="ronly" ${isReportsOnly(u) ? 'checked' : ''}> <span><b>Reports only</b> <span class="muted small">— watches sales, profit, expenses and stock (made for a phone). Can't sell or change anything.</span></span></label>
          <label class="check"><input type="checkbox" id="same" ${!u || !u.perms ? 'checked' : ''}> Same as their place</label>
          <div id="sw"></div></div>`}`,
        footer: `${u && u.id !== App.user.id ? '<button class="btn danger" id="udel" style="margin-right:auto">Delete</button>' : ''}<button class="btn" data-close>Cancel</button><button class="btn primary" id="us">Save</button>`,
      });
      const udel = m.$('#udel');
      if (udel) udel.addEventListener('click', async () => {
        if (!(await confirmBox(`Delete ${u.name}? This cannot be undone. Someone who already made bills or records cannot be deleted: untick "Can sign in" instead.`, { title: 'Delete user', ok: 'Delete', danger: true }))) return;
        await busy(udel, async () => { await DEL('/api/users/' + u.id); toast('Deleted'); m.close(); SETTINGS_RENDER.users(el); });
      });
      const locSel = m.$('[name=location_id]'), same = m.$('#same'), ronly = m.$('#ronly');
      const paint = () => {
        if (!same) return;
        const allowed = locById(locSel.value)?.perms || [];
        same.closest('label').classList.toggle('hidden', ronly.checked);
        if (ronly.checked) {
          // reports are worked out from what the place may see: the place needs "See reports" and "See cost price and profit"
          const loc = locById(locSel.value);
          const missing = REPORT_PERMS.filter((k) => !allowed.includes(k));
          m.$('#sw').innerHTML = missing.length
            ? `<div class="alert warn"><div><b>${esc(loc?.name || 'This place')}</b> does not allow ${missing.map((k) => `“${esc(permLabel(k))}”`).join(' and ')} yet, so this person would see nothing.
                <p class="small" style="margin:6px 0 0">Turning it on lets everyone at ${esc(loc?.name || 'this place')} whose switches are “Same as their place” see reports and profit too.</p>
                <button type="button" class="btn sm primary" id="allowRep" style="margin-top:8px">Allow reports at ${esc(loc?.name || 'this place')}</button></div></div>`
            : `<p class="muted small">They see two tabs: <b>Sales</b> (sales, cost of goods, gross and net profit, money in and out, expenses) and <b>Stock</b>, for ${esc(loc?.name || 'their place')}. Today is shown first; week, month or any dates with one tap.</p>`;
          m.$('#allowRep')?.addEventListener('click', (e) => busy(e.target, async () => {
            await PUT('/api/locations/' + loc.id, { perms: [...new Set([...allowed, ...REPORT_PERMS])] });
            await loadMe(); toast(`Reports allowed at ${loc.name}`); paint();
          }));
          return;
        }
        const current = u?.perms ? Object.keys(u.perms).filter((k) => u.perms[k]) : allowed;
        m.$('#sw').innerHTML = same.checked ? `<p class="muted small">${allowed.map(permLabel).join(', ') || 'Nothing is switched on for this place yet.'}</p>` : permSwitchesHtml(current, { allowed });
      };
      [locSel, same, ronly].filter(Boolean).forEach((x) => x.addEventListener('change', paint));
      paint();
      const b = m.$('#us');
      b.addEventListener('click', () => busy(b, async () => {
        const v = formValues(m.el);
        const login = (v.login || '').trim(), password = v.password || '';
        delete v.same; delete v.login; delete v.password;
        if (!v.pin) delete v.pin;
        else if (!/^[0-9]{4}$/.test(v.pin)) throw new Error('The passcode must be exactly 4 numbers.');
        if (isOwnerRow) { v.role = 'admin'; v.location_id = null; } else { v.role = 'staff'; v.perms = ronly.checked ? [...REPORT_PERMS] : same.checked ? null : readSwitches(m.$('#sw')); }
        if (!u && cloud && (!login || password.length < 6)) throw new Error('Type a user ID and a password of at least 6 characters.');
        if (password && password.length < 6) throw new Error('The password must be at least 6 characters.');
        const saved = u ? await PUT('/api/users/' + u.id, v) : await POST('/api/users', v);
        if (cloud && !isOwnerRow && (login || password)) {
          // the person must be in the cloud before they can get a login
          await Cloud.syncNow();
          try { await Cloud.setUserLogin(saved.id, login || logins[saved.id], password || null); }
          catch (e) { toast(`${u ? 'Saved, but' : 'The user was saved, but'} the sign-in was not set: ${e.message}`, 'error', 9000); m.close(); return SETTINGS_RENDER.users(el); }
        }
        toast(!u && cloud ? `Saved. Give ${v.name} the user ID and password.` : 'Saved');
        m.close();
        SETTINGS_RENDER.users(el);
      }));
    };
    $('#add', el).addEventListener('click', () => open(null));
    $('tbody', el).addEventListener('click', (e) => {
      const rm = e.target.closest('[data-rm]');
      if (rm) {
        e.stopPropagation();
        (async () => {
          if (!(await confirmBox(`Remove ${rm.dataset.name}'s computer? It stops working at once and must sign in again. Do this if it was lost, stolen or replaced.`, { title: 'Remove computer', ok: 'Remove', danger: true }))) return;
          await busy(rm, async () => { await Cloud.removeDevice(Number(rm.dataset.rm)); await Cloud.syncNow(); toast('Computer removed'); SETTINGS_RENDER.users(el); });
        })();
        return;
      }
      const r = e.target.closest('[data-id]');
      if (r) open(users.find((u) => u.id === +r.dataset.id));
    });
  },

  // Sync: Velanzo does it by itself (when it opens and every few seconds); this button does it right away.
  async sync(el) {
    const cloud = Cloud.enabled && App.device.mode === 'cloud';
    if (App.demo || !cloud) {
      el.innerHTML = `<div class="card" style="max-width:720px"><h3>${icon('cloud')} Sync</h3><p class="muted" style="margin:0">${App.demo
        ? 'Demo mode is on: nothing is synced. Leave Demo mode (More → Leave Demo mode) to sync again.'
        : 'This computer is not connected to the cloud, so there is nothing to sync. Everything is kept on this computer.'}</p></div>`;
      return;
    }
    const s = await GET('/api/sync/status');
    const cs = Cloud.status();
    el.innerHTML = `<div class="card" style="max-width:720px"><h3>${icon('cloud')} Sync with the other computers</h3>
      <p class="muted" style="margin-top:0">Velanzo syncs by itself: every time it opens, and every few seconds while it is open. Click <b>Sync now</b> to do it right away.</p>
      <dl class="kv"><dt>Status</dt><dd>${cs.problem ? `<span class="pill red">${esc(cs.problem.short)}</span> ${esc(cs.problem.text)}` : !cs.online ? '<span class="pill warn">No internet</span>' : cs.syncing ? '<span class="pill">Syncing…</span>' : '<span class="pill ok">Connected</span>'}</dd>
        <dt>Waiting to send</dt><dd>${s.waiting ? `<b>${s.waiting}</b> change${s.waiting > 1 ? 's' : ''}` : 'Nothing, all sent'}</dd>
        <dt>Last synced</dt><dd>${s.last_sync_at ? esc(fmtDT(s.last_sync_at)) : 'Not yet'}</dd></dl>
      <button class="btn primary" id="syncNowBtn">${icon('cloud')} Sync now</button></div>`;
    const b = $('#syncNowBtn', el);
    b.addEventListener('click', () => busy(b, async () => {
      if (!navigator.onLine) throw new Error('No internet. Everything is kept on this computer and syncs when the internet is back.');
      await Cloud.syncNow();
      const p = Cloud.status().problem;
      if (p) throw new Error(p.text);
      toast('Synced. This computer is up to date.', 'ok');
      SETTINGS_RENDER.sync(el);
    }));
  },

  async backup(el) {
    // Everyone: the daily backup of this computer into a folder, and "Back up now".
    const daily = document.createElement('div');
    if (!isAdmin()) { el.innerHTML = ''; el.appendChild(daily); return dailyBackupCard(daily); }
    const st = { from: '', to: '' };
    let last = null;
    try { last = localStorage.getItem('vz_last_backup'); } catch { /* ignore */ }
    const EXPORTS = [
      ['products', 'Items (price list)'], ['stock', 'Stock at each place'], ['sales', 'Bills'], ['sale_items', 'Bill lines (every item sold)'],
      ['purchases', 'Purchases'], ['purchase_items', 'Purchase lines'], ['dispatches', 'Stock sent'], ['dispatch_items', 'Stock sent (lines)'],
      ['expenses', 'Expenses'], ['suppliers', 'Suppliers & dues'], ['movements', 'Full stock history'],
    ];
    const cloud = Cloud.enabled && App.device.mode === 'cloud';
    el.innerHTML = `
      <div id="dailyCard"></div>
      <div class="grid-2">
        <div class="card"><h3>Full backup</h3>
          <p class="muted" style="margin-top:0">One file with <b>all</b> your data. Keep copies on Google Drive or a USB stick. The same file can be loaded into a new version of the software.</p>
          <p class="small">${last ? `Last backup from this device: <b>${esc(fmtDT(last))}</b>` : '<span class="neg">No backup downloaded on this device yet.</span>'}</p>
          <button class="btn primary" id="bkBtn">${icon('download')} Download full backup</button>
        </div>
        <div class="card"><h3>Restore from a backup</h3>
          <p class="muted" style="margin-top:0">Replaces <b>everything</b> with the backup file${cloud ? ', on every device' : ''}. Download a backup of the current data first.</p>
          <input type="file" id="restoreFile" accept=".json,application/json" class="input" style="padding-top:7px">
          <button class="btn danger" id="restoreBtn" style="margin-top:10px" disabled>Restore this backup…</button>
        </div>
      </div>
      <div class="card" style="margin-top:16px"><h3>Export to Excel</h3>
        <p class="muted" style="margin-top:0">Downloads a file that opens in Excel or Google Sheets. Dates are optional (empty = everything).</p>
        <div class="toolbar">${rangeBarHtml(st)}<button class="btn ghost" id="allTime">All time</button></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">${EXPORTS.map(([k, t]) => `<button class="btn" data-exp="${k}">${icon('download')} ${t}</button>`).join('')}</div>
      </div>
      <div class="card"><h3>Import items from Excel</h3>
        <p class="muted" style="margin-top:0">Add many items (and their current stock) at once — useful when starting.</p>
        <button class="btn" id="impBtn">${icon('upload')} Import items…</button></div>
      <div class="card" id="manageCard"><h3>Delete data</h3><p class="muted" style="margin:0">Deleting all, some or selected data is in <b>More → Delete</b>. <a href="#/delete">Open it</a></p></div>`;
    const refreshRange = () => {
      $$('[data-preset]', el).forEach((b) => { const [, f, t] = rangePresets()[b.dataset.preset]; b.classList.toggle('on', st.from === f && st.to === t); });
      $('[data-range=from]', el).value = st.from; $('[data-range=to]', el).value = st.to;
    };
    bindRangeBar(el, st, refreshRange);
    $('#allTime', el).addEventListener('click', () => { st.from = ''; st.to = ''; refreshRange(); });
    $$('[data-exp]', el).forEach((b) => b.addEventListener('click', () => busy(b, () => download(`/api/export/${b.dataset.exp}${qs({ from: st.from, to: st.to })}`))));
    $('#impBtn', el).addEventListener('click', () => openImportProducts());
    const bk = $('#bkBtn', el);
    bk.addEventListener('click', () => busy(bk, async () => {
      await download('/api/backup/export');
      try { localStorage.setItem('vz_last_backup', nowStr()); } catch { /* ignore */ }
      SETTINGS_RENDER.backup(el);
    }));
    const file = $('#restoreFile', el), rb = $('#restoreBtn', el);
    file.addEventListener('change', () => { rb.disabled = !file.files[0]; });
    rb.addEventListener('click', async () => {
      const f = file.files[0];
      if (!f) return;
      let data;
      try { data = JSON.parse(await readFileText(f)); } catch { return toast('This file is not a valid backup', 'error'); }
      if (data.app !== 'velanzo') return toast('This file is not a Velanzo backup', 'error');
      const t = data.tables || {};
      const n = (k) => (t[k] || []).length;
      const from = data.made_on ? `\nMade on: ${data.made_on.place}${data.made_on.only_place ? ' (this computer only had the data of its own place)' : ''}.\n` : '';
      const ok = await confirmBox(`Restore the backup from ${data.exported_at}?\n${from}\nIt has ${n('products')} items, ${n('sales')} bills, ${n('purchases')} purchases and ${n('users')} people.\n\nALL current data${cloud ? ' on every device' : ''} will be replaced.`, { title: 'Restore backup', ok: 'Replace all data', danger: true });
      if (!ok) return;
      await busy(rb, async () => {
        await replaceEverywhere(data);
        alert('Backup restored.');
        location.reload();
      });
    });
    dailyBackupCard($('#dailyCard', el));
  },
};

// The daily backup into a folder (each computer has its own), plus "Back up now".
async function dailyBackupCard(box) {
  if (!box) return;
  const h = Backup.supported ? await Backup.folder() : null;
  const last = Backup.lastAt();
  box.innerHTML = `<div class="card" style="max-width:${isAdmin() ? 'none' : '720px'};margin-top:0"><h3>${icon('download')} Daily backup of this computer</h3>
    ${App.demo ? '<p class="muted" style="margin:0">Demo mode is on: no backups are made of the demo.</p>' : `
    ${Backup.supported ? `<p class="muted" style="margin-top:0">Every day, the first time Velanzo opens, a full backup file is saved by itself into a folder on this computer. The last 30 days are kept.</p>
      <dl class="kv"><dt>Folder</dt><dd>${h ? `<b>${esc(h.name)}</b>` : '<span class="pill warn">Not chosen yet</span> <span class="muted small">Choose a folder to start the daily backup.</span>'}</dd>
        <dt>Last backup</dt><dd>${last ? `${esc(fmtDT(last))} <span class="muted small">${esc(Backup.lastFile() || '')}</span>` : 'Not yet'}</dd></dl>`
      : `<p class="muted" style="margin-top:0">On this device, a backup file is downloaded when you click <b>Back up now</b>. (Saving by itself every day works on a computer with Google Chrome or Microsoft Edge.)</p>
      <dl class="kv"><dt>Last backup</dt><dd>${last ? esc(fmtDT(last)) : 'Not yet'}</dd></dl>`}
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button class="btn primary" id="bkNow">${icon('download')} Back up now</button>
      ${Backup.supported ? `<button class="btn" id="bkFolder">${h ? 'Change folder' : 'Choose backup folder'}</button>` : ''}
    </div>`}</div>`;
  const nowB = $('#bkNow', box), fb = $('#bkFolder', box);
  if (nowB) nowB.addEventListener('click', () => busy(nowB, async () => {
    const r = await Backup.now();
    toast(r.folder ? `Backup saved in "${r.folder}": ${r.name}` : `Backup downloaded: ${r.name}`, 'ok', 6000);
    dailyBackupCard(box);
  }));
  if (fb) fb.addEventListener('click', async () => {
    try { await Backup.chooseFolder(); } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'error'); return; }
    try { const r = await Backup.now(); toast(`Folder chosen. First backup saved: ${r.name}`, 'ok', 6000); } catch (e) { toast(e.message, 'error'); }
    dailyBackupCard(box);
  });
}

View('account', {
  title: 'My passcode',
  async render({ el }) {
    el.innerHTML = `<div class="card" style="max-width:460px"><form id="pf" autocomplete="off">
      <label class="field">Current passcode<input class="input pin-input" type="password" name="current" inputmode="numeric" maxlength="4" autofocus></label><br>
      <label class="field">New passcode<input class="input pin-input" type="password" name="pin" inputmode="numeric" maxlength="4" placeholder="4 to 6 numbers"></label><br>
      <label class="field">New passcode again<input class="input pin-input" type="password" name="pin2" inputmode="numeric" maxlength="4"></label><br>
      <button class="btn primary">Change passcode</button></form></div>`;
    $('#pf', el).addEventListener('submit', (e) => {
      e.preventDefault();
      const v = formValues(e.target);
      if (v.pin !== v.pin2) return toast('The two new passcodes are different', 'error');
      busy(e.target.querySelector('button'), async () => {
        await POST('/api/me/pin', v);
        toast('Passcode changed');
        e.target.reset();
      });
    });
  },
});
