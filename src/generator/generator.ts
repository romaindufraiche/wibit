import { MODULES, spec } from '../catalog/modules';
import { angleOf, moduleOBB, obbDistance, obbOverlap, pointInOBB, snapTransform, worldPorts, zoneOBB, type OBB } from '../core/geometry';
import { bounds, insideSite, obbInsideSite, outlineEdges, shoreEdges, siteOutline } from '../core/region';
import { buildGraph } from '../core/graph';
import { COVERAGE_TARGET, MIN_WATCH_SPACING, coverage, watchRange } from '../core/surveillance';
import { isOffshore, snapToShore } from '../editor/flag';
import type { Audience, ModuleSpec, Placed, Project, Site, Vec2 } from '../core/types';
import { AUDIENCE_LIMITS, RULES, computeStats, edgeMarginOf, validate } from '../rules/validate';
import { hashSeed, makeRng, type Rng } from './rng';
import { linkFacing, tryNetwork } from './network';
import { attemptShape } from './shapes';

/*
 * Générateur de parc « aléatoire mais cohérent ».
 *
 * Principe : on fait pousser le parc comme un graphe à partir d'un accès sur le rivage,
 * module par module, en suivant une grammaire de parcours :
 *
 *   Parc     := Accès [Boucle] Parcours Branches* Surveillance [Autonomes]
 *   Parcours := (Obstacle{1..maxRun} Connecteur)* Fin
 *   Branche  := Connecteur → Obstacle{0..3} Fin
 *
 * Chaque pose est validée immédiatement (emprise, bords, profondeur, zones de glisse/saut,
 * écart anti-coincement, transitions de hauteur, enchaînements experts). En cas d'impasse
 * on revient en arrière. On génère plusieurs variantes et on garde la meilleure selon le
 * moteur de règles (docs/REGLES.md).
 */

export interface GenParams {
  audience: Audience;
  /** Capacité visée (baigneurs simultanés). */
  capacity: number;
  /** Intensité 1 (douce) à 5 (extrême). */
  intensity: number;
  /** Intégrer une boucle InfinityLoop. */
  loop: boolean;
  /** Intégrer un grand toboggan (Wave / Mountain / ActionLoop…) si la profondeur le permet. */
  bigSlide: boolean;
  /** Ajouter des modules autonomes (Volley, Bouncer…) autour du parc. */
  standalones: boolean;
  seed: string;
  /** Budget maximal HT (modules + produits à prévoir), 0 = sans limite. */
  budget?: number;
  /** Stock de modules déjà possédés (id -> quantité) : utilisés en priorité, sans coût. */
  stock?: Record<string, number>;
  /**
   * Parcours chronométré : un long parcours d'un seul tenant, du portique de départ à l'arrivée
   * (toboggan), peu de branches, pas de boucle — pour les challenges et les courses.
   */
  course?: boolean;
  /** Point de départ du parc (drapeau posé sur la berge) : l'accès y est installé. */
  start?: Vec2;
  /** Parc en boucle fermée d'une forme donnée (rectangle, carré, cercle, ovale, triangle). */
  shape?: ParkShape;
  /**
   * Parc en réseau de boucles reliées (carrefours, traverses, plusieurs chemins). Par défaut : toujours
   * avec « boucle », et environ quatre parcs sur cinq sinon, sur lac (jamais en piscine ni en parcours chronométré).
   */
  network?: boolean;
}

/** Style réseau retenu pour ces paramètres (voir GenParams.network). */
export function wantsNetwork(site: Site, p: GenParams): boolean {
  if (p.course || site.kind === 'pool') return false;
  if (p.network !== undefined) return p.network;
  return p.loop || hashSeed(`${p.seed}-style`) % 100 < 80;
}

export type ParkShape = 'rectangle' | 'carre' | 'cercle' | 'ovale' | 'triangle';
export const SHAPE_LABELS: Record<ParkShape, string> = { rectangle: 'Rectangle', carre: 'Carré', cercle: 'Cercle', ovale: 'Ovale', triangle: 'Triangle' };

/** Les produits à prévoir (ancrages, bouées, gilets…) représentent ~15 % du prix des modules. */
export const ACCESSORY_FACTOR = 1.15;

export const DEFAULT_PARAMS: GenParams = {
  audience: 'mixed',
  capacity: 80,
  intensity: 3,
  loop: true,
  bigSlide: true,
  standalones: false,
  seed: 'lagon-2027',
};

export interface GenResult {
  modules: Placed[];
  /** Montant des modules achetés (hors stock). */
  spent?: number;
  stockUsed?: number;
  attempts: number;
  score: number;
  log: string[];
}

export interface OpenPort {
  uid: string;
  portId: string;
  x: number;
  z: number;
  dx: number;
  dz: number;
}

const BIG_SLIDES = ['wave', 'mountain', 'actionloop', 'springboard'];

export class Builder {
  mods: Placed[] = [];
  obbs = new Map<string, OBB>();
  zones: { owner: string; o: OBB }[] = [];
  adj = new Map<string, Set<string>>();
  free: OpenPort[] = [];
  branchQueue: OpenPort[] = [];
  used = new Map<string, number>();
  cap = 0;
  bigSlidePlaced = false;
  /** Montant dépensé en modules achetés (hors stock et hors parc existant). */
  spent = 0;
  stockLeft = new Map<string, number>();
  /** Nombre de modules existants (non modifiables) en tête de `mods`. */
  lockCount = 0;
  private n = 0;
  /** Contour du plan d'eau (polygone). */
  readonly outline: Vec2[];
  readonly allowed: ModuleSpec[];
  readonly targetDiff: number;
  readonly maxRun: number;
  readonly log: string[] = [];

  constructor(
    readonly site: Site,
    readonly p: GenParams,
    readonly rng: Rng,
  ) {
    const lim = AUDIENCE_LIMITS[p.audience];
    this.outline = siteOutline(site);
    // en piscine, la surveillance se fait depuis la plage du bassin : pas de tour de garde ni de poste flottant
    this.allowed = MODULES.filter((s) => !s.disabled && s.depth <= site.depth && !(site.kind === 'pool' && s.category === 'watch') && (s.role === 'watch' || (s.H <= lim.maxH && s.diff <= lim.maxDiff)));
    this.targetDiff = Math.min(lim.maxDiff, 1 + (p.intensity - 1) * 0.9);
    this.maxRun = p.intensity >= 4 ? 4 : 3;
    this.stockLeft = new Map(Object.entries(p.stock ?? {}));
  }

  /** Parc existant conservé tel quel : la génération part de ses connexions libres. */
  seed(existing: Placed[]) {
    this.mods = existing.map((m) => ({ ...m }));
    this.lockCount = this.mods.length;
    // identifiants nouveaux : après ceux déjà présents (ajouts successifs au même parc)
    for (const m of this.mods) {
      const k = /^g(\d+)$/.exec(m.uid);
      if (k) this.n = Math.max(this.n, Number(k[1]));
    }
    this.rebuild();
  }

  get budget() {
    return this.p.budget ?? 0;
  }

  /** Le module peut-il être posé (stock disponible ou budget suffisant) ? */
  canUse(type: string): boolean {
    if ((this.stockLeft.get(type) ?? 0) > 0) return true;
    if (this.p.stock && !this.budget) return false;
    if (this.budget > 0) return (this.spent + spec(type).price) * ACCESSORY_FACTOR <= this.budget;
    return true;
  }

