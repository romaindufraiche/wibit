import { describe, expect, it } from 'vitest';
import { horizonOf, lifeHours, newUnit, nextSeason, wearOf } from '../src/core/fleet';

const now = new Date('2026-11-28T12:00:00Z');

describe('usure des modules', () => {
  it('prochaine saison : année suivante dès mai', () => {
    expect(nextSeason(new Date('2026-03-01T12:00:00Z'))).toBe(2026);
    expect(nextSeason(now)).toBe(2027);
  });
  it('un module neuf est loin du remplacement', () => {
    const u = newUnit('slide', '2026-06-01');
    const w = wearOf(u, now);
    expect(w.wear).toBeGreaterThan(0);
    expect(w.wear).toBeLessThan(0.3);
    expect(horizonOf(w, now)).toBe('later');
  });
  it('un toboggan de 2021 très fréquenté est à remplacer pour la prochaine saison', () => {
    const u = newUnit('slide', '2021-05-10', { usage: { days: 120, hours: 8, intensity: 'high' } });
    const w = wearOf(u, now);
    expect(w.wear).toBeGreaterThan(0.9);
    expect(horizonOf(w, now)).toBe('now');
    expect(w.replaceYear).toBe(2027);
  });
  it('les saisons relevées et les réparations priment sur l’estimation', () => {
    const u = newUnit('junction', '2020-05-10');
    u.log.push({ date: '2025-09-30', kind: 'season', text: '', cost: 0, hours: 300 }, { date: '2025-07-01', kind: 'repair', text: '', cost: 100 });
    const w = wearOf(u, now);
    expect(w.measured).toBe(true);
    expect(w.hours).toBe(300);
    expect(w.wear).toBeCloseTo(300 / lifeHours('junction') + 0.04, 5);
  });
  it('les jonctions durent plus que les toboggans', () => {
    expect(lifeHours('junction')).toBeGreaterThan(lifeHours('slide'));
  });
});
