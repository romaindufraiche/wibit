import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import REFS from '../catalog/references.json';
import { CATEGORY_LABELS } from '../catalog/modules';
import type { ModuleSpec } from '../core/types';
import { buildModel } from '../models/builders';
import { realModel } from '../models/glb';
import './moduleSheet.css';

/*
 * Fiche module : une page par module (catalogue de l'outil et page /catalogue). Le modèle 3D tourne
 * tout seul ; on le manipule à la souris ou au doigt (glisser pour tourner, molette ou pincer pour
 * zoomer, clic droit pour décaler). Dimensions, hauteur, profondeur, capacité, prix et visuel officiel.
 */

interface Ref {
  name: string;
  article: string | null;
  render: string | null;
  dimensions: string;
  height: string | null;
  minDepth: string | null;
}
const refs = REFS.modules as Record<string, Ref>;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const num = (n: number) => String(Math.round(n * 100) / 100).replace('.', ',');
const eur = (n: number) => `${Math.round(n).toLocaleString('fr-FR')} €`;
const webp = (u: string) => (u.endsWith('.webp') ? u : `${u}.webp`);
const ROLE: Record<string, string> = {
  entry: 'Accès depuis l’eau',
  connector: 'Jonction / virage',
  obstacle: 'Obstacle',
  tower: 'Tour',
  terminal: 'Fin de parcours (toboggan, saut)',
  standalone: 'Module autonome',
  watch: 'Poste de surveillance',
};

export interface SheetOptions {
  /** Bouton principal « Ajouter au parc » (outil de conception). */
  onAdd?: () => void;
  /** Modules voisins pour passer au précédent / suivant. */
  list?: ModuleSpec[];
}

let dlg: HTMLDialogElement | null = null;
let stop: (() => void) | null = null;

