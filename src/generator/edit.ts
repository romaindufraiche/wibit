import { spec } from '../catalog/modules';
import { worldPorts } from '../core/geometry';
import { buildGraph } from '../core/graph';
import type { ModuleSpec, Placed, Project, Site } from '../core/types';
import { validate } from '../rules/validate';
import { Builder, type GenParams } from './generator';
import { hashSeed, makeRng } from './rng';

/*
 * Modifications d'un parc existant demandées à l'assistant : retirer, remplacer, corriger les erreurs.
 * Le parc n'est jamais régénéré ; les règles du générateur s'appliquent aux modules posés.
 */

export interface EditResult {
  /** Parc complet après modification. */
  modules: Placed[];
  /** Nombre de modules visés effectivement traités. */
  done: number;
  /** Remarques pour la réponse (modules de liaison posés, impossibilités). */
  notes: string[];
}

const straightLen = (s: ModuleSpec) => {
  if (s.ports.length !== 2) return null;
  const [p, q] = s.ports;
  if (p.dx * q.dx + p.dz * q.dz > -0.99) return null;
  return Math.hypot(p.x - q.x, p.z - q.z);
};

/** Transformations où `to` occupe la place de `m` avec ses connexions aux mêmes endroits. */
function sameSpot(m: Placed, to: ModuleSpec): Placed[] {
  const from = worldPorts(m, spec(m.type));
  const out: Placed[] = [];
  for (const rot of [m.rot, m.rot + Math.PI, m.rot + Math.PI / 2, m.rot - Math.PI / 2]) {
    const cand: Placed = { uid: `${m.uid}~`, type: to.id, x: m.x, z: m.z, rot };
    const wp = worldPorts(cand, to);
    if (from.every((a) => wp.some((b) => Math.hypot(a.x - b.x, a.z - b.z) < 0.15 && a.dx * b.dx + a.dz * b.dz > 0.95))) out.push(cand);
  }
  return out;
}

/** Module de liaison simple et de même longueur, pour garder un parcours relié quand on retire un obstacle. */
function bridgeFor(b: Builder, m: Placed): ModuleSpec | null {
  const L = straightLen(spec(m.type));
  if (L === null) return null;
  const prefs = ['plank', 'bridge', 'base', 'balancebeam', 'hop', 'balancebar-s'];
  const opts = b
    .usable()
    .filter((s) => s.id !== m.type && s.role !== 'terminal' && s.role !== 'watch' && straightLen(s) !== null && Math.abs(straightLen(s)! - L) < 0.05 && s.diff <= 2)
    .sort((x, y) => (prefs.indexOf(x.id) + 99) % 99 - ((prefs.indexOf(y.id) + 99) % 99) || x.diff - y.diff);
  return opts[0] ?? null;
}

const fits = (b: Builder, c: Placed) => b.fits(spec(c.type), { x: c.x, z: c.z, rot: c.rot }, null);

/** Retire les modules visés (au plus `count`) ; un obstacle au milieu d'un parcours est remplacé par une liaison simple. */
export function removeFromPark(site: Site, mods: Placed[], params: GenParams, match: (m: Placed) => boolean, count: number): EditResult {
  let cur = [...mods];
  const notes: string[] = [];
  let done = 0;
  const targets = mods.filter(match);
  for (const T of targets.slice(0, count)) {
    const g = buildGraph(cur);
    const links = g.adj.get(T.uid)?.size ?? 0;
    const rest = cur.filter((m) => m.uid !== T.uid);
    if (links >= 2) {
      const b = new Builder(site, params, makeRng(hashSeed(`${T.uid}-bridge`)));
      b.seed(rest);
      const br = bridgeFor(b, T);
      const spot = br ? sameSpot(T, br).find((c) => fits(b, c)) : undefined;
      if (br && spot) {
        cur = [...rest, { ...spot, uid: `${T.uid}b` }];
        notes.push(`${spec(T.type).name} remplacé par un ${br.name} pour garder le parcours relié.`);
        done++;
        continue;
      }
      if (links >= 3) {
        notes.push(`${spec(T.type).name} relie plusieurs branches : je le laisse pour ne pas couper le parc.`);
        continue;
      }
      notes.push(`${spec(T.type).name} retiré : le parcours est coupé à cet endroit, ajoutez un module ou une jonction pour le relier.`);
    }
    cur = rest;
    done++;
  }
  return { modules: cur, done, notes };
}

