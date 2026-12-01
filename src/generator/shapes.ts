import type { Site, Vec2 } from '../core/types';
import { RULES } from '../rules/validate';
import { Builder, SHAPE_LABELS, type GenParams, type OpenPort, type ParkShape } from './generator';
import type { Rng } from './rng';

/*
 * Parcs en boucle fermée d'une forme donnée : rectangle, carré, cercle (octogone régulier), ovale
 * (octogone allongé) et triangle (rectangle isocèle). Les virages possibles sont de 45° (Y-Connect)
 * et de 90° (Curve, Bend, Turn SUS…) ; 135° = un virage de 90° suivi d'un Y-Connect. Un triangle
 * équilatéral (60°) n'est donc pas réalisable avec les modules du catalogue.
 *
 * Le parc part de l'accès sur la berge, passe par un T (T-Connect SUS) puis fait le tour de la forme
 * et revient sur l'autre côté du T : la boucle est fermée quand plus aucun port du T n'est libre.
 * Repère local : u = sens de départ le long de la berge, v = vers le large.
 */

interface Seg {
  /** Cap dans le repère local (u, v), non normalisé. */
  u: number;
  v: number;
  /** Longueur droite à remplir (multiple de 3 m). */
  len: number;
}

const r3 = (x: number) => Math.max(0, Math.round(x / 3) * 3);
const unit = (u: number, v: number) => {
  const l = Math.hypot(u, v) || 1;
  return { u: u / l, v: v / l };
};
const angleBetween = (a: Vec2, b: Vec2) => {
  let d = ((Math.atan2(b.z, b.x) - Math.atan2(a.z, a.x)) * 180) / Math.PI;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
};
const rot = (h: Vec2, deg: number): Vec2 => {
  // même convention que les caps du plan (angle trigonométrique sur x, z)
  const a = Math.atan2(h.z, h.x) + (deg * Math.PI) / 180;
  return { x: Math.cos(a), z: Math.sin(a) };
};

/** Côtés de la forme pour un périmètre visé P (m). Plusieurs variantes pour le triangle (fermeture exacte à trouver). */
function layouts(shape: ParkShape, P: number): Seg[][] {
  const split = (w: number) => {
    const a = r3((w - 3) / 2);
    return [a, Math.max(0, w - 3 - a)];
  };
  if (shape === 'rectangle' || shape === 'carre') {
    const W = Math.max(9, r3(shape === 'carre' ? P / 4 : P / 3));
    const H = Math.max(6, r3(shape === 'carre' ? P / 4 : P / 6));
    const [a, b] = split(W);
    return [[{ u: 1, v: 0, len: a }, { u: 0, v: 1, len: H }, { u: -1, v: 0, len: W }, { u: 0, v: -1, len: H }, { u: 1, v: 0, len: b }]];
  }
  if (shape === 'cercle' || shape === 'ovale') {
    const su = Math.max(6, r3(shape === 'cercle' ? P / 8 : P / 5.5));
    const sv = Math.max(3, r3(shape === 'cercle' ? P / 8 : P / 14));
    const d = Math.max(3, r3(shape === 'cercle' ? P / 8 : P / 9));
    const [a, b] = split(su);
    return [
      [
        { u: 1, v: 0, len: a },
        { u: 1, v: 1, len: d },
        { u: 0, v: 1, len: sv },
        { u: -1, v: 1, len: d },
        { u: -1, v: 0, len: su },
        { u: -1, v: -1, len: d },
        { u: 0, v: -1, len: sv },
        { u: 1, v: -1, len: d },
        { u: 1, v: 0, len: b },
      ],
    ];
  }
  // triangle rectangle isocèle : base le long de la berge, angle droit au sommet vers le large ;
  // base ≈ côté × √2 : on essaie plusieurs couples (côté, base) pour une fermeture exacte
  const out: Seg[][] = [];
  const L0 = r3(P / 3.4);
  for (const L of [L0, L0 + 3, L0 - 3, L0 + 6, L0 - 6, L0 + 9, L0 - 9].filter((x) => x >= 6))
    for (const dS of [0, -3, 3, -6, 6, -9, 9]) {
      const W = r3(L * Math.SQRT2) + dS;
      if (W < 6) continue;
      const [a, b] = split(W);
      out.push([{ u: 1, v: 0, len: a }, { u: -1, v: 1, len: L }, { u: -1, v: -1, len: L }, { u: 1, v: 0, len: b }]);
    }
  return out;
}

/** Suite de modules droits (3 ou 6 m entre connexions) remplissant exactement `len` mètres. */
export function straights(b: Builder, len: number): string[] | null {
  const pool = b.usable().filter((s) => (s.role === 'obstacle' || (s.role === 'tower' && s.H < 2.6)) && s.ports.length === 2 && (s.L === 3 || s.L === 6) && s.W <= 3.2 && s.ports[0].w <= 2);
  if (!pool.length) return len === 0 ? [] : null;
  const seq: string[] = [];
  let rest = len;
  let prev: (typeof pool)[number] | null = null;
  for (let guard = 0; rest > 0 && guard < 40; guard++) {
    const opts = pool.filter((s) => s.L <= rest && (!prev || (Math.abs(s.H - prev.H) < RULES.maxHeightStep && !(prev.role === 'tower' && s.role === 'tower'))));
    if (!opts.length) return null;
    const s = b.rng.weightedOrder(opts.map((x) => ({ item: x, w: Math.exp(-Math.abs(x.diff - b.targetDiff)) * b.novelty(x.id) })))[0];
    seq.push(s.id);
    rest -= s.L;
    prev = s;
  }
  return rest === 0 ? seq : null;
}

