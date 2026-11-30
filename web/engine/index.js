// The Velanzo engine: all the shop logic, working on this device's own database.
// The page talks to it like a small server: handle({ method, path, query, body }) → { status, body }.
import * as D from './db.js';
import { match, HttpError, can } from './util.js';
import * as S from './session.js';
import * as Sync from './sync.js';
import * as Practice from './practice.js';
import { clearLockout } from './routes/core.js';
import { exportData } from './routes/data.js';
import './routes/inventory.js';
import './routes/sales.js';
import './routes/customers.js';
import './routes/data.js';
import './routes/activity.js';
import './routes/reports.js';
import './routes/vouchers.js';
import './routes/delete.js';
import './routes/website.js';
import { ensureTemplates } from './routes/templates.js';
import './checks.js';

// demo: this is the separate demo book (Demo mode), never the real data.
let demo = false;
export function init(adapter) { demo = !!adapter.demo; D.init(adapter); }

export async function handle({ method = 'GET', path, query = {}, body = {} }) {
  const m = match(method, path);
  if (!m) return { status: 404, body: { error: 'Not found' } };
  const user = S.currentUser();
  const a = m.route.access;
  if (a !== null) {
    if (!user) return { status: 401, body: { error: 'Please log in again' } };
    const allowed = a === 'any' ? true : a === 'owner' ? user.owner : (Array.isArray(a) ? a : [a]).some((p) => can(user, p));
    if (!allowed) return { status: 403, body: { error: a === 'owner' ? 'Only the owner can do this' : 'This is switched off for you. Ask the owner if you need it.' } };
  }
  try {
    if (method !== 'GET') D.beginGroup();
    const out = await m.route.handler({ params: m.params, query, body, user });
    return { status: 200, body: out === undefined ? { ok: true } : out };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.message, ...e.extra } };
    const msg = String((e && e.message) || e);
    if (msg.includes('UNIQUE constraint failed')) {
      const field = msg.split('.').pop().replace(/_/g, ' ');
      return { status: 409, body: { error: `This ${field} is already used. Please choose a different one.` } };
    }
    console.error(e);
    return { status: 500, body: { error: 'Something went wrong: ' + msg } };
  }
}