/** Remplace les modules visés par `toType`, aux mêmes connexions (ou sur la même connexion pour une fin de parcours). */
export function replaceInPark(site: Site, mods: Placed[], params: GenParams, match: (m: Placed) => boolean, toType: string, count: number): EditResult {
  const to = spec(toType);
  let cur = [...mods];
  const notes: string[] = [];
  let done = 0;
  for (const T of mods.filter(match).slice(0, count)) {
    const rest = cur.filter((m) => m.uid !== T.uid);
    const b = new Builder(site, params, makeRng(hashSeed(`${T.uid}-${toType}`)));
    b.seed(rest);
    let spot = sameSpot(T, to).find((c) => fits(b, c));
    if (!spot && spec(T.type).ports.length === 1 && to.ports.length >= 1) {
      // fin de parcours : le nouveau module se pose sur la connexion libérée
      const tp = worldPorts(T, spec(T.type))[0];
      const freed = b.free.find((f) => Math.hypot(f.x - tp.x, f.z - tp.z) < 0.3);
      const pl = freed ? b.attach(toType, freed) : null;
      if (pl) spot = pl;
    }
    if (!spot) {
      notes.push(`${to.name} n'a pas les mêmes connexions que ${spec(T.type).name} (${spec(T.type).L} × ${spec(T.type).W} m) : impossible de le mettre à sa place sans casser le parcours.`);
      continue;
    }
    cur = [...rest, { ...spot, uid: `${T.uid}r` }];
    done++;
  }
  return { modules: cur, done, notes };
}

/** Corrige les erreurs de règles : îlot sans accès → un accès ; sinon retrait (ou liaison simple) des modules en faute. */
export function fixErrors(site: Site, mods: Placed[], params: GenParams, audience: Project['audience']): EditResult {
  let cur = [...mods];
  const notes: string[] = [];
  let done = 0;
  const order = ['R08', 'R01', 'R04', 'R02', 'R03', 'R07', 'R05'];
  for (let k = 0; k < 30; k++) {
    const errs = validate({ version: 1, name: '', site, audience, modules: cur }).filter((i) => i.level === 'error');
    if (!errs.length) break;
    errs.sort((a, b) => (order.indexOf(a.rule) + 99) % 99 - ((order.indexOf(b.rule) + 99) % 99));
    const e = errs[0];
    if (e.rule === 'R08') {
      // îlot sans accès : un Step ou une Base SUS sur une de ses connexions libres
      const b = new Builder(site, params, makeRng(hashSeed(`fix-${k}`)));
      b.seed(cur);
      const island = new Set(e.uids);
      const ok = b.free.filter((f) => island.has(f.uid)).some((f) => ['step', 'base-sus', 'base'].some((t) => !!b.attach(t, f)));
      if (ok) {
        cur = b.mods;
        notes.push('Accès ajouté à un îlot qui n’en avait pas.');
        done++;
        continue;
      }
    }
    // module en faute le moins relié (une fin de parcours plutôt qu'une jonction)
    const g = buildGraph(cur);
    const uid = [...e.uids].sort((a, b) => (g.adj.get(a)?.size ?? 0) - (g.adj.get(b)?.size ?? 0))[0];
    if (!uid) break;
    const r = removeFromPark(site, cur, params, (m) => m.uid === uid, 1);
    if (!r.done) break;
    cur = r.modules;
    done++;
  }
  const left = validate({ version: 1, name: '', site, audience, modules: cur }).filter((i) => i.level === 'error').length;
  if (left) notes.push(`${left} erreur${left > 1 ? 's' : ''} restante${left > 1 ? 's' : ''} : à corriger à la main (voir le tableau de bord).`);
  return { modules: cur, done, notes };
}