  /** Plus rien d'achetable ni en stock. */
  exhausted(): boolean {
    const stockLeft = [...this.stockLeft.values()].some((n) => n > 0);
    if (stockLeft) return false;
    if (this.p.stock && !this.budget) return true;
    return this.budget > 0 && (this.spent + 2400) * ACCESSORY_FACTOR > this.budget;
  }

  private consume(type: string) {
    const left = this.stockLeft.get(type) ?? 0;
    if (left > 0) this.stockLeft.set(type, left - 1);
    else this.spent += spec(type).price;
  }

  // ------------------------------------------------------------ état

  private uid() {
    return `g${++this.n}`;
  }

  /** Recalcule adjacence et ports libres (après retour arrière). */
  rebuild() {
    const g = buildGraph(this.mods);
    this.adj = g.adj;
    this.free = g.ports
      .filter((wp) => !g.usedPorts.get(wp.uid)!.has(wp.port.id))
      .map((wp) => ({ uid: wp.uid, portId: wp.port.id, x: wp.x, z: wp.z, dx: wp.dx, dz: wp.dz }));
    this.obbs = new Map(this.mods.map((m) => [m.uid, moduleOBB(m, spec(m.type))]));
    this.zones = this.mods.flatMap((m) => spec(m.type).zones.map((z) => ({ owner: m.uid, o: zoneOBB(m, z) })));
    this.used = new Map();
    this.cap = 0;
    this.bigSlidePlaced = false;
    this.spent = 0;
    this.stockLeft = new Map(Object.entries(this.p.stock ?? {}));
    for (const m of this.mods.slice(this.lockCount)) this.consume(m.type);
    for (const m of this.mods) {
      this.used.set(m.type, (this.used.get(m.type) ?? 0) + 1);
      if (spec(m.type).role !== 'watch') this.cap += spec(m.type).cap;
      if (BIG_SLIDES.slice(0, 3).includes(m.type)) this.bigSlidePlaced = true;
    }
    const alive = new Set(this.mods.map((m) => m.uid));
    this.branchQueue = this.branchQueue.filter((b) => alive.has(b.uid) && this.isFree(b));
  }

  truncate(n: number) {
    if (this.mods.length === n) return;
    this.mods.length = n;
    this.rebuild();
  }

  isFree(op: OpenPort) {
    return this.free.some((f) => f.uid === op.uid && f.portId === op.portId);
  }

  private coincident(a: { x: number; z: number; dx: number; dz: number }, b: OpenPort) {
    return Math.hypot(a.x - b.x, a.z - b.z) < 0.15 && a.dx * b.dx + a.dz * b.dz < -0.95;
  }

  /** Le module candidat (transform tf) peut-il être posé ? */
  fits(s: ModuleSpec, tf: { x: number; z: number; rot: number }, parent: string | null): boolean {
    const o = moduleOBB(tf, s);
    if (!obbInsideSite(o, this.outline, edgeMarginOf(this.site))) return false;
    // modules auxquels le candidat se connecte (parent + fermetures de boucle)
    const linked = new Set<string>();
    if (parent) linked.add(parent);
    const wps = worldPorts({ uid: '_', type: s.id, ...tf }, s);
    for (const wp of wps) for (const f of this.free) if (this.coincident(wp, f)) linked.add(f.uid);
    const nearSet = new Set(linked);
    for (const l of linked) for (const n of this.adj.get(l) ?? []) nearSet.add(n);
    const reach = Math.hypot(o.hx, o.hz) + RULES.minGap;
    for (const m of this.mods) {
      const om = this.obbs.get(m.uid)!;
      if (Math.hypot(om.cx - o.cx, om.cz - o.cz) > reach + Math.hypot(om.hx, om.hz)) continue;
      if (obbOverlap(o, om, 0.05)) return false;
      if (!nearSet.has(m.uid) && obbDistance(o, om) < RULES.minGap) return false;
    }
    for (const z of s.zones) {
      const zo = zoneOBB(tf, z);
      if (!obbInsideSite(zo, this.outline, 0)) return false;
      for (const m of this.mods) if (obbOverlap(zo, this.obbs.get(m.uid)!, 0.05)) return false;
    }
    for (const z of this.zones) if (obbOverlap(o, z.o, 0.05)) return false;
    return true;
  }

  place(type: string, tf: { x: number; z: number; rot: number }): Placed {
    const s = spec(type);
    const p: Placed = { uid: this.uid(), type, x: tf.x, z: tf.z, rot: tf.rot };
    this.mods.push(p);
    this.obbs.set(p.uid, moduleOBB(p, s));
    for (const z of s.zones) this.zones.push({ owner: p.uid, o: zoneOBB(p, z) });
    this.adj.set(p.uid, new Set());
    for (const wp of worldPorts(p, s)) {
      const idx = this.free.findIndex((f) => this.coincident(wp, f));
      if (idx >= 0) {
        const f = this.free[idx];
        this.free.splice(idx, 1);
        this.adj.get(p.uid)!.add(f.uid);
        this.adj.get(f.uid)!.add(p.uid);
      } else {
        this.free.push({ uid: p.uid, portId: wp.port.id, x: wp.x, z: wp.z, dx: wp.dx, dz: wp.dz });
      }
    }
    this.used.set(type, (this.used.get(type) ?? 0) + 1);
    if (s.role !== 'watch') this.cap += s.cap;
    if (BIG_SLIDES.slice(0, 3).includes(type)) this.bigSlidePlaced = true;
    this.consume(type);
    return p;
  }

  /** Essaie d'accrocher `type` au port ouvert `op`, éventuellement en imposant la direction de sortie. */
  attach(type: string, op: OpenPort, wantDir?: { x: number; z: number }, inPort?: string): Placed | null {
    if (!this.isFree(op) || !this.canUse(type)) return null;
    const s = spec(type);
    // inPort : connexion d'entrée imposée (géométrie identique d'un virage à l'autre, ex. Y-Connect)
    const inPorts = this.rng.shuffle([...s.ports]).filter((p) => !inPort || p.id === inPort);
    for (const port of inPorts) {
      const tf = snapTransform(port, op);
      if (wantDir) {
        const outs = worldPorts({ uid: '_', type, ...tf }, s).filter((w) => w.port.id !== port.id);
        if (!outs.some((w) => w.dx * wantDir.x + w.dz * wantDir.z > 0.95)) continue;
      }
      if (this.fits(s, tf, op.uid)) return this.place(type, tf);
    }
    return null;
  }

  portsOf(uid: string): OpenPort[] {
    return this.free.filter((f) => f.uid === uid);
  }

  /** Distance d'eau libre devant un port (m). */
  clearance(op: { x: number; z: number; dx: number; dz: number }, max = 40): number {
    for (let d = 0.5; d <= max; d += 0.5) {
      const x = op.x + op.dx * d,
        z = op.z + op.dz * d;
      if (!insideSite({ x, z }, this.outline, edgeMarginOf(this.site))) return d;
      for (const o of this.obbs.values()) {
        if (pointInOBB({ x, z }, { ...o, hx: o.hx + 1, hz: o.hz + 1 }) && d > 1.2) return d;
      }
    }
    return max;
  }

  // ------------------------------------------------------------ choix pondérés

