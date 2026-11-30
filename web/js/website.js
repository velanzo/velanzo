'use strict';
// The website (the online store) has its own database. A computer connected to it (Settings → Website: the website's
// address and an admin login of the website) sends Velanzo's items to it and reads and updates its orders.
// Velanzo works out what to send (/api/website/plan); this file only talks to the website's database.
// The connection belongs to this computer (it is kept in this browser, never sent to the other computers).

const Website = (() => {
  const KEY = 'vz_site';
  const EVERY = 10 * 60000; // the website is brought up to date every 10 minutes (and when asked)
  let sb = null, timer = null;
  const st = { lastSync: null, lastResult: null, problem: null, busy: false };
  const conf = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };
  const setConf = (v) => { try { if (v) localStorage.setItem(KEY, JSON.stringify(v)); else localStorage.removeItem(KEY); } catch { /* storage off */ } };
  const connected = () => !!conf();

  function client() {
    const c = conf();
    if (!c) throw new Error('This computer is not connected to the website yet (Settings → Website).');
    if (!sb) sb = window.supabase.createClient(c.url, c.key, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'velanzo-website-auth', detectSessionInUrl: false } });
    return sb;
  }
  const q = async (req) => {
    const { data, error } = await req;
    if (error) throw new Error(/jwt|not authenticated|permission denied|row-level security/i.test(String(error.message))
      ? 'The website login has run out. Open Settings → Website and connect again.' : error.message);
    return data;
  };

  // The website's address → its database's address and public key (both are in the website's own settings file).
  async function findConfig(address) {
    let a = String(address || '').trim();
    if (!a) throw new Error('Type the address of your website');
    if (!/^https?:\/\//i.test(a)) a = 'https://' + a;
    a = a.replace(/[?#].*$/, '').replace(/\/(index\.html)?$/i, '') + '/';
    let text;
    try {
      const r = await fetch(a + 'assets/js/supabase-config.js', { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      text = await r.text();
    } catch { throw new Error(`Could not read the website's settings at ${a}. Check the address (for example https://lunowear.com).`); }
    const url = (text.match(/url\s*:\s*['"]([^'"]+)['"]/) || [])[1];
    const key = (text.match(/anonKey\s*:\s*['"]([^'"]+)['"]/) || [])[1];
    if (!url || !key || /YOUR|PASTE/i.test(url + key)) throw new Error('This website is not connected to its own database yet.');
    return { site: a, url: new URL(url, a).href.replace(/\/$/, ''), key };
  }

  async function connect(address, email, password) {
    const c = await findConfig(address);
    sb = null; setConf(c);
    try {
      const { error } = await client().auth.signInWithPassword({ email: String(email || '').trim(), password: String(password || '') });
      if (error) throw new Error(/invalid login/i.test(error.message) ? 'Wrong email or password for the website' : error.message);
      const admin = await q(client().rpc('is_admin'));
      if (!admin) throw new Error('This login is not an admin of the website (it must be able to open admin.html).');
    } catch (e) {
      try { await sb?.auth.signOut(); } catch { /* ignore */ }
      sb = null; setConf(null);
      throw e;
    }
    setConf({ ...c, email: String(email || '').trim() });
    start();
    return conf();
  }
  async function disconnect() {
    try { await client().auth.signOut(); } catch { /* ignore */ }
    sb = null; setConf(null); clearInterval(timer); timer = null;
  }

  // ---------- Orders ----------
  const STATUSES = [['pending', 'New'], ['confirmed', 'Confirmed'], ['shipped', 'Shipped'], ['delivered', 'Delivered'], ['cancelled', 'Cancelled']];
  const OPEN = ['pending', 'confirmed', 'shipped'];
  async function orders({ status = '', limit = 300 } = {}) {
    let req = client().from('orders').select('*, order_items(*)').order('created_at', { ascending: false }).limit(limit);
    if (status) req = req.eq('status', status);
    return q(req);
  }
  // how many orders are new (for the number on the Online orders tab)
  async function newCount() {
    const { count, error } = await client().from('orders').select('id', { count: 'exact', head: true }).eq('status', 'pending');
    if (error) throw new Error(error.message);
    return count || 0;
  }
  const order = async (id) => q(client().from('orders').select('*, order_items(*)').eq('id', id).single());
  const setOrder = async (id, fields) => q(client().from('orders').update(fields).eq('id', id).select('*, order_items(*)').single());
  async function deleteOrder(id) {
    const gone = await q(client().from('orders').delete().eq('id', id).select('id'));
    if (!gone || !gone.length) throw new Error('The website did not delete this order (its admin login may not be allowed to delete orders).');
  }
  // Which orders have a bill in Velanzo: { "VZ-…": { id, bill_no, status } }
  const billed = (list) => POST('/api/online/billed', { refs: list.map((o) => o.order_number) });
  const lineKey = (it) => [it.name, it.size, it.color].map((x) => String(x || '').trim().toLowerCase()).join('|');

  // ---------- Bringing the website up to date ----------
  async function updateCatalog() {
    if (st.busy) return st.lastResult;
    st.busy = true;
    try {
      const [products, categories, open] = await Promise.all([
        q(client().from('products').select('*')),
        q(client().from('categories').select('*')),
        q(client().from('orders').select('order_number, status, order_items(name, size, color, qty)').in('status', OPEN).limit(1000)),
      ]);
      // pieces in website orders that have no bill yet are held back
      const has = await billed(open);
      const reserved = {};
      for (const o of open) if (!has[o.order_number] || has[o.order_number].status !== 'done') for (const it of o.order_items || []) reserved[lineKey(it)] = (reserved[lineKey(it)] || 0) + it.qty;
      // (per-variant price and stock once the website has a place for them)
      const site_variants = products.some((p) => Object.prototype.hasOwnProperty.call(p, 'variants'));
      const plan = await POST('/api/website/plan', { site_products: products, site_categories: categories, reserved, site_variants });
      if (plan.categories.length) {
        const top = Math.max(0, ...categories.map((c) => c.position || 0));
        await q(client().from('categories').insert(plan.categories.map((c, i) => ({ ...c, position: top + i + 1 }))));
      }
      // new website products: Velanzo remembers each one's id (then a renamed product stays linked to it)
      const links = [...(plan.links || [])];
      for (const c of plan.create) {
        const { _template_id: tid, ...row } = c;
        const made = await q(client().from('products').insert(row).select('id').single());
        if (tid && made?.id) links.push({ template_id: tid, web_id: String(made.id) });
      }
      if (links.length) await POST('/api/website/links', { links });
      for (const u of plan.update) await q(client().from('products').update(u.fields).eq('id', u.id));
      for (const h of plan.hide) await q(client().from('products').update({ active: false }).eq('id', h.id));
      st.lastResult = { created: plan.create.length, updated: plan.update.length, hidden: plan.hide.length, place: plan.location?.name || '' };
      st.lastSync = new Date(); st.problem = null;
      return st.lastResult;
    } catch (e) { st.problem = e.message; throw e; } finally { st.busy = false; }
  }

  // While Velanzo is open on this computer, the website is kept up to date.
  function start() {
    clearInterval(timer);
    if (!connected()) return;
    const tick = () => { if (navigator.onLine && App.user && !App.demo && (isAdmin() || can('add_items') || can('buy') || can('sell'))) updateCatalog().catch(() => {}); };
    timer = setInterval(tick, EVERY);
    setTimeout(tick, 15000);
  }

  return { connected, conf, connect, disconnect, findConfig, orders, newCount, order, setOrder, deleteOrder, billed, updateCatalog, start, status: () => st, STATUSES, OPEN };
})();
