import { describe, expect, it } from 'vitest';
import { spec } from '../src/catalog/modules';
import { buildGraph, loopCount } from '../src/core/graph';
import { DEFAULT_PARAMS, addToPark, generatePark, type ParkShape } from '../src/generator/generator';
import { parseAdd, parseShape } from '../src/assistant/intent';
import { validate } from '../src/rules/validate';

const site = { length: 260, width: 160, depth: 3.5 };
const errors = (mods: ReturnType<typeof generatePark>['modules']) => validate({ version: 1, name: '', site, audience: 'mixed', modules: mods }).filter((i) => i.level === 'error');

describe('formes de parc', () => {
  it('comprend la forme demandée', () => {
    expect(parseShape('je veux un parc en forme de rectangle fermé')).toBe('rectangle');
    expect(parseShape('un parc triangulaire')).toBe('triangle');
    expect(parseShape('un cercle parfait')).toBe('cercle');
    expect(parseShape('un parc carré pour 80 personnes')).toBe('carre');
    expect(parseShape('un parc ovale')).toBe('ovale');
    expect(parseShape('un lac de 2000 mètres carrés')).toBeNull();
    expect(parseShape('forme libre')).toBe('libre');
  });
  it('construit une boucle fermée de chaque forme, sans erreur de règle', () => {
    for (const shape of ['rectangle', 'carre', 'cercle', 'ovale', 'triangle'] as ParkShape[]) {
      const r = generatePark(site, { ...DEFAULT_PARAMS, capacity: 90, seed: `forme-${shape}`, shape });
      expect(r.log.some((l) => l.startsWith('Parc en'))).toBe(true);
      expect(loopCount(r.modules, buildGraph(r.modules))).toBeGreaterThanOrEqual(1);
      expect(errors(r.modules)).toEqual([]);
    }
  });
});

describe('ajouts au parc', () => {
  it('comprend les demandes d’ajout', () => {
    expect(parseAdd('ajoute-moi des tours de garde', null)).toMatchObject({ what: 'watch', count: 2 });
    expect(parseAdd('ajoute 3 toboggans', null)).toMatchObject({ what: 'slide', count: 3 });
    expect(parseAdd('plus de toboggans', null)).toMatchObject({ what: 'slide' });
    expect(parseAdd('mets un Dome', null)).toMatchObject({ what: 'dome', count: 1 });
    expect(parseAdd('plus de ceci', 'hop')).toMatchObject({ what: 'hop' });
    expect(parseAdd('un parc pour 80 personnes', null)).toBeNull();
  });
  it('ajoute des postes de surveillance et des toboggans en respectant les règles', () => {
    const base = generatePark(site, { ...DEFAULT_PARAMS, capacity: 80, seed: 'ajouts' }).modules;
    const w = addToPark(site, base, DEFAULT_PARAMS, 'watch', 2);
    expect(w.added).toBe(2);
    expect(errors([...base.filter((m) => !w.removed.includes(m.uid)), ...w.modules])).toEqual([]);
    const s = addToPark(site, base, DEFAULT_PARAMS, 'slide', 2);
    expect(s.added).toBeGreaterThanOrEqual(1);
    expect(s.modules.some((m) => spec(m.type).role === 'terminal')).toBe(true);
    expect(errors([...base.filter((m) => !s.removed.includes(m.uid)), ...s.modules])).toEqual([]);
    expect(buildGraph([...base.filter((m) => !s.removed.includes(m.uid)), ...s.modules]).links.length).toBeGreaterThan(buildGraph(base).links.length);
  });
});