export function openModuleSheet(s: ModuleSpec, opts: SheetOptions = {}) {
  stop?.();
  if (!dlg) {
    dlg = document.createElement('dialog');
    dlg.className = 'module-sheet';
    document.body.appendChild(dlg);
    dlg.addEventListener('click', (e) => e.target === dlg && close());
    dlg.oncancel = (e) => {
      e.preventDefault();
      close();
    };
  }
  const r = refs[s.id];
  const level = '●'.repeat(s.diff) + '○'.repeat(Math.max(0, 5 - s.diff));
  const idx = opts.list?.findIndex((m) => m.id === s.id) ?? -1;
  dlg.innerHTML = `
    <header><div><small>${esc(CATEGORY_LABELS[s.category])} · ${esc(ROLE[s.role] ?? s.role)}</small><h2>${esc(s.name)}</h2></div>
      <div class="ms-nav">${idx >= 0 ? `<button class="icon" data-a="prev" ${idx === 0 ? 'disabled' : ''} title="Module précédent">‹</button><button class="icon" data-a="next" ${idx === opts.list!.length - 1 ? 'disabled' : ''} title="Module suivant">›</button>` : ''}<button class="icon" data-a="close" title="Fermer (Échap)">✕</button></div></header>
    <div class="ms-body">
      <div class="ms-3d"><div class="ms-hint">Glisser pour tourner · molette ou pincer pour zoomer · clic droit pour décaler</div>
        <div class="ms-tools"><button data-v="auto" class="on">Rotation auto</button><button data-v="front">Face</button><button data-v="side">Côté</button><button data-v="top">Dessus</button></div></div>
      <aside>
        <p class="ms-desc">${esc(s.desc)}</p>
        <dl>
          <div><dt>Dimensions</dt><dd>${s.displaySize ?? `${num(s.L)} × ${num(s.W)} m`}</dd></div>
          <div><dt>Hauteur</dt><dd>${num(s.H)} m</dd></div>
          <div><dt>Profondeur d’eau mini</dt><dd>${num(s.depth)} m</dd></div>
          <div><dt>Capacité</dt><dd>${s.role === 'watch' ? 'Surveillance' : `${s.cap} personne${s.cap > 1 ? 's' : ''}`}</dd></div>
          <div><dt>Difficulté</dt><dd><span class="ms-level">${level}</span></dd></div>
          <div><dt>Connexions</dt><dd>${s.ports.length}</dd></div>
          <div><dt>Prix indicatif</dt><dd><b>${eur(s.price)} HT</b></dd></div>
          ${r?.article ? `<div><dt>Référence Wibit</dt><dd>${esc(r.article)}</dd></div>` : ''}
        </dl>
        ${r?.render ? `<figure><img src="${esc(webp(r.render))}" alt="" referrerpolicy="no-referrer" onerror="this.parentElement.remove()"><figcaption>Visuel officiel</figcaption></figure>` : ''}
        ${opts.onAdd ? '<button class="btn primary ms-add" data-a="add">Ajouter au parc</button>' : ''}
      </aside>
    </div>`;
  if (!dlg.open) dlg.showModal();
  const host = dlg.querySelector<HTMLElement>('.ms-3d')!;
  const w = host.clientWidth || 640,
    h = host.clientHeight || 440;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(w, h);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  host.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x446688, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(5, 10, 7);
  scene.add(sun);
  // plan d'eau discret sous le module
  const water = new THREE.Mesh(new THREE.CircleGeometry(Math.max(s.L, s.W) * 1.1, 48).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x5aa9d6, transparent: true, opacity: 0.35, roughness: 0.2 }));
  water.position.y = -0.01;
  scene.add(water);
  const m = realModel(s) ?? buildModel(s);
  scene.add(m);
  const box = new THREE.Box3().setFromObject(m);
  const c = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const rad = Math.max(size.x, size.y, size.z) * 0.9 + 0.5;
  const camera = new THREE.PerspectiveCamera(32, w / h, 0.1, 500);
  const views: Record<string, [number, number, number]> = { front: [0, 0.45, 2.1], side: [2.1, 0.45, 0], top: [0.01, 2.4, 0.01], auto: [1.2, 0.8, 1.5] };
  const setView = (v: string) => camera.position.set(c.x + rad * views[v][0], c.y + rad * views[v][1], c.z + rad * views[v][2]);
  setView('auto');
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.copy(c);
  controls.autoRotate = true;
  controls.autoRotateSpeed = 1.5;
  controls.enableDamping = true;
  controls.minDistance = rad * 0.4;
  controls.maxDistance = rad * 6;
  controls.addEventListener('start', () => {
    controls.autoRotate = false;
    host.querySelector('[data-v=auto]')?.classList.remove('on');
  });
  host.querySelectorAll<HTMLButtonElement>('[data-v]').forEach((b) => {
    b.onclick = () => {
      host.querySelectorAll('[data-v]').forEach((x) => x.classList.toggle('on', x === b));
      controls.autoRotate = b.dataset.v === 'auto';
      setView(b.dataset.v!);
    };
  });
  let raf = 0;
  const loop = () => {
    controls.update();
    renderer.render(scene, camera);
    raf = requestAnimationFrame(loop);
  };
  loop();
  stop = () => {
    cancelAnimationFrame(raf);
    controls.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    stop = null;
  };
  const go = (d: number) => {
    const next = opts.list?.[idx + d];
    if (next) openModuleSheet(next, opts);
  };
  dlg.querySelector<HTMLElement>('[data-a=close]')!.onclick = close;
  dlg.querySelector<HTMLElement>('[data-a=prev]')?.addEventListener('click', () => go(-1));
  dlg.querySelector<HTMLElement>('[data-a=next]')?.addEventListener('click', () => go(1));
  dlg.querySelector<HTMLElement>('[data-a=add]')?.addEventListener('click', () => {
    close();
    opts.onAdd?.();
  });
  dlg.onkeydown = (e) => {
    if (e.key === 'ArrowLeft') go(-1);
    if (e.key === 'ArrowRight') go(1);
  };
}

function close() {
  stop?.();
  dlg?.close();
}
