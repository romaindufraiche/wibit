import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { spec } from '../catalog/modules';
import { computeAnchors } from '../core/anchors';
import { moduleOBB, obbCorners } from '../core/geometry';
import { bounds, editableOutline, offsetPolygon, siteOutline } from '../core/region';
import type { Project } from '../core/types';
import { buildTerrain } from './terrain';
import { createWater, type Water } from './water';
import { DECOR, decorModel, groundY } from './decor';
import { realModel } from '../models/glb';
import { isOffshore } from '../editor/flag';
import { findSnap } from '../core/snap';
import type { Placed } from '../core/types';
import type { Store } from '../editor/store';
import { edgeMarginOf } from '../rules/validate';
import { buildModel } from '../models/builders';
import { visibilityGrid, watchRange } from '../core/surveillance';

export interface ViewOptions {
  grid: boolean;
  ports: boolean;
  zones: boolean;
  anchors: boolean;
  buoys: boolean;
  /** Aménagements (gradins, transats…) : masqués pendant la conception, affichés en mode Play. */
  decor: boolean;
  /** Zones vues depuis tous les postes de surveillance, avec les angles morts. */
  watch: boolean;
}

interface ModObj {
  root: THREE.Group;
  model: THREE.Group;
  outline: THREE.LineLoop;
  overlays: THREE.Group;
  type: string;
}

const COLORS = { selected: 0x22d3ee, error: 0xff3b30, warning: 0xffa000 };

// ressources partagées des surcouches (évite de recréer des géométries à chaque image de glisser)
const PORT_MAT = new THREE.MeshBasicMaterial({ color: 0x34d399, depthTest: false, side: THREE.DoubleSide });
const RING_GEO = new THREE.RingGeometry(0.22, 0.34, 20).rotateX(-Math.PI / 2);
const ARROW_GEO = new THREE.ConeGeometry(0.16, 0.4, 3).rotateZ(-Math.PI / 2);
const ZONE_MATS = {
  slide: new THREE.MeshBasicMaterial({ color: 0xff8a00, transparent: true, opacity: 0.22, depthWrite: false }),
  jump: new THREE.MeshBasicMaterial({ color: 0xff4fa3, transparent: true, opacity: 0.22, depthWrite: false }),
};
const HANDLE_GEO = new THREE.SphereGeometry(0.75, 16, 12);
const HANDLE_MAT = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false });
const MID_GEO = new THREE.SphereGeometry(0.45, 12, 8);
const MID_MAT = new THREE.MeshBasicMaterial({ color: 0xffc20e, transparent: true, opacity: 0.55, depthTest: false });
const STROKE_MAT = new THREE.MeshBasicMaterial({ color: 0xffc20e, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 });
const ANCHOR_GEO = new THREE.SphereGeometry(0.28, 12, 8);
const ANCHOR_MAT = new THREE.MeshStandardMaterial({ color: 0xff3b30 });
const zoneGeos = new Map<string, THREE.PlaneGeometry>();
function zoneGeo(hx: number, hz: number) {
  const k = `${hx}x${hz}`;
  let g = zoneGeos.get(k);
  if (!g) {
    g = new THREE.PlaneGeometry(hx * 2, hz * 2).rotateX(-Math.PI / 2);
    zoneGeos.set(k, g);
  }
  return g;
}

export class Viewport {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  opts: ViewOptions = { grid: true, ports: true, zones: true, anchors: false, buoys: false, decor: false, watch: false };
  /** Aménagements affichés temporairement (panneau « Aménagements » ouvert). */
  decorEditing = false;
  onDropModule?: (type: string, x: number, z: number) => void;
  onHover?: (p: Placed | null, clientX: number, clientY: number) => void;
  /** Tracé à main levée terminé (points au sol). */
  onStroke?: (points: { x: number; z: number }[]) => void;
  /** Mode stylo : le clic gauche dessine au lieu de sélectionner / tourner. */
  penMode = false;
  private stroke: { pts: { x: number; z: number }[]; mesh: THREE.Mesh } | null = null;