  novelty(type: string, prev?: string) {
    const n = this.used.get(type) ?? 0;
    return (type === prev ? 0.08 : 1) / (1 + 1.5 * n);
  }

  /** Modules autorisés ET disponibles (stock ou budget). */
  usable(): ModuleSpec[] {
    return this.allowed.filter((s) => this.canUse(s.id));
  }

  /** Les modules du stock sont fortement privilégiés. */
  stockBoost(id: string) {
    return (this.stockLeft.get(id) ?? 0) > 0 ? 6 : 1;
  }

  obstacleCandidates(prev: ModuleSpec | null, run: { expert: number }): { item: string; w: number }[] {
    const out: { item: string; w: number }[] = [];
    for (const s of this.usable()) {
      if (s.role !== 'obstacle' && s.role !== 'tower') continue;
      if (s.ports.length !== 2) continue;
      if (prev && (prev.role === 'obstacle' || prev.role === 'tower') && Math.abs(prev.H - s.H) >= RULES.maxHeightStep) continue;
      if (prev?.role === 'tower' && s.role === 'tower') continue; // jamais deux tours à la suite
      if (s.diff >= 4 && run.expert >= RULES.maxExpertRun) continue;
      let w = Math.exp(-Math.abs(s.diff - this.targetDiff) * 0.9) * this.novelty(s.id, prev?.id);
      if (s.role === 'tower') w *= 0.7;
      if (s.category === 'matchtrack') w *= this.p.audience === 'sport' ? 1.6 : 0.5;
      out.push({ item: s.id, w: w * this.stockBoost(s.id) });
    }
    return out;
  }

  connectorCandidates(prev: ModuleSpec | null, clearance: number): { item: string; w: number }[] {
    const base: Record<string, number> = {
      junction: 3,
      't-connect-sus': 1.6,
      'y-connect': 0.6,
      sidekick: 1,
      bend: 1,
      curve: 1.2,
      'turn-sus': 1,
      cornerswing: 0.8,
      'parcour-l-connect': 0.7,
      'level-r-connect': 0.6,
      doublecurve: 0.5,
      'trampoline-4': 0.6,
      roundabout: 0.7,
      swingaround: 0.7,
      'comeback-sus': 0.4,
    };
    const out: { item: string; w: number }[] = [];
    for (const s of this.usable()) {
      if (s.role !== 'connector' || base[s.id] === undefined) continue;
      let w = base[s.id] * this.novelty(s.id, prev?.id);
      const isTurn = s.ports.length === 2 && s.ports[0].dx * s.ports[1].dx + s.ports[0].dz * s.ports[1].dz > -0.5;
      if (clearance < 12 && (isTurn || s.ports.length > 2)) w *= 4;
      if (s.id === 'junction' || s.id === 't-connect-sus') w = Math.max(w, 0.8);
      // parcours chronométré : virages plutôt que jonctions (pas d'embranchements)
      if (this.p.course) w *= s.ports.length > 2 ? 0.15 : 2;
      if (prev && prev.H >= 2.4 && s.H >= 2.4) continue;
      if (s.diff > this.targetDiff + 1.5) w *= 0.3;
      out.push({ item: s.id, w: w * this.stockBoost(s.id) });
    }
    return out;
  }

  terminalCandidates(): { item: string; w: number }[] {
    const out: { item: string; w: number }[] = [];
    for (const s of this.usable()) {
      if (s.role !== 'terminal') continue;
      let w = { slope: 3, takeoff: 1.2, actionloop: 1, springboard: 0.8, endrise: 0.6, wave: 0.6, mountain: 0.6 }[s.id] ?? 0.5;
      if (this.p.bigSlide && !this.bigSlidePlaced && BIG_SLIDES.slice(0, 3).includes(s.id)) w *= 25;
      if (!this.p.bigSlide && (s.id === 'wave' || s.id === 'mountain')) w = 0;
      if (s.id === 'endrise' && !this.mods.some((m) => spec(m.type).category === 'matchtrack')) w *= 0.2;
      w *= this.novelty(s.id) + 0.3;
      out.push({ item: s.id, w: w * this.stockBoost(s.id) });
    }
    return out;
  }

  // ------------------------------------------------------------ construction

  placeEntry(): OpenPort | null {
    const big = this.p.capacity >= 110;
    const prefs =
      this.p.audience === 'kids'
        ? ['base-sus', 'step6', 'base']
        : this.p.audience === 'sport' && this.allowed.some((s) => s.id === 'launchgate')
          ? ['startgate-sus', 'launchgate', 'step6']
          : big
            ? ['startgate-sus', 'step6', 'base-sus']
            : ['base-sus', 'step6', 'base', 'startgate-sus'];
    // accès du stock en priorité, puis préférences ; à défaut un connecteur disponible
    const stockEntries = [...this.stockLeft.entries()].filter(([id, n]) => n > 0 && (spec(id).role === 'entry' || spec(id).stepUp) && spec(id).ports.some((pp) => pp.id === 'b')).map(([id]) => id);
    let types = [...stockEntries, ...prefs].filter((t) => this.canUse(t));
    if (!types.length) types = this.usable().filter((s) => s.role === 'connector' && s.ports.some((pp) => pp.id === 'b')).map((s) => s.id);
    if (!types.length) return null;
    // drapeau en pleine eau : l'accès est posé sur le drapeau, sortie tournée vers le large
    if (this.p.start && isOffshore(this.site, this.p.start)) {
      const inward = snapToShore(this.site, this.p.start).inward;
      for (let attempt = 0; attempt < 30; attempt++) {
        const type = types[Math.min(types.length - 1, Math.floor(attempt / 8))];
        const s = spec(type);
        const out = s.ports.find((pp) => pp.id === 'b') ?? s.ports[0];
        const r = attempt ? 1.2 * Math.sqrt(attempt) : 0;
        const a = this.rng.next() * Math.PI * 2;
        const tf = { x: this.p.start.x + Math.cos(a) * r, z: this.p.start.z + Math.sin(a) * r, rot: angleOf(inward.x, inward.z) - angleOf(out.dx, out.dz) };
        if (!this.canUse(type) || !this.fits(s, tf, null)) continue;
        const p = this.place(type, tf);
        return this.portsOf(p.uid).sort((x, y) => y.dx * inward.x + y.dz * inward.z - (x.dx * inward.x + x.dz * inward.z))[0];
      }
    }
    // accès posé sur la berge côté plage, port de sortie tourné vers le large
    const edges = shoreEdges(this.outline);
    const totalLen = edges.reduce((a, e) => a + e.len, 0);
    // drapeau de départ : arête du contour la plus proche du drapeau, puis petits décalages le long de la berge
    const flagSpots = this.p.start ? flagEdges(this.outline, this.p.start) : null;
    for (let attempt = 0; attempt < (flagSpots ? 24 : 16); attempt++) {
      const type = types[Math.min(types.length - 1, Math.floor(attempt / (flagSpots ? 6 : 4)))];
      const s = spec(type);
      const out = s.ports.find((pp) => pp.id === 'b')!;
      let e: (typeof edges)[number];
      let t: number;
      if (flagSpots) {
        const spot = flagSpots[attempt % flagSpots.length];
        e = spot.e;
        t = spot.t;
      } else {
        let r = this.rng.next() * totalLen;
        e = edges.find((ed) => (r -= ed.len) <= 0) ?? edges[0];
        t = 0.2 + this.rng.next() * 0.6;
      }
      const inward = { x: -e.n.x, z: -e.n.z };
      const depth = edgeMarginOf(this.site) + s.L / 2 + 0.05;
      const rot = angleOf(inward.x, inward.z) - angleOf(out.dx, out.dz);
      const tf = { x: e.a.x + (e.b.x - e.a.x) * t + inward.x * depth, z: e.a.z + (e.b.z - e.a.z) * t + inward.z * depth, rot };
      if (!this.canUse(type) || !this.fits(s, tf, null)) continue;
      const p = this.place(type, tf);
      const ports = this.portsOf(p.uid);
      // si Base (2 ports) : l'extrémité côté plage reste un accès libre
      return ports.sort((a, b) => b.dx * inward.x + b.dz * inward.z - (a.dx * inward.x + a.dz * inward.z))[0];
    }
    return null;
  }

