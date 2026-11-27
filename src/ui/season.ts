import { MODULES } from '../catalog/modules';

/*
 * Lecture d'un inventaire de modules (utilisée par « Mes modules ») :
 * fichier projet (.json, modules posés) ou liste CSV « module ; quantité ».
 */

/** Lit un inventaire : projet .json (modules posés) ou CSV « module;quantité ». */
export function parseInventory(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  const t = text.trim();
  if (t.startsWith('{')) {
    const p = JSON.parse(t);
    if (p.inventory) return p.inventory;
    for (const m of p.modules ?? []) out[m.type] = (out[m.type] ?? 0) + 1;
    return out;
  }
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const line of t.split(/\r?\n/)) {
    const [name, qty] = line.split(/[;,\t]/).map((c) => c?.replace(/"/g, '').trim());
    if (!name) continue;
    const s = MODULES.find((m) => norm(m.id) === norm(name) || norm(m.name) === norm(name));
    const n = Math.round(Number(qty ?? 1));
    if (s && n > 0) out[s.id] = (out[s.id] ?? 0) + n;
  }
  return out;
}