  private objs = new Map<string, ModObj>();
  private siteGroup = new THREE.Group();
  private buoyGroup = new THREE.Group();
  private anchorGroup = new THREE.Group();
  /** Zones de surveillance : vert = vu depuis un poste, rouge = angle mort, cercle = portée. */
  private watchGroup = new THREE.Group();
  private watchKey = '';
  private watchTimer = 0;
  private shoreGroup = new THREE.Group();
  private decorGroup = new THREE.Group();
  private flagGroup = new THREE.Group();
  private flagKey = '';
  /** Outil drapeau : le clic pose le départ du parc. */
  flagMode = false;
  /** Outil Main : le glisser gauche fait tourner la vue (sinon, glisser dans le vide trace un cadre de sélection). */
  handMode = false;
  private marquee: { x0: number; y0: number; el: HTMLDivElement; additive: boolean; base: string[] } | null = null;
  onFlag?: (x: number, z: number) => void;
  private decorObjs = new Map<string, { type: string; root: THREE.Group; ring: THREE.LineLoop }>();
  /** Modèles 3D réalistes (GLB) quand ils existent, sinon rendu procédural. */
  realistic = true;
  /** Reconstruit tous les modules (après chargement des modèles réalistes ou changement d'affichage). */
  rebuildModules() {
    for (const o of this.objs.values()) this.scene.remove(o.root);
    this.objs.clear();
    this.sync();
  }
  /** Aménagement sélectionné (gradins, transats…). */
  decorSelected: string | null = null;
  /** Sélection d'un aménagement (null : aucun). */
  onDecorSelect?: (uid: string | null) => void;
  private decorDrag: { uid: string; start: THREE.Vector3; orig: { x: number; z: number }; moved: boolean } | null = null;
  private land: THREE.Mesh[] = [];
  private foam: THREE.MeshBasicMaterial | null = null;
  /** Mode remodelage du rivage. */
  shoreEdit = false;
  private shoreDrag: { index: number } | null = null;
  /** Clic sur la terre ferme (hors mode remodelage). */
  onLandClick?: () => void;
  private sun = new THREE.DirectionalLight(0xffffff, 2.2);
  /** Le soleil (et sa zone d'ombre) suit le point visé : ombres nettes même sur un très grand lac. */
  private sunOffset = new THREE.Vector3();
  private raycaster = new THREE.Raycaster();
  private ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private drag: { start: THREE.Vector3; orig: Map<string, { x: number; z: number }>; moved: boolean; anchor: string } | null = null;
  private downAt: { x: number; y: number } | null = null;
  private siteKey = '';
  private water!: THREE.Mesh;
  private waterFx!: Water;
  private clock = new THREE.Clock();

  constructor(
    private container: HTMLElement,
    private store: Store,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.55;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 3000);
    this.camera.position.set(0, 55, 85);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    // clic de la molette : tourner la vue avec n'importe quel outil (la molette elle-même zoome toujours)
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.04;
    this.controls.minDistance = 4;
    this.controls.maxDistance = 600;

    this.setupEnvironment();
    this.scene.add(this.siteGroup, this.buoyGroup, this.anchorGroup, this.watchGroup, this.shoreGroup, this.decorGroup, this.flagGroup);

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(container);
    this.resize();
    this.bindEvents();
    store.on(() => this.sync());
    this.sync();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  // ------------------------------------------------------------ environnement

  private setupEnvironment() {
    const sky = new Sky();
    sky.scale.setScalar(4000);
    const u = sky.material.uniforms;
    u.turbidity.value = 4;
    u.rayleigh.value = 1.2;
    u.mieCoefficient.value = 0.004;
    u.mieDirectionalG.value = 0.8;
    const sunDir = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(40), THREE.MathUtils.degToRad(200));
    u.sunPosition.value.copy(sunDir);
    this.scene.add(sky);

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envScene = new THREE.Scene();
    envScene.add(sky.clone());
    this.scene.environment = pmrem.fromScene(envScene as any).texture;

    this.scene.add(new THREE.HemisphereLight(0xcfe8ff, 0x2a5a78, 0.6));
    this.sunOffset.copy(sunDir).multiplyScalar(150);
    this.sun.position.copy(this.sunOffset);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.03;
    this.scene.add(this.sun, this.sun.target);