  /** Choisit la suite parmi les ports libres d'un module ; les autres vont en file de branches. */
  private continueFrom(uid: string, inbound?: OpenPort): OpenPort | null {
    const ports = this.portsOf(uid);
    if (!ports.length) return null;
    const scored = ports.map((pp) => {
      // tout droit = même direction que le port d'arrivée : léger bonus
      const straight = inbound ? pp.dx * inbound.dx + pp.dz * inbound.dz : 0;
      return { pp, s: this.clearance(pp) + this.rng.next() * 4 + (straight > 0.9 ? 1.5 : 0) };
    });
    scored.sort((a, b) => b.s - a.s);
    for (const o of scored.slice(1)) this.branchQueue.push(o.pp);
    return scored[0].pp;
  }

  /** Fait pousser un parcours depuis `start`. Retourne le nombre de modules posés. */
  growTrail(start: OpenPort, maxModules: number, capGoal: number): number {
    let cur: OpenPort | null = start;
    let prev: ModuleSpec | null = spec(this.mods.find((m) => m.uid === start.uid)!.type);
    let run = prev.role === 'obstacle' || prev.role === 'tower' ? 1 : 0;
    let expert = prev.diff >= 4 ? 1 : 0;
    let count = 0;
    let backtracks = 0;
    const startLen = this.mods.length;
    const history: OpenPort[] = [];
    while (cur) {
      const mustEnd = count >= maxModules || this.cap >= capGoal || this.exhausted();
      if (mustEnd) {
        this.tryTerminal(cur);
        break;
      }
      const clr = this.clearance(cur);
      let cands: string[];
      if (run >= this.maxRun || (prev && prev.H >= 2.4 && prev.role !== 'connector') || clr < 4) {
        cands = this.rng.weightedOrder(this.connectorCandidates(prev, clr));
      } else {
        const obs = this.obstacleCandidates(prev, { expert });
        const con = this.connectorCandidates(prev, clr).map((c) => ({ ...c, w: c.w * (run === 0 ? 0.05 : 0.25 * run) }));
        cands = this.rng.weightedOrder([...obs, ...con]);
      }
      let placed: Placed | null = null;
      for (const t of cands.slice(0, 14)) {
        placed = this.attach(t, cur);
        if (placed) break;
      }
      if (!placed) {
        if (this.tryTerminal(cur)) break;
        // retour arrière : on retire le dernier module de ce parcours
        if (backtracks < 2 && this.mods.length > startLen && history.length) {
          backtracks++;
          this.truncate(this.mods.length - 1);
          cur = history.pop()!;
          prev = spec(this.mods.find((m) => m.uid === cur!.uid)!.type);
          run = Math.max(0, run - 1);
          count--;
          continue;
        }
        break;
      }
      count++;
      history.push(cur);
      const s = spec(placed.type);
      if (s.role === 'connector') {
        run = 0;
        expert = 0;
      } else {
        run++;
        expert = s.diff >= 4 ? expert + 1 : 0;
      }
      prev = s;
      cur = this.continueFrom(placed.uid, cur);
    }
    return count;
  }

  tryTerminal(op: OpenPort): boolean {
    const owner = spec(this.mods.find((m) => m.uid === op.uid)!.type);
    for (const t of this.rng.weightedOrder(this.terminalCandidates())) {
      const s = spec(t);
      if ((owner.role === 'obstacle' || owner.role === 'tower') && Math.abs(owner.H - s.H) >= RULES.maxHeightStep) continue;
      if (this.attach(t, op)) return true;
    }
    return false;
  }

  /**
   * Boucle InfinityLoop rectangulaire accrochée par un T-Connect :
   * T → A → virage → M → virage → Bas (= A + 3 + B, avec une Junction) → virage → M → virage → B → T.
   * Les longueurs opposées sont égales, la boucle se referme donc exactement.
   */
  tryRing(op: OpenPort, fixed?: { a: number; b: number; m: number; corner?: string }): OpenPort | null {
    const corners = fixed?.corner ? [fixed.corner] : this.usable().filter((s) => s.loopCorner && s.diff <= this.targetDiff + 1).map((s) => s.id);
    if (!corners.length) return null;
    const straight = this.usable().filter((s) => (s.role === 'obstacle' || (s.role === 'tower' && s.H < 2.6)) && s.ports.length === 2 && (s.L === 3 || s.L === 6) && s.W <= 3.2 && s.ports[0].w <= 2);
    if (!straight.length) return null;
    const combos: { a: number; b: number; m: number }[] = [];
    if (fixed) combos.push(fixed);
    else {
      for (const a of [0, 3, 6]) for (const b of [0, 3]) for (const m of [3, 6, 9]) combos.push({ a, b, m });
      this.rng.shuffle(combos);
    }
    const mark = this.mods.length;
    const fill = (len: number, withJunction: boolean): string[] => {
      const seq: string[] = [];
      let rest = len;
      let lastH = -1;
      if (withJunction) {
        seq.push('junction');
        rest -= 3;
      }
      while (rest > 0) {
        const opts = straight.filter((s) => s.L <= rest && (lastH < 0 || Math.abs(s.H - lastH) < RULES.maxHeightStep));
        if (!opts.length) return [];
        const order = this.rng.weightedOrder(opts.map((s) => ({ item: s, w: Math.exp(-Math.abs(s.diff - this.targetDiff)) * this.novelty(s.id) })));
        const s = order[0];
        seq.push(s.id);
        lastH = s.H;
        rest -= s.L;
        this.used.set(s.id, (this.used.get(s.id) ?? 0) + 0.5);
      }
      if (withJunction) {
        // la Junction au milieu du côté opposé
        seq.shift();
        seq.splice(Math.floor(seq.length / 2), 0, 'junction');
      }
      return seq;
    };
    for (const c of combos.slice(0, 10)) {
      this.truncate(mark);
      const tee = this.attach('t-connect-sus', op);
      if (!tee) return null;
      const tPorts = this.portsOf(tee.uid);
      const stemDir = { x: op.dx, z: op.dz }; // sens de progression : la boucle se développe au-delà du T
      const [pd, pc] = this.rng.shuffle(tPorts);
      if (!pd || !pc) continue;
      const h0 = { x: pd.dx, z: pd.dz };
      const headings = [stemDir, { x: -h0.x, z: -h0.z }, { x: -stemDir.x, z: -stemDir.z }, h0];
      const sides = [fill(c.a, false), fill(c.m, false), fill(c.a + 3 + c.b, true), fill(c.m, false), fill(c.b, false)];
      if (sides.some((sq, i) => sq.length === 0 && [c.a, c.m, 1, c.m, c.b][i] > 0)) continue;
      const corner = this.rng.pick(corners);
      let cur: OpenPort | null = pd;
      let ok = true;
      let junction: Placed | null = null;
      for (let i = 0; i < 5 && ok; i++) {
        for (const [k, t] of sides[i].entries()) {
          const pl = this.attach(t, cur!);
          if (!pl) {
            ok = false;
            break;
          }
          if (t === 'junction') junction = pl;
          const prevPos: OpenPort = cur!;
          cur = this.portsOf(pl.uid).find((pp) => pp.dx * prevPos.dx + pp.dz * prevPos.dz > 0.95) ?? null;
          const lastOfRing = i === 4 && k === sides[i].length - 1;
          if (!cur && !lastOfRing) ok = false;
          if (!ok) break;
        }
        if (!ok || i === 4) break;
        const pl = this.attach(corner, cur!, headings[i]);
        if (!pl) {
          ok = false;
          break;
        }
        const h = headings[i];
        cur = this.portsOf(pl.uid).find((pp) => pp.dx * h.x + pp.dz * h.z > 0.95) ?? null;
        if (!cur && i < 3) ok = false;
      }
      // fermeture : plus aucun port libre sur le T
      if (ok && this.portsOf(tee.uid).length === 0) {
        this.log.push(`Boucle InfinityLoop ${c.a + 3 + c.b} × ${c.m} m (+ virages ${spec(corner).name}).`);
        if (junction) {
          const outs = this.portsOf(junction.uid);
          // port extérieur = le plus éloigné du T
          outs.sort((u, v) => Math.hypot(v.x - tee.x, v.z - tee.z) - Math.hypot(u.x - tee.x, u.z - tee.z));
          for (const o of outs.slice(1)) this.branchQueue.push(o);
          return outs[0] ?? null;
        }
        return null;
      }
    }
    this.truncate(mark);
    return null;
  }

