// Serveur My Park CDLD : fichiers statiques (dist/) + API comptes, parcs, activité et administration.
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileStore, pgStore } from './store.js';
import { overview, userInsights } from './insights.js';
import { searchPlaces, waterAround } from './geo.js';
import { askAssistant, assistantEnabled } from './assistant.js';

const scrypt = promisify(scryptCb);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const PORT = Number(process.env.PORT ?? 3001);
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
/** Adresses e-mail promues administrateur (séparées par des virgules). */
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const TOKEN_DAYS = 30;
const MAX_BODY = 5 * 1024 * 1024;
const EVENT_TYPES = new Set([
  'session',
  'heartbeat',
  'generate',
  'template',
  'pen',
  'module_add',
  'save',
  'export_pdf',
  'export_csv',
  'export_anchors',
  'play',
  'season_extend',
  'season_recompose',
  'quote_request',
  'shore_edit',
  'real_site',
  'assistant',
  'start_mode',
  'recent_open',
  'fleet_update',
  'fleet_propose',
  'account_prompt',
]);
const PARK_STATUSES = new Set(['draft', 'quote_requested', 'quote_sent', 'won', 'lost']);

// ------------------------------------------------------------ authentification

async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [salt, hex] = stored.split(':');
  const key = await scrypt(pw, Buffer.from(salt, 'hex'), 64);
  const ref = Buffer.from(hex, 'hex');
  return ref.length === key.length && timingSafeEqual(ref, key);
}
const sign = (payload) => createHmac('sha256', SECRET).update(payload).digest('base64url');
function makeToken(uid) {
  const payload = Buffer.from(JSON.stringify({ uid, exp: Date.now() + TOKEN_DAYS * 864e5 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
function readToken(req) {
  const m = (req.headers.authorization ?? '').match(/^Bearer (.+)\.(.+)$/);
  if (!m) return null;
  const expected = Buffer.from(sign(m[1]));
  const got = Buffer.from(m[2]);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(m[1], 'base64url').toString());
    return exp > Date.now() ? uid : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ HTTP

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.glb': 'model/gltf-binary', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const fail = (status, message) => Object.assign(new Error(message), { status });

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(fail(413, 'Requête trop volumineuse'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch {
        reject(fail(400, 'JSON invalide'));
      }
    });
  });
}
const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, company: u.company ?? '', phone: u.phone ?? '', role: u.role ?? 'user', created_at: u.created_at ?? null });
const validProject = (p) => p && p.version === 1 && Array.isArray(p.modules) && p.site && typeof p.name === 'string';
const cleanStats = (s) => {
  if (!s || typeof s !== 'object') return {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const types = {};
  for (const [k, v] of Object.entries(s.types ?? {}).slice(0, 120)) if (/^[a-z0-9-]{1,40}$/.test(k)) types[k] = num(v);
  return { modules: num(s.modules), capacity: num(s.capacity), total: num(s.total), errors: num(s.errors), warnings: num(s.warnings), types, kind: s.kind === 'pool' ? 'pool' : 'lake' };
};
/** Limite d'appels à l'assistant par adresse IP : 20 par minute, 200 par jour. */
const rate = new Map();
function rateOk(req) {
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
  const now = Date.now();
  const r = rate.get(ip) ?? { min: now, nMin: 0, day: now, nDay: 0 };
  if (now - r.min > 60e3) Object.assign(r, { min: now, nMin: 0 });
  if (now - r.day > 864e5) Object.assign(r, { day: now, nDay: 0 });
  r.nMin++;
  r.nDay++;
  rate.set(ip, r);
  if (rate.size > 5000) rate.delete(rate.keys().next().value);
  return r.nMin <= 20 && r.nDay <= 200;
}
/** Passeport d'un module possédé : champs bornés, historique limité. */
const UNIT_STATUS = new Set(['service', 'repair', 'stored', 'retired']);
const LOG_KINDS = new Set(['commissioning', 'season', 'inspection', 'repair', 'cleaning', 'storage', 'other']);
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? '')) ? String(v) : null);
function cleanUnit(u) {
  if (!u || typeof u !== 'object' || !/^[a-z0-9-]{1,40}$/.test(String(u.type ?? ''))) return null;
  const s = (v, n) => String(v ?? '').trim().slice(0, n);
  return {
    id: /^[a-z0-9]{6,24}$/.test(String(u.id ?? '')) ? u.id : Math.random().toString(36).slice(2, 12),
    type: u.type,
    serial: s(u.serial, 60),
    commissioned: day(u.commissioned),
    status: UNIT_STATUS.has(u.status) ? u.status : 'service',
    location: s(u.location, 120),
    nextCheck: day(u.nextCheck),
    notes: s(u.notes, 2000),
    usage: cleanUsage(u.usage),
    log: (Array.isArray(u.log) ? u.log : []).slice(0, 200).map((e) => ({
      date: day(e?.date) ?? new Date().toISOString().slice(0, 10),
      kind: LOG_KINDS.has(e?.kind) ? e.kind : 'other',
      text: s(e?.text, 500),
      cost: Number.isFinite(Number(e?.cost)) && Number(e.cost) > 0 ? Math.round(Number(e.cost)) : 0,
      ...(e?.kind === 'season' && Number(e?.hours) > 0 ? { hours: Math.min(5000, Math.round(Number(e.hours))) } : {}),
    })),
  };
}
function cleanUsage(x) {
  if (!x || typeof x !== 'object') return undefined;
  const n = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v) * 10) / 10)) : d);
  return { days: n(x.days, 0, 366, 100), hours: n(x.hours, 0, 24, 7), intensity: ['low', 'normal', 'high'].includes(x.intensity) ? x.intensity : 'normal' };
}
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);