    this.waterFx = createWater();
    this.water = this.waterFx.mesh;
    this.scene.add(this.water);
    const deep = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000), new THREE.MeshStandardMaterial({ color: 0x163f47, roughness: 1 }));
    deep.rotation.x = -Math.PI / 2;
    deep.position.y = -9;
    this.scene.add(deep);
  }

  private buildSite() {
    const { site } = this.store.project;
    const key = JSON.stringify([site.kind ?? 'lake', site.length, site.width, site.depth, site.outline ?? null, site.shore ?? null]);
    if (key === this.siteKey) return;
    this.siteKey = key;
    this.siteGroup.clear();
    const terrain = buildTerrain(site);
    // eau de piscine : turquoise et plus claire ; eau de lac : bleu profond
    this.waterFx.setKind(site.kind === 'pool' ? 'pool' : 'lake');
    this.land = terrain.land;
    this.foam = terrain.foam;
    this.siteGroup.add(terrain.group);

    const P = siteOutline(site);
    const loop = (poly: { x: number; z: number }[], color: number, dashed: boolean, y: number) => {
      const geo = new THREE.BufferGeometry().setFromPoints(poly.map((p) => new THREE.Vector3(p.x, y, p.z)));
      const m = dashed ? new THREE.LineDashedMaterial({ color, dashSize: 1, gapSize: 0.7 }) : new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.5 });
      const line = new THREE.LineLoop(geo, m);
      line.computeLineDistances();
      return line;
    };
    this.siteGroup.add(loop(offsetPolygon(P, -edgeMarginOf(site)), 0xffa000, true, 0.03));

    const b = bounds(P);
    const L = b.maxX - b.minX,
      W = b.maxZ - b.minZ;
    const size = Math.ceil(Math.max(L, W));
    const grid = new THREE.GridHelper(size, size > 160 ? Math.round(size / 5) : size, 0xffffff, 0xffffff);
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = 0.06;
    grid.position.set((b.minX + b.maxX) / 2, 0.01, (b.minZ + b.maxZ) / 2);
    grid.name = 'grid';
    this.siteGroup.add(grid);

    this.sun.shadow.camera.far = 500;
    this.updateShoreHandles();
  }

  // ------------------------------------------------------------ remodelage du rivage

  /** Active / désactive l'édition du contour du plan d'eau (poignées sur le rivage). */
  setShoreEdit(on: boolean) {
    this.shoreEdit = on;
    if (on && !this.store.project.site.outline) {
      // on part d'un rectangle subdivisé pour avoir des points à déplacer
      const outline = editableOutline(this.store.project.site);
      this.store.update((p) => (p.site = { ...p.site, outline }), false);
    }
    this.updateShoreHandles();
  }

  private updateShoreHandles() {
    this.shoreGroup.clear();
    if (!this.shoreEdit) return;
    const P = siteOutline(this.store.project.site);
    P.forEach((p, i) => {
      const h = new THREE.Mesh(HANDLE_GEO, HANDLE_MAT);
      h.position.set(p.x, 0.5, p.z);
      h.userData.vertex = i;
      h.renderOrder = 12;
      this.shoreGroup.add(h);
      const q = P[(i + 1) % P.length];
      const m = new THREE.Mesh(MID_GEO, MID_MAT);
      m.position.set((p.x + q.x) / 2, 0.45, (p.z + q.z) / 2);
      m.userData.insertAfter = i;
      m.renderOrder = 12;
      this.shoreGroup.add(m);
    });
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(P.map((p) => new THREE.Vector3(p.x, 0.4, p.z))), new THREE.LineBasicMaterial({ color: 0xffc20e, depthTest: false }));
    line.renderOrder = 11;
    this.shoreGroup.add(line);
  }

  private pickShore(e: { clientX: number; clientY: number }): THREE.Object3D | null {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    return this.raycaster.intersectObjects(this.shoreGroup.children.filter((c) => (c as THREE.Mesh).isMesh), false)[0]?.object ?? null;
  }

  private pickLand(e: { clientX: number; clientY: number }): boolean {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const landHit = this.raycaster.intersectObjects(this.land, false)[0];
    if (!landHit) return false;
    const modHit = this.raycaster.intersectObjects([...this.objs.values()].map((o) => o.model), true)[0];
    return !modHit || modHit.distance > landHit.distance;
  }

  private setOutline(outline: { x: number; z: number }[], live: boolean) {
    const b = bounds(outline);
    // site réel repris en entier : le décor (vraies berges) suit le remodelage
    const sameShore = (p: Project) => {
      const sh = p.site.shore,
        o = p.site.outline;
      return !!sh && !!o && sh.length === o.length && sh[0].x === o[0].x && sh[0].z === o[0].z;
    };
    const apply = (p: Project) => {
      const shore = sameShore(p) ? outline : p.site.shore;
      p.site = { ...p.site, outline, shore, length: Math.round((b.maxX - b.minX) * 10) / 10, width: Math.round((b.maxZ - b.minZ) * 10) / 10 };
    };
    if (live) this.store.live(apply);
    else this.store.update(apply);
  }

  // ------------------------------------------------------------ synchro projet -> scène

  /** Aménagements : création, position, surbrillance de la sélection. */
  private syncDecor() {
    const { project } = this.store;
    const y = groundY(project.site);
    this.decorGroup.visible = this.opts.decor || this.decorEditing;
    const alive = new Set<string>();
    for (const d of project.decor ?? []) {
      alive.add(d.uid);
      let o = this.decorObjs.get(d.uid);
      if (o && o.type !== d.type) {
        this.decorGroup.remove(o.root);
        o = undefined;
      }
      if (!o) {
        const root = decorModel(d.type);
        root.traverse((c) => (c.userData.decor = d.uid));
        const { L, W } = DECOR[d.type];
        const pts = [new THREE.Vector3(-L / 2 - 0.3, 0.05, -W / 2 - 0.3), new THREE.Vector3(L / 2 + 0.3, 0.05, -W / 2 - 0.3), new THREE.Vector3(L / 2 + 0.3, 0.05, W / 2 + 0.3), new THREE.Vector3(-L / 2 - 0.3, 0.05, W / 2 + 0.3)];
        const ring = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: COLORS.selected }));
        root.add(ring);
        this.decorGroup.add(root);
        o = { type: d.type, root, ring };
        this.decorObjs.set(d.uid, o);
      }
      o.root.position.set(d.x, y, d.z);
      o.root.rotation.y = d.rot;
      o.ring.visible = d.uid === this.decorSelected;
    }
    for (const [uid, o] of this.decorObjs)
      if (!alive.has(uid)) {
        this.decorGroup.remove(o.root);
        this.decorObjs.delete(uid);
      }
    if (this.decorSelected && !alive.has(this.decorSelected)) this.selectDecor(null);
  }

  selectDecor(uid: string | null) {
    if (uid === this.decorSelected) return;
    this.decorSelected = uid;
    for (const [u, o] of this.decorObjs) o.ring.visible = u === uid;
    this.onDecorSelect?.(uid);
  }

  private pickDecor(e: { clientX: number; clientY: number }): string | null {
    if (!this.decorObjs.size || !this.decorGroup.visible) return null;
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const hit = this.raycaster.intersectObjects([...this.decorObjs.values()].map((o) => o.root), true).find((h) => h.object.type === 'Mesh');
    return (hit?.object.userData.decor as string) ?? null;
  }

  /** Drapeau de départ (pôle blanc, fanion vert) sur la berge. */
  private syncFlag() {
    const { site } = this.store.project;
    const key = JSON.stringify([site.start ?? null, site.kind ?? '', this.opts.decor]);
    if (key === this.flagKey) return;
    this.flagKey = key;
    this.flagGroup.clear();
    if (!site.start || this.opts.decor) return; // masqué pendant la cinématique
    // en pleine eau, le drapeau est planté sur une bouée orange
    const offshore = isOffshore(site, site.start);
    const y = offshore ? 0 : groundY(site);
    const g = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.12, 6.8, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }));
    pole.position.y = 3.4;
    const cloth = new THREE.Mesh(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 6.7, 0), new THREE.Vector3(3.4, 5.85, 0), new THREE.Vector3(0, 5, 0)]),
      new THREE.MeshStandardMaterial({ color: 0xc8d400, side: THREE.DoubleSide, roughness: 0.6 }),
    );
    cloth.geometry.computeVertexNormals();
    const base = offshore
      ? new THREE.Mesh(new THREE.SphereGeometry(0.9, 18, 12), new THREE.MeshStandardMaterial({ color: 0xff7a1a, roughness: 0.5 }))
      : new THREE.Mesh(new THREE.CylinderGeometry(0.9, 1.1, 0.16, 20), new THREE.MeshStandardMaterial({ color: 0x003865 }));
    base.position.y = offshore ? 0.1 : 0.06;
    for (const m of [pole, cloth, base]) m.castShadow = true;
    g.add(pole, cloth, base);
    g.position.set(site.start.x, y, site.start.z);
    this.flagGroup.add(g);
  }

  /** Modèle 3D affiché d'un module (pour lire sa géométrie réelle). */
  moduleModel(uid: string): THREE.Object3D | undefined {
    return this.objs.get(uid)?.model;
  }

  sync() {
    this.buildSite();
    this.syncDecor();
    this.syncFlag();
    const grid = this.siteGroup.getObjectByName('grid');
    if (grid) grid.visible = this.opts.grid;
    const { project, selection, derived } = this.store;
    const alive = new Set<string>();
    for (const m of project.modules) {
      alive.add(m.uid);
      let o = this.objs.get(m.uid);
      if (o && o.type !== m.type) {
        this.scene.remove(o.root);
        this.objs.delete(m.uid);
        o = undefined;
      }
      if (!o) o = this.createObj(m);
      o.root.position.set(m.x, 0, m.z);
      o.root.rotation.y = m.rot;
      const flag = derived.flagged.get(m.uid);
      const sel = selection.has(m.uid);
      const lm = o.outline.material as THREE.LineBasicMaterial;
      o.outline.visible = sel || flag === 'error' || flag === 'warning';
      lm.color.setHex(sel ? COLORS.selected : flag === 'error' ? COLORS.error : COLORS.warning);
      this.updateOverlays(m, o);
    }
    for (const [uid, o] of this.objs) {
      if (!alive.has(uid)) {
        this.scene.remove(o.root);
        this.objs.delete(uid);
      }
    }
    this.updateBuoys();
    this.updateAnchors();
    this.updateWatch();
  }

  private createObj(m: Placed): ModObj {
    const s = spec(m.type);
    const root = new THREE.Group();
    root.userData.uid = m.uid;
    const model = (this.realistic ? realModel(s) : null) ?? buildModel(s);
    model.traverse((c) => (c.userData.uid = m.uid));
    root.add(model);
    const pts = [
      [-s.L / 2, -s.W / 2],
      [s.L / 2, -s.W / 2],
      [s.L / 2, s.W / 2],
      [-s.L / 2, s.W / 2],
    ].map(([x, z]) => new THREE.Vector3(x, 0.25, z));
    const outline = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: COLORS.selected, depthTest: false }));
    outline.renderOrder = 10;
    root.add(outline);
    const overlays = new THREE.Group();
    root.add(overlays);
    this.scene.add(root);
    const o = { root, model, outline, overlays, type: m.type };
    this.objs.set(m.uid, o);
    return o;
  }

  private updateOverlays(m: Placed, o: ModObj) {
    o.overlays.clear();
    const s = spec(m.type);
    const used = this.store.derived.graph.usedPorts.get(m.uid) ?? new Set();
    if (this.opts.ports) {
      for (const p of s.ports) {
        if (used.has(p.id)) continue;
        const ring = new THREE.Mesh(RING_GEO, PORT_MAT);
        ring.position.set(p.x, 0.3, p.z);
        ring.renderOrder = 11;
        o.overlays.add(ring);
        // flèche orientée selon la direction sortante (même convention que geometry.rotate)
        const arrow = new THREE.Mesh(ARROW_GEO, PORT_MAT);
        arrow.position.set(p.x + p.dx * 0.5, 0.3, p.z + p.dz * 0.5);
        arrow.rotation.y = Math.atan2(-p.dz, p.dx);
        arrow.renderOrder = 11;
        o.overlays.add(arrow);
      }
    }
    if (this.opts.zones) {
      for (const z of s.zones) {
        const mesh = new THREE.Mesh(zoneGeo(z.hx, z.hz), ZONE_MATS[z.kind]);
        mesh.position.set(z.x, 0.04, z.z);
        o.overlays.add(mesh);
      }
    }
  }

  /**
   * Zones de surveillance : du poste sélectionné, ou de tous les postes si le calque est activé.
   * Calcul différé de 120 ms (pendant un glisser, la carte se met à jour une fois le geste posé).
   */
  private updateWatch() {
    const { project, selection } = this.store;
    const watches = project.modules.filter((m) => spec(m.type).role === 'watch' && (this.opts.watch || selection.has(m.uid)));
    const key = watches.length ? JSON.stringify([watches.map((w) => w.uid), project.modules.map((m) => [m.type, m.x, m.z, m.rot])]) : '';
    if (key === this.watchKey) return;
    this.watchKey = key;
    clearTimeout(this.watchTimer);
    if (!watches.length) {
      this.clearWatch();
      return;
    }
    this.watchTimer = window.setTimeout(() => this.drawWatch(watches, project.modules), 120);
  }
  private clearWatch() {
    for (const c of [...this.watchGroup.children]) {
      this.watchGroup.remove(c);
      const m = c as THREE.Mesh;
      m.geometry?.dispose();
      const mat = m.material as THREE.MeshBasicMaterial;
      mat?.map?.dispose();
      mat?.dispose();
    }
  }
  private drawWatch(watches: Placed[], mods: Placed[]) {
    this.clearWatch();
    const R = Math.max(...watches.map((w) => watchRange(spec(w.type))));
    const b = { minX: Math.min(...watches.map((w) => w.x)) - R, maxX: Math.max(...watches.map((w) => w.x)) + R, minZ: Math.min(...watches.map((w) => w.z)) - R, maxZ: Math.max(...watches.map((w) => w.z)) + R };
    const cell = Math.max(0.6, Math.min(1.2, (b.maxX - b.minX) / 110));
    const g = visibilityGrid(mods, watches, b, cell);
    const canvas = document.createElement('canvas');
    canvas.width = g.w;
    canvas.height = g.h;
    const ctx = canvas.getContext('2d')!;
    const img = ctx.createImageData(g.w, g.h);
    for (let i = 0; i < g.data.length; i++) {
      const v = g.data[i];
      const o = i * 4;
      if (v === 1) img.data.set([34, 197, 94, 70], o);
      else if (v === 2) img.data.set([220, 38, 38, 120], o);
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.magFilter = THREE.LinearFilter;
    tex.colorSpace = THREE.SRGBColorSpace;
    const W = g.w * cell,
      H = g.h * cell;
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(W, H), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    plane.rotation.x = -Math.PI / 2;
    plane.position.set(b.minX + W / 2, 0.06, b.minZ + H / 2);
    plane.renderOrder = 4;
    this.watchGroup.add(plane);
    // limite de portée de chaque poste
    for (const w of watches) {
      const r = watchRange(spec(w.type));
      const ring = new THREE.Mesh(new THREE.RingGeometry(r - 0.18, r, 96), new THREE.MeshBasicMaterial({ color: 0x15803d, transparent: true, opacity: 0.8, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(w.x, 0.08, w.z);
      ring.renderOrder = 5;
      this.watchGroup.add(ring);
    }
  }

  private updateAnchors() {
    this.anchorGroup.clear();
    if (!this.opts.anchors) return;
    for (const a of computeAnchors(this.store.project.modules)) {
      const m = new THREE.Mesh(ANCHOR_GEO, ANCHOR_MAT);
      m.position.set(a.x, 0.05, a.z);
      this.anchorGroup.add(m);
    }
  }

  private updateBuoys() {
    this.buoyGroup.clear();
    if (!this.opts.buoys) return;
    const per = this.store.derived.stats.perimeter;
    if (per.length < 3) return;
    const pts = per.map((p) => new THREE.Vector3(p.x, 0.12, p.z));
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineDashedMaterial({ color: 0xffffff, dashSize: 0.6, gapSize: 0.4 }));
    line.computeLineDistances();
    this.buoyGroup.add(line);
    const geo = new THREE.SphereGeometry(0.22, 10, 8);
    const mats = [new THREE.MeshStandardMaterial({ color: 0xff6a00 }), new THREE.MeshStandardMaterial({ color: 0xffffff })];
    let k = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i],
        b = pts[(i + 1) % pts.length];
      const len = a.distanceTo(b);
      for (let d = 0; d < len; d += 1.5) {
        const m = new THREE.Mesh(geo, mats[k++ % 2]);
        m.position.lerpVectors(a, b, d / len);
        this.buoyGroup.add(m);
      }
    }
  }

  refreshOverlays() {
    for (const m of this.store.project.modules) {
      const o = this.objs.get(m.uid);
      if (o) this.updateOverlays(m, o);
    }
    this.sync();
  }

  // ------------------------------------------------------------ interactions

  private ndc(e: { clientX: number; clientY: number }) {
    const r = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }

  groundPoint(e: { clientX: number; clientY: number }): THREE.Vector3 | null {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const p = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(this.ground, p) ? p : null;
  }

  /** Modules dont le centre, projeté à l'écran, tombe dans le rectangle (coordonnées de la fenêtre). */
  private modulesInRect(x: number, y: number, w: number, h: number): string[] {
    const r = this.renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector3();
    return this.store.project.modules
      .filter((m) => {
        v.set(m.x, 0.3, m.z).project(this.camera);
        if (v.z > 1) return false;
        const sx = r.left + ((v.x + 1) / 2) * r.width,
          sy = r.top + ((1 - v.y) / 2) * r.height;
        return sx >= x && sx <= x + w && sy >= y && sy <= y + h;
      })
      .map((m) => m.uid);
  }

  private pick(e: { clientX: number; clientY: number }): string | null {
    this.raycaster.setFromCamera(this.ndc(e), this.camera);
    const targets = [...this.objs.values()].map((o) => o.model);
    const hit = this.raycaster.intersectObjects(targets, true)[0];
    return hit ? (hit.object.userData.uid as string) : null;
  }

  private bindEvents() {
    const el = this.renderer.domElement;
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    // clic molette : pas de défilement automatique du navigateur, la caméra tourne
    el.addEventListener('mousedown', (e) => e.button === 1 && e.preventDefault());
    // double-clic : la caméra se recentre sur le point visé (module ou eau), sans changer d'angle ni de zoom
    el.addEventListener('dblclick', (e) => {
      if (this.penMode || this.flagMode || !this.controls.enabled) return;
      this.raycaster.setFromCamera(this.ndc(e), this.camera);
      const hit = this.raycaster.intersectObjects([...this.objs.values()].map((o) => o.model), true)[0];
      const p = hit ? hit.point.clone().setY(0) : this.groundPoint(e);
      if (p) this.glideTo(p);
    });
    el.addEventListener('pointerdown', (e) => {
      this.downAt = { x: e.clientX, y: e.clientY };
      if (this.shoreEdit) {
        const h = this.pickShore(e);
        if (h && e.button === 2 && h.userData.vertex !== undefined) {
          const P = siteOutline(this.store.project.site);
          if (P.length > 3) this.setOutline(P.filter((_, i) => i !== h.userData.vertex), false);
          return;
        }
        if (h && e.button === 0) {
          const P = siteOutline(this.store.project.site).map((p) => ({ ...p }));
          let index = h.userData.vertex as number | undefined;
          this.store.checkpoint();
          if (index === undefined) {
            index = (h.userData.insertAfter as number) + 1;
            P.splice(index, 0, { x: h.position.x, z: h.position.z });
            this.setOutline(P, true);
          }
          this.shoreDrag = { index };
          this.controls.enabled = false;
          el.setPointerCapture(e.pointerId);
          return;
        }
      }
      if (e.button !== 0) return;
      if (this.handMode) return; // la caméra (OrbitControls) gère le glisser
      if (this.flagMode) {
        const p = this.groundPoint(e);
        if (p) this.onFlag?.(p.x, p.z);
        return;
      }
      if (this.penMode) {
        const p = this.groundPoint(e);
        if (!p) return;
        this.controls.enabled = false;
        el.setPointerCapture(e.pointerId);
        const mesh = new THREE.Mesh(new THREE.BufferGeometry(), STROKE_MAT);
        mesh.renderOrder = 20;
        this.scene.add(mesh);
        this.stroke = { pts: [{ x: p.x, z: p.z }], mesh };
        return;
      }
      const uid = this.pick(e);
      if (!uid) {
        const d = this.pickDecor(e);
        const item = d ? this.store.project.decor?.find((x) => x.uid === d) : null;
        const start = item ? this.groundPoint(e) : null;
        if (item && start) {
          this.store.select([]);
          this.selectDecor(item.uid);
          this.controls.enabled = false;
          el.setPointerCapture(e.pointerId);
          this.decorDrag = { uid: item.uid, start, orig: { x: item.x, z: item.z }, moved: false };
          return;
        }
        // glisser dans le vide : cadre de sélection (Maj : ajoute à la sélection)
        this.controls.enabled = false;
        el.setPointerCapture(e.pointerId);
        const box = document.createElement('div');
        box.className = 'marquee';
        box.hidden = true;
        document.body.appendChild(box);
        this.marquee = { x0: e.clientX, y0: e.clientY, el: box, additive: e.shiftKey, base: [...this.store.selection] };
        return;
      }
      this.selectDecor(null);
      if (e.shiftKey) {
        this.store.select([uid], true);
        return;
      }
      if (!this.store.selection.has(uid)) this.store.select([uid]);
      const start = this.groundPoint(e);
      if (!start) return;
      this.controls.enabled = false;
      el.setPointerCapture(e.pointerId);
      const orig = new Map(this.store.selected().map((m) => [m.uid, { x: m.x, z: m.z }]));
      this.drag = { start, orig, moved: false, anchor: uid };
    });
    el.addEventListener('pointermove', (e) => {
      if (this.marquee) {
        const m = this.marquee;
        const x = Math.min(m.x0, e.clientX),
          y = Math.min(m.y0, e.clientY),
          w = Math.abs(e.clientX - m.x0),
          h = Math.abs(e.clientY - m.y0);
        if (w < 4 && h < 4) return;
        Object.assign(m.el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
        m.el.hidden = false;
        const ids = this.modulesInRect(x, y, w, h);
        this.store.select(m.additive ? [...new Set([...m.base, ...ids])] : ids);
        return;
      }
      if (this.shoreDrag) {
        const p = this.groundPoint(e);
        if (!p) return;
        const P = siteOutline(this.store.project.site).map((q) => ({ ...q }));
        P[this.shoreDrag.index] = { x: Math.round(p.x * 4) / 4, z: Math.round(p.z * 4) / 4 };
        this.setOutline(P, true);
        return;
      }
      if (this.stroke) {
        const p = this.groundPoint(e);
        const last = this.stroke.pts[this.stroke.pts.length - 1];
        if (p && Math.hypot(p.x - last.x, p.z - last.z) > 0.3) {
          this.stroke.pts.push({ x: p.x, z: p.z });
          this.updateStrokeMesh();
        }
        return;
      }
      if (this.decorDrag) {
        const p = this.groundPoint(e);
        if (!p) return;
        const d = this.decorDrag;
        const dx = p.x - d.start.x,
          dz = p.z - d.start.z;
        if (!d.moved) {
          if (Math.hypot(dx, dz) < 0.15) return;
          d.moved = true;
          this.store.checkpoint();
        }
        this.store.live((proj) => {
          const it = proj.decor?.find((x) => x.uid === d.uid);
          if (it) {
            it.x = Math.round((d.orig.x + dx) * 4) / 4;
            it.z = Math.round((d.orig.z + dz) * 4) / 4;
          }
        });
        return;
      }
      if (this.drag) {
        const p = this.groundPoint(e);
        if (!p) return;
        const dx = p.x - this.drag.start.x,
          dz = p.z - this.drag.start.z;
        if (!this.drag.moved) {
          if (Math.hypot(dx, dz) < 0.15) return;
          this.drag.moved = true;
          this.store.checkpoint();
        }
        const d = this.drag;
        this.store.live((proj) => {
          const sel = proj.modules.filter((m) => d.orig.has(m.uid));
          const others = proj.modules.filter((m) => !d.orig.has(m.uid));
          // un seul déplacement, arrondi au quart de mètre, appliqué à tout le groupe : les écarts entre
          // modules ne changent jamais (arrondir chaque position séparément créait chevauchements et déconnexions)
          const rdx = Math.round(dx * 4) / 4,
            rdz = Math.round(dz * 4) / 4;
          for (const m of sel) {
            const o = d.orig.get(m.uid)!;
            m.x = o.x + rdx;
            m.z = o.z + rdz;
          }
          if (sel.length === 1 && !e.altKey) {
            const snap = findSnap(sel[0], others);
            if (snap) {
              sel[0].x = snap.x;
              sel[0].z = snap.z;
              sel[0].rot = snap.rot;
            }
          } else if (sel.length > 1 && !e.altKey) {
            // groupe : aimantation par translation seule (sans pivoter), au plus près parmi ses modules
            let best: { sx: number; sz: number; d: number } | null = null;
            for (const m of sel) {
              const snap = findSnap(m, others);
              if (!snap || Math.abs(Math.atan2(Math.sin(snap.rot - m.rot), Math.cos(snap.rot - m.rot))) > 0.01) continue;
              const dd = Math.hypot(snap.x - m.x, snap.z - m.z);
              if (!best || dd < best.d) best = { sx: snap.x - m.x, sz: snap.z - m.z, d: dd };
            }
            if (best)
              for (const m of sel) {
                m.x += best.sx;
                m.z += best.sz;
              }
          }
        });
        return;
      }
      if (e.buttons === 0 && this.onHover) {
        const uid = this.pick(e);
        this.onHover(uid ? this.store.get(uid) ?? null : null, e.clientX, e.clientY);
      }
    });
    const end = (e: PointerEvent) => {
      if (this.marquee) {
        const m = this.marquee;
        this.marquee = null;
        m.el.remove();
        this.controls.enabled = true;
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        if (!m.el.hidden) {
          this.downAt = null;
          return;
        }
        // simple clic dans le vide : comportement habituel (désélection, clic sur la plage)
      }
      if (this.shoreDrag) {
        this.shoreDrag = null;
        this.controls.enabled = true;
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        return;
      }
      if (this.stroke) {
        const pts = this.stroke.pts;
        this.controls.enabled = true;
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        const mesh = this.stroke.mesh;
        this.stroke = null;
        // le tracé reste visible un instant pendant la pose des modules
        setTimeout(() => {
          this.scene.remove(mesh);
          mesh.geometry.dispose();
        }, 900);
        if (pts.length > 2) this.onStroke?.(pts);
        return;
      }
      if (this.decorDrag) {
        this.decorDrag = null;
        this.controls.enabled = true;
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        this.downAt = null;
        return;
      }
      if (this.drag) {
        this.drag = null;
        this.controls.enabled = true;
        if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        return;
      }
      if (this.downAt && e.button === 0 && Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) < 4 && !this.pick(e)) {
        this.store.select([]);
        this.selectDecor(null);
        if (!this.shoreEdit && !this.penMode && this.pickLand(e)) this.onLandClick?.();
      }
      this.downAt = null;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('pointerleave', () => this.onHover?.(null, 0, 0));
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      const type = e.dataTransfer?.getData('text/wibit-module');
      const p = this.groundPoint(e);
      if (type && p) this.onDropModule?.(type, p.x, p.z);
    });
  }

  setPenMode(on: boolean) {
    this.penMode = on;
    this.renderer.domElement.style.cursor = on ? 'crosshair' : '';
  }

  /** Ruban jaune posé sur l'eau qui matérialise le tracé en cours. */
  private updateStrokeMesh() {
    if (!this.stroke) return;
    const pts = this.stroke.pts;
    const half = 0.35;
    const pos: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)],
        b = pts[Math.min(pts.length - 1, i + 1)];
      const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      const nx = -(b.z - a.z) / len,
        nz = (b.x - a.x) / len;
      pos.push(pts[i].x + nx * half, 0.35, pts[i].z + nz * half, pts[i].x - nx * half, 0.35, pts[i].z - nz * half);
      if (i > 0) {
        const k = i * 2;
        idx.push(k - 2, k - 1, k, k - 1, k + 1, k);
      }
    }
    const g = this.stroke.mesh.geometry;
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeBoundingSphere();
  }

  // ------------------------------------------------------------ caméra

  centerOfView(): { x: number; z: number } {
    return { x: this.controls.target.x, z: this.controls.target.z };
  }

  frameAll(top = false) {
    const mods = this.store.project.modules;
    const { site } = this.store.project;
    // lac vide : on cadre la zone de baignade près de la plage plutôt que tout le lac
    const sb = bounds(siteOutline(site));
    let cx = (sb.minX + sb.maxX) / 2,
      cz = Math.max(sb.minZ + (sb.maxZ - sb.minZ) / 2, sb.maxZ - 45),
      r = Math.min(Math.max(site.length, site.width) * 0.6, 55);
    if (mods.length) {
      let minX = Infinity,
        maxX = -Infinity,
        minZ = Infinity,
        maxZ = -Infinity;
      for (const m of mods) {
        for (const c of obbCorners(moduleOBB(m, spec(m.type)))) {
          minX = Math.min(minX, c.x);
          maxX = Math.max(maxX, c.x);
          minZ = Math.min(minZ, c.z);
          maxZ = Math.max(maxZ, c.z);
        }
      }
      cx = (minX + maxX) / 2;
      cz = (minZ + maxZ) / 2;
      r = Math.max(maxX - minX, maxZ - minZ) * 0.65 + 8;
    }
    this.controls.target.set(cx, 0, cz);
    if (top) this.camera.position.set(cx, r * 2.3, cz + 0.01);
    else this.camera.position.set(cx + r * 0.6, r * 1.1, cz + r * 1.6);
    this.controls.update();
  }

  private glide: { t: number; from: THREE.Vector3; to: THREE.Vector3; cam: THREE.Vector3 } | null = null;

  /** Recentre la vue sur `p` en douceur (même angle, même distance). */
  glideTo(p: THREE.Vector3) {
    this.glide = { t: 0, from: this.controls.target.clone(), to: p.clone(), cam: this.camera.position.clone() };
  }

  focusSelection() {
    const sel = this.store.selected();
    if (!sel.length) return this.frameAll();
    const cx = sel.reduce((a, m) => a + m.x, 0) / sel.length;
    const cz = sel.reduce((a, m) => a + m.z, 0) / sel.length;
    const off = this.camera.position.clone().sub(this.controls.target).setLength(25);
    this.controls.target.set(cx, 0, cz);
    this.camera.position.set(cx + off.x, off.y, cz + off.z);
  }

  screenshot(): string {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  private resize() {
    const w = this.container.clientWidth || 1,
      h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Appelé à chaque image (mode Play). */
  onFrame?: (dt: number) => void;

  private frame() {
    const dt = this.clock.getDelta();
    const t = this.clock.elapsedTime;
    this.onFrame?.(dt);
    if (this.glide) {
      const g = this.glide;
      g.t = Math.min(1, g.t + dt / 0.45);
      const k = 1 - Math.pow(1 - g.t, 3);
      const d = g.to.clone().sub(g.from).multiplyScalar(k);
      this.controls.target.copy(g.from).add(d);
      this.camera.position.copy(g.cam).add(d);
      if (g.t >= 1) this.glide = null;
    }
    this.waterFx.update(dt);
    if (this.foam) this.foam.opacity = 0.4 + Math.sin(t * 1.3) * 0.15;
    if (this.controls.enabled) this.controls.update();
    // ombres : zone centrée sur le point visé, dimensionnée selon le zoom
    const tgt = this.controls.target;
    const half = THREE.MathUtils.clamp(this.camera.position.distanceTo(tgt) * 0.75, 30, 160);
    const sc = this.sun.shadow.camera;
    if (sc.right !== half) {
      sc.left = -half;
      sc.right = half;
      sc.top = half;
      sc.bottom = -half;
      sc.updateProjectionMatrix();
    }
    this.sun.position.copy(tgt).add(this.sunOffset);
    this.sun.target.position.copy(tgt);
    this.renderer.render(this.scene, this.camera);
  }
}