  /** Postes de surveillance : nombre selon la capacité, placés pour couvrir les modules les plus éloignés. */
  /**
   * Postes de surveillance : un pour 50 baigneurs, et assez pour voir 90 % du parc (portée selon la
   * hauteur, angles morts derrière les modules hauts). Chaque poste est posé là où il couvre le plus de
   * surface ; à couverture égale, le plus loin possible des autres postes. Jamais accrochés à un autre
   * poste ni à moins de 12 m : pas de postes en enfilade.
   */
  placeWatch(forCapacity = this.cap, allowStandalone = true, exactPosts = 0) {
    if (this.site.kind === 'pool') return; // surveillance depuis la plage du bassin
    // exactPosts : nombre de postes voulu (demande « ajoute des tours de garde »), sans autre critère
    const needed = exactPosts || Math.max(1, Math.ceil(forCapacity / RULES.usersPerWatch));
    const types = this.allowed
      .filter((s) => s.role === 'watch' && s.ports.length > 0 && s.id !== 'watcharound' && s.category === 'watch')
      .sort((x, y) => watchRange(y) - watchRange(x))
      .map((s) => s.id);
    if (!types.length) return;
    for (let k = 0; k < needed + 6; k++) {
      const cov = coverage(this.mods);
      const watches = this.mods.filter((m) => spec(m.type).role === 'watch');
      const enough = watches.length >= needed && (exactPosts > 0 || cov.ratio >= COVERAGE_TARGET);
      if (enough) break;
      const poor = this.mods.filter((m) => (cov.perModule.get(m.uid) ?? 1) < 0.5);
      const focus = poor.length ? poor : this.mods;
      const c = { x: focus.reduce((a, m) => a + m.x, 0) / focus.length, z: focus.reduce((a, m) => a + m.z, 0) / focus.length };
      const spread = (x: number, z: number) => (watches.length ? Math.min(...watches.map((w) => Math.hypot(w.x - x, w.z - z))) : Infinity);
      const ok = (gap: number) =>
        this.free.filter((f) => {
          const r = spec(this.mods.find((m) => m.uid === f.uid)!.type).role;
          return r !== 'terminal' && r !== 'watch' && spread(f.x, f.z) >= gap;
        });
      // 12 m d'écart au moins ; dans un petit parc, 8 m (jamais côte à côte)
      let pool = ok(MIN_WATCH_SPACING);
      if (!pool.length) pool = ok(MIN_WATCH_SPACING * 0.67);
      const cands = pool
        // près des zones mal vues, ou (couverture déjà atteinte) loin des postes existants
        .sort((p, q) => (poor.length ? Math.hypot(p.x - c.x, p.z - c.z) - Math.hypot(q.x - c.x, q.z - c.z) : spread(q.x, q.z) - spread(p.x, p.z)))
        .slice(0, 30);
      let best: { f: OpenPort; t: string; score: number; r: number } | null = null;
      for (const f of cands)
        for (const t of this.rng.shuffle(types.slice(0, 4))) {
          const mark = this.mods.length;
          if (!this.attach(t, f)) continue;
          const r = coverage(this.mods).ratio;
          this.truncate(mark);
          // surface couverte d'abord ; une fois la couverture atteinte, éloignement des autres postes
          const score = cov.ratio >= COVERAGE_TARGET ? Math.min(40, spread(f.x, f.z)) : r + Math.min(30, spread(f.x, f.z)) * 0.0005;
          if (!best || score > best.score) best = { f, t, score, r };
          break;
        }
      if (!best) {
        // plus de point d'accroche utilisable : poste autonome ancré dans l'eau, là où il voit le plus
        if (!allowStandalone || !this.placeStandaloneWatch(watches, cov.ratio, spread)) break;
        continue;
      }
      // la couverture ne progresse plus et la capacité est déjà surveillée : inutile d'en rajouter
      if (!exactPosts && watches.length >= needed && best.r <= cov.ratio + 0.01) break;
      if (!this.attach(best.t, best.f)) break;
    }
  }

  /** Poste de surveillance autonome (WatchSpot, WatchRaft…) posé au bord du parc, là où il couvre le plus. */
  private placeStandaloneWatch(watches: Placed[], current: number, spread: (x: number, z: number) => number): boolean {
    const types = this.allowed.filter((s) => s.role === 'watch' && s.category === 'watch' && ['watchspot', 'watchraft'].includes(s.id) && this.canUse(s.id)).map((s) => s.id);
    if (!types.length) return false;
    let best: { type: string; tf: { x: number; z: number; rot: number }; score: number } | null = null;
    for (const m of this.mods) {
      const sm = spec(m.type);
      if (sm.role === 'watch') continue;
      for (let a = 0; a < 8; a++) {
        const ang = (a / 8) * Math.PI * 2;
        const d = Math.max(sm.L, sm.W) / 2 + 5;
        const x = m.x + Math.cos(ang) * d,
          z = m.z + Math.sin(ang) * d;
        if (spread(x, z) < MIN_WATCH_SPACING * 0.67) continue;
        for (const type of types) {
          const s = spec(type);
          const tf = { x, z, rot: Math.round((ang + Math.PI / 2) / (Math.PI / 2)) * (Math.PI / 2) };
          if (!this.fits(s, tf, null)) continue;
          const r = coverage(this.mods, [...watches, { uid: '_w', type, ...tf }]).ratio;
          const score = current >= COVERAGE_TARGET ? Math.min(40, spread(x, z)) : r + Math.min(30, spread(x, z)) * 0.0005;
          if (!best || score > best.score) best = { type, tf, score };
          break;
        }
      }
    }
    if (!best) return false;
    this.place(best.type, best.tf);
    return true;
  }

