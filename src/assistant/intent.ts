import { MODULES } from '../catalog/modules';
import type { Audience } from '../core/types';
import { SHAPE_LABELS, type ParkShape } from '../generator/generator';

/*
 * Compréhension des demandes en français (sans service externe) : « j'ai un budget de 500 000 €,
 * je veux un parc pour 200 personnes avec un parcours sportif chronométré ».
 * On en tire un « brief » (paramètres du générateur + plan d'eau), complété message après message.
 */

export interface Brief {
  audience: Audience;
  capacity: number;
  intensity: number;
  loop: boolean;
  bigSlide: boolean;
  standalones: boolean;
  course: boolean;
  /** Budget HT maximal, 0 = sans limite. */
  budget: number;
  /** Plan d'eau demandé (m), sinon celui du projet. */
  lake?: { length: number; width: number };
  depth?: number;
  /** Forme fermée demandée (rectangle, carré, cercle, ovale, triangle). */
  shape?: ParkShape;
}

export type Action = 'generate' | 'variant' | 'help' | 'real_site' | 'quote' | 'unknown';

export interface Intent {
  brief: Brief;
  action: Action;
  /** Ce qui a été compris, en clair (pour la réponse). */
  understood: string[];
  /** Réglages explicitement donnés dans ce message (budget, capacity, audience…). */
  keys: string[];
  /** Le client demande explicitement un parc maintenant (« propose », « génère », « vas-y »…). */
  explicit: boolean;
}

/** Minuscules, sans accents, espaces fines et insécables normalisées. */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[  ]/g, ' ')
    .replace(/’/g, "'");
}

/** « 500 000 », « 500k », « 0,5 M », « 1.2 million », « 500 mille » -> nombre. */
export function amount(num: string, unit = ''): number {
  const n = Number(num.replace(/[\s.](?=\d{3}\b)/g, '').replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n)) return NaN;
  const u = unit.trim();
  if (/^(k|ke|k€|keur|mille)/.test(u)) return n * 1e3;
  if (/^(m|me|m€|meur|million|millions)/.test(u)) return n * 1e6;
  return n;
}

export const NUM = String.raw`(\d{1,3}(?:[ .]\d{3})+|\d+(?:[.,]\d+)?)`;
const AUD_LABEL: Record<Audience, string> = { kids: 'enfants', family: 'familles', sport: 'sportif (ados / adultes)', mixed: 'tout public' };

export const eurFmt = (n: number) => `${Math.round(n).toLocaleString('fr-FR')} €`;