async function api(store, req, res, path) {
  if (path === '/api/health') return send(res, 200, { ok: true, storage: store.kind });
  if (req.method === 'GET' && path === '/api/catalog') return send(res, 200, { overrides: (await store.getSetting('catalog')) ?? {} });

  // ---------------------------------------------------------- assistant de conception
  if (req.method === 'POST' && path === '/api/assistant') {
    const { message, brief, history } = await readBody(req);
    const msg = str(message, 600);
    if (!msg) return send(res, 400, { error: 'Message vide.' });
    // sans clé Claude : le navigateur répond avec son propre analyseur
    if (!assistantEnabled()) return send(res, 200, { result: null, mode: 'local' });
    if (!rateOk(req)) return send(res, 200, { result: null, mode: 'local', note: 'limite atteinte' });
    try {
      const result = await askAssistant(msg, brief && typeof brief === 'object' ? brief : {}, Array.isArray(history) ? history : []);
      return send(res, 200, { result, mode: result ? 'claude' : 'local' });
    } catch (e) {
      console.error('assistant :', e.message);
      return send(res, 200, { result: null, mode: 'local' });
    }
  }

  // ---------------------------------------------------------- site réel (cartographie)
  if (req.method === 'GET' && path.startsWith('/api/geo/')) {
    const url = new URL(req.url ?? '/', 'http://x');
    if (path === '/api/geo/search') {
      const q = str(url.searchParams.get('q'), 160);
      if (q.length < 2) return send(res, 400, { error: 'Recherche trop courte.' });
      return send(res, 200, { results: await searchPlaces(q) });
    }
    if (path === '/api/geo/water') {
      const lat = Number(url.searchParams.get('lat')),
        lon = Number(url.searchParams.get('lon'));
      const radius = Math.max(100, Math.min(3000, Number(url.searchParams.get('r')) || 800));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85 || Math.abs(lon) > 180) return send(res, 400, { error: 'Coordonnées invalides.' });
      return send(res, 200, { water: await waterAround(lat, lon, radius) });
    }
  }

  if (req.method === 'POST' && path === '/api/auth/register') {
    const { email, password, name, company, phone } = await readBody(req);
    const e = str(email).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return send(res, 400, { error: 'Adresse e-mail invalide.' });
    if (String(password ?? '').length < 8) return send(res, 400, { error: 'Le mot de passe doit faire au moins 8 caractères.' });
    if (await store.userByEmail(e)) return send(res, 409, { error: 'Un compte existe déjà avec cette adresse.' });
    const u = await store.createUser({
      email: e,
      name: str(name, 80) || e.split('@')[0],
      company: str(company, 120),
      phone: str(phone, 40),
      pass: await hashPassword(String(password)),
      role: ADMIN_EMAILS.has(e) ? 'admin' : 'user',
    });
    await store.addEvents([{ user_id: u.id, type: 'session' }]);
    return send(res, 201, { token: makeToken(u.id), user: publicUser(u) });
  }
  if (req.method === 'POST' && path === '/api/auth/login') {
    const { email, password } = await readBody(req);
    let u = await store.userByEmail(str(email).toLowerCase());
    if (!u || !(await checkPassword(String(password ?? ''), u.pass))) return send(res, 401, { error: 'E-mail ou mot de passe incorrect.' });
    if (u.disabled) return send(res, 403, { error: 'Ce compte est désactivé. Contactez-nous.' });
    if (ADMIN_EMAILS.has(u.email) && u.role !== 'admin') u = { ...u, ...(await store.updateUser(u.id, { role: 'admin' })) };
    await store.updateUser(u.id, { last_seen: new Date().toISOString() });
    await store.addEvents([{ user_id: u.id, type: 'session' }]);
    return send(res, 200, { token: makeToken(u.id), user: publicUser(u) });
  }

  const uid = readToken(req);
  if (!uid) return send(res, 401, { error: 'Connexion requise.' });
  const user = await store.userById(uid);
  if (!user || user.disabled) return send(res, 401, { error: 'Compte introuvable ou désactivé.' });

  if (req.method === 'GET' && path === '/api/me') {
    await store.updateUser(uid, { last_seen: new Date().toISOString() });
    return send(res, 200, { user: publicUser(user) });
  }
  // profil : nom, société, téléphone ; changement de mot de passe avec l'actuel
  if (req.method === 'PUT' && path === '/api/me') {
    const body = await readBody(req);
    const patch = {};
    if ('name' in body) {
      const name = str(body.name, 120);
      if (!name) return send(res, 400, { error: 'Le nom est obligatoire.' });
      patch.name = name;
    }
    for (const k of ['company', 'phone']) if (k in body) patch[k] = str(body[k], 120);
    if (body.newPassword) {
      if (String(body.newPassword).length < 8) return send(res, 400, { error: 'Le nouveau mot de passe doit faire au moins 8 caractères.' });
      if (!(await checkPassword(String(body.password ?? ''), user.pass))) return send(res, 400, { error: 'Mot de passe actuel incorrect.' });
      patch.pass = await hashPassword(String(body.newPassword));
    }
    return send(res, 200, { user: publicUser(await store.updateUser(uid, patch)) });
  }
  if (req.method === 'POST' && path === '/api/events') {
    const { events } = await readBody(req);
    const rows = (Array.isArray(events) ? events : [])
      .slice(0, 50)
      .filter((e) => EVENT_TYPES.has(e?.type))
      .map((e) => ({ user_id: uid, park_id: Number.isInteger(e.park_id) ? e.park_id : null, type: e.type, data: e.data && typeof e.data === 'object' ? JSON.parse(JSON.stringify(e.data).slice(0, 2000) || 'null') : null }));
    if (rows.length) await store.addEvents(rows);
    await store.updateUser(uid, { last_seen: new Date().toISOString() });
    return send(res, 200, { ok: true, stored: rows.length });
  }

  // ---------------------------------------------------------- bibliothèque de modules (passeports)
  if (path === '/api/fleet') {
    if (req.method === 'GET') return send(res, 200, { units: (await store.getSetting(`fleet:${uid}`)) ?? [] });
    if (req.method === 'PUT') {
      const { units } = await readBody(req);
      if (!Array.isArray(units)) return send(res, 400, { error: 'Liste de modules attendue.' });
      const clean = units.slice(0, 600).map(cleanUnit).filter(Boolean);
      await store.setSetting(`fleet:${uid}`, clean);
      return send(res, 200, { units: clean });
    }
  }

  // ---------------------------------------------------------- parcs du client
  if (req.method === 'GET' && path === '/api/parks') return send(res, 200, { parks: await store.listParks(uid) });
  if (req.method === 'POST' && path === '/api/parks') {
    const { project, stats } = await readBody(req);
    if (!validProject(project)) return send(res, 400, { error: 'Projet invalide.' });
    const park = await store.createPark(uid, { name: project.name.slice(0, 120), data: project, stats: cleanStats(stats) });
    await store.addEvents([{ user_id: uid, park_id: park.id, type: 'save' }]);
    return send(res, 201, { park });
  }
  let m = path.match(/^\/api\/parks\/(\d+)(\/quote-request|\/duplicate)?$/);
  if (m) {
    const pid = Number(m[1]);
    const p = await store.getPark(pid);
    const isAdmin = user.role === 'admin';
    if (!p || (p.user_id !== uid && !isAdmin)) return send(res, 404, { error: 'Parc introuvable.' });
    // copie d'un projet (espace client)
    if (m[2] === '/duplicate' && req.method === 'POST') {
      const name = `${p.name} (copie)`.slice(0, 120);
      const park = await store.createPark(uid, { name, data: { ...p.data, name }, stats: p.stats ?? {} });
      await store.addEvents([{ user_id: uid, park_id: park.id, type: 'save' }]);
      return send(res, 201, { park });
    }
    if (m[2] === '/quote-request' && req.method === 'POST') {
      const { message } = await readBody(req);
      const quote = { ...(p.quote ?? {}), requested_at: new Date().toISOString(), message: str(message, 2000) };
      const park = await store.updatePark(pid, { status: p.status === 'draft' ? 'quote_requested' : p.status, quote });
      await store.addEvents([{ user_id: uid, park_id: pid, type: 'quote_request', data: { message: quote.message } }]);
      return send(res, 200, { park });
    }
    if (req.method === 'GET') return send(res, 200, { park: { id: p.id, name: p.name, status: p.status, updated_at: p.updated_at, project: p.data } });
    if (req.method === 'PUT') {
      const { project, stats } = await readBody(req);
      if (!validProject(project)) return send(res, 400, { error: 'Projet invalide.' });
      const park = await store.updatePark(pid, { name: project.name.slice(0, 120), data: project, stats: cleanStats(stats) });
      if (p.user_id === uid) await store.addEvents([{ user_id: uid, park_id: pid, type: 'save' }]);
      return send(res, 200, { park });
    }
    // renommage seul (espace client) : le nom du projet est aussi mis à jour dans ses données
    if (req.method === 'PATCH') {
      const { name } = await readBody(req);
      const n = str(name, 120);
      if (!n) return send(res, 400, { error: 'Nom vide.' });
      const park = await store.updatePark(pid, { name: n, data: { ...p.data, name: n } });
      return send(res, 200, { park });
    }
    if (req.method === 'DELETE') {
      await store.deletePark(pid);
      return send(res, 200, { ok: true });
    }
  }

  // ---------------------------------------------------------- administration
  if (!path.startsWith('/api/admin/')) return send(res, 404, { error: 'Route inconnue.' });
  if (user.role !== 'admin') return send(res, 403, { error: 'Accès réservé aux administrateurs.' });
  const since = new Date(Date.now() - 120 * 864e5).toISOString();

  if (req.method === 'GET' && path === '/api/admin/overview') {
    const [users, parks, events] = await Promise.all([store.listUsers(), store.listAllParks(), store.listEvents({ since })]);
    const ins = userInsights(users, parks, events);
    return send(res, 200, overview(users, parks, events, ins));
  }
  if (req.method === 'GET' && path === '/api/admin/users') {
    const [users, parks, events] = await Promise.all([store.listUsers(), store.listAllParks(), store.listEvents({ since })]);
    return send(res, 200, { users: userInsights(users, parks, events) });
  }
  // parc installé chez tous les clients (passeports) + modules vendus et en devis
  if (req.method === 'GET' && path === '/api/admin/fleet') {
    const [users, parks] = await Promise.all([store.listUsers(), store.listAllParks()]);
    const fleets = [];
    for (const u of users) {
      const units = (await store.getSetting(`fleet:${u.id}`)) ?? [];
      if (units.length) fleets.push({ user: { id: u.id, name: u.name, company: u.company, email: u.email, phone: u.phone }, units });
    }
    const sales = parks.filter((p) => p.status !== 'draft').map((p) => ({ id: p.id, user_id: p.user_id, status: p.status, updated_at: p.updated_at, types: p.stats?.types ?? {}, total: p.quote?.total ?? p.stats?.total ?? 0 }));
    return send(res, 200, { fleets, sales });
  }
  m = path.match(/^\/api\/admin\/users\/(\d+)(\/followup)?$/);
  if (m) {
    const tid = Number(m[1]);
    const target = await store.userById(tid);
    if (!target) return send(res, 404, { error: 'Compte introuvable.' });
    if (m[2] && req.method === 'POST') {
      const { channel, note, next_date } = await readBody(req);
      const followup = { ...(target.followup ?? {}), last_contact: new Date().toISOString(), last_channel: str(channel, 20), next_date: next_date ? str(next_date, 30) : null, count: (target.followup?.count ?? 0) + 1 };
      await store.addEvents([{ user_id: tid, type: 'followup', data: { channel: str(channel, 20), note: str(note, 2000), by: user.email, next_date: followup.next_date } }]);
      return send(res, 200, { user: await store.updateUser(tid, { followup }) });
    }
    if (req.method === 'GET') {
      const [parks, events] = await Promise.all([store.listParks(tid), store.listEvents({ userId: tid })]);
      const ins = userInsights([{ ...target, pass: undefined }], parks, events)[0];
      const { pass, ...safe } = target;
      void pass;
      return send(res, 200, { user: { ...safe, ...ins }, parks, events: events.slice(-300).reverse(), fleet: (await store.getSetting(`fleet:${tid}`)) ?? [] });
    }
    if (req.method === 'PATCH') {
      const body = await readBody(req);
      const patch = {};
      for (const k of ['name', 'company', 'phone', 'notes']) if (k in body) patch[k] = str(body[k], k === 'notes' ? 5000 : 120);
      if ('role' in body) patch.role = body.role === 'admin' ? 'admin' : 'user';
      if ('disabled' in body) patch.disabled = !!body.disabled;
      if ('followup' in body && body.followup && typeof body.followup === 'object') patch.followup = { ...(target.followup ?? {}), ...body.followup };
      if (tid === uid && (patch.role === 'user' || patch.disabled)) return send(res, 400, { error: 'Vous ne pouvez pas retirer vos propres droits.' });
      return send(res, 200, { user: await store.updateUser(tid, patch) });
    }
    if (req.method === 'DELETE') {
      if (tid === uid) return send(res, 400, { error: 'Vous ne pouvez pas supprimer votre propre compte.' });
      await store.deleteUser(tid);
      return send(res, 200, { ok: true });
    }
  }
  if (req.method === 'GET' && path === '/api/admin/parks') {
    const [users, parks] = await Promise.all([store.listUsers(), store.listAllParks()]);
    const byId = new Map(users.map((u) => [u.id, u]));
    return send(res, 200, { parks: parks.map((p) => ({ ...p, owner: byId.get(p.user_id) ? { id: p.user_id, email: byId.get(p.user_id).email, name: byId.get(p.user_id).name, company: byId.get(p.user_id).company } : null })) });
  }
  m = path.match(/^\/api\/admin\/parks\/(\d+)$/);
  if (m) {
    const pid = Number(m[1]);
    const p = await store.getPark(pid);
    if (!p) return send(res, 404, { error: 'Parc introuvable.' });
    if (req.method === 'GET') {
      const owner = await store.userById(p.user_id);
      return send(res, 200, { park: { ...p, owner: owner ? publicUser(owner) : null } });
    }
    if (req.method === 'PUT') {
      const body = await readBody(req);
      const patch = {};
      if (body.project) {
        if (!validProject(body.project)) return send(res, 400, { error: 'Projet invalide.' });
        patch.data = body.project;
        patch.name = body.project.name.slice(0, 120);
      }
      if (body.stats) patch.stats = cleanStats(body.stats);
      if (body.status) {
        if (!PARK_STATUSES.has(body.status)) return send(res, 400, { error: 'Statut inconnu.' });
        patch.status = body.status;
      }
      if (body.quote !== undefined) patch.quote = body.quote;
      return send(res, 200, { park: await store.updatePark(pid, patch) });
    }
    if (req.method === 'DELETE') {
      await store.deletePark(pid);
      return send(res, 200, { ok: true });
    }
  }
  if (path === '/api/admin/catalog') {
    if (req.method === 'GET') return send(res, 200, { overrides: (await store.getSetting('catalog')) ?? {} });
    if (req.method === 'PUT') {
      const { overrides } = await readBody(req);
      const clean = {};
      for (const [id, o] of Object.entries(overrides ?? {})) {
        if (!/^[a-z0-9-]{1,40}$/.test(id) || !o || typeof o !== 'object') continue;
        const c = {};
        for (const k of ['price', 'cap', 'anchors']) if (Number.isFinite(Number(o[k])) && o[k] !== '' && o[k] !== null) c[k] = Math.max(0, Number(o[k]));
        if (o.disabled) c.disabled = true;
        if ([90, 180, 270].includes(Number(o.modelRot))) c.modelRot = Number(o.modelRot);
        if (Object.keys(c).length) clean[id] = c;
      }
      await store.setSetting('catalog', clean);
      return send(res, 200, { overrides: clean });
    }
  }
  return send(res, 404, { error: 'Route inconnue.' });
}

