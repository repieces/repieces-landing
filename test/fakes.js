// Fausses dépendances pour les tests : base Supabase en mémoire (sous-ensemble de l'API utilisée), Stripe, e-mails.
// Aucune connexion réseau : rien ne touche la base de production ni le compte Stripe.
const { Readable } = require('stream');
const C = require('../lib/common');

const tick = () => new Promise((r) => setImmediate(r));

// "data->stripe->>paymentIntent" → valeur (->> rend du texte, comme Postgres)
function readPath(row, path) {
  if (!path.includes('->')) return row[path];
  const parts = path.split(/(->>|->)/); let v = row[parts[0]]; let asText = false;
  for (let i = 1; i < parts.length; i += 2) { asText = parts[i] === '->>'; v = v == null ? undefined : v[parts[i + 1]]; }
  if (v === undefined) return null;
  return asText ? (v === null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v)) : v;
}
function containsJson(hay, needle) {
  if (Array.isArray(needle)) return Array.isArray(hay) && needle.every((n) => hay.some((h) => containsJson(h, n)));
  if (needle && typeof needle === 'object') return !!hay && typeof hay === 'object' && Object.keys(needle).every((k) => containsJson(hay[k], needle[k]));
  return hay === needle;
}

class Query {
  constructor(db, table) { this.db = db; this.table = table; this.filters = []; this.op = 'select'; this.n = Infinity; this.single = false; this.ret = false; }
  t() { return this.db.tables[this.table] || (this.db.tables[this.table] = new Map()); }
  select() { if (this.op !== 'select') this.ret = true; return this; }
  insert(row) { this.op = 'insert'; this.payload = row; return this; }
  upsert(row) { this.op = 'upsert'; this.payload = row; return this; }
  update(v) { this.op = 'update'; this.payload = v; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(p, v) { this.filters.push((r) => { const x = readPath(r, p); return x === v || (x != null && String(x) === String(v)); }); return this; }
  neq(p, v) { this.filters.push((r) => String(readPath(r, p)) !== String(v)); return this; }
  is(p, v) { this.filters.push((r) => (readPath(r, p) == null) === (v === null)); return this; }
  like(p, v) { const re = new RegExp('^' + v.replace(/%/g, '.*') + '$'); this.filters.push((r) => re.test(String(readPath(r, p)))); return this; }
  in(p, vals) { const set = vals.map(String); this.filters.push((r) => set.includes(String(readPath(r, p)))); return this; }
  contains(p, v) { this.filters.push((r) => containsJson(readPath(r, p), v)); return this; }
  order() { return this; }
  limit(n) { this.n = n; return this; }
  maybeSingle() { this.single = true; return this; }
  match() { return [...this.t().values()].filter((r) => this.filters.every((f) => f(r))); }
  async exec() {
    await tick(); // laisse les autres requêtes s'intercaler, comme sur le réseau
    const t = this.t(); const clone = (r) => JSON.parse(JSON.stringify(r));
    if (this.op === 'insert') { const rows = [].concat(this.payload); if (rows.some((r) => t.has(r.id))) return { data: null, error: { message: 'duplicate key' } }; rows.forEach((r) => t.set(r.id, clone(r))); return { data: rows, error: null }; }
    if (this.op === 'upsert') { [].concat(this.payload).forEach((r) => t.set(r.id, { ...(t.get(r.id) || {}), ...clone(r) })); return { data: null, error: null }; }
    const rows = this.match();
    if (this.op === 'update') { rows.forEach((r) => Object.assign(r, clone(this.payload))); return { data: this.ret ? rows.map((r) => ({ id: r.id })) : null, error: null }; }
    if (this.op === 'delete') { rows.forEach((r) => t.delete(r.id)); return { data: this.ret ? rows.map((r) => ({ id: r.id })) : null, error: null }; }
    const out = rows.slice(0, this.n).map(clone);
    return { data: this.single ? (out[0] || null) : out, error: null };
  }
  then(res, rej) { return this.exec().then(res, rej); }
}

function fakeDb() {
  const db = { tables: {} };
  db.from = (table) => new Query(db, table);
  db.put = (table, id, data, owner = null) => { (db.tables[table] ||= new Map()).set(id, { id, owner, data: { ...data, id } }); };
  db.get = (table, id) => { const r = db.tables[table] && db.tables[table].get(id); return r ? r.data : null; };
  return db;
}

function fakeStripe() {
  const s = { calls: { transfers: [], refunds: [], reversals: [] }, idem: new Map() };
  const idem = (key, fn) => { if (key && s.idem.has(key)) return s.idem.get(key); const v = fn(); if (key) s.idem.set(key, v); return v; };
  s.webhooks = { constructEvent: (raw) => JSON.parse(raw.toString('utf8')) };
  s.paymentIntents = { retrieve: async () => ({ latest_charge: { id: 'ch_test' } }) };
  s.transfers = {
    create: async (p, o = {}) => { await tick(); return idem(o.idempotencyKey, () => { const t = { id: 'tr_' + (s.calls.transfers.length + 1), ...p, reversed: false, created: 1 }; s.calls.transfers.push(t); return t; }); },
    list: async ({ transfer_group }) => ({ data: s.calls.transfers.filter((t) => t.transfer_group === transfer_group) }),
    createReversal: async (id, p, o = {}) => idem(o.idempotencyKey, () => { s.calls.reversals.push(id); return { id: 'trr_' + id }; }),
  };
  s.refunds = { create: async (p, o = {}) => { await tick(); return idem(o.idempotencyKey, () => { const r = { id: 're_' + (s.calls.refunds.length + 1), amount: 1000, ...p }; s.calls.refunds.push(r); return r; }); } };
  s.coupons = { create: async () => ({ id: 'co_1' }) };
  s.calls.sessions = [];
  s.checkout = { sessions: { create: async (p) => { await tick(); const x = { id: 'cs_' + (s.calls.sessions.length + 1), url: 'https://checkout.stripe.test/' + (s.calls.sessions.length + 1), ...p }; s.calls.sessions.push(x); return x; } } };
  return s;
}

// Installe les fausses dépendances dans lib/common (les modules les appellent via l'objet C).
function install({ user } = {}) {
  const db = fakeDb(); const stripe = fakeStripe(); const mails = [];
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  delete process.env.BOXTAL_LABELS; delete process.env.CRON_SECRET;
  C.admin = () => db;
  C.stripeClient = () => stripe;
  C.sendMail = async (m) => { mails.push(m); return true; };
  const ctx = { db, stripe, mails, user: user || { id: 'buyer', email: 'b@test.fr' } };
  C.requireUser = async () => ctx.user;
  return ctx;
}

function fakeRes() {
  const res = { code: 200, body: null, headers: {} };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.end = () => res;
  res.setHeader = (k, v) => { res.headers[k] = v; };
  return res;
}
function jsonReq(body, headers = {}) { return { method: 'POST', headers: { authorization: 'Bearer test', ...headers }, body, query: {} }; }
function rawReq(obj) { const r = Readable.from([Buffer.from(JSON.stringify(obj))]); r.method = 'POST'; r.headers = { 'stripe-signature': 't=1,v1=x' }; r.query = {}; return r; }

// Requête JSON lue en flux (fonctions avec bodyParser: false, ex. api/boxtal.js).
function streamReq(body, headers = {}) { const r = Readable.from([Buffer.from(JSON.stringify(body))]); r.method = 'POST'; r.headers = { authorization: 'Bearer test', ...headers }; r.query = {}; return r; }

module.exports = { install, fakeRes, jsonReq, rawReq, streamReq };
