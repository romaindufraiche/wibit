import { spec } from '../catalog/modules';
import type { Placed } from './types';

/*
 * Bibliothèque des modules possédés par un client : un « passeport » par module (n° de série,
 * mise en service, statut, emplacement, prochain contrôle, historique des interventions).
 * Les modules en service servent de stock pour proposer de nouveaux agencements.
 */

export type UnitStatus = 'service' | 'repair' | 'stored' | 'retired';
export type LogKind = 'commissioning' | 'season' | 'inspection' | 'repair' | 'cleaning' | 'storage' | 'other';
export type Intensity = 'low' | 'normal' | 'high';

export interface LogEntry {
  date: string; // AAAA-MM-JJ
  kind: LogKind;
  text: string;
  cost: number;
  /** Saison d'exploitation : heures d'utilisation réelles relevées. */
  hours?: number;
}

/** Utilisation prévue d'une saison type (sert à estimer l'usure tant qu'aucune saison n'est relevée). */
export interface Usage {
  days: number; // jours d'ouverture par saison
  hours: number; // heures d'ouverture par jour
  intensity: Intensity; // fréquentation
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
  usage?: Usage;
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
  season: "Saison d'exploitation",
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

// ---------------------------------------------------------------- usage et usure

export const DEFAULT_USAGE: Usage = { days: 100, hours: 7, intensity: 'normal' };
export const INTENSITY_LABELS: Record<Intensity, string> = { low: 'Faible', normal: 'Normale', high: 'Forte (souvent complet)' };
const INTENSITY_FACTOR: Record<Intensity, number> = { low: 0.75, normal: 1, high: 1.35 };
/** Chaque réparation consomme une part de la durée de vie (soudures, fatigue de la toile). */
const REPAIR_WEAR = 0.04;

/**
 * Durée de vie de référence en heures d'exploitation (fréquentation normale), selon l'usage du module :
 * les modules de glisse et de saut, très sollicités, s'usent le plus vite ; les bases et jonctions le moins.
 * Valeurs de travail (≈ 5 à 8 saisons de 100 jours × 7 h), à affiner avec le fabricant.
 */
export function lifeHours(type: string): number {
  const s = safeSpec(type);
  if (!s) return 4500;
  if (s.role === 'terminal' || s.role === 'tower') return 3500;
  if (s.role === 'connector' || s.role === 'watch' || s.category === 'technical') return 6000;
  if (s.role === 'entry') return 5000;
  return 4500;
}

/**
 * Prochaine saison d'exploitation (mai–septembre) à préparer : l'année en cours jusqu'en avril,
 * l'année suivante dès que la saison a commencé.
 */
export const nextSeason = (now = new Date()) => now.getUTCFullYear() + (now.getUTCMonth() >= 4 ? 1 : 0);
/** Première saison d'un module : l'année de mise en service, ou la suivante s'il est mis en service après l'été. */
const firstSeason = (d: string) => {
  const x = new Date(`${d}T12:00:00Z`);
  return x.getUTCFullYear() + (x.getUTCMonth() >= 9 ? 1 : 0);
};

export interface Wear {
  /** Heures d'exploitation estimées depuis la mise en service. */
  hours: number;
  /** Heures par saison (relevé moyen ou utilisation prévue). */
  perSeason: number;
  /** Usure de 0 à 1 (1 = fin de vie). */
  wear: number;
  /** Saisons restantes avant la fin de vie. */
  seasonsLeft: number;
  /** Saison pour laquelle un module neuf sera nécessaire. */
  replaceYear: number | null;
  /** true si les heures viennent de saisons relevées. */
  measured: boolean;
}

export function wearOf(u: Unit, now = new Date()): Wear {
  const usage = u.usage ?? DEFAULT_USAGE;
  const factor = INTENSITY_FACTOR[usage.intensity] ?? 1;
  const life = lifeHours(u.type);
  const seasons = u.log.filter((e) => e.kind === 'season' && (e.hours ?? 0) > 0);
  const planned = Math.max(0, usage.days) * Math.max(0, usage.hours);
  let hours: number;
  let perSeason: number;
  if (seasons.length) {
    hours = seasons.reduce((a, e) => a + (e.hours ?? 0), 0);
    perSeason = hours / seasons.length;
  } else {
    // saisons déjà exploitées avant la prochaine saison, à l'utilisation prévue
    const done = u.commissioned ? Math.max(0, nextSeason(now) - firstSeason(u.commissioned)) : 0;
    hours = done * planned;
    perSeason = planned;
  }
  const repairs = u.log.filter((e) => e.kind === 'repair').length;
  const wear = Math.max(0, (hours * factor) / life + repairs * REPAIR_WEAR);
  const perSeasonWear = (perSeason * factor) / life;
  const seasonsLeft = perSeasonWear > 0 ? Math.max(0, (1 - wear) / perSeasonWear) : Infinity;
  // remplacer avant la saison qui ferait dépasser 100 % : on garde le module tant qu'une saison complète tient
  const replaceYear = u.status === 'retired' || !Number.isFinite(seasonsLeft) ? null : nextSeason(now) + Math.floor(seasonsLeft);
  return { hours: Math.round(hours), perSeason: Math.round(perSeason), wear: Math.min(1.5, wear), seasonsLeft, replaceYear, measured: seasons.length > 0 };
}

export type Horizon = 'now' | 'next' | 'soon' | 'later';
export const HORIZON_LABELS: Record<Horizon, string> = {
  now: 'Avant la prochaine saison',
  next: 'Dans 1 saison',
  soon: 'Dans 2 saisons',
  later: 'Plus tard',
};
/** Horizon de remplacement : « now » si le module ne tiendra pas la prochaine saison. */
export function horizonOf(w: Wear, now = new Date()): Horizon {
  if (w.replaceYear === null) return 'later';
  const d = w.replaceYear - nextSeason(now);
  return d <= 0 ? 'now' : d === 1 ? 'next' : d === 2 ? 'soon' : 'later';
}
