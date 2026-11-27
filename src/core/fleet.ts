import { spec } from '../catalog/modules';
import type { Placed } from './types';

/*
 * Bibliothèque des modules possédés par un client : un « passeport » par module (n° de série,
 * mise en service, statut, emplacement, prochain contrôle, historique des interventions).
 * Les modules en service servent de stock pour proposer de nouveaux agencements.
 */

export type UnitStatus = 'service' | 'repair' | 'stored' | 'retired';
export type LogKind = 'commissioning' | 'inspection' | 'repair' | 'cleaning' | 'storage' | 'other';

export interface LogEntry {
  date: string; // AAAA-MM-JJ
  kind: LogKind;
  text: string;
  cost: number;
}

export interface Unit {
  id: string;
  type: string;
  serial: string;
  commissioned: string | null;
  status: UnitStatus;
  location: string;
  nextCheck: string | null;
  notes: string;
  log: LogEntry[];
}

export const STATUS_LABELS: Record<UnitStatus, string> = {
  service: 'En service',
  repair: 'En réparation',
  stored: 'En stock',
  retired: 'Réformé',
};
export const LOG_LABELS: Record<LogKind, string> = {
  commissioning: 'Mise en service',
  inspection: 'Contrôle',
  repair: 'Réparation',
  cleaning: 'Nettoyage / hivernage',
  storage: 'Stockage',
  other: 'Autre',
};

export const today = () => new Date().toISOString().slice(0, 10);
const uid = () => Math.random().toString(36).slice(2, 12);
const addMonths = (d: string, n: number) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCMonth(x.getUTCMonth() + n);
  return x.toISOString().slice(0, 10);
};

export function newUnit(type: string, commissioned: string | null = today(), extra: Partial<Unit> = {}): Unit {
  return {
    id: uid(),
    type,
    serial: '',
    commissioned,
    status: 'service',
    location: '',
    // contrôle annuel recommandé avant chaque saison
    nextCheck: commissioned ? addMonths(commissioned, 12) : null,
    notes: '',
    log: commissioned ? [{ date: commissioned, kind: 'commissioning', text: 'Mise en service', cost: 0 }] : [],
    ...extra,
  };
}

export function unitsFromModules(mods: Placed[], commissioned: string | null, location: string): Unit[] {
  return mods.map((m) => newUnit(m.type, commissioned, { location }));
}

/** Âge en années (à une décimale), null si date inconnue. */
export function ageYears(u: Unit): number | null {
  if (!u.commissioned) return null;
  return Math.max(0, Math.round(((Date.now() - Date.parse(`${u.commissioned}T12:00:00Z`)) / (365.25 * 864e5)) * 10) / 10);
}

/** Contrôle à prévoir : date dépassée ou dans les 30 jours. */
export function checkDue(u: Unit): boolean {
  if (u.status === 'retired' || !u.nextCheck) return false;
  return Date.parse(`${u.nextCheck}T12:00:00Z`) - Date.now() < 30 * 864e5;
}

/** Modules utilisables pour un agencement (en service ou en stock), par type. */
export function usableStock(units: Unit[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const u of units) if (u.status === 'service' || u.status === 'stored') out[u.type] = (out[u.type] ?? 0) + 1;
  return out;
}

export function fleetValue(units: Unit[]): number {
  return units.filter((u) => u.status !== 'retired').reduce((a, u) => a + (safeSpec(u.type)?.price ?? 0), 0);
}

export function safeSpec(type: string) {
  try {
    return spec(type);
  } catch {
    return null;
  }
}
