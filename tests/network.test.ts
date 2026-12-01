import { describe, expect, it } from 'vitest';
import { DEFAULT_PARAMS, generatePark } from '../src/generator/generator';
import { computeStats, validate } from '../src/rules/validate';
import type { Project } from '../src/core/types';

describe('parcs en réseau', () => {
  const site = { length: 260, width: 160, depth: 3.5 } as Project['site'];
  it('plusieurs boucles reliées, sans erreur', () => {
    let multi = 0;
    for (let k = 0; k < 6; k++) {
      const r = generatePark(site, { ...DEFAULT_PARAMS, capacity: 120, seed: `reseau-${k}` });
      const pr: Project = { version: 1, name: '', site, audience: 'mixed', modules: r.modules };
      expect(validate(pr).filter((i) => i.level === 'error')).toEqual([]);
      const st = computeStats(pr);
      expect(st.loops).toBeGreaterThanOrEqual(1);
      if (st.loops >= 2) multi++;
    }
    expect(multi).toBeGreaterThanOrEqual(4);
  });
});