  uncovered(): Placed[] {
    const watches = this.mods.filter((m) => spec(m.type).role === 'watch');
    if (!watches.length) return this.mods.slice(0, 1);
    return this.mods.filter((m) => !watches.some((w) => Math.hypot(w.x - m.x, w.z - m.z) <= RULES.watchRadius));
  }

  /** Accès supplémentaires (Step) sur les connecteurs pour fluidifier les entrées. */
  placeAccesses(forCapacity = this.cap) {
    const needed = Math.ceil(forCapacity / RULES.usersPerAccess);
    let have = this.mods.filter((m) => spec(m.type).role === 'entry' || spec(m.type).stepUp).length;
    const ports = this.rng.shuffle(this.free.filter((f) => spec(this.mods.find((m) => m.uid === f.uid)!.type).role === 'connector'));
    for (const f of ports) {
      if (have >= needed) break;
      if (this.attach('step', f)) have++;
    }
  }

  closeDeadEnds() {
    for (const f of [...this.free]) {
      const s = spec(this.mods.find((m) => m.uid === f.uid)!.type);
      if ((s.role === 'obstacle' || s.role === 'tower') && this.isFree(f)) this.tryTerminal(f);
    }
  }

  placeStandalones(count?: number) {
    const pool = this.usable().filter((s) => s.role === 'standalone' && s.id !== 'pologoal' && s.id !== 'triplescore');
    if (!pool.length) return;
    const n = count ?? this.rng.int(1, 3);
    for (let k = 0; k < n; k++) {
      const s = this.rng.pick(pool);
      const bb = bounds(this.outline);
      for (let t = 0; t < 120; t++) {
        const tf = {
          x: bb.minX + this.rng.next() * (bb.maxX - bb.minX),
          z: bb.minZ + this.rng.next() * (bb.maxZ - bb.minZ),
          rot: (this.rng.int(0, 3) * Math.PI) / 2,
        };
        const o = moduleOBB(tf, s, 2);
        if ([...this.obbs.values()].some((om) => obbOverlap(o, om, 0))) continue;
        if (this.fits(s, tf, null)) {
          this.place(s.id, tf);
          break;
        }
      }
    }
  }
}

/** Points de la berge autour du drapeau (le plus proche d'abord, puis de part et d'autre tous les 1,5 m). */
function flagEdges(outline: Vec2[], flag: Vec2) {
  const all = outlineEdges(outline);
  let best = { i: 0, t: 0, d: Infinity };
  all.forEach((e, i) => {
    const vx = e.b.x - e.a.x,
      vz = e.b.z - e.a.z;
    const t = Math.max(0, Math.min(1, ((flag.x - e.a.x) * vx + (flag.z - e.a.z) * vz) / (vx * vx + vz * vz || 1)));
    const d = Math.hypot(e.a.x + vx * t - flag.x, e.a.z + vz * t - flag.z);
    if (d < best.d) best = { i, t, d };
  });
  const out: { e: (typeof all)[number]; t: number }[] = [];
  for (const k of [0, 1, -1, 2, -2, 3, -3, 4, -4, 6, -6, 8]) {
    // décalage le long de l'arête, en restant sur l'arête (ou la voisine)
    let i = best.i;
    let t = best.t + (k * 1.5) / Math.max(all[i].len, 0.1);
    if (t > 1) [i, t] = [(i + 1) % all.length, Math.min(1, (t - 1) * (all[i].len / Math.max(all[(i + 1) % all.length].len, 0.1)))];
    if (t < 0) [i, t] = [(i - 1 + all.length) % all.length, Math.max(0, 1 + t * (all[i].len / Math.max(all[(i - 1 + all.length) % all.length].len, 0.1)))];
    out.push({ e: all[i], t: Math.max(0.02, Math.min(0.98, t)) });
  }
  return out;
}

function attempt(site: Site, p: GenParams, rng: Rng): Builder {
  const b = new Builder(site, p, rng);
  const entry = b.placeEntry();
  if (!entry) return b;
  let cur: OpenPort | null = entry;

  if (p.course) {
    // un seul long parcours (≈ 85 % de la capacité), puis quelques branches seulement si nécessaire
    b.growTrail(cur, 70, p.capacity * 0.85);
    b.placeWatch(p.capacity);
    b.placeAccesses(p.capacity);
    let guard = 0;
    while (b.cap < p.capacity * 0.75 && !b.exhausted() && guard++ < 12) {
      const pool = b.free.filter((f) => b.clearance(f) > 6);
      if (!pool.length) break;
      b.growTrail(rng.pick(pool), rng.int(2, 5), p.capacity);
    }
    // postes de surveillance avant de fermer les extrémités : il reste des points d'accroche partout
    b.placeAccesses();
    b.placeWatch();
    b.closeDeadEnds();
    b.placeWatch();
    if (p.standalones) b.placeStandalones();
    return b;
  }

  // 1 à 2 obstacles d'échauffement après l'accès
  const net = wantsNetwork(site, p);
  if ((p.loop || net) && b.cap < p.capacity) {
    const warm = rng.int(0, 1);
    if (warm) {
      for (const t of rng.weightedOrder(b.obstacleCandidates(spec(b.mods[0].type), { expert: 0 }).map((c) => ({ ...c, w: c.w * (spec(c.item).diff <= 2 ? 3 : 0.3) })))) {
        const pl = b.attach(t, cur);
        if (pl) {
          cur = b.portsOf(pl.uid)[0] ?? null;
          break;
        }
      }
    }
    if (cur) {
      // réseau de boucles reliées (le plus souvent), sinon une boucle simple
      const after = (net && rng.next() < 0.9 ? tryNetwork(b, cur, p.capacity) : null) ?? b.tryRing(cur);
      if (after) cur = after;
      else if (!b.isFree(cur)) cur = null;
    }
  }

  // parcours principal (~65 % de la capacité)
  if (cur) b.growTrail(cur, 30, p.capacity * 0.65);
  // surveillance réservée tôt, avant que les branches n'occupent toutes les connexions
  b.placeWatch(p.capacity);
  b.placeAccesses(p.capacity);

  // branches
  let guard = 0;
  while (b.cap < p.capacity * 0.95 && !b.exhausted() && guard++ < 40) {
    b.branchQueue = b.branchQueue.filter((q) => b.isFree(q));
    let op = b.branchQueue.length ? b.branchQueue.splice(rng.int(0, b.branchQueue.length - 1), 1)[0] : null;
    if (!op) {
      // repartir depuis n'importe quelle connexion libre d'un connecteur
      const pool = b.free.filter((f) => spec(b.mods.find((m) => m.uid === f.uid)!.type).role === 'connector' && b.clearance(f) > 6);
      if (!pool.length) break;
      op = rng.pick(pool);
    }
    if (b.clearance(op) < 4) continue;
    b.growTrail(op, rng.int(1, 4), p.capacity);
  }

  // deux parcours qui se font face : on les relie (boucle de plus, autre chemin possible)
  if (p.loop || net) linkFacing(b);
  // postes de surveillance avant de fermer les extrémités : il reste des points d'accroche partout
  b.placeAccesses();
  b.placeWatch();
  b.closeDeadEnds();
  b.placeWatch();
  if (p.standalones) b.placeStandalones();
  return b;
}

