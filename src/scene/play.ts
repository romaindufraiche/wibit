import { buildBeach } from './beach';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { spec } from '../catalog/modules';
import { moduleOBB, obbCorners, rotate, worldPorts, type OBB } from '../core/geometry';
import { buildGraph } from '../core/graph';
import type { ModuleSpec, Placed, Vec2, ZoneSpec } from '../core/types';
import type { Store } from '../editor/store';
import { makeRng, type Rng } from '../generator/rng';
import type { Viewport } from './viewport';

/*
 * Mode Play : des baigneurs équipés de gilets de sauvetage évoluent sur le parc.
 *
 * - Personnages articulés (bassin, buste, tête, bras et jambes en deux segments), gilet avec col,
 *   sangles et bandes réfléchissantes ; adultes et enfants, maillots et cheveux variés.
 * - La hauteur des pieds est lue sur la géométrie réelle des modules (relevé par rayons sur le modèle
 *   3D affiché, y compris les modèles GLB) : on monte les rampes, on grimpe aux tours penché en avant,
 *   on redescend prudemment.
 * - Chacun suit le graphe des connexions en tenant sa droite, attend quand quelqu'un le précède, fait
 *   la queue en haut des toboggans (un seul à la fois), glisse assis le long de la pente réelle puis
 *   tombe dans la zone de réception, saute depuis les zones de saut, rebondit sur les trampolines,
 *   s'assoit au bord des plateformes, jambes dans le vide.
 * - Aucun saut ni plongeon sur un module : les réceptions se font en eau libre. Dans l'eau, le gilet
 *   les maintient à la verticale ; ils nagent en contournant les modules jusqu'à un accès.
 * - Les postes de surveillance sont occupés par un sauveteur ; les baigneurs n'y montent pas.
 */

type State = 'walk' | 'idle' | 'sit' | 'queue' | 'bounce' | 'jump' | 'slide' | 'fall' | 'float' | 'swim' | 'climbout' | 'guard';
type Gait = 'walk' | 'climb' | 'down';

interface Agent {
  rng: Rng;
  state: State;
  gait: Gait;
  pos: THREE.Vector3;
  /** Cap : le personnage regarde vers (sin yaw, cos yaw). */
  yaw: number;
  pitch: number;
  mod: ModInfo | null;
  path: Vec2[];
  seg: number;
  segT: number;
  speed: number;
  timer: number;
  outPort: string | null;
  /** Fin de chemin : toboggan, saut dans une zone, glissade latérale. */
  plan: 'slide' | 'jump' | null;
  slidePts: THREE.Vector3[];
  slideS: number;
  slideV: number;
  landing: THREE.Vector3;
  swimTo: { x: number; z: number; uid: string } | null;
  lane: number;
  wait: number;
  /** Pause en cours de route : port à prendre ensuite. */
  afterPause?: string | null;
  from: THREE.Vector3;
  to: THREE.Vector3;
  dur: number;
  t: number;
  arc: number;
  style: number;
  phase: number;
  scale: number;
  vest: boolean;
  delay: number;
  c: { suit: THREE.Color; top: THREE.Color; thigh: THREE.Color; skin: THREE.Color; hair: THREE.Color; vest: THREE.Color };
}

interface WPort {
  x: number;
  z: number;
  dx: number;
  dz: number;
  w: number;
}

interface ModInfo {
  p: Placed;
  s: ModuleSpec;
  ports: Map<string, WPort>;
  /** port -> [voisin, port du voisin] */
  links: Map<string, [string, string]>;
  obb: OBB;
  r: number;
  watch: boolean;
}

interface HMap {
  step: number;
  nx: number;
  nz: number;
  L: number;
  W: number;
  h: Float32Array;
}

const col = (c: number) => new THREE.Color(c);
const SKIN = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac, 0xd8a47f, 0x6b4226].map(col);
const SUITS = [0x1f6feb, 0xe11d48, 0x16a34a, 0x7c3aed, 0x0ea5e9, 0xf59e0b, 0x111827, 0xec4899, 0x0f766e, 0x334155].map(col);
const HAIR = [0x2b1b0e, 0x4a2f1b, 0x111111, 0x8a5a2b, 0xd9b26f, 0x6e3b1f, 0xb5651d, 0xffffff, 0x1d4ed8, 0xe11d48].map(col);
const VESTS = [0xff5a1f, 0xff5a1f, 0xff5a1f, 0xff7a00, 0xffc400, 0xe63312].map(col);
const RED = col(0xd7261e);
const YELLOW = col(0xffd21f);

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));

/** Hauteur approchée (pieds) quand le relevé 3D ne donne rien. */
function surface(s: ModuleSpec, lx: number): number {
  const u = clamp((lx + s.L / 2) / s.L, 0, 1);
  const base = 0.2;
  const H = Math.min(s.H, 4);
  const hump = base + Math.sin(Math.PI * u) * Math.max(0, H - base);
  const plateau = base + Math.min(1, Math.min(u, 1 - u) * 5) * Math.max(0, H * 0.92 - base);
  switch (s.model.kind) {
    case 'ramp':
    case 'humps':
    case 'log':
    case 'bridge':
    case 'dome':
    case 'twist':
    case 'roller':
    case 'gapjump':
      return hump;
    case 'beam':
      return base + (H - base) * 0.9;
    case 'tower':
    case 'deck':
    case 'targetjump':
    case 'watch':
      return plateau;
    case 'bars':
      return s.model.style === 'level' ? plateau : base;
    case 'tramp':
      return 0.45;
    case 'wave':
    case 'mountain':
    case 'actionloop':
    case 'springboard':
      return base + Math.min(1, u / 0.2) * (H - base);
    case 'turn':
      return s.model.variant === 'curve' ? 0.45 : base;
    default:
      return base;
  }
}

// ------------------------------------------------------------ personnage

/** Ajoute une couleur par sommet (pour fusionner des pièces de couleurs différentes). */
function paint(g: THREE.BufferGeometry, c: number): THREE.BufferGeometry {
  const geo = g.index ? g.toNonIndexed() : g;
  const n = geo.attributes.position.count;
  const k = new THREE.Color(c);
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) arr.set([k.r, k.g, k.b], i * 3);
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  geo.deleteAttribute('uv');
  return geo;
}
const merge = (gs: THREE.BufferGeometry[]) => mergeGeometries(gs.map((g) => (g.index ? g.toNonIndexed() : g)).map((g) => (g.deleteAttribute('uv'), g)))!;