async function serveStatic(req, res, path) {
  let file = normalize(join(DIST, decodeURIComponent(path)));
  if (!file.startsWith(DIST)) return send(res, 403, { error: 'Interdit' });
  if (path === '/admin' || path === '/admin/') file = join(DIST, 'admin.html');
  if (path === '/catalogue' || path === '/catalogue/') file = join(DIST, 'catalogue.html');
  if (path === '/compte' || path === '/compte/') file = join(DIST, 'compte.html');
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
  } catch {
    file = join(DIST, 'index.html'); // application monopage
  }
  try {
    const body = await readFile(file);
    const immutable = file.includes(join(DIST, 'assets'));
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('Introuvable');
  }
}

// Données de démonstration (SEED_DEMO=1) : comptes fictifs @demo.parkcraft.fr, ajoutés seulement s'il n'y en a pas déjà.
if (process.env.SEED_DEMO === '1') {
  try {
    execFileSync(join(ROOT, 'node_modules', '.bin', 'vite-node'), [join(ROOT, 'scripts', 'seed-demo.ts'), '--if-empty'], { cwd: ROOT, stdio: 'inherit', timeout: 180000 });
  } catch (e) {
    console.error('Données de démonstration non chargées :', e.message);
  }
}

const store = process.env.DATABASE_URL ? await pgStore(process.env.DATABASE_URL) : fileStore(ROOT);
await store.init();