export function scorePark(project: Project, target: GenParams): number {
  const graph = buildGraph(project.modules);
  const issues = validate(project, graph);
  const stats = computeStats(project, graph);
  const errors = issues.filter((i) => i.level === 'error').length;
  const warnings = issues.filter((i) => i.level === 'warning').length;
  const variety = new Set(project.modules.map((m) => m.type)).size;
  let s = errors * 1000 + warnings * 25;
  s += (Math.abs(stats.capacity - target.capacity) / target.capacity) * 150;
  s -= variety * 3;
  if ((target.loop || wantsNetwork(project.site, target)) && !target.course) s += stats.loops === 0 ? 60 : -Math.min(4, stats.loops) * 12; // plusieurs boucles = plusieurs chemins
  if (target.course) s -= longestRun(project.modules) * 2; // parcours le plus long possible
  if (target.bigSlide && !project.modules.some((m) => BIG_SLIDES.slice(0, 3).includes(m.type))) s += 40;
  return s;
}

/** Nombre de modules du plus long chemin simple du parc (approximation : double parcours en largeur). */
export function longestRun(modules: Placed[]): number {
  const adj = buildGraph(modules).adj;
  const far = (from: string): [string, number] => {
    const dist = new Map<string, number>([[from, 1]]);
    const q = [from];
    let best: [string, number] = [from, 1];
    while (q.length) {
      const u = q.shift()!;
      for (const v of adj.get(u) ?? []) {
        if (dist.has(v)) continue;
        dist.set(v, dist.get(u)! + 1);
        if (dist.get(v)! > best[1]) best = [v, dist.get(v)!];
        q.push(v);
      }
    }
    return best;
  };
  if (!modules.length) return 0;
  return far(far(modules[0].uid)[0])[1];
}

/** Pénalités liées au budget et au stock (stock non utilisé, dépassement). */
function resourceScore(b: Builder, p: GenParams): number {
  let s = 0;
  if (p.budget && p.budget > 0) {
    const total = b.spent * ACCESSORY_FACTOR;
    if (total > p.budget) s += 500;
    s += ((p.budget - total) / p.budget) * 40; // budget bien utilisé
  }
  if (p.stock) {
    const owned = Object.values(p.stock).reduce((a, n) => a + n, 0);
    const left = [...b.stockLeft.values()].reduce((a, n) => a + n, 0);
    if (owned) s += (left / owned) * 300;
  }
  return s;
}

export interface ExtendResult {
  /** Nouveaux modules seulement. */
  modules: Placed[];
  spent: number;
  stockUsed: number;
  score: number;
}

/**
 * Agrandit un parc existant (conservé tel quel) avec un budget et/ou un stock :
 * on fait pousser des branches depuis ses connexions libres, avec les mêmes règles.
 */
export function extendPark(site: Site, existing: Placed[], params: GenParams, attempts = 10): ExtendResult | null {
  const base = hashSeed(params.seed);
  let best: { b: Builder; score: number } | null = null;
  for (let k = 0; k < attempts; k++) {
    const rng = makeRng(base + k * 6131);
    const b = new Builder(site, { ...params, capacity: Infinity }, rng);
    b.seed(existing);
    let guard = 0;
    while (!b.exhausted() && guard++ < 60) {
      const ports = b.free.filter((f) => {
        const role = spec(b.mods.find((m) => m.uid === f.uid)!.type).role;
        return role !== 'terminal' && b.clearance(f) > 3;
      });
      if (!ports.length) break;
      // priorité aux jonctions, puis aux extrémités d'obstacles
      const conn = ports.filter((f) => spec(b.mods.find((m) => m.uid === f.uid)!.type).role === 'connector');
      const op = rng.pick(conn.length && rng.next() < 0.75 ? conn : ports);
      const before = b.mods.length;
      b.growTrail(op, rng.int(2, 5), Infinity);
      if (b.mods.length === before) {
        // port inexploitable : on le neutralise pour ne pas boucler
        b.free = b.free.filter((f) => !(f.uid === op.uid && f.portId === op.portId));
      }
    }
    b.placeAccesses();
    b.placeWatch();
    b.closeDeadEnds();
    b.placeWatch();
    // reste du budget : modules autonomes dans l'eau libre (Volley, Bouncer, IceTower…)
    for (let k = 0; k < 4 && !b.exhausted(); k++) {
      const before = b.mods.length;
      b.placeStandalones(1);
      if (b.mods.length === before) break;
    }
    if (b.mods.length === existing.length) continue;
    const project: Project = { version: 1, name: '', site, audience: params.audience, modules: b.mods };
    const graph = buildGraph(project.modules);
    const issues = validate(project, graph);
    const errors = issues.filter((i) => i.level === 'error').length;
    const warnings = issues.filter((i) => i.level === 'warning').length;
    const variety = new Set(b.mods.slice(existing.length).map((m) => m.type)).size;
    const score = errors * 1000 + warnings * 25 + resourceScore(b, params) - variety * 2;
    if (!best || score < best.score) best = { b, score };
  }
  if (!best) return null;
  const owned = Object.values(params.stock ?? {}).reduce((a, n) => a + n, 0);
  const left = [...best.b.stockLeft.values()].reduce((a, n) => a + n, 0);
  return { modules: best.b.mods.slice(existing.length), spent: best.b.spent, stockUsed: owned - left, score: best.score };
}

export function generatePark(site: Site, params: GenParams, attempts = 14): GenResult {
  const base = hashSeed(params.seed);
  let best: { b: Builder; score: number } | null = null;
  let found = 0;
  for (let k = 0; k < (params.shape ? Math.min(attempts, params.shape === 'triangle' ? 8 : 4) : attempts); k++) {
    // forme : deux versions réussies suffisent pour choisir la meilleure
    if (params.shape && found >= 2) break;
    const rng = makeRng(base + k * 7919);
    const b = params.shape ? attemptShape(site, params, rng) : attempt(site, params, rng);
    if (!b.mods.length) continue;
    found++;
    const project: Project = { version: 1, name: '', site, audience: params.audience, modules: b.mods };
    const score = scorePark(project, params) + resourceScore(b, params);
    if (!best || score < best.score) best = { b, score };
  }
  if (!best && params.shape) {
    // forme impossible ici : parc libre, en le signalant
    const free = generatePark(site, { ...params, shape: undefined }, attempts);
    return { ...free, log: [`Forme « ${SHAPE_LABELS[params.shape]} » impossible sur ce plan d’eau : agrandissez-le ou baissez la capacité. Parc libre proposé.`, ...free.log] };
  }
  if (!best) return { modules: [], attempts, score: Infinity, log: ['Aucun parc possible : plan d’eau trop petit ou trop peu profond.'] };
  // uid stables et lisibles
  const modules = best.b.mods.map((m, i) => ({ ...m, uid: `m${i + 1}` }));
  const owned = Object.values(params.stock ?? {}).reduce((a, n) => a + n, 0);
  const left = [...best.b.stockLeft.values()].reduce((a, n) => a + n, 0);
  const log = [...best.b.log];
  if (params.stock) log.push(`Stock utilisé : ${owned - left} / ${owned} modules.`);
  if (params.budget || params.stock) log.push(`Achats : ${Math.round(best.b.spent)} € HT de modules.`);
  return { modules, attempts, score: best.score, log, spent: best.b.spent, stockUsed: owned - left };
}