/** Pièces du corps (repère du personnage : pieds en 0, regard vers +z, gauche vers +x). */
function bodyParts() {
  const HIP_Y = 0.9;
  const hips = new THREE.CylinderGeometry(0.155, 0.145, 0.2, 14).translate(0, 0.93, 0);
  const torso = new THREE.CylinderGeometry(0.165, 0.15, 0.52, 14).scale(1, 1, 0.68).translate(0, 1.18, 0);
  const head = merge([
    new THREE.SphereGeometry(0.105, 16, 12).scale(1, 1.13, 1.05).translate(0, 1.6, 0),
    new THREE.CylinderGeometry(0.05, 0.055, 0.12, 10).translate(0, 1.47, 0),
    new THREE.SphereGeometry(0.022, 6, 5).translate(0, 1.6, 0.108), // nez
    new THREE.SphereGeometry(0.02, 6, 5).scale(0.6, 1, 0.6).translate(0.1, 1.6, 0),
    new THREE.SphereGeometry(0.02, 6, 5).scale(0.6, 1, 0.6).translate(-0.1, 1.6, 0),
  ]);
  const hair = new THREE.SphereGeometry(0.115, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.52).scale(1, 1.1, 1.06).translate(0, 1.615, -0.012);
  const thigh = new THREE.CylinderGeometry(0.078, 0.062, 0.44, 10).translate(0, -0.22, 0);
  const shin = merge([new THREE.CylinderGeometry(0.058, 0.042, 0.42, 10).translate(0, -0.21, 0), new RoundedBoxGeometry(0.085, 0.055, 0.22, 2, 0.02).translate(0, -0.445, 0.05)]);
  const uarm = new THREE.CylinderGeometry(0.052, 0.043, 0.29, 10).translate(0, -0.145, 0);
  const farm = merge([new THREE.CylinderGeometry(0.041, 0.034, 0.25, 10).translate(0, -0.125, 0), new THREE.SphereGeometry(0.045, 8, 6).scale(0.8, 1.2, 0.5).translate(0, -0.285, 0)]);
  // gilet : panneaux en mousse (teinte par baigneur), col relevé derrière la tête
  const collar = new THREE.TorusGeometry(0.115, 0.05, 8, 18, Math.PI * 1.3).rotateX(-Math.PI / 2).rotateY(-0.15 * Math.PI).scale(1.15, 1, 1).translate(0, 1.43, -0.01);
  const vest = merge([
    new RoundedBoxGeometry(0.4, 0.44, 0.08, 2, 0.03).translate(0, 1.17, -0.105),
    new RoundedBoxGeometry(0.18, 0.42, 0.11, 2, 0.045).translate(0.098, 1.16, 0.1),
    new RoundedBoxGeometry(0.18, 0.42, 0.11, 2, 0.045).translate(-0.098, 1.16, 0.1),
    new RoundedBoxGeometry(0.07, 0.38, 0.2, 2, 0.03).translate(0.19, 1.17, 0),
    new RoundedBoxGeometry(0.07, 0.38, 0.2, 2, 0.03).translate(-0.19, 1.17, 0),
    new RoundedBoxGeometry(0.1, 0.06, 0.24, 2, 0.025).translate(0.12, 1.4, 0),
    new RoundedBoxGeometry(0.1, 0.06, 0.24, 2, 0.025).translate(-0.12, 1.4, 0),
    collar,
  ]);
  // sangles noires, boucles et bandes réfléchissantes (couleurs fixes)
  const trim = merge([
    paint(new THREE.BoxGeometry(0.44, 0.035, 0.27).translate(0, 1.06, 0), 0x111111),
    paint(new THREE.BoxGeometry(0.44, 0.035, 0.27).translate(0, 1.22, 0), 0x111111),
    paint(new THREE.BoxGeometry(0.06, 0.05, 0.03).translate(0, 1.06, 0.16), 0x3a3a3a),
    paint(new THREE.BoxGeometry(0.06, 0.05, 0.03).translate(0, 1.22, 0.16), 0x3a3a3a),
    paint(new THREE.BoxGeometry(0.035, 0.3, 0.012).translate(0.13, 1.16, 0.158), 0xe8edf2),
    paint(new THREE.BoxGeometry(0.035, 0.3, 0.012).translate(-0.13, 1.16, 0.158), 0xe8edf2),
    paint(new THREE.BoxGeometry(0.3, 0.035, 0.012).translate(0, 1.3, -0.148), 0xe8edf2),
  ]);
  return { HIP_Y, hips, torso, head, hair, thigh, shin, uarm, farm, vest, trim };
}

interface Pose {
  hip: [number, number, number, number]; // gauche x, gauche z, droite x, droite z
  knee: [number, number];
  sh: [number, number, number, number];
  el: [number, number];
  pitch: number;
  dy: number;
}

/** Rapproche l'angle a de b d'au plus k (radians). */
function turn(a: number, b: number, k: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + clamp(d, -k, k);
}
const M0 = new THREE.Matrix4().makeScale(0, 0, 0);
const M1 = new THREE.Matrix4();
const M2 = new THREE.Matrix4();
const M3 = new THREE.Matrix4();
const E = new THREE.Euler();
const WHITE = new THREE.Color(1, 1, 1);

export class PlayMode {
  active = false;
  cinematic = true;
  ratio = 0.5;
  private agents: Agent[] = [];
  private guards: Agent[] = [];
  private mods = new Map<string, ModInfo>();
  private hmaps = new Map<string, HMap>();
  private access: { x: number; z: number; uid: string }[] = [];
  private slideBusy = new Map<string, number>();
  private time = 0;
  private group = new THREE.Group();
  private parts: Record<'hips' | 'torso' | 'vest' | 'trim' | 'head' | 'hair' | 'thigh' | 'shin' | 'uarm' | 'farm', THREE.InstancedMesh> = {} as never;
  private splashes: { mesh: THREE.Mesh; t: number }[] = [];
  private rng = makeRng(42);
  private shot = 0;
  /** Plage (ponton, caisse…) : point de berge et direction de la terre, pour le plan « arrivée ». */
  private beach: { shore: { x: number; z: number }; land: { x: number; z: number } } | null = null;
  private shotT = 0;
  private shotSeed = 0;
  private center = new THREE.Vector3();
  private radius = 30;
  private ui: HTMLElement | null = null;
  private fade: HTMLElement | null = null;
  private savedCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  private savedOpts: Viewport['opts'] | null = null;
  private grid = new Map<number, Agent[]>();
  onExit?: () => void;

  constructor(
    private viewport: Viewport,
    private store: Store,
  ) {}

  get capacity() {
    return this.store.derived.stats.capacity;
  }

  start() {
    if (this.active || !this.store.project.modules.length) return false;
    this.active = true;
    this.time = 0;
    this.slideBusy.clear();
    this.buildWorld();
    this.savedCam = { pos: this.viewport.camera.position.clone(), target: this.viewport.controls.target.clone() };
    this.viewport.scene.add(this.group);
    // ambiance de plage (lacs et sites réels) : ponton, caisse, file d'attente, glacier, palmiers
    const beach = buildBeach(this.store.project.site, this.store.project.modules);
    this.beach = beach ? { shore: beach.shore, land: beach.land } : null;
    if (beach) this.group.add(beach.group);
    // pas de repères techniques pendant la lecture
    this.savedOpts = { ...this.viewport.opts };
    Object.assign(this.viewport.opts, { grid: false, ports: false, zones: false, anchors: false, buoys: false, decor: true });
    this.viewport.refreshOverlays();
    this.spawnGuards();
    this.spawn(Math.max(1, Math.round(this.capacity * this.ratio)));
    document.body.classList.add('playing');
    this.mountUI();
    this.setCinematic(true);
    this.viewport.onFrame = (dt) => this.update(Math.min(dt, 0.05));
    return true;
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.viewport.onFrame = undefined;
    this.viewport.scene.remove(this.group);
    this.group.clear();
    this.agents = [];
    this.guards = [];
    document.body.classList.remove('playing');
    this.ui?.remove();
    this.fade?.remove();
    this.ui = this.fade = null;
    this.viewport.controls.enabled = true;
    if (this.savedOpts) {
      Object.assign(this.viewport.opts, this.savedOpts);
      this.viewport.refreshOverlays();
    }
    if (this.savedCam) {
      this.viewport.camera.position.copy(this.savedCam.pos);
      this.viewport.controls.target.copy(this.savedCam.target);
    }
    this.viewport.controls.update();
    this.onExit?.();
  }

  // ------------------------------------------------------------ monde