export function parseRequest(text: string, prev: Brief): Intent {
  const t = norm(text);
  const b: Brief = { ...prev, lake: prev.lake ? { ...prev.lake } : undefined };
  const u: string[] = [];
  let action: Action = 'unknown';
  let changed = false;
  const k = new Set<string>();
  const has = (re: RegExp) => re.test(t);

  if (has(/^(aide|help|\?)$|que (peux|sais)[- ]tu|comment (ca|ça) marche|tu (peux|sais) faire quoi/)) return { brief: prev, action: 'help', understood: [], keys: [], explicit: false };
  if (has(/devis|commander|acheter|contact(er)? (un|le) commercial/) && !has(/budget|personnes/)) return { brief: prev, action: 'quote', understood: [], keys: [], explicit: false };
  if (has(/mon (vrai )?(lac|site|plan d'eau)|site reel|sur la carte|adresse/) && !has(/personnes|budget|enfants|sportif/))
    return { brief: prev, action: 'real_site', understood: [], keys: [], explicit: false };

  // ---- budget
  const bud =
    t.match(new RegExp(String.raw`budget[^0-9]{0,25}${NUM}\s*(k|m|mille|millions?)?`)) ??
    t.match(new RegExp(String.raw`${NUM}\s*(?:(k|m|millions?|mille)\s*(?:d'|de )?)?(?:€|eur\b|euros|ht\b)`)) ??
    t.match(new RegExp(String.raw`${NUM}\s*(millions?|mille)\b`));
  if (has(/sans (limite de )?budget|pas de (limite de )?budget|budget illimite/)) {
    b.budget = 0;
    k.add('budget');
    u.push('sans limite de budget');
    changed = true;
  } else if (bud) {
    const v = amount(bud[1], bud[2] ?? '');
    if (v >= 5000) {
      b.budget = Math.round(v);
      k.add('budget');
      u.push(`budget ${eurFmt(b.budget)} HT`);
      changed = true;
    }
  }

  // ---- capacité
  const cap = t.match(/(\d{1,4})\s*(?:personnes|pers\b|baigneurs|places|participants|nageurs|visiteurs|joueurs|enfants|ados|adolescents|adultes|clients|usagers|people)/);
  if (cap) {
    b.capacity = Math.max(15, Math.min(400, Number(cap[1])));
    k.add('capacity');
    u.push(`${b.capacity} personnes en même temps`);
    changed = true;
  }

  // ---- « 50 personnes de plus », « 30 places de moins »
  const delta = t.match(/(\d+)\s*(?:personnes|places|baigneurs)\s*(?:de )?(plus|moins|supplementaires?)/);
  if (delta) {
    const d = Number(delta[1]) * (delta[2] === 'moins' ? -1 : 1);
    b.capacity = Math.max(15, Math.min(400, prev.capacity + d));
    k.add('capacity');
    u.push(`${b.capacity} personnes (${d > 0 ? '+' : ''}${d})`);
    changed = true;
  }

  // ---- forme fermée (rectangle, carré, cercle, ovale, triangle)
  const sh = parseShape(text);
  if (sh) {
    const next = sh === 'libre' ? undefined : sh;
    if (next !== b.shape) {
      b.shape = next;
      changed = true;
      u.push(next ? `parc en forme de ${shapeLabel(next)}, en boucle fermée` : 'forme libre');
    }
    k.add('shape');
  }

  // ---- plan d'eau
  const lake = t.match(/(\d{2,4})\s*(?:m|metres?)?\s*(?:x|×|\*|sur|par)\s*(\d{2,4})\s*(?:m|metres?)\b/);
  if (lake) {
    b.lake = { length: Math.min(1500, Number(lake[1])), width: Math.min(1500, Number(lake[2])) };
    k.add('lake');
    u.push(`plan d'eau de ${b.lake.length} × ${b.lake.width} m`);
    changed = true;
  }
  const depth = t.match(/profondeur\s*(?:de|d'environ|:)?\s*(\d+(?:[.,]\d+)?)\s*m|(\d+(?:[.,]\d+)?)\s*m(?:etres?)?\s*de (?:profondeur|fond)/);
  if (depth) {
    b.depth = Math.max(0.8, Math.min(15, Number((depth[1] ?? depth[2]).replace(',', '.'))));
    k.add('depth');
    u.push(`profondeur ${b.depth} m`);
    changed = true;
  }

  // ---- parcours chronométré / challenge
  const wantsCourse = has(/chrono|course|challenge|competition|parcours sportif|ninja|defi|record|contre[- ]la[- ]montre|duel|time ?trial|olympiade/);
  if (wantsCourse && !has(/sans (parcours )?chrono/)) {
    b.course = true;
    k.add('course');
    b.loop = false;
    k.add('loop');
    u.push('parcours chronométré d’un seul tenant (départ, obstacles, arrivée)');
    changed = true;
  } else if (has(/pas de (course|chrono)|sans chrono/)) {
    b.course = false;
    k.add('course');
    changed = true;
  }

  // ---- public
  let aud: Audience | null = null;
  if (has(/tout public|mixte|tous publics|tous les ages|tout le monde/)) aud = 'mixed';
  else if (has(/famill/)) aud = 'family';
  else if (has(/\benfants?\b|\bkids?\b|petits|bambins|colonie|centre aere/) && !has(/pas (pour )?(les )?enfants/)) aud = 'kids';
  else if (has(/sporti|\bsport\b|ados|adolescents|adultes|athlet|entrainement|team building|seminaire/) || b.course) aud = 'sport';
  if (aud) k.add('audience');
  if (aud && aud !== prev.audience) {
    b.audience = aud;
    k.add('audience');
    changed = true;
    u.push(`public ${AUD_LABEL[aud]}`);
  }

  // ---- intensité
  let inten: number | null = null;
  if (has(/tres (doux|facile)|tout[- ]petits|debutants?/)) inten = 1;
  else if (has(/doux|calme|facile|tranquille|detente|accessible/)) inten = 2;
  else if (has(/extreme|hardcore|expert|tres difficile|tres intense|engage/)) inten = 5;
  else if (has(/intense|difficile|physique|exigeant|sporti/) || b.course) inten = Math.max(4, b.intensity);
  if (has(/plus (difficile|dur|sportif|intense)/)) inten = Math.min(5, prev.intensity + 1);
  if (has(/plus (facile|doux|simple)|moins (difficile|dur)/)) inten = Math.max(1, prev.intensity - 1);
  if (inten !== null && inten !== prev.intensity) {
    b.intensity = inten;
    k.add('intensity');
    u.push(`intensité ${inten}/5`);
    changed = true;
  }

  // ---- options
  if (has(/sans boucle|pas de boucle/)) {
    b.loop = false;
    k.add('loop');
    u.push('sans boucle');
    changed = true;
  } else if (has(/boucle|infinity|circuit ferme|anneau/)) {
    b.loop = true;
    k.add('loop');
    b.course = false;
    k.add('course');
    u.push('avec une boucle InfinityLoop');
    changed = true;
  }
  if (has(/sans (grand )?tobogg?an|pas de (grand )?tobogg?an/)) {
    b.bigSlide = false;
    k.add('bigSlide');
    u.push('sans grand toboggan');
    changed = true;
  } else if (has(/tobogg?an|glisse|grand saut|wave|mountain|sensations/)) {
    b.bigSlide = true;
    k.add('bigSlide');
    u.push('avec un grand toboggan');
    changed = true;
  }
  if (has(/volley|trampoline|autonome|bouncer|tour d'escalade|icetower|ice tower|modules isoles/)) {
    b.standalones = true;
    k.add('standalones');
    u.push('avec des modules autonomes (volley, trampoline…)');
    changed = true;
  }

  // ---- ajustements relatifs
  if (has(/moins cher|plus economique|moins couteux|reduis? le (budget|prix)|baisse le (budget|prix)|trop cher/)) {
    b.budget = Math.round((prev.budget || 0) * 0.8) || -1; // -1 : 80 % du parc actuel, résolu par l'appelant
    u.push('un parc moins cher (−20 %)');
    changed = true;
  }
  if (has(/plus grand|plus de (monde|places|capacite|personnes)|agrandi/) && !cap) {
    b.capacity = Math.min(400, Math.round(prev.capacity * 1.25));
    k.add('capacity');
    u.push(`plus de capacité (${b.capacity} personnes)`);
    changed = true;
  }
  if (has(/plus petit|moins de (monde|places|personnes)|reduis? la taille/) && !cap) {
    b.capacity = Math.max(15, Math.round(prev.capacity * 0.8));
    k.add('capacity');
    u.push(`moins de capacité (${b.capacity} personnes)`);
    changed = true;
  }

  if (changed) action = 'generate';
  else if (has(/autre (version|variante|proposition|idee)|une autre|encore|refais|recommence|change|nouvelle (version|proposition)|pas fan|j'aime pas|bof/)) action = 'variant';
  else if (has(/genere|cree|fais|propose|construi|dessine|imagine|parc/)) action = 'generate';
  return { brief: b, action, understood: u, keys: [...k], explicit: EXPLICIT.test(t) };
}

/** Demande explicite de proposition (texte déjà normalisé). */
export const EXPLICIT = /propos|genere|generer|cree|creer|construi|montre|fais[- ](moi|nous|un|le)|vas[- ]y|\bgo\b|lance|c'est (bon|parfait|tout)|on y va|ok\b|d'accord|parfait|allez/;

/** Aide affichée par l'assistant. */
export const HELP = [
  'Décrivez votre projet, ou demandez directement. Quelques exemples :',
  'Concevoir : « budget 500 000 €, 200 personnes, parcours chronométré » · « un parc familial pour 80 personnes avec un grand toboggan » · « un parc en forme de cercle » (rectangle, carré, ovale, triangle) · « lac de 200 × 120 m, profondeur 3 m ».',
  'Retoucher : « moins cher », « plus grand », « plus facile », « une autre version », « 50 personnes de plus », « sans boucle ».',
  'Ajouter : « ajoute-moi des tours de garde », « ajoute 2 toboggans », « mets un Dome », « plus de ceci » (module sélectionné).',
  'Retirer, remplacer : « enlève les toboggans », « supprime ceci », « remplace le Dome par un Hop », « corrige les erreurs ».',
  'Questionner : « combien ça coûte ? », « combien de personnes ? », « est-ce conforme ? », « quelle taille fait le parc ? », « liste des modules », « c’est quoi un Swing ? ».',
  'Montrer et sortir : « vue de dessus », « lance le mode Play », « fais-moi le devis PDF », « exporte en Excel », « lien de partage », « enregistre le parc », « appelle le parc Lagon bleu », « demande un devis ».',
];

// ------------------------------------------------------------------ formes et ajouts

/** « en forme de rectangle », « un parc circulaire », « triangle »… ; null = rien demandé, 'libre' = forme libre. */
export function parseShape(text: string): ParkShape | 'libre' | null {
  const t = norm(text);
  if (/forme libre|sans forme|n'importe quelle forme|peu importe la forme/.test(t)) return 'libre';
  const ctx = /forme|parc|boucle|circuit|parcours|ferme|en (rectangle|carre|cercle|rond|ovale|triangle)/.test(t);
  if (/\btriang/.test(t)) return 'triangle';
  if (/\bova(le|l)\b|ellips/.test(t)) return 'ovale';
  if (/cercle|circulaire/.test(t) || (/\brond\b/.test(t) && ctx)) return 'cercle';
  if (/\bcarre\b/.test(t) && ctx && !/metres? carres?|m2|m²/.test(t)) return 'carre';
  if (/rectangl/.test(t)) return 'rectangle';
  return null;
}

export interface AddRequest {
  /** 'watch', 'slide' ou identifiant d'un module du catalogue. */
  what: string;
  count: number;
  /** Libellé pour la réponse (« tours de garde », « Dome »…). */
  label: string;
}

const WORD_NUM: Record<string, number> = { un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10 };

/**
 * « ajoute-moi des tours de garde », « ajoute 2 toboggans », « plus de trampolines », « mets un Dome »,
 * « plus de ceci » (module sélectionné dans la scène). Null si ce n'est pas une demande d'ajout.
 */
export function parseAdd(text: string, selected: string | null): AddRequest | null {
  const t = norm(text);
  const verb = /(ajout|rajout|\bmets?\b|\bplace\b|\bpose\b|plus de|davantage|encore|il (me |nous )?faut|rajoute)/.test(t);
  if (!verb) return null;
  const nm = t.match(/(?:ajout\w*|rajout\w*|mets?|place|pose|encore|faut)(?:[- ]moi| nous)?\s+(\d+|un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\b/);
  const count = nm ? Math.min(10, Number(nm[1]) || WORD_NUM[nm[1]] || 1) : /\b(des|quelques|plus de|davantage)\b/.test(t) ? 2 : 1;
  if (/(plus de|encore|ajoute|rajoute|mets|un autre|une autre)\s*(de\s*)?(ceci|ca|cela|celui[- ]ci|celle[- ]ci|ce module|le meme|la meme|pareil)/.test(t)) {
    if (!selected) return { what: '', count, label: '' };
    const name = MODULES.find((m) => m.id === selected)?.name ?? selected;
    return { what: selected, count, label: name };
  }
  if (/tours? de (garde|surveillance)|postes? de (surveillance|garde|secours|sauveteur)|surveillan|guard ?towers?|maitres?[- ]nageurs?|sauveteurs?|miradors?/.test(t)) return { what: 'watch', count, label: count > 1 ? 'postes de surveillance' : 'poste de surveillance' };
  if (/tobog+ans?|glissades?|glissieres?/.test(t)) return { what: 'slide', count, label: count > 1 ? 'toboggans' : 'toboggan' };
  // un module du catalogue nommé (le nom le plus long d'abord : « ActionTower XXL » avant « ActionTower »)
  for (const m of [...MODULES].sort((a, b) => b.name.length - a.name.length)) {
    const n = norm(m.name);
    if (n.length >= 3 && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`).test(t)) return { what: m.id, count, label: m.name };
  }
  if (/trampolines?/.test(t)) {
    const tr = MODULES.find((m) => /trampoline/i.test(m.name));
    if (tr) return { what: tr.id, count, label: tr.name };
  }
  return null;
}

export const shapeLabel = (s: ParkShape) => SHAPE_LABELS[s].toLowerCase();
