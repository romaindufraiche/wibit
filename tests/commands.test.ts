import { describe, expect, it } from 'vitest';
import { spec } from '../src/catalog/modules';
import { answer, matcher, parseCommand } from '../src/assistant/commands';
import { parseAdd, parseRequest } from '../src/assistant/intent';
import { briefFrom } from '../src/assistant/planner';
import { DEFAULT_PARAMS, generatePark } from '../src/generator/generator';
import { fixErrors, removeFromPark, replaceInPark } from '../src/generator/edit';
import { validate } from '../src/rules/validate';
import type { Project } from '../src/core/types';

const kind = (t: string, sel: string | null = null) => {
  const c = parseCommand(t, sel);
  return c ? (c.kind === 'question' ? `question:${c.topic}` : c.kind === 'view' ? `view:${c.view}` : c.kind === 'export' ? `export:${c.format}` : c.kind) : parseAdd(t, sel) ? `add:${parseAdd(t, sel)!.what}` : null;
};

describe('assistant : demandes directes', () => {
  it('reconnaît les demandes', () => {
    const cases: [string, string | null][] = [
      ['enlève les toboggans', 'remove'],
      ['supprime 2 tours de garde', 'remove'],
      ['retire ceci', 'remove'],
      ['je ne veux pas de Dome', 'remove'],
      ['remplace le Dome par un Hop', 'replace'],
      ['change ceci par un trampoline', 'replace'],
      ['corrige les erreurs', 'fix'],
      ['répare les problèmes', 'fix'],
      ['montre-moi la vue de dessus', 'view:top'],
      ['lance le mode play', 'view:play'],
      ['recentre la vue sur le parc', 'view:frame'],
      ['fais-moi le devis en PDF', 'export:report'],
      ['exporte la liste Excel', 'export:csv'],
      ['donne-moi le lien de partage', 'export:share'],
      ['exporte le plan d’ancrage GPS pour mon Garmin', 'export:anchors-gpx'],
      ['enregistre le parc', 'save'],
      ['appelle le parc Lagon bleu', 'rename'],
      ['combien ça coûte ?', 'question:price'],
      ['combien de personnes peut-on accueillir ?', 'question:capacity'],
      ['est-ce que le parc est conforme ?', 'question:rules'],
      ['quelle taille fait le parc ?', 'question:size'],
      ['quelle profondeur faut-il ?', 'question:depth'],
      ['combien de surveillants faut-il ?', 'question:watch'],
      ['combien d’ancrages ?', 'question:anchors'],
      ['donne-moi la liste des modules', 'question:list'],
      ['c’est quoi un Swing ?', 'question:module'],
      ['quel est le module le plus cher ?', 'question:expensive'],
      ['combien de temps pour installer ?', 'question:time'],
      ['ajoute-moi des tours de garde', 'add:watch'],
      ['ajoute 2 toboggans', 'add:slide'],
      ['mets un Dome', 'add:dome'],
      ['plus de ceci', 'add:hop'],
      ['pour 20k en plus quelle nouvelle configuration je peux faire de mon parc ?', 'extend'],
      ['avec 50 000 € de plus ?', 'extend'],
      ["j'ai 30 000 euros supplémentaires", 'extend'],
      ['Pour 20 000 € de plus ?', 'extend'],
      ['une autre disposition avec les mêmes modules', 'rearrange'],
      ['réagence mon parc sans rien acheter', 'rearrange'],
    ];
    for (const [t, k] of cases) expect([t, kind(t, 'hop')]).toEqual([t, k]);
  });
  it('les demandes de conception restent au cahier des charges', () => {
    for (const t of ['budget 500 000 €, 200 personnes, parcours chronométré', 'un parc familial pour 80 personnes', 'moins cher', 'plus grand', 'un parc en forme de cercle']) expect([t, parseCommand(t, null)]).toEqual([t, null]);
    expect(parseCommand('50 personnes de plus', null)).toBeNull();
    const ext = parseCommand('pour 20k en plus quelle nouvelle configuration ?', null);
    expect(ext && ext.kind === 'extend' && ext.budget).toBe(20000);
    const b = parseRequest('50 personnes de plus', briefFrom({ ...DEFAULT_PARAMS, capacity: 80 })).brief;
    expect(b.capacity).toBe(130);
  });
});

describe('assistant : modifications du parc', () => {
  const site = { length: 260, width: 160, depth: 3.5 };
  const base = generatePark(site, { ...DEFAULT_PARAMS, capacity: 90, seed: 'edit' }).modules;
  const project = (mods: typeof base): Project => ({ version: 1, name: '', site, audience: 'mixed', modules: mods });
  const errs = (mods: typeof base) => validate(project(mods)).filter((i) => i.level === 'error');
  it('retire les toboggans sans casser le parc', () => {
    const r = removeFromPark(site, base, DEFAULT_PARAMS, matcher({ what: 'slide', label: '' }, new Set()), 999);
    expect(r.done).toBeGreaterThan(0);
    expect(r.modules.some((m) => spec(m.type).role === 'terminal' && spec(m.type).zones.some((z) => z.kind === 'slide'))).toBe(false);
    expect(errs(r.modules)).toEqual([]);
  });
  it('remplace un obstacle par un module de même longueur', () => {
    const obst = base.find((m) => spec(m.type).role === 'obstacle' && spec(m.type).L === 3 && spec(m.type).ports.length === 2)!;
    const target = base.filter((m) => m.type === obst.type);
    const to = ['hop', 'balancebar-s', 'quickjump', 'triplejump'].find((id) => id !== obst.type)!;
    const r = replaceInPark(site, base, DEFAULT_PARAMS, (m) => m.type === obst.type, to, 999);
    expect(r.done).toBe(target.length);
    expect(errs(r.modules)).toEqual([]);
  });
  it('corrige les erreurs', () => {
    const broken = [...base, { uid: 'x', type: 'dome', x: base[3].x + 0.5, z: base[3].z, rot: 0 }];
    expect(errs(broken).length).toBeGreaterThan(0);
    const r = fixErrors(site, broken, DEFAULT_PARAMS, 'mixed');
    expect(errs(r.modules)).toEqual([]);
  });
  it('répond aux questions avec les chiffres du parc', () => {
    expect(answer('price', project(base)).join(' ')).toMatch(/€ HT/);
    expect(answer('list', project(base)).length).toBeGreaterThan(2);
  });
});
