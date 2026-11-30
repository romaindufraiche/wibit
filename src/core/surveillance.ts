import { spec } from '../catalog/modules';
import { moduleOBB, pointInOBB, rotate, type OBB } from './geometry';
import type { ModuleSpec, Placed, Vec2 } from './types';

/*
 * Surveillance : ce qu'un sauveteur voit depuis un poste (GuardTower, WatchTopper, WatchRaft…).
 *
 * - Portée : 15 m + 4 m par mètre de hauteur du poste, plafonnée à 30 m (un poste haut voit plus loin).
 * - Œil du sauveteur debout : hauteur du poste + 1,6 m.
 * - Angles morts : un module plus haut que la ligne de vue (tour, toboggan, mur d'escalade…) masque
 *   l'eau et les modules situés derrière lui.
 * Le parc est « couvert » quand 90 % de sa surface (modules, pondérés par leur emprise) est visible
 * d'au moins un poste.
 */

export const COVERAGE_TARGET = 0.9;
/** Écart minimal entre deux postes de surveillance (m) : un poste juste à côté d'un autre n'apporte rien. */
export const MIN_WATCH_SPACING = 12;
/** En dessous de cet écart (8 m), deux postes sont considérés comme côte à côte. */
export const MIN_WATCH_SPACING_SMALL = 8;

export const isWatch = (s: ModuleSpec) => s.role === 'watch';
export const watchRange = (s: ModuleSpec) => Math.min(30, 15 + 4 * s.H);
const eyeHeight = (s: ModuleSpec) => s.H + 1.6;
/** Hauteur d'un baigneur ou de l'eau observée. */
const TARGET_H = 0.4;

interface Occluder {
  uid: string;
  o: OBB;
  H: number;
  r: number;
}

function occluders(mods: Placed[]): Occluder[] {
  return mods
    .map((m) => {
      const s = spec(m.type);
      const o = moduleOBB(m, s);
      return { uid: m.uid, o, H: s.H, r: Math.hypot(o.hx, o.hz) };
    })
    .filter((x) => x.H >= 1.2); // les modules bas ne cachent rien
}

/** La ligne de vue entre l'œil du poste et un point d'eau est-elle dégagée ? */
function visible(w: Placed, eye: number, p: Vec2, occ: Occluder[], ignore: string | null): boolean {
  const dx = p.x - w.x,
    dz = p.z - w.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.5) return true;
  const near = occ.filter((o) => o.uid !== w.uid && o.uid !== ignore && distToSeg(o.o.cx, o.o.cz, w, p) < o.r);
  if (!near.length) return true;
  const steps = Math.ceil(d / 0.6);
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const q = { x: w.x + dx * t, z: w.z + dz * t };
    const lineH = eye + (TARGET_H - eye) * t;
    for (const o of near) if (o.H > lineH && pointInOBB(q, o.o)) return false;
  }
  return true;
}

function distToSeg(px: number, pz: number, a: Vec2, b: Vec2): number {
  const vx = b.x - a.x,
    vz = b.z - a.z;
  const l2 = vx * vx + vz * vz || 1;
  const t = Math.max(0, Math.min(1, ((px - a.x) * vx + (pz - a.z) * vz) / l2));
  return Math.hypot(px - (a.x + vx * t), pz - (a.z + vz * t));
}

/** Points d'observation d'un module : centre et quatre points proches des coins. */
function samples(m: Placed, s: ModuleSpec): Vec2[] {
  const out: Vec2[] = [{ x: m.x, z: m.z }];
  for (const [sx, sz] of [
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ]) {
    const r = rotate((sx * s.L) / 2 * 0.75, (sz * s.W) / 2 * 0.75, m.rot);
    out.push({ x: m.x + r.x, z: m.z + r.z });
  }
  return out;
}

export interface Coverage {
  /** Part de la surface des modules visible d'au moins un poste (0–1). */
  ratio: number;
  /** Part visible de chaque module (0–1). */
  perModule: Map<string, number>;
  /** Modules mal surveillés (moins de la moitié visible). */
  blind: string[];
  watches: number;
}

/** Couverture du parc par ses postes de surveillance (ou par ceux donnés). */
export function coverage(mods: Placed[], watchList?: Placed[]): Coverage {
  const watches = watchList ?? mods.filter((m) => isWatch(spec(m.type)));
  const occ = occluders(mods);
  const perModule = new Map<string, number>();
  let seen = 0,
    total = 0;
  for (const m of mods) {
    const s = spec(m.type);
    if (isWatch(s)) {
      perModule.set(m.uid, 1);
      continue;
    }
    const pts = samples(m, s);
    let ok = 0;
    for (const p of pts)
      if (
        watches.some((w) => {
          const ws = spec(w.type);
          return Math.hypot(p.x - w.x, p.z - w.z) <= watchRange(ws) && visible(w, eyeHeight(ws), p, occ, m.uid);
        })
      )
        ok++;
    const f = ok / pts.length;
    perModule.set(m.uid, f);
    const area = s.L * s.W;
    seen += f * area;
    total += area;
  }
  const blind = [...perModule].filter(([, f]) => f < 0.5).map(([uid]) => uid);
  return { ratio: total ? seen / total : 1, perModule, blind, watches: watches.length };
}

/**
 * Carte de visibilité d'un ou plusieurs postes sur une grille (pour l'affichage) :
 * 0 = hors de portée, 1 = visible, 2 = dans la portée mais masqué (angle mort).
 */
export function visibilityGrid(mods: Placed[], watches: Placed[], bounds: { minX: number; minZ: number; maxX: number; maxZ: number }, cell = 1): { w: number; h: number; data: Uint8Array } {
  const occ = occluders(mods);
  const w = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / cell));
  const h = Math.max(1, Math.ceil((bounds.maxZ - bounds.minZ) / cell));
  const data = new Uint8Array(w * h);
  const ws = watches.map((m) => ({ m, s: spec(m.type) }));
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const p = { x: bounds.minX + (i + 0.5) * cell, z: bounds.minZ + (j + 0.5) * cell };
      let state = 0;
      for (const { m, s } of ws) {
        if (Math.hypot(p.x - m.x, p.z - m.z) > watchRange(s)) continue;
        if (visible(m, eyeHeight(s), p, occ, occ.find((o) => pointInOBB(p, o.o))?.uid ?? null)) {
          state = 1;
          break;
        }
        state = 2;
      }
      data[j * w + i] = state;
    }
  return { w, h, data };
}

/** Postes de surveillance reliés directement entre eux ou trop proches. */
export function crowdedWatches(mods: Placed[]): string[][] {
  const watches = mods.filter((m) => isWatch(spec(m.type)));
  const out: string[][] = [];
  for (let i = 0; i < watches.length; i++)
    for (let j = i + 1; j < watches.length; j++)
      if (Math.hypot(watches[i].x - watches[j].x, watches[i].z - watches[j].z) < MIN_WATCH_SPACING_SMALL) out.push([watches[i].uid, watches[j].uid]);
  return out;
}