  private buildWorld() {
    const mods = this.store.project.modules;
    const graph = buildGraph(mods);
    this.mods.clear();
    for (const p of mods) {
      const s = spec(p.type);
      const ports = new Map(worldPorts(p, s).map((w) => [w.port.id, { x: w.x, z: w.z, dx: w.dx, dz: w.dz, w: w.port.w }]));
      this.mods.set(p.uid, { p, s, ports, links: new Map(), obb: moduleOBB(p, s), r: Math.hypot(s.L, s.W) / 2, watch: s.role === 'watch' });
    }
    for (const l of graph.links) {
      this.mods.get(l.a)!.links.set(l.aPort, [l.b, l.bPort]);
      this.mods.get(l.b)!.links.set(l.bPort, [l.a, l.aPort]);
    }
    this.buildHeightmaps();
    // points d'accès depuis l'eau : modules d'entrée / step-up, modules autonomes et extrémités libres (jamais un poste de surveillance)
    this.access = [];
    for (const mi of this.mods.values()) {
      const { p, s } = mi;
      if (mi.watch) continue;
      if (s.role === 'entry' || s.stepUp || (s.role === 'standalone' && s.L * s.W > 4)) {
        const c = obbCorners(moduleOBB(p, s, 0.55));
        for (let i = 0; i < 4; i++) this.access.push({ x: (c[i].x + c[(i + 1) % 4].x) / 2, z: (c[i].z + c[(i + 1) % 4].z) / 2, uid: p.uid });
      }
      for (const [id, w] of mi.ports) if (!mi.links.has(id) && s.role !== 'terminal') this.access.push({ x: w.x + w.dx * 0.55, z: w.z + w.dz * 0.55, uid: p.uid });
    }
    this.access = this.access.filter((q) => this.free(q.x, q.z, 0.2, q.uid));
    if (!this.access.length) for (const mi of this.mods.values()) if (!mi.watch) this.access.push({ x: mi.p.x + mi.s.L / 2 + 0.5, z: mi.p.z, uid: mi.p.uid });
    // cadrage
    let minX = Infinity,
      maxX = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    for (const mi of this.mods.values())
      for (const c of obbCorners(mi.obb)) {
        minX = Math.min(minX, c.x);
        maxX = Math.max(maxX, c.x);
        minZ = Math.min(minZ, c.z);
        maxZ = Math.max(maxZ, c.z);
      }
    this.center.set((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
    this.radius = Math.max(12, Math.hypot(maxX - minX, maxZ - minZ) / 2);
    this.buildMeshes();
  }

  /** Relevé des surfaces praticables : rayons verticaux sur le modèle 3D affiché de chaque module. */
  private buildHeightmaps() {
    this.hmaps.clear();
    const ray = new THREE.Raycaster();
    ray.params.Line = { threshold: 0 };
    ray.params.Points = { threshold: 0 };
    const down = new THREE.Vector3(0, -1, 0);
    const o = new THREE.Vector3();
    const cache = new Map<string, HMap>(); // même type et même rotation de modèle : même relevé
    for (const mi of this.mods.values()) {
      const { p, s } = mi;
      const obj = this.viewport.moduleModel(p.uid);
      if (!obj) continue;
      const key = s.id;
      const known = cache.get(key);
      if (known) {
        this.hmaps.set(p.uid, known);
        continue;
      }
      obj.updateWorldMatrix(true, true);
      const step = Math.max(0.25, Math.sqrt((s.L * s.W) / 1400));
      const nx = Math.ceil(s.L / step) + 1,
        nz = Math.ceil(s.W / step) + 1;
      const h = new Float32Array(nx * nz).fill(NaN);
      const cap = Math.max(1, s.H) + 0.45;
      for (let j = 0; j < nz; j++)
        for (let i = 0; i < nx; i++) {
          const lx = Math.min(s.L / 2, -s.L / 2 + i * step),
            lz = Math.min(s.W / 2, -s.W / 2 + j * step);
          const w = rotate(lx, lz, p.rot);
          o.set(p.x + w.x, cap + 3, p.z + w.z);
          ray.set(o, down);
          ray.far = cap + 4;
          for (const hit of ray.intersectObject(obj, true)) {
            if (!(hit.object as THREE.Mesh).isMesh || hit.point.y > cap) continue;
            if (hit.point.y > 0.03) h[j * nx + i] = hit.point.y;
            break;
          }
        }
      const hm = { step, nx, nz, L: s.L, W: s.W, h };
      cache.set(key, hm);
      this.hmaps.set(p.uid, hm);
    }
  }

  /** Hauteur des pieds sur un module au point (x, z) : relevé 3D, sinon profil approché. */
  private ground(mi: ModInfo, x: number, z: number): number {
    const l = rotate(x - mi.p.x, z - mi.p.z, -mi.p.rot);
    const hm = this.hmaps.get(mi.p.uid);
    if (hm) {
      const fi = clamp((l.x + hm.L / 2) / hm.step, 0, hm.nx - 1),
        fj = clamp((l.z + hm.W / 2) / hm.step, 0, hm.nz - 1);
      const i0 = Math.floor(fi),
        j0 = Math.floor(fj);
      let sum = 0,
        wsum = 0;
      for (const [di, dj] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ]) {
        const i = Math.min(hm.nx - 1, i0 + di),
          j = Math.min(hm.nz - 1, j0 + dj);
        const v = hm.h[j * hm.nx + i];
        if (Number.isNaN(v)) continue;
        const w = (di ? fi - i0 : 1 - (fi - i0)) * (dj ? fj - j0 : 1 - (fj - j0)) + 1e-4;
        sum += v * w;
        wsum += w;
      }
      if (wsum > 0) return sum / wsum;
    }
    return surface(mi.s, l.x);
  }

  /** Plancher le plus haut avec assez de hauteur sous plafond pour se tenir debout (poste couvert d'un toit). */
  private standHeight(mi: ModInfo, x: number, z: number): number {
    const obj = this.viewport.moduleModel(mi.p.uid);
    if (!obj) return this.ground(mi, x, z);
    const ray = new THREE.Raycaster(new THREE.Vector3(x, mi.s.H + 6, z), new THREE.Vector3(0, -1, 0));
    const ys = ray
      .intersectObject(obj, true)
      .filter((h) => (h.object as THREE.Mesh).isMesh && h.point.y > 0.03)
      .map((h) => h.point.y);
    for (let i = 1; i < ys.length; i++) if (ys[i - 1] - ys[i] > 1.9 && ys[i] > 0.8) return ys[i];
    return ys.length && ys[0] < mi.s.H + 0.45 ? ys[0] : this.ground(mi, x, z);
  }

  /** Point d'eau libre : hors de tout module (marge), sauf `ignore`. */
  private free(x: number, z: number, margin = 0.6, ignore?: string): boolean {
    for (const mi of this.mods.values()) {
      if (mi.p.uid === ignore) continue;
      if (Math.hypot(x - mi.p.x, z - mi.p.z) > mi.r + margin) continue;
      const l = rotate(x - mi.p.x, z - mi.p.z, -mi.p.rot);
      if (Math.abs(l.x) <= mi.s.L / 2 + margin && Math.abs(l.z) <= mi.s.W / 2 + margin) return false;
    }
    return true;
  }

  private buildMeshes() {
    this.group.clear();
    const max = 640;
    const g = bodyParts();
    const std = (o: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ roughness: 0.62, ...o });
    const mk = (geo: THREE.BufferGeometry, n: number, mat = std()) => {
      const m = new THREE.InstancedMesh(geo, mat, n);
      m.castShadow = true;
      m.frustumCulled = false;
      m.count = 0;
      m.setColorAt(0, new THREE.Color(1, 1, 1));
      this.group.add(m);
      return m;
    };
    this.parts = {
      hips: mk(g.hips, max, std({ roughness: 0.45 })),
      torso: mk(g.torso, max),
      vest: mk(g.vest, max, std({ roughness: 0.5 })),
      trim: mk(g.trim, max, std({ vertexColors: true, roughness: 0.4, metalness: 0.05 })),
      head: mk(g.head, max),
      hair: mk(g.hair, max, std({ roughness: 0.8 })),
      thigh: mk(g.thigh, max * 2),
      shin: mk(g.shin, max * 2),
      uarm: mk(g.uarm, max * 2),
      farm: mk(g.farm, max * 2),
    };
    const ringGeo = new THREE.RingGeometry(0.2, 0.32, 24).rotateX(-Math.PI / 2);
    this.splashes = [];
    for (let i = 0; i < 40; i++) {
      const mesh = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false }));
      mesh.visible = false;
      this.group.add(mesh);
      this.splashes.push({ mesh, t: 1 });
    }
  }

  // ------------------------------------------------------------ baigneurs

  setCount(n: number) {
    n = Math.max(0, Math.min(600, n));
    if (n > this.agents.length) this.spawn(n - this.agents.length);
    else this.agents.length = n;
  }

  setRatio(r: number) {
    this.ratio = r;
    this.setCount(Math.round(this.capacity * r));
    this.refreshUI();
  }

  private newAgent(seed: number, k: number): Agent {
    const kid = this.rng.next() < 0.28;
    const suit = this.rng.pick(SUITS);
    const skin = this.rng.pick(SKIN);
    const onePiece = this.rng.next() < 0.3;
    const shorts = !onePiece && this.rng.next() < 0.55;
    const rng = makeRng(seed);
    return {
      rng,
      state: 'idle',
      gait: 'walk',
      pos: new THREE.Vector3(),
      yaw: 0,
      pitch: 0,
      mod: null,
      path: [],
      seg: 0,
      segT: 0,
      speed: (kid ? 0.95 : 1.05) + this.rng.next() * 0.45,
      timer: 0,
      outPort: null,
      plan: null,
      slidePts: [],
      slideS: 0,
      slideV: 0,
      landing: new THREE.Vector3(),
      swimTo: null,
      lane: 0.3 + this.rng.next() * 0.25,
      wait: 0,
      from: new THREE.Vector3(),
      to: new THREE.Vector3(),
      dur: 1,
      t: 0,
      arc: 0,
      style: 0,
      phase: this.rng.next() * 6,
      scale: kid ? 0.68 + this.rng.next() * 0.12 : 0.93 + this.rng.next() * 0.12,
      vest: true,
      delay: k * 0.6,
      c: { suit, top: onePiece ? suit : skin, thigh: shorts ? suit : skin, skin, hair: this.rng.pick(HAIR), vest: this.rng.pick(VESTS) },
    };
  }

  /** Un sauveteur debout sur chaque poste de surveillance. */
  private spawnGuards() {
    this.guards = [];
    for (const mi of this.mods.values()) {
      if (!mi.watch) continue;
      const a = this.newAgent(1, 0);
      a.state = 'guard';
      a.vest = false;
      a.scale = 1;
      a.delay = 0;
      a.c = { ...a.c, suit: RED, top: RED, thigh: RED, vest: YELLOW };
      a.mod = mi;
      a.pos.set(mi.p.x, this.standHeight(mi, mi.p.x, mi.p.z), mi.p.z);
      a.yaw = Math.atan2(this.center.x - mi.p.x, this.center.z - mi.p.z);
      a.timer = this.rng.next() * 10;
      this.guards.push(a);
    }
  }

  private spawn(n: number) {
    const mods = [...this.mods.values()].filter((m) => !m.watch && m.s.role !== 'terminal' && (m.s.ports.length > 0 || m.s.role === 'standalone'));
    if (!mods.length) return;
    let made = 0;
    while (made < n) {
      // groupes de 1 à 4 amis (même graine = mêmes choix d'itinéraire)
      const size = Math.min(n - made, this.rng.next() < 0.45 ? 1 : this.rng.int(2, 4));
      const seed = Math.floor(this.rng.next() * 1e9);
      const start = this.rng.pick(mods);
      const inWater = this.rng.next() < 0.3 || !start.s.ports.length;
      const ang = this.rng.next() * Math.PI * 2;
      for (let k = 0; k < size; k++) {
        const a = this.newAgent(seed, k);
        if (inWater) {
          let x = 0,
            z = 0;
          for (let tries = 0; tries < 12; tries++) {
            const d = start.r + 1.5 + this.rng.next() * 4;
            x = start.p.x + Math.cos(ang + tries * 0.5) * d + k * 0.7;
            z = start.p.z + Math.sin(ang + tries * 0.5) * d;
            if (this.free(x, z, 0.5)) break;
          }
          a.pos.set(x, -1.25, z);
          this.toSwim(a);
        } else {
          const l = rotate((this.rng.next() - 0.5) * start.s.L * 0.5, (k - (size - 1) / 2) * 0.5, start.p.rot);
          a.pos.set(start.p.x + l.x, 0, start.p.z + l.z);
          a.pos.y = this.ground(start, a.pos.x, a.pos.z);
          this.walkToPort(a, start, this.pickPort(a, start, null));
        }
        this.agents.push(a);
        made++;
      }
    }
  }

  private pickPort(a: Agent, mi: ModInfo, exclude: string | null): string | null {
    const ok = (id: string) => {
      const l = mi.links.get(id);
      return !l || !this.mods.get(l[0])!.watch; // on ne monte pas sur un poste de surveillance
    };
    let ids = [...mi.ports.keys()].filter((id) => id !== exclude && ok(id));
    if (!ids.length) ids = [...mi.ports.keys()].filter(ok); // demi-tour
    if (!ids.length) return null;
    // les ports reliés sont plus attractifs (on continue le parcours)
    const linked = ids.filter((id) => mi.links.has(id));
    const pool = linked.length && a.rng.next() < 0.85 ? linked : ids;
    return a.rng.pick(pool);
  }

  /** Traverse le module jusqu'au port `port` en tenant sa droite. */
  private walkToPort(a: Agent, mi: ModInfo, port: string | null) {
    a.mod = mi;
    a.outPort = port;
    a.plan = null;
    const tp = port ? mi.ports.get(port)! : null;
    const target = tp ?? { x: mi.p.x, z: mi.p.z, dx: 0, dz: 0, w: 1 };
    const dx = target.x - mi.p.x,
      dz = target.z - mi.p.z;
    const d = Math.hypot(dx, dz) || 1;
    const lim = Math.max(0, Math.min(target.w / 2, mi.s.W / 2) - 0.3);
    const lane = clamp(a.lane, -lim, lim);
    // à droite dans le sens de la marche (regard vers d : droite = (−dz, dx) tourné)
    const px = (dz / d) * lane,
      pz = (-dx / d) * lane;
    a.path = [{ x: a.pos.x, z: a.pos.z }];
    if (Math.hypot(a.pos.x - mi.p.x, a.pos.z - mi.p.z) > 0.8) a.path.push({ x: mi.p.x + px, z: mi.p.z + pz });
    a.path.push({ x: target.x + px, z: target.z + pz });
    a.seg = 0;
    a.segT = 0;
    a.state = 'walk';
  }

  /** Toboggan (module de fin) : on grimpe jusqu'au point le plus haut, puis on glisse assis sur la pente réelle. */
  private planSlide(a: Agent, mi: ModInfo, inPort: string) {
    const ip = mi.ports.get(inPort)!;
    const zone: ZoneSpec | undefined = mi.s.zones[0];
    const lt = zone ? { x: zone.x, z: zone.z + (a.rng.next() - 0.5) * zone.hz * 0.6 } : { x: mi.s.L / 2 + 2, z: 0 };
    const tw = rotate(lt.x, lt.z, mi.p.rot);
    const T = { x: mi.p.x + tw.x, z: mi.p.z + tw.z };
    const dist = Math.hypot(T.x - ip.x, T.z - ip.z);
    const n = Math.max(2, Math.ceil(dist / 0.25));
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i <= n; i++) {
      const x = ip.x + ((T.x - ip.x) * i) / n,
        z = ip.z + ((T.z - ip.z) * i) / n;
      const l = rotate(x - mi.p.x, z - mi.p.z, -mi.p.rot);
      if (Math.abs(l.x) > mi.s.L / 2 - 0.05 || Math.abs(l.z) > mi.s.W / 2 - 0.05) {
        if (pts.length) break;
        continue;
      }
      pts.push(new THREE.Vector3(x, this.ground(mi, x, z), z));
    }
    if (!pts.length) return this.walkToPort(a, mi, null);
    let top = 0;
    pts.forEach((p, i) => p.y > pts[top].y + 0.02 && (top = i));
    a.mod = mi;
    a.path = [{ x: a.pos.x, z: a.pos.z }, ...pts.slice(0, top + 1).map((p) => ({ x: p.x, z: p.z }))];
    a.seg = 0;
    a.segT = 0;
    a.state = 'walk';
    a.plan = 'slide';
    a.slidePts = pts.slice(top);
    const last = pts[pts.length - 1];
    a.landing.set(last.x + (T.x - last.x) * 0.6, -1.25, last.z + (T.z - last.z) * 0.6);
    if (!this.free(a.landing.x, a.landing.z, 0.2, mi.p.uid)) a.landing.set(T.x, -1.25, T.z);
  }

  /** Zone de saut ou de glisse latérale d'une tour : on va au bord, côté zone. */
  private planZone(a: Agent, mi: ModInfo, zone: ZoneSpec) {
    const ex = clamp(zone.x + (a.rng.next() - 0.5) * zone.hx, -mi.s.L / 2 + 0.4, mi.s.L / 2 - 0.4);
    const sz = Math.sign(zone.z) || 1;
    const edge = rotate(ex, sz * (mi.s.W / 2 - 0.3), mi.p.rot);
    const land = rotate(ex, zone.z + (a.rng.next() - 0.5) * zone.hz * 0.5, mi.p.rot);
    a.mod = mi;
    a.path = [{ x: a.pos.x, z: a.pos.z }, { x: mi.p.x, z: mi.p.z }, { x: mi.p.x + edge.x, z: mi.p.z + edge.z }];
    a.seg = 0;
    a.segT = 0;
    a.state = 'walk';
    a.landing.set(mi.p.x + land.x, -1.25, mi.p.z + land.z);
    a.plan = zone.kind === 'jump' ? 'jump' : 'slide';
    if (a.plan === 'slide') {
      const e = new THREE.Vector3(mi.p.x + edge.x, 0, mi.p.z + edge.z);
      e.y = this.ground(mi, e.x, e.z);
      const out = rotate(ex, sz * (mi.s.W / 2 + 0.4), mi.p.rot);
      a.slidePts = [e, new THREE.Vector3(mi.p.x + out.x, Math.max(0.1, e.y * 0.25), mi.p.z + out.z)];
    }
  }

  private toSwim(a: Agent) {
    a.state = 'swim';
    a.mod = null;
    a.plan = null;
    const near = [...this.access].sort((p, q) => Math.hypot(p.x - a.pos.x, p.z - a.pos.z) - Math.hypot(q.x - a.pos.x, q.z - a.pos.z)).slice(0, 4);
    a.swimTo = near.length ? a.rng.pick(near) : null;
    a.timer = 40;
    a.speed = (a.scale < 0.85 ? 0.5 : 0.6) + a.rng.next() * 0.3;
  }

  private jumpTo(a: Agent, to: THREE.Vector3, arc: number, dur: number, state: 'jump' | 'fall', style = 0) {
    a.state = state;
    a.from.copy(a.pos);
    a.to.copy(to);
    a.arc = arc;
    a.dur = dur;
    a.t = 0;
    a.style = style;
  }

  private splash(x: number, z: number, big = false) {
    for (let k = 0; k < (big ? 2 : 1); k++) {
      const s = this.splashes.find((q) => q.t >= 1);
      if (!s) return;
      s.t = -k * 0.25;
      s.mesh.position.set(x, 0.03, z);
      s.mesh.visible = k === 0;
    }
  }

  /** Saut depuis le module courant vers l'eau libre la plus proche sur le côté (jamais sur un autre module). */
  private sideJump(a: Agent): boolean {
    const mi = a.mod;
    if (!mi) return false;
    const fx = Math.sin(a.yaw),
      fz = Math.cos(a.yaw);
    for (const side of a.rng.next() < 0.5 ? [1, -1] : [-1, 1]) {
      const nx = -fz * side,
        nz = fx * side;
      for (const d of [1.8, 2.4, 3]) {
        const x = a.pos.x + nx * (d + mi.s.W / 2 - Math.abs(a.lane)),
          z = a.pos.z + nz * (d + mi.s.W / 2 - Math.abs(a.lane));
        if (!this.free(x, z, 0.5)) continue;
        a.yaw = Math.atan2(nx, nz);
        this.jumpTo(a, new THREE.Vector3(x, -1.25, z), 0.9 + a.pos.y * 0.3, 0.75 + a.pos.y * 0.12, 'jump', a.rng.next() < 0.5 ? 0 : 1);
        return true;
      }
    }
    return false;
  }

  /** Arrivé au port de sortie : module voisin, toboggan, trampoline, pause, ou plongeon en bout de parcours. */
  private arrive(a: Agent) {
    const mi = a.mod;
    if (!mi) return this.toSwim(a);
    const link = a.outPort ? mi.links.get(a.outPort) : undefined;
    if (link) {
      const next = this.mods.get(link[0])!;
      if (next.watch) return this.walkToPort(a, mi, this.pickPort(a, mi, a.outPort));
      if (next.s.role === 'terminal') return this.planSlide(a, next, link[1]);
      const zone = next.s.zones.find((z) => z.kind === 'jump' || next.s.role === 'tower');
      if (zone && a.rng.next() < 0.45) return this.planZone(a, next, zone);
      if (next.s.model.kind === 'tramp' && a.rng.next() < 0.7) {
        a.mod = next;
        a.state = 'bounce';
        a.timer = 2.5 + a.rng.next() * 4;
        a.t = 0;
        a.outPort = this.pickPort(a, next, link[1]);
        return;
      }
      if ((next.s.role === 'connector' || next.s.model.kind === 'deck') && a.rng.next() < 0.3) {
        // pause : debout ou assis au bord, jambes dans l'eau
        this.walkToPort(a, next, null);
        a.afterPause = this.pickPort(a, next, link[1]);
        return;
      }
      this.walkToPort(a, next, this.pickPort(a, next, link[1]));
      return;
    }
    if (a.afterPause !== undefined) {
      // pause au centre d'une plateforme
      a.outPort = a.afterPause;
      a.afterPause = undefined;
      a.timer = 2 + a.rng.next() * 5;
      if (a.rng.next() < 0.5 && this.sitAtEdge(a)) return;
      a.state = 'idle';
      return;
    }
    // extrémité libre : plongeon si l'eau est libre devant, sinon demi-tour
    const w = a.outPort ? mi.ports.get(a.outPort) : null;
    if (w) {
      const x = w.x + w.dx * 2.4,
        z = w.z + w.dz * 2.4;
      if (this.free(x, z, 0.4, mi.p.uid)) {
        a.yaw = Math.atan2(w.dx, w.dz);
        this.jumpTo(a, new THREE.Vector3(x, -1.25, z), 1 + a.pos.y * 0.3, 0.8 + a.pos.y * 0.1, 'jump', a.rng.next() < 0.5 ? 0 : 1);
        return;
      }
    }
    if (this.sideJump(a)) return;
    this.walkToPort(a, mi, this.pickPort(a, mi, a.outPort));
  }

  /** S'asseoir au bord du module, face à l'eau libre. */
  private sitAtEdge(a: Agent): boolean {
    const mi = a.mod!;
    for (const k of a.rng.shuffle([0, 1, 2, 3])) {
      const lx = [0, 0, mi.s.L / 2 - 0.25, -mi.s.L / 2 + 0.25][k],
        lz = [mi.s.W / 2 - 0.25, -mi.s.W / 2 + 0.25, 0, 0][k];
      const out = rotate(lx * 1.6 + Math.sign(lx) * 0.8, lz * 1.6 + Math.sign(lz) * 0.8, mi.p.rot);
      if (!this.free(mi.p.x + out.x, mi.p.z + out.z, 0.2, mi.p.uid)) continue;
      const e = rotate(lx, lz, mi.p.rot);
      a.pos.set(mi.p.x + e.x, 0, mi.p.z + e.z);
      a.pos.y = this.ground(mi, a.pos.x, a.pos.z);
      a.yaw = Math.atan2(out.x - e.x, out.z - e.z);
      a.state = 'sit';
      return true;
    }
    return false;
  }

  private update(dt: number) {
    this.time += dt;
    this.grid.clear();
    for (const a of this.agents) {
      const key = Math.floor(a.pos.x) * 4099 + Math.floor(a.pos.z);
      const l = this.grid.get(key);
      if (l) l.push(a);
      else this.grid.set(key, [a]);
    }
    for (const a of this.agents) this.step(a, dt);
    for (const g of this.guards) {
      g.timer += dt;
      g.phase += dt;
    }
    this.render();
    for (const s of this.splashes) {
      if (s.t >= 1) continue;
      s.t += dt / 1.2;
      if (s.t < 0) continue;
      s.mesh.visible = true;
      const k = 1 + s.t * 5;
      s.mesh.scale.set(k, 1, k);
      (s.mesh.material as THREE.MeshBasicMaterial).opacity = 0.7 * (1 - s.t);
      if (s.t >= 1) s.mesh.visible = false;
    }
    if (this.cinematic) this.updateCamera(dt);
  }

  private neighbors(a: Agent): Agent[] {
    const out: Agent[] = [];
    const ix = Math.floor(a.pos.x),
      iz = Math.floor(a.pos.z);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) out.push(...(this.grid.get((ix + i) * 4099 + iz + j) ?? []));
    return out;
  }

  /** Quelqu'un juste devant, dans le même sens ou arrêté ? */
  private blocked(a: Agent): boolean {
    const fx = Math.sin(a.yaw),
      fz = Math.cos(a.yaw);
    for (const b of this.neighbors(a)) {
      if (b === a || Math.abs(b.pos.y - a.pos.y) > 0.8) continue;
      if (b.state === 'swim' || b.state === 'float' || b.state === 'jump' || b.state === 'fall' || b.state === 'slide') continue;
      const dx = b.pos.x - a.pos.x,
        dz = b.pos.z - a.pos.z;
      const d = Math.hypot(dx, dz);
      if (d > 0.6 * a.scale + 0.05 || (dx * fx + dz * fz) / (d || 1) < 0.5) continue;
      const moving = b.state === 'walk';
      if (moving && Math.sin(b.yaw) * fx + Math.cos(b.yaw) * fz < -0.3) continue; // on se croise
      return true;
    }
    return false;
  }

  private step(a: Agent, dt: number) {
    if (a.delay > 0) {
      a.delay -= dt;
      return;
    }
    switch (a.state) {
      case 'walk': {
        const p0 = a.path[a.seg],
          p1 = a.path[a.seg + 1];
        if (!p1) {
          if (a.plan === 'slide') {
            const uid = a.mod!.p.uid;
            if ((this.slideBusy.get(uid) ?? 0) > this.time) {
              a.state = 'queue';
              return;
            }
            this.slideBusy.set(uid, this.time + 1.4 + a.rng.next() * 0.6);
            a.state = 'slide';
            a.slideS = 0;
            a.slideV = 0.8;
            return;
          }
          if (a.plan === 'jump') {
            a.yaw = Math.atan2(a.landing.x - a.pos.x, a.landing.z - a.pos.z);
            this.jumpTo(a, a.landing.clone(), 1 + a.pos.y * 0.35, 0.8 + a.pos.y * 0.14, 'jump', a.rng.next() < 0.5 ? 0 : 1);
            return;
          }
          this.arrive(a);
          return;
        }
        if (this.blocked(a) && a.wait < 3) {
          a.wait += dt;
          a.phase += dt * 0.5;
          return;
        }
        a.wait = 0;
        const len = Math.hypot(p1.x - p0.x, p1.z - p0.z) || 0.01;
        const tx = (p1.x - p0.x) / len,
          tz = (p1.z - p0.z) / len;
        const mi = a.mod!;
        // pente réelle devant soi : on grimpe (lent, penché), on redescend prudemment
        const gy = this.ground(mi, a.pos.x, a.pos.z);
        const ahead = this.ground(mi, a.pos.x + tx * 0.3, a.pos.z + tz * 0.3);
        const slope = (ahead - gy) / 0.3;
        a.gait = slope > 0.75 ? 'climb' : slope < -0.75 ? 'down' : 'walk';
        const v = a.speed * (a.gait === 'climb' ? 0.4 : a.gait === 'down' ? 0.6 : 1) * (a.scale < 0.85 ? 0.85 : 1);
        a.segT += (v * dt) / len;
        if (a.segT >= 1) {
          a.seg++;
          a.segT = 0;
        }
        const t = Math.min(1, a.segT);
        a.pos.x = p0.x + (p1.x - p0.x) * t;
        a.pos.z = p0.z + (p1.z - p0.z) * t;
        a.yaw = turn(a.yaw, Math.atan2(tx, tz), dt * 8);
        a.pos.y += (this.ground(mi, a.pos.x, a.pos.z) - a.pos.y) * Math.min(1, dt * 12);
        a.phase += dt * v * (a.gait === 'climb' ? 5 : 5.6);
        // envie de sauter à l'eau depuis un module en hauteur (seulement vers de l'eau libre)
        if (a.plan === null && a.pos.y > 0.6 && a.rng.next() < dt * 0.03) this.sideJump(a);
        return;
      }
      case 'queue': {
        a.phase += dt;
        if ((this.slideBusy.get(a.mod!.p.uid) ?? 0) <= this.time) a.state = 'walk';
        return;
      }
      case 'idle':
      case 'sit': {
        a.timer -= dt;
        a.phase += dt;
        if (a.timer <= 0) {
          const mi = a.mod!;
          if (a.state === 'sit' && a.rng.next() < 0.5) {
            // on se laisse glisser dans l'eau depuis le bord
            const fx = Math.sin(a.yaw),
              fz = Math.cos(a.yaw);
            this.jumpTo(a, new THREE.Vector3(a.pos.x + fx * 0.9, -1.25, a.pos.z + fz * 0.9), 0.1, 0.6, 'fall', 2);
            return;
          }
          a.pos.y = this.ground(mi, a.pos.x, a.pos.z);
          this.walkToPort(a, mi, a.outPort);
        }
        return;
      }
      case 'bounce': {
        a.timer -= dt;
        a.t += dt;
        const base = this.ground(a.mod!, a.pos.x, a.pos.z);
        a.pos.y = base + Math.abs(Math.sin(a.t * 3.6)) * (a.scale < 0.85 ? 0.8 : 1.15);
        a.phase = a.t * 3.6;
        if (a.timer <= 0 && Math.abs(Math.sin(a.t * 3.6)) < 0.1) {
          a.pos.y = base;
          this.walkToPort(a, a.mod!, a.outPort);
        }
        return;
      }
      case 'slide': {
        // assis, le long de la pente relevée ; accélère dans la descente
        const pts = a.slidePts;
        a.slideV = Math.min(7, a.slideV + dt * 4.5);
        a.slideS += a.slideV * dt;
        let s = a.slideS,
          i = 0;
        while (i < pts.length - 1 && s > pts[i].distanceTo(pts[i + 1])) {
          s -= pts[i].distanceTo(pts[i + 1]);
          i++;
        }
        if (i >= pts.length - 1) {
          const last = pts[pts.length - 1];
          a.pos.copy(last);
          this.jumpTo(a, a.landing.clone(), 0.25 + last.y * 0.1, 0.35 + last.y * 0.08, 'jump', 3);
          return;
        }
        const q0 = pts[i],
          q1 = pts[i + 1];
        const seg = q0.distanceTo(q1) || 0.01;
        a.pos.lerpVectors(q0, q1, s / seg);
        const h = Math.hypot(q1.x - q0.x, q1.z - q0.z) || 0.01;
        a.yaw = Math.atan2(q1.x - q0.x, q1.z - q0.z);
        a.pitch = Math.atan2(q0.y - q1.y, h);
        return;
      }
      case 'jump':
      case 'fall':
      case 'climbout': {
        a.t += dt / a.dur;
        const t = Math.min(1, a.t);
        if (a.state === 'climbout') {
          const e = t * t * (3 - 2 * t);
          a.pos.lerpVectors(a.from, a.to, e);
          a.phase = t;
        } else {
          a.pos.lerpVectors(a.from, a.to, t);
          a.pos.y = a.from.y + (a.to.y - a.from.y) * t * t + Math.sin(Math.PI * Math.min(1, t * 1.15)) * a.arc;
          a.phase = t;
        }
        if (t >= 1) {
          if (a.state === 'climbout') {
            const mi = a.mod!;
            this.walkToPort(a, mi, this.pickPort(a, mi, null));
          } else {
            this.splash(a.pos.x, a.pos.z, a.style === 1);
            a.pos.y = -1.6;
            this.toSwim(a);
            if (a.rng.next() < 0.4) {
              a.state = 'float';
              a.timer = 1.5 + a.rng.next() * 4;
            }
          }
        }
        return;
      }
      case 'float':
      case 'swim': {
        a.pos.y += (-1.25 + Math.sin(this.time * 2 + a.speed * 10) * 0.03 - a.pos.y) * Math.min(1, dt * 2.5);
        a.phase += dt * (a.state === 'swim' ? 3 : 1.4);
        a.timer -= dt;
        if (a.state === 'float') {
          if (a.timer <= 0) this.toSwim(a);
          return;
        }
        const tg = a.swimTo;
        if (!tg || a.timer < 0) return this.toSwim(a);
        const dx = tg.x - a.pos.x,
          dz = tg.z - a.pos.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.35) {
          // remontée sur le module : appui des bras, genou sur le bord
          const mi = this.mods.get(tg.uid)!;
          const ix = a.pos.x + (mi.p.x - a.pos.x) * Math.min(1, 0.6 / (Math.hypot(mi.p.x - a.pos.x, mi.p.z - a.pos.z) || 1)),
            iz = a.pos.z + (mi.p.z - a.pos.z) * Math.min(1, 0.6 / (Math.hypot(mi.p.x - a.pos.x, mi.p.z - a.pos.z) || 1));
          a.mod = mi;
          a.yaw = Math.atan2(mi.p.x - a.pos.x, mi.p.z - a.pos.z);
          a.state = 'climbout';
          a.from.copy(a.pos);
          a.to.set(ix, this.ground(mi, ix, iz), iz);
          a.t = 0;
          a.dur = 1.3;
          return;
        }
        let vx = dx / d,
          vz = dz / d;
        // contourner les modules (sauf celui où l'on remonte, une fois tout près)
        for (const mi of this.mods.values()) {
          if (Math.hypot(a.pos.x - mi.p.x, a.pos.z - mi.p.z) > mi.r + 2) continue;
          if (mi.p.uid === tg.uid && d < 2.5) continue;
          const l = rotate(a.pos.x - mi.p.x, a.pos.z - mi.p.z, -mi.p.rot);
          const cx = clamp(l.x, -mi.s.L / 2, mi.s.L / 2),
            cz = clamp(l.z, -mi.s.W / 2, mi.s.W / 2);
          let ox = l.x - cx,
            oz = l.z - cz;
          let od = Math.hypot(ox, oz);
          if (od < 1e-3) {
            // dedans : sortie par le bord le plus proche
            const ex = mi.s.L / 2 - Math.abs(l.x),
              ez = mi.s.W / 2 - Math.abs(l.z);
            ox = ex < ez ? Math.sign(l.x) || 1 : 0;
            oz = ex < ez ? 0 : Math.sign(l.z) || 1;
            od = 0.01;
          }
          if (od > 1.4) continue;
          const w = rotate(ox / od, oz / od, mi.p.rot);
          const k = (1.4 - od) * 2.2;
          // pousser dehors et longer le bord (tangente du côté de la cible)
          const tx = -w.z,
            tz = w.x;
          const sgn = tx * vx + tz * vz >= 0 ? 1 : -1;
          vx += w.x * k + tx * sgn * k * 0.8;
          vz += w.z * k + tz * sgn * k * 0.8;
        }
        for (const b of this.neighbors(a)) {
          if (b === a || (b.state !== 'swim' && b.state !== 'float')) continue;
          const ex = a.pos.x - b.pos.x,
            ez = a.pos.z - b.pos.z;
          const e = Math.hypot(ex, ez);
          if (e < 0.75 && e > 1e-3) {
            vx += (ex / e) * (0.75 - e) * 3;
            vz += (ez / e) * (0.75 - e) * 3;
          }
        }
        const vl = Math.hypot(vx, vz) || 1;
        a.pos.x += (vx / vl) * a.speed * dt;
        a.pos.z += (vz / vl) * a.speed * dt;
        a.yaw = turn(a.yaw, Math.atan2(vx, vz), dt * 3);
        return;
      }
    }
  }

  // ------------------------------------------------------------ postures

  private pose(a: Agent): Pose {
    const ph = a.phase;
    const s = Math.sin(ph),
      c = Math.cos(ph);
    const P = (hip: Pose['hip'], knee: Pose['knee'], sh: Pose['sh'], el: Pose['el'], pitch = 0, dy = 0): Pose => ({ hip, knee, sh, el, pitch, dy });
    switch (a.state) {
      case 'walk':
        if (a.gait === 'climb')
          return P([-0.95 - 0.45 * s, 0.05, -0.95 + 0.45 * s, -0.05], [1.1 + 0.4 * s, 1.1 - 0.4 * s], [-2.1 - 0.5 * s, 0.15, -2.1 + 0.5 * s, -0.15], [-0.35, -0.35], 0.5, -0.12);
        if (a.gait === 'down') return P([-0.25 * s - 0.2, 0.06, 0.25 * s - 0.2, -0.06], [0.45, 0.45], [-0.3, 0.45, -0.3, -0.45], [-0.4, -0.4], -0.12, -0.06);
        return P([-0.45 * s, 0.03, 0.45 * s, -0.03], [0.1 + 0.75 * Math.max(0, c), 0.1 + 0.75 * Math.max(0, -c)], [0.42 * s, 0.1, -0.42 * s, -0.1], [-0.25 - 0.15 * Math.max(0, -s), -0.25 - 0.15 * Math.max(0, s)], 0.05, -0.02 * Math.abs(c));
      case 'queue':
      case 'idle': {
        const b = Math.sin(this.time * 1.3 + a.speed * 7) * 0.04;
        return P([0, 0.05, 0, -0.05], [0.05, 0.05], [0.05 + b, 0.14, -0.05 - b, -0.14], [-0.2, -0.2], 0, 0);
      }
      case 'guard': {
        const look = Math.sin(a.timer * 0.4) * 0.6;
        a.yaw += Math.sin(a.timer * 0.4) * 0.002;
        return P([0, 0.07, 0, -0.07], [0.04, 0.04], [-0.5 + look * 0.1, 0.25, -0.5 - look * 0.1, -0.25], [-1.6, -1.6], 0, 0);
      }
      case 'sit': {
        const k = Math.sin(this.time * 2 + a.speed * 5) * 0.35;
        return P([-1.5, 0.08, -1.5, -0.08], [1.35 + k, 1.35 - k], [0.45, 0.25, 0.45, -0.25], [0, 0], -0.08, -0.8);
      }
      case 'slide':
        return a.style === 0 || a.speed > 1.3
          ? P([-1.45, 0.12, -1.45, -0.12], [0.05, 0.05], [-2.9, 0.4, -2.9, -0.4], [-0.1, -0.1], a.pitch - 0.25, -0.8)
          : P([-1.45, 0.12, -1.45, -0.12], [0.1, 0.1], [0.3, 0.55, 0.3, -0.55], [-0.2, -0.2], a.pitch - 0.4, -0.8);
      case 'bounce': {
        const up = Math.abs(Math.sin(ph));
        return P([-0.35 * (1 - up), 0.15 * up, -0.35 * (1 - up), -0.15 * up], [0.7 * (1 - up), 0.7 * (1 - up)], [-0.6 - 2.2 * up, 0.5 * up, -0.6 - 2.2 * up, -0.5 * up], [-0.3, -0.3], 0, 0);
      }
      case 'jump':
      case 'fall': {
        const t = a.phase;
        if (a.style === 3) return P([-1.45, 0.12, -1.45, -0.12], [0.1, 0.1], [-2.8, 0.5, -2.8, -0.5], [-0.1, -0.1], -0.6 + t * 0.4, -0.5);
        if (a.style === 2) return P([-1.2 * (1 - t), 0.1, -1.2 * (1 - t), -0.1], [1.2 * (1 - t), 1.2 * (1 - t)], [-0.4, 0.3, -0.4, -0.3], [-0.3, -0.3], 0.1, 0);
        if (a.style === 1 && t > 0.15) return P([-2, 0.12, -2, -0.12], [2.3, 2.3], [-1.1, 0.25, -1.1, -0.25], [-1.7, -1.7], 0.35, 0.35); // la bombe
        return P([-0.1, 0.03, -0.1, -0.03], [0.05, 0.05], [-3.0, 0.12, -3.0, -0.12], [0, 0], 0.15 * t, 0); // la chandelle
      }
      case 'climbout': {
        const t = a.phase;
        return P([-1.4 * (1 - t), 0.05, -0.4 * (1 - t), -0.05], [1.6 * (1 - t), 0.8 * (1 - t)], [-1.2 + 1.4 * t, 0.3, -1.2 + 1.4 * t, -0.3], [-0.9 * (1 - t), -0.9 * (1 - t)], 0.6 * (1 - t), 0);
      }
      case 'float':
      case 'swim': {
        // gilet : flottaison verticale, brasse et battements lents
        const sw = a.state === 'swim';
        return P(
          [-0.5 - 0.35 * s, 0.25 + 0.15 * c, -0.5 - 0.35 * s, -0.25 - 0.15 * c],
          [0.9 + 0.5 * s, 0.9 + 0.5 * s],
          sw ? [-1.35 + 0.35 * c, 0.35 + 0.55 * s, -1.35 + 0.35 * c, -0.35 - 0.55 * s] : [-0.5 + 0.2 * s, 0.7, -0.5 + 0.2 * s, -0.7],
          [-0.6, -0.6],
          sw ? 0.45 : 0.1,
          0,
        );
      }
    }
  }

  private render() {
    const all = this.agents.concat(this.guards);
    const n = all.length;
    const P = this.parts;
    for (const k of ['hips', 'torso', 'vest', 'trim', 'head', 'hair'] as const) P[k].count = n;
    for (const k of ['thigh', 'shin', 'uarm', 'farm'] as const) P[k].count = n * 2;
    const root = M1,
      tmp = M2,
      seg = M3,
      zero = M0;
    const white = WHITE;
    all.forEach((a, i) => {
      const p = this.pose(a);
      const sc = a.scale;
      // racine : position, cap, inclinaison autour des hanches, taille
      root.makeTranslation(a.pos.x, a.pos.y + p.dy * sc, a.pos.z);
      root.multiply(tmp.makeRotationY(a.yaw));
      root.multiply(tmp.makeScale(sc, sc, sc));
      root.multiply(tmp.makeTranslation(0, 0.9, 0));
      root.multiply(tmp.makeRotationX(p.pitch));
      root.multiply(tmp.makeTranslation(0, -0.9, 0));
      for (const k of ['hips', 'torso', 'head', 'hair'] as const) P[k].setMatrixAt(i, root);
      P.vest.setMatrixAt(i, a.vest ? root : zero);
      P.trim.setMatrixAt(i, a.vest ? root : zero);
      P.hips.setColorAt(i, a.c.suit);
      P.torso.setColorAt(i, a.c.top);
      P.head.setColorAt(i, a.c.skin);
      P.hair.setColorAt(i, a.c.hair);
      P.vest.setColorAt(i, a.c.vest);
      P.trim.setColorAt(i, white);
      for (let side = 0; side < 2; side++) {
        const sx = side === 0 ? 1 : -1;
        const j = i * 2 + side;
        // jambe : hanche → genou
        seg.copy(root).multiply(tmp.makeTranslation(0.09 * sx, 0.9, 0)).multiply(tmp.makeRotationFromEuler(E.set(p.hip[side * 2], 0, p.hip[side * 2 + 1])));
        P.thigh.setMatrixAt(j, seg);
        seg.multiply(tmp.makeTranslation(0, -0.44, 0)).multiply(tmp.makeRotationX(p.knee[side]));
        P.shin.setMatrixAt(j, seg);
        // bras : épaule → coude
        seg.copy(root).multiply(tmp.makeTranslation(0.205 * sx, 1.39, 0)).multiply(tmp.makeRotationFromEuler(E.set(p.sh[side * 2], 0, p.sh[side * 2 + 1])));
        P.uarm.setMatrixAt(j, seg);
        seg.multiply(tmp.makeTranslation(0, -0.29, 0)).multiply(tmp.makeRotationX(p.el[side]));
        P.farm.setMatrixAt(j, seg);
        P.thigh.setColorAt(j, a.c.thigh);
        P.shin.setColorAt(j, a.c.skin);
        P.uarm.setColorAt(j, a.c.skin);
        P.farm.setColorAt(j, a.c.skin);
      }
    });
    for (const m of Object.values(P)) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  // ------------------------------------------------------------ caméra cinématique

  setCinematic(on: boolean) {
    this.cinematic = on;
    this.viewport.controls.enabled = !on;
    this.shotT = 99;
    this.refreshUI();
  }

  private updateCamera(dt: number) {
    const SHOT = 7;
    this.shotT += dt;
    if (this.shotT > SHOT) {
      this.shotT = 0;
      this.shot = (this.shot + 1) % (this.beach ? 6 : 5);
      this.shotSeed = Math.random();
      if (this.fade) {
        this.fade.classList.remove('cut');
        void this.fade.offsetWidth;
        this.fade.classList.add('cut');
      }
    }
    const cam = this.viewport.camera;
    const c = this.center,
      R = this.radius;
    const u = this.shotT / SHOT;
    const look = new THREE.Vector3();
    const a0 = this.shotSeed * Math.PI * 2;
    switch (this.shot) {
      case 0: {
        // grand plan en orbite lente
        const ang = a0 + u * 0.6;
        cam.position.set(c.x + Math.cos(ang) * R * 1.5, R * 0.55 + 6, c.z + Math.sin(ang) * R * 1.5);
        look.copy(c);
        break;
      }
      case 1: {
        // travelling au ras de l'eau
        const ang = a0;
        const dx = Math.cos(ang),
          dz = Math.sin(ang);
        const side = (u - 0.5) * R * 1.6;
        cam.position.set(c.x + dx * R * 0.9 - dz * side, 1.3, c.z + dz * R * 0.9 + dx * side);
        look.set(c.x - dz * side * 0.4, 1.5, c.z + dx * side * 0.4);
        break;
      }
      case 2: {
        // on suit un baigneur (de préférence sur un toboggan ou en saut)
        const pick = this.agents.find((a) => a.state === 'slide' || a.state === 'jump') ?? this.agents[Math.floor(this.shotSeed * this.agents.length)];
        if (!pick) break;
        const back = 7;
        const target = cam.position.clone();
        target.set(pick.pos.x - Math.sin(pick.yaw) * back, Math.max(pick.pos.y, 0) + 4, pick.pos.z - Math.cos(pick.yaw) * back);
        cam.position.lerp(target, Math.min(1, dt * 2));
        look.set(pick.pos.x, Math.max(pick.pos.y, 0) + 1, pick.pos.z);
        break;
      }
      case 3: {
        // vue zénithale qui descend doucement
        cam.position.set(c.x + 0.01, R * (2.2 - u * 0.6), c.z + 0.02);
        look.copy(c);
        break;
      }
      case 4: {
        // grue : montée depuis l'eau
        const ang = a0;
        cam.position.set(c.x + Math.cos(ang) * R * 0.8, 1 + u * R * 0.9, c.z + Math.sin(ang) * R * 0.8);
        look.set(c.x, 1.5, c.z);
        break;
      }
      case 5: {
        // arrivée à la plage : depuis l'eau, travelling lent vers le ponton, la caisse et les palmiers
        const b = this.beach;
        if (!b) break;
        const side = { x: -b.land.z, z: b.land.x };
        const off = 18 - u * 6;
        cam.position.set(b.shore.x - b.land.x * off + side.x * (6 - u * 10), 3.2, b.shore.z - b.land.z * off + side.z * (6 - u * 10));
        look.set(b.shore.x + b.land.x * 8, 2, b.shore.z + b.land.z * 8);
        break;
      }
    }
    // piscine : hors du bassin (plage, gradins, transats), la caméra passe au-dessus des aménagements
    const site = this.store.project.site;
    if (site.kind === 'pool' && (Math.abs(cam.position.x) > site.length / 2 - 0.5 || Math.abs(cam.position.z) > site.width / 2 - 0.5)) cam.position.y = Math.max(cam.position.y, 6);
    cam.lookAt(look);
    this.viewport.controls.target.copy(look);
  }

  // ------------------------------------------------------------ interface

  private mountUI() {
    this.fade = document.createElement('div');
    this.fade.className = 'play-fade';
    document.body.appendChild(this.fade);
    this.ui = document.createElement('div');
    this.ui.className = 'play-bar glass';
    document.body.appendChild(this.ui);
    this.refreshUI();
  }

  private refreshUI() {
    if (!this.ui) return;
    const n = this.agents.length;
    const pct = Math.round(this.ratio * 100);
    this.ui.innerHTML = `
      <button class="btn" data-a="exit">Quitter</button>
      <div class="play-occ"><span>Fréquentation <b>${pct} %</b> · ${n} baigneurs sur ${this.capacity}</span>
        <input type="range" min="0.1" max="1" step="0.05" value="${this.ratio}"></div>
      <div class="seg"><button data-cam="1" class="${this.cinematic ? 'on' : ''}">Cinématique</button><button data-cam="0" class="${this.cinematic ? '' : 'on'}">Caméra libre</button></div>`;
    this.ui.querySelector<HTMLElement>('[data-a=exit]')!.onclick = () => this.stop();
    const r = this.ui.querySelector<HTMLInputElement>('input')!;
    r.oninput = () => {
      this.ratio = Number(r.value);
      this.setCount(Math.round(this.capacity * this.ratio));
      const label = this.ui!.querySelector('.play-occ span')!;
      label.innerHTML = `Fréquentation <b>${Math.round(this.ratio * 100)} %</b> · ${this.agents.length} baigneurs sur ${this.capacity}`;
    };
    this.ui.querySelectorAll<HTMLElement>('[data-cam]').forEach((b) => (b.onclick = () => this.setCinematic(b.dataset.cam === '1')));
  }
}