// ------------------------------------------------------------------ ajouts à un parc existant

export interface AddResult {
  /** Nouveaux modules (y compris les fins de parcours reposées sur une jonction). */
  modules: Placed[];
  /** Modules existants retirés (fin de parcours remplacée par une jonction qui la reprend). */
  removed: string[];
  /** Nombre de modules du type demandé effectivement ajoutés. */
  added: number;
  note?: string;
}

/**
 * Ajoute des modules au parc affiché sans le régénérer : postes de surveillance (`watch`), toboggans
 * (`slide`) ou un module du catalogue (son identifiant). Mêmes règles que le générateur : emprise,
 * zones de glisse, écarts, postes répartis pour couvrir la plus grande zone.
 * S'il ne reste aucune connexion libre, une fin de parcours est reposée sur une jonction qui accueille
 * aussi le nouveau module : le parc reste d'un seul tenant.
 */
export function addToPark(site: Site, existing: Placed[], params: GenParams, what: string, count: number): AddResult {
  const p2 = { ...params, budget: undefined, stock: undefined };
  const rng = makeRng(hashSeed(`${params.seed}-add-${what}-${existing.length}`));
  const ids = new Set(existing.map((m) => m.uid));
  const result = (mods: Placed[], added: number, note?: string): AddResult => {
    const now = new Set(mods.map((m) => m.uid));
    return { modules: mods.filter((m) => !ids.has(m.uid)), removed: existing.filter((m) => !now.has(m.uid)).map((m) => m.uid), added, note };
  };
  if (what === 'watch') {
    if (site.kind === 'pool') return { modules: [], removed: [], added: 0, note: 'En piscine, pas de tour de garde : le sauveteur surveille depuis la plage du bassin.' };
    const b = new Builder(site, p2, rng);
    b.seed(existing);
    const have = existing.filter((m) => spec(m.type).role === 'watch').length;
    b.placeWatch(b.cap, true, have + count);
    const added = b.mods.filter((m) => !ids.has(m.uid) && spec(m.type).role === 'watch').length;
    return result(b.mods, added, added < count ? 'Plus de place pour d’autres postes à au moins 8 m des existants.' : undefined);
  }
  const isSlide = what === 'slide';
  const probe = new Builder(site, p2, rng);
  const types = isSlide
    ? probe.rng.weightedOrder(probe.terminalCandidates().filter((c) => spec(c.item).zones.some((z) => z.kind === 'slide')))
    : probe.allowed.some((s) => s.id === what)
      ? [what]
      : [];
  if (!types.length) return { modules: [], removed: [], added: 0, note: 'Ce module ne convient pas à ce plan d’eau (profondeur ou public).' };
  const same = (id: string) => (isSlide ? spec(id).role === 'terminal' : id === what);
  let cur = [...existing];
  let added = 0;
  const farFrom = (x: number, z: number) => {
    const others = cur.filter((m) => same(m.type));
    return others.length ? Math.min(...others.map((m) => Math.hypot(m.x - x, m.z - z))) : 0;
  };
  const tryTypes = (b: Builder, port: OpenPort) => types.slice(0, 6).some((t) => !!b.attach(t, port));
  for (let k = 0; k < count; k++) {
    let done = false;
    // 1. une connexion libre (hors fins de parcours et postes de surveillance), la plus éloignée des modules du même type
    {
      const b = new Builder(site, p2, rng);
      b.seed(cur);
      const ports = b.free.filter((f) => !['terminal', 'watch'].includes(spec(b.mods.find((m) => m.uid === f.uid)!.type).role)).sort((p, q) => farFrom(q.x, q.z) - farFrom(p.x, p.z));
      for (const f of ports.slice(0, 30)) if (tryTypes(b, f)) {
        cur = b.mods;
        done = true;
        break;
      }
      // 1 bis. pas la place directement : un module de liaison d'abord (Junction ou obstacle simple), puis le module
      if (!done)
        for (const f of ports.slice(0, 30)) {
          const mark = b.mods.length;
          for (const link of ['junction', 'plank', 'base', 'bridge']) {
            if (!b.canUse(link)) continue;
            const l = b.attach(link, f);
            if (l && b.portsOf(l.uid).some((q) => tryTypes(b, q))) {
              done = true;
              break;
            }
            b.truncate(mark);
          }
          if (done) {
            cur = b.mods;
            break;
          }
        }
    }
    // 2. une fin de parcours reposée sur une jonction : la jonction reprend la fin d'origine et accueille le nouveau module
    if (!done) {
      const ends = cur.filter((m) => spec(m.type).role === 'terminal' && spec(m.type).ports.length === 1).sort((p, q) => farFrom(q.x, q.z) - farFrom(p.x, p.z));
      for (const T of ends.slice(0, 12)) {
        const b = new Builder(site, p2, rng);
        b.seed(cur.filter((m) => m.uid !== T.uid));
        const tp = worldPorts(T, spec(T.type))[0];
        const freed = b.free.find((f) => Math.hypot(f.x - tp.x, f.z - tp.z) < 0.3);
        if (!freed) continue;
        const mark = b.mods.length;
        const j = b.attach('junction', freed);
        if (!j) continue;
        const jp = b.portsOf(j.uid);
        const straight = jp.find((q) => q.dx * freed.dx + q.dz * freed.dz > 0.95);
        // la fin d'origine dans l'axe, le nouveau module sur un côté
        const okEnd = !!straight && !!b.attach(T.type, straight);
        const side = b.portsOf(j.uid);
        if (okEnd && side.some((q) => tryTypes(b, q))) {
          cur = b.mods;
          done = true;
          break;
        }
        b.truncate(mark);
      }
    }
    // 3. un obstacle droit de 3 m remplacé par une Junction (même longueur) : son côté libre accueille le module
    if (!done && probe.canUse('junction')) {
      const straights3 = cur
        .filter((m) => {
          const s = spec(m.type);
          return s.role === 'obstacle' && s.L === 3 && s.ports.length === 2 && s.ports[0].dx * s.ports[1].dx < -0.99 && Math.abs(s.ports[0].z) < 0.01 && Math.abs(s.ports[1].z) < 0.01;
        })
        .sort((p, q) => farFrom(q.x, q.z) - farFrom(p.x, p.z));
      for (const O of straights3.slice(0, 20)) {
        const b = new Builder(site, p2, rng);
        b.seed(cur.filter((m) => m.uid !== O.uid));
        const tf = { x: O.x, z: O.z, rot: O.rot };
        if (!b.fits(spec('junction'), tf, null)) continue;
        const j = b.place('junction', tf);
        if (b.portsOf(j.uid).some((q) => tryTypes(b, q))) {
          cur = b.mods;
          done = true;
          break;
        }
      }
    }
    if (!done) break;
    added++;
  }
  return result(cur, added, added < count ? 'Plus de place disponible pour d’autres modules de ce type sans enfreindre les règles.' : undefined);
}