/**
 * Compte administrateur garanti (ADMIN_EMAIL + ADMIN_PASSWORD) : créé s'il n'existe pas, remis
 * administrateur et resynchronisé sur le mot de passe configuré à chaque démarrage.
 */
async function ensureAdmin() {
  const email = (process.env.ADMIN_EMAIL ?? '').trim().toLowerCase();
  const pw = process.env.ADMIN_PASSWORD ?? '';
  if (!email || pw.length < 8) return;
  ADMIN_EMAILS.add(email);
  const u = await store.userByEmail(email);
  if (!u) await store.createUser({ email, name: 'Administrateur', company: '', phone: '', pass: await hashPassword(pw), role: 'admin' });
  else if (u.role !== 'admin' || u.disabled || !(await checkPassword(pw, u.pass))) await store.updateUser(u.id, { role: 'admin', disabled: false, pass: await hashPassword(pw) });
}
await ensureAdmin();

createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  try {
    if (path.startsWith('/api/')) return await api(store, req, res, path);
    return await serveStatic(req, res, path);
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status ?? 500, { error: e.status ? e.message : 'Erreur serveur.' });
  }
}).listen(PORT, () => console.log(`My Park CDLD sur http://localhost:${PORT} (stockage : ${store.kind}, admins : ${[...ADMIN_EMAILS].join(', ') || 'aucun'})`));