// Things the page itself does (setting up this device, syncing) — not available as API routes.
export const system = {
  info: () => ({
    device: D.deviceInfo(),
    has_users: D.get('SELECT COUNT(*) AS n FROM users').n > 0,
    user_id: S.currentUser()?.id || null,
    unlocked_today: S.unlockedToday(),
    bound_user: Number(D.get("SELECT value FROM device WHERE key = 'bound_user'")?.value) || null,
    sync: Sync.state(),
    practice: Practice.isActive(),
    demo,
  }),
  // Demo mode: an empty business of its own on this computer, to try things without touching the real data.
  // The first time it is made (a shop, a warehouse and a demo owner); after that the demo owner just goes in, no passcode.
  // The daily backup file of this computer (any computer, also while the passcode screen is up), named after its place.
  backupData: () => {
    const dev = D.deviceInfo();
    const place = dev.location_id ? D.get('SELECT name FROM locations WHERE id = ?', dev.location_id)?.name : 'owner';
    return { place: place || 'velanzo', json: JSON.stringify(exportData()) };
  },
  demoEnter: async () => {
    if (!demo) throw new Error('Not in demo mode');
    if (!D.deviceInfo().id) await Sync.setupLocal({ business_name: 'Demo shop', owner_name: 'Demo owner', ...(await S.makePin('0000')) });
    const u = D.get("SELECT id FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1");
    S.setCurrent(u.id);
  },
  setupLocal: async ({ business_name, owner_name, pin }) => Sync.setupLocal({ business_name, owner_name, ...(await S.makePin(pin)) }),
  setupCloud: (args) => Sync.setupCloud(args),
  startBusiness: async ({ business_name, owner_name, pin, email }) => Sync.startBusiness({ business_name, owner_name, email, ...(await S.makePin(pin)) }),
  practiceStatus: () => Practice.status(),
  practiceStart: () => Practice.start(),
  practiceFinish: () => Practice.finish(),
  requeue: (tables) => Sync.requeue(tables),
  outbox: (max) => Sync.outbox(max),
  pushed: (seqs) => Sync.pushed(seqs),
  refused: (group, message) => Sync.refused(group, message),
  requeueOutdated: () => Sync.requeueOutdated(),
  // items an older version made (or another computer that has not updated yet) join their product
  ensureTemplates: () => { const u = S.currentUser(); return u && (u.owner || u.perms.includes('add_items') || u.perms.includes('buy')) ? D.tx(() => ensureTemplates()) : 0; },
  applyPull: (rows) => Sync.applyPull(rows),
  saveState: (values) => Sync.saveState(values),
  resetLocal: () => Sync.resetLocal(),
  waiting: () => Sync.waiting(),
  replaceAll: (rows, st) => Sync.replaceAll(rows, st),
  requestRebuild: () => Sync.requestRebuild(),
  moveDevice: (locationId) => Sync.moveDevice(locationId),
  compareWithCloud: (cloud) => Sync.compareWithCloud(cloud),
  // An owner with no PIN yet (e.g. after restoring a backup from the old version) chooses one on an owner device.
  setFirstPin: async ({ user_id, pin }) => {
    const u = D.get('SELECT * FROM users WHERE id = ? AND active = 1', user_id);
    // right after signing in: the person this computer belongs to (or an owner on an owner computer) chooses a passcode
    const bound = Number(D.get("SELECT value FROM device WHERE key = 'bound_user'")?.value) || 0;
    const mine = u && (u.id === bound || (u.role === 'admin' && D.deviceInfo().location_id == null));
    if (!mine || u.pin_hash) throw new Error('Not allowed');
    if (!S.validPin(pin)) throw new Error('The passcode must be 4 numbers');
    const p = await S.makePin(pin);
    D.beginGroup();
    D.run('UPDATE users SET pin_salt = ?, pin_hash = ? WHERE id = ?', p.pin_salt, p.pin_hash, user_id);
  },
  // A person who forgot their PIN chooses a new one. The page has checked first that the owner approved it
  // (a link sent to the owner's email); this only changes the PIN of someone who can sign in on this device.
  resetPin: async ({ user_id, pin }) => {
    if (!S.validPin(pin)) throw new Error('The passcode must be 4 numbers');
    const u = S.loginUsers().find((x) => x.id === Number(user_id));
    if (!u) throw new Error('This person cannot sign in on this device');
    const p = await S.makePin(pin);
    D.beginGroup();
    D.run('UPDATE users SET pin_salt = ?, pin_hash = ? WHERE id = ?', p.pin_salt, p.pin_hash, u.id);
    clearLockout(u.id);
  },
  // The owner's computer belongs to the owner who signed in on it (found by their email).
  bindOwner: (email) => {
    const u = D.get("SELECT id FROM users WHERE role = 'admin' AND active = 1 AND lower(email) = ?", String(email || '').toLowerCase());
    if (u) D.setDevice({ bound_user: u.id });
    return !!u;
  },
  // This computer now belongs to this person (they signed in on it).
  bindUser: (userId) => D.setDevice({ bound_user: userId }),
  // Lock: nobody is working until the passcode is typed.
  lock: () => S.setCurrent(null),
  forgetDevice: (opts = {}) => {
    // "Sign out" / "Remove this device": everything on it is deleted (the cloud keeps the data).
    // Changes still waiting to go to the cloud would be lost, so this refuses while any wait (unless forced).
    if (!opts.force && D.get('SELECT COUNT(*) AS n FROM outbox').n) throw new Error('Some changes have not reached the cloud yet. Connect to the internet and wait until "All saved online" shows, then sign out.');
    for (const t of [...D.SYNC_TABLES, 'stock', 'devices', 'device', 'counters', 'outbox', 'sync_errors']) D.run(`DELETE FROM ${t}`);
  },
};