/** Pose un module dont une connexion libre part exactement selon `h` ; renvoie cette connexion. */
export function step(b: Builder, type: string, cur: OpenPort, h: Vec2): OpenPort | null | undefined {
  // Y-Connect toujours pris par son entrée « a » : décalage identique à chaque virage, la forme se referme exactement
  const pl = b.attach(type, cur, h, type === 'y-connect' ? 'a' : undefined);
  if (!pl) return undefined; // impossible
  return b.portsOf(pl.uid).find((p) => p.dx * h.x + p.dz * h.z > 0.95) ?? null; // null = connexion refermée sur la boucle
}

/** Tente une boucle fermée depuis la connexion `op` (accès sur la berge). */
function ring(b: Builder, op: OpenPort, segs: Seg[], corner: string): boolean {
  const tee = b.attach('t-connect-sus', op);
  if (!tee) return false;
  const tp = b.rng.shuffle(b.portsOf(tee.uid));
  if (tp.length < 2) return false;
  const start = tp[0];
  const U = { x: start.dx, z: start.dz },
    V = { x: op.dx, z: op.dz };
  const world = (s: Seg) => {
    const n = unit(s.u, s.v);
    const x = U.x * n.u + V.x * n.v,
      z = U.z * n.u + V.z * n.v;
    const l = Math.hypot(x, z) || 1;
    return { x: x / l, z: z / l };
  };
  let cur: OpenPort | null = start;
  for (let i = 0; i < segs.length; i++) {
    const h = world(segs[i]);
    const seq = straights(b, segs[i].len);
    if (!seq) return false;
    for (const t of seq) {
      if (!cur) return false;
      const n = step(b, t, cur, h);
      if (n === undefined) return false;
      cur = n;
    }
    if (i === segs.length - 1) break;
    // virage vers le côté suivant : 45° (Y-Connect), 90° (virage), 135° (virage + Y-Connect)
    const next = world(segs[i + 1]);
    const ang = angleBetween(h, next);
    const turns: [string, Vec2][] =
      Math.abs(Math.abs(ang) - 45) < 1
        ? [['y-connect', next]]
        : Math.abs(Math.abs(ang) - 90) < 1
          ? [[corner, next]]
          : Math.abs(Math.abs(ang) - 135) < 1
            ? [
                [corner, rot(h, Math.sign(ang) * 90)],
                ['y-connect', next],
              ]
            : [];
    if (!turns.length) return false;
    for (const [t, th] of turns) {
      if (!cur) return false;
      const n = step(b, t, cur, th);
      if (n === undefined) return false;
      cur = n;
    }
  }
  // fermée : plus aucune connexion libre sur le T
  return b.portsOf(tee.uid).length === 0;
}

/** Construit un parc en boucle fermée de la forme demandée ; parc vide si la forme ne tient pas. */
export function attemptShape(site: Site, p: GenParams, rng: Rng): Builder {
  const shape = p.shape!;
  const b = new Builder(site, p, rng);
  const entry = b.placeEntry();
  if (!entry) return b;
  const corners = b.usable().filter((s) => s.loopCorner && s.diff <= b.targetDiff + 1).map((s) => s.id);
  if (!corners.length || !b.canUse('t-connect-sus') || ((shape === 'cercle' || shape === 'ovale' || shape === 'triangle') && !b.canUse('y-connect'))) {
    b.log.push(`Forme « ${SHAPE_LABELS[shape]} » impossible : modules de virage indisponibles.`);
    b.truncate(0);
    return b;
  }
  // périmètre visé : environ 0,7 place par mètre de parcours
  const P = Math.max(36, p.capacity / 0.7);
  const mark = b.mods.length;
  for (const scale of [1, 0.85, 1.15, 0.7, 1.3, 0.55]) {
    for (const segs of layouts(shape, P * scale).slice(0, shape === 'triangle' ? 49 : 1)) {
      for (let k = 0; k < (shape === 'triangle' ? 2 : 3); k++) {
        if (ring(b, entry, segs, rng.pick(corners))) {
          const W = segs.reduce((m, s) => Math.max(m, s.len), 0);
          b.log.push(`Parc en ${SHAPE_LABELS[shape].toLowerCase()} fermé (côtés jusqu'à ${W} m).`);
          b.placeAccesses();
          b.placeWatch();
          b.closeDeadEnds();
          b.placeWatch();
          if (p.standalones) b.placeStandalones();
          return b;
        }
        b.truncate(mark);
      }
    }
  }
  b.truncate(0); // échec : parc vide (le générateur repasse alors en parc libre)
  b.log.push(`Forme « ${SHAPE_LABELS[shape]} » impossible sur ce plan d'eau : agrandissez-le ou baissez la capacité.`);
  return b;
}
