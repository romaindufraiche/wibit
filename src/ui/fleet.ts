import { MODULES } from '../catalog/modules';
import {
  DEFAULT_USAGE,
  HORIZON_LABELS,
  INTENSITY_LABELS,
  LOG_LABELS,
  horizonOf,
  lifeHours,
  nextSeason,
  wearOf,
  type Intensity,
  STATUS_LABELS,
  ageYears,
  checkDue,
  fleetValue,
  newUnit,
  safeSpec,
  today,
  unitsFromModules,
  usableStock,
  type LogKind,
  type Unit,
  type UnitStatus,
} from '../core/fleet';
import type { Placed } from '../core/types';
import type { Store } from '../editor/store';
import { ACCESSORY_FACTOR, extendPark, generatePark, type GenParams } from '../generator/generator';
import { eur } from '../io/export';
import { track } from '../io/track';
import { account } from './account';
import { icon } from './icons';
import { esc, h, thumbs } from './panels';
import { parseInventory } from './season';

/*
 * « Mes modules » : bibliothèque des modules possédés par le client connecté, un passeport par
 * module (mise en service, statut, contrôles, réparations), et propositions construites à partir
 * de ces modules : réagencement sans achat, ou agencements avec un budget complémentaire.
 */

export interface FleetHost {
  store: Store;
  params: () => GenParams;
  toast: (msg: string) => void;
  /** Affiche des modules dans la scène (remplace le parc), avec un nom éventuel. */
  apply: (mods: Placed[], name?: string) => void;
  frame: () => void;
  login: () => void;
}

let units: Unit[] = [];
let loadedFor: number | null = null;
let filter: 'all' | 'service' | 'repair' | 'due' | 'replace' = 'all';
let extraBudget = 20000;
let proposals: Proposal[] = [];
let saveTimer = 0;

interface Proposal {
  title: string;
  desc: string;
  modules: Placed[];
  /** true : modules à ajouter au parc affiché ; false : nouvel agencement complet. */
  extend: boolean;
  bought: Record<string, number>;
  cost: number;
  capacity: number;
  stockUsed: number;
}

const countOf = (mods: Placed[]) => {
  const c: Record<string, number> = {};
  for (const m of mods) c[m.type] = (c[m.type] ?? 0) + 1;
  return c;
};
const fmtDate = (d: string | null) => (d ? new Date(`${d}T12:00:00Z`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const pct = (w: number) => `${Math.min(100, Math.round(w * 100))} %`;
/** À remplacer avant la prochaine saison ou la suivante. */
const toReplace = (u: Unit) => u.status !== 'retired' && ['now', 'next'].includes(horizonOf(wearOf(u)));
const wearBar = (w: number) => `<span class="wear-bar" title="Usure estimée ${pct(w)}"><i class="${w >= 0.85 ? 'hi' : w >= 0.6 ? 'mid' : ''}" style="width:${Math.min(100, Math.round(w * 100))}%"></i></span>`;
const capOf = (mods: Placed[]) => mods.reduce((a, m) => a + (safeSpec(m.type)?.role === 'watch' ? 0 : safeSpec(m.type)?.cap ?? 0), 0);

function save(host: FleetHost) {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    try {
      const r = await account.call<{ units: Unit[] }>('PUT', '/fleet', { units });
      units = r.units;
      track('fleet_update', { units: units.length });
    } catch (e) {
      host.toast(`Enregistrement impossible : ${(e as Error).message}`);
    }
  }, 400);
}

export function fleetFlyout(host: FleetHost, rerender: () => void): HTMLElement {
  if (!account.loggedIn) {
    const el = h(`<div><h3>Mes modules</h3>
      <div class="empty">Connectez-vous pour tenir la bibliothèque de vos modules : un passeport par module (mise en service, contrôles, réparations), et des propositions d'agencement à partir de ce que vous possédez déjà.</div>
      <div class="btn-row"><button class="btn primary" data-a="login">Se connecter / créer un compte</button></div></div>`);
    el.querySelector<HTMLElement>('[data-a=login]')!.onclick = host.login;
    return el;
  }
  if (loadedFor !== account.user!.id) {
    const el = h(`<div><h3>Mes modules</h3><div class="empty">Chargement…</div></div>`);
    account
      .call<{ units: Unit[] }>('GET', '/fleet')
      .then((r) => {
        units = r.units;
        loadedFor = account.user!.id;
        proposals = [];
        rerender();
      })
      .catch((e) => (el.querySelector('.empty')!.textContent = (e as Error).message));
    return el;
  }

  const active = units.filter((u) => u.status !== 'retired');
  const due = units.filter(checkDue).length;
  const repair = units.filter((u) => u.status === 'repair').length;
  const replace = units.filter(toReplace).length;
  const shown = units.filter((u) => (filter === 'all' ? true : filter === 'due' ? checkDue(u) : filter === 'replace' ? toReplace(u) : u.status === filter));
  const el = h(`<div class="fleet">
    <h3>Mes modules <span class="muted-inline">${active.length} module${active.length > 1 ? 's' : ''} · ${eur(fleetValue(units))}</span></h3>
    <div class="fleet-kpis">
      <button data-f="all" class="${filter === 'all' ? 'on' : ''}"><b>${units.length}</b><span>Tous</span></button>
      <button data-f="service" class="${filter === 'service' ? 'on' : ''}"><b>${units.filter((u) => u.status === 'service').length}</b><span>En service</span></button>
      <button data-f="repair" class="${filter === 'repair' ? 'on' : ''}"><b class="${repair ? 'warn' : ''}">${repair}</b><span>En réparation</span></button>
      <button data-f="due" class="${filter === 'due' ? 'on' : ''}"><b class="${due ? 'warn' : ''}">${due}</b><span>Contrôle à prévoir</span></button>
      <button data-f="replace" class="${filter === 'replace' ? 'on' : ''}" title="Usure : à remplacer avant la saison ${nextSeason()} ou ${nextSeason() + 1}"><b class="${replace ? 'warn' : ''}">${replace}</b><span>À remplacer</span></button>
    </div>
    <div class="fleet-list"></div>
    <details class="fleet-add" ${units.length ? '' : 'open'}><summary>${icon('plus', 15)} Ajouter des modules</summary>
      <div class="fields">
        <label class="field full">Module<select data-k="type"><option value="">Choisir…</option>${[...MODULES]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((m) => `<option value="${m.id}">${esc(m.name)}</option>`)
          .join('')}</select></label>
        <label class="field">Mise en service<input type="date" data-k="date" value="${today()}"></label>
        <label class="field">Quantité<input type="number" min="1" max="50" value="1" data-k="qty"></label>
      </div>
      <div class="btn-row">
        <button class="btn primary" data-a="add">Ajouter</button>
        <button class="btn" data-a="scene" title="Un passeport par module du parc affiché">Reprendre le parc affiché</button>
        <button class="btn" data-a="import" title="Fichier projet (.json) ou liste « module ; quantité » (.csv)">Importer…</button>
      </div>
    </details>
    ${units.length ? '<div class="btn-row"><button class="btn" data-a="csv">' + icon('download', 15) + ' Exporter les passeports (.csv)</button></div>' : ''}

    <h3 style="margin-top:20px">Propositions</h3>
    ${
      active.length
        ? `<div class="note">À partir de vos ${Object.values(usableStock(units)).reduce((a, n) => a + n, 0)} modules en service ou en stock, sur le plan d'eau affiché.</div>
      <button class="btn propose-btn" data-a="recompose">${icon('shuffle', 15)} Nouvel agencement avec mes modules, sans achat</button>
      <label class="field" style="margin-top:12px">Budget complémentaire (HT)
        <div class="range-row"><input type="range" min="5000" max="200000" step="5000" data-k="budget" value="${extraBudget}"><output>${eur(extraBudget)}</output></div></label>
      <button class="btn primary propose-btn" data-a="budget">Que puis-je ajouter avec ce budget ?</button>
      <div class="proposals"></div>`
        : '<div class="empty">Ajoutez vos modules pour recevoir des propositions d’agencement et d’extension.</div>'
    }
  </div>`);

  // ---- liste groupée par module
  const list = el.querySelector<HTMLElement>('.fleet-list')!;
  if (!units.length) list.appendChild(h('<div class="empty">Aucun module enregistré. Ajoutez-les un par un, reprenez le parc affiché ou importez votre inventaire.</div>'));
  else if (!shown.length) list.appendChild(h('<div class="empty">Aucun module dans cette catégorie.</div>'));
  const groups = new Map<string, Unit[]>();
  for (const u of shown) groups.set(u.type, [...(groups.get(u.type) ?? []), u]);
  for (const [type, us] of [...groups].sort((a, b) => (safeSpec(a[0])?.name ?? a[0]).localeCompare(safeSpec(b[0])?.name ?? b[0]))) {
    const s = safeSpec(type);
    const g = h(`<div class="fleet-group"><div class="fg-head">${thumbs.get(type) ? `<img alt="" src="${thumbs.get(type)}">` : '<span class="fg-noimg"></span>'}<b>${esc(s?.name ?? type)}</b><span>× ${us.length}</span></div></div>`);
    us.forEach((u, i) => {
      const age = ageYears(u);
      const w = wearOf(u);
      const wearTxt = u.status === 'retired' ? '' : ` · usure ${pct(w.wear)}${w.replaceYear ? ` · à remplacer pour ${w.replaceYear}` : ''}`;
      const row = h(`<button class="unit-row"><span class="dot st-${u.status}"></span><span class="grow"><b>${esc(u.serial || `N° ${i + 1}`)}</b><small>${u.commissioned ? `Mis en service le ${fmtDate(u.commissioned)}${age !== null ? ` · ${String(age).replace('.', ',')} an${age >= 2 ? 's' : ''}` : ''}` : 'Date de mise en service à renseigner'}${wearTxt}</small>${u.status === 'retired' ? '' : wearBar(w.wear)}</span>${checkDue(u) ? `<span class="due" title="Contrôle à prévoir">${icon('alert', 14)}</span>` : ''}${toReplace(u) ? `<span class="due" title="${HORIZON_LABELS[horizonOf(w)]}">${icon('rotr', 14)}</span>` : ''}<span class="st-label">${STATUS_LABELS[u.status]}</span></button>`);
      row.onclick = () => openPassport(host, u.id, rerender);
      g.appendChild(row);
    });
    list.appendChild(g);
  }

  // ---- filtres
  el.querySelectorAll<HTMLElement>('[data-f]').forEach((b) => {
    b.onclick = () => {
      filter = b.dataset.f as typeof filter;
      rerender();
    };
  });

  // ---- ajout
  const v = (k: string) => el.querySelector<HTMLInputElement>(`[data-k=${k}]`)!.value;
  el.querySelector<HTMLElement>('[data-a=add]')!.onclick = () => {
    const type = v('type');
    if (!type) return host.toast('Choisissez un module.');
    const qty = Math.max(1, Math.min(50, Number(v('qty')) || 1));
    for (let i = 0; i < qty; i++) units.push(newUnit(type, v('date') || null));
    save(host);
    host.toast(`${qty} × ${safeSpec(type)?.name} ajouté${qty > 1 ? 's' : ''} à votre bibliothèque`);
    rerender();
  };
  el.querySelector<HTMLElement>('[data-a=scene]')!.onclick = () => {
    const mods = host.store.project.modules;
    if (!mods.length) return host.toast('Le parc affiché est vide.');
    if (units.length && !confirm(`Ajouter ${mods.length} passeports (un par module du parc affiché) à votre bibliothèque ?`)) return;
    units.push(...unitsFromModules(mods, v('date') || null, host.store.project.name));
    save(host);
    host.toast(`${mods.length} modules ajoutés à votre bibliothèque`);
    rerender();
  };
  el.querySelector<HTMLElement>('[data-a=import]')!.onclick = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.csv,.txt';
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      try {
        const inv = parseInventory(await f.text());
        const n = Object.values(inv).reduce((a, b) => a + b, 0);
        if (!n) return host.toast('Aucun module reconnu dans ce fichier.');
        for (const [type, q] of Object.entries(inv)) for (let i = 0; i < q; i++) units.push(newUnit(type, v('date') || null));
        save(host);
        host.toast(`${n} modules importés`);
        rerender();
      } catch {
        host.toast('Fichier illisible.');
      }
    };
    input.click();
  };
  el.querySelector<HTMLElement>('[data-a=csv]')?.addEventListener('click', () => exportCsv());

  // ---- propositions
  const box = el.querySelector<HTMLElement>('.proposals');
  const range = el.querySelector<HTMLInputElement>('[data-k=budget]');
  if (range)
    range.oninput = () => {
      extraBudget = Number(range.value);
      (range.nextElementSibling as HTMLOutputElement).value = eur(extraBudget);
    };
  const drawProposals = () => {
    if (!box) return;
    box.innerHTML = '';
    proposals.forEach((p) => {
      const bought = Object.entries(p.bought).filter(([, n]) => n > 0);
      const card = h(`<div class="proposal">
        <b>${esc(p.title)}</b><span class="muted">${esc(p.desc)}</span>
        <div class="pr-figs"><span><b>${bought.reduce((a, [, n]) => a + n, 0)}</b> à acheter</span><span><b>${eur(p.cost)}</b> HT</span><span><b>${p.capacity}</b> places</span></div>
        ${bought.length ? `<div class="result-list">${bought.map(([id, n]) => `<span>${n} × ${esc(safeSpec(id)?.name ?? id)}</span>`).join('')}</div>` : '<div class="muted">Aucun achat : uniquement vos modules.</div>'}
        <button class="btn" data-a="show">${icon('cube', 15)} Afficher cet agencement</button>
      </div>`);
      card.querySelector<HTMLElement>('[data-a=show]')!.onclick = () => {
        if (p.extend) host.apply([...host.store.project.modules, ...p.modules.map((m) => ({ ...m, uid: '' }))]);
        else host.apply(p.modules, `${host.store.project.name.replace(/ — .*$/, '')} — ${p.title}`);
        host.frame();
        host.toast('Agencement affiché — Ctrl+Z pour revenir. Demandez votre devis pour les modules à ajouter.');
      };
      box.appendChild(card);
    });
  };
  drawProposals();
  const run = async (budget: number | undefined) => {
    if (!box) return;
    box.innerHTML = '<div class="empty">Calcul des agencements…</div>';
    await new Promise((r) => setTimeout(r, 30));
    const stock = usableStock(units);
    const owned = Object.values(stock).reduce((a, n) => a + n, 0);
    const site = host.store.project.site;
    const base = { ...host.params(), audience: host.store.project.audience };
    const out: Proposal[] = [];
    const boughtOf = (mods: Placed[], st: Record<string, number>) => {
      const c = countOf(mods);
      return Object.fromEntries(Object.entries(c).map(([id, n]) => [id, Math.max(0, n - (st[id] ?? 0))]));
    };
    // 1. garder le parc affiché et l'agrandir (si le parc affiché correspond à des modules possédés)
    const shown = host.store.project.modules;
    if (budget && shown.length) {
      const placed = countOf(shown);
      const spare: Record<string, number> = {};
      for (const [id, n] of Object.entries(stock)) if (n - (placed[id] ?? 0) > 0) spare[id] = n - (placed[id] ?? 0);
      const r = extendPark(site, shown, { ...base, budget, stock: Object.keys(spare).length ? spare : undefined });
      if (r?.modules.length)
        out.push({ title: 'Agrandir le parc actuel', desc: 'L’agencement affiché est conservé, les nouveaux modules s’y raccordent.', modules: r.modules, extend: true, bought: boughtOf(r.modules, spare), cost: r.spent * ACCESSORY_FACTOR, capacity: capOf([...shown, ...r.modules]), stockUsed: r.stockUsed });
      await new Promise((res) => setTimeout(res, 10));
    }
    // 2-3. nouveaux agencements : tous les modules possédés (+ budget éventuel)
    const variants = budget
      ? [
          { title: 'Nouvel agencement', seed: 'a', tweak: {} },
          { title: 'Nouvel agencement sportif', seed: 'b', tweak: { intensity: Math.min(5, base.intensity + 1) } },
        ]
      : [
          { title: 'Réagencement', seed: 'a', tweak: {} },
          { title: 'Réagencement (variante)', seed: 'b', tweak: {} },
        ];
    for (const vr of variants) {
      const r = generatePark(site, { ...base, ...vr.tweak, capacity: 2000, stock, budget, seed: `${base.seed}-fleet-${vr.seed}` });
      if (r.modules.length)
        out.push({
          title: vr.title,
          desc: budget ? `Vos ${r.stockUsed ?? 0} modules sur ${owned} réutilisés, complétés dans la limite du budget.` : `${r.stockUsed ?? 0} de vos ${owned} modules réutilisés, aucun achat.`,
          modules: r.modules,
          extend: false,
          bought: boughtOf(r.modules, stock),
          cost: (r.spent ?? 0) * ACCESSORY_FACTOR,
          capacity: capOf(r.modules),
          stockUsed: r.stockUsed ?? 0,
        });
      await new Promise((res) => setTimeout(res, 10));
    }
    proposals = out;
    track('fleet_propose', { budget: budget ?? 0, proposals: out.length });
    if (!out.length) box.innerHTML = '<div class="empty">Aucun agencement possible sur ce plan d’eau : agrandissez-le ou changez de site.</div>';
    else drawProposals();
  };
  el.querySelector<HTMLElement>('[data-a=recompose]')?.addEventListener('click', () => void run(undefined));
  el.querySelector<HTMLElement>('[data-a=budget]')?.addEventListener('click', () => void run(extraBudget));
  return el;
}

// ---------------------------------------------------------------- passeport

function openPassport(host: FleetHost, id: string, rerender: () => void) {
  const dlg = document.getElementById('passport-dialog') as HTMLDialogElement;
  const u = units.find((x) => x.id === id);
  if (!u) return;
  const s = safeSpec(u.type);
  const age = ageYears(u);
  const repairs = u.log.filter((e) => e.kind === 'repair');
  const spent = u.log.reduce((a, e) => a + e.cost, 0);
  const usage = u.usage ?? DEFAULT_USAGE;
  const w = wearOf(u);
  const hz = horizonOf(w);
  dlg.innerHTML = `
    <div class="dlg-head passport-head">
      ${thumbs.get(u.type) ? `<img alt="" src="${thumbs.get(u.type)}">` : ''}
      <div><h2>Passeport · ${esc(s?.name ?? u.type)}</h2><p>${s ? `${s.L} × ${s.W} m · ${s.H} m · ${s.cap} pers. · ${eur(s.price)} HT à neuf` : ''}</p></div>
    </div>
    <div class="dlg-body">
      <div class="pp-figs">
        <div><b>${age !== null ? String(age).replace('.', ',') : '—'}</b><span>ans de service</span></div>
        <div><b>${repairs.length}</b><span>réparation${repairs.length > 1 ? 's' : ''}</span></div>
        <div><b>${eur(spent)}</b><span>d'entretien</span></div>
        <div><b class="${checkDue(u) ? 'warn' : ''}">${fmtDate(u.nextCheck)}</b><span>prochain contrôle</span></div>
      </div>
      <div class="pp-wear">
        <div class="pp-wear-head"><b>${w.wear >= 1 ? 'Fin de vie atteinte' : `Usure estimée ${pct(w.wear)}`}</b><span class="${hz === 'now' || hz === 'next' ? 'warn' : 'muted'}">${u.status === 'retired' ? 'Module réformé' : w.replaceYear ? `Module neuf à prévoir pour la saison ${w.replaceYear} (${HORIZON_LABELS[hz].toLowerCase()})` : 'Renseignez la mise en service'}</span></div>
        ${wearBar(w.wear)}
        <small class="muted">${w.hours.toLocaleString('fr-FR')} h d'exploitation ${w.measured ? 'relevées' : 'estimées'} sur ${lifeHours(u.type).toLocaleString('fr-FR')} h de durée de vie de référence · ${w.perSeason.toLocaleString('fr-FR')} h par saison${repairs.length ? ` · chaque réparation compte pour 4 %` : ''}</small>
        <div class="fields" style="grid-template-columns:1fr 1fr 1.4fr;margin-top:10px">
          <label class="field">Jours d'ouverture / saison<input type="number" min="0" max="366" data-u="days" value="${usage.days}"></label>
          <label class="field">Heures / jour<input type="number" min="0" max="24" step="0.5" data-u="hours" value="${usage.hours}"></label>
          <label class="field">Fréquentation<select data-u="intensity">${(Object.keys(INTENSITY_LABELS) as Intensity[]).map((k) => `<option value="${k}" ${k === usage.intensity ? 'selected' : ''}>${INTENSITY_LABELS[k]}</option>`).join('')}</select></label>
        </div>
        <small class="muted">En fin de saison, ajoutez une ligne « Saison d'exploitation » avec les heures réelles : l'estimation s'appuie alors sur les relevés.</small>
      </div>
      <div class="fields" style="grid-template-columns:1fr 1fr">
        <label class="field">N° de série<input data-k="serial" value="${esc(u.serial)}" placeholder="Sur l'étiquette du module"></label>
        <label class="field">Statut<select data-k="status">${(Object.keys(STATUS_LABELS) as UnitStatus[]).map((k) => `<option value="${k}" ${k === u.status ? 'selected' : ''}>${STATUS_LABELS[k]}</option>`).join('')}</select></label>
        <label class="field">Mise en service<input type="date" data-k="commissioned" value="${u.commissioned ?? ''}"></label>
        <label class="field">Prochain contrôle<input type="date" data-k="nextCheck" value="${u.nextCheck ?? ''}"></label>
        <label class="field full">Emplacement<input data-k="location" value="${esc(u.location)}" placeholder="Site, parc, entrepôt…"></label>
        <label class="field full">Notes<textarea rows="2" data-k="notes">${esc(u.notes)}</textarea></label>
      </div>
      <h3 style="margin:16px 0 8px">Historique</h3>
      <ul class="pp-log">${
        [...u.log]
          .sort((a, b) => b.date.localeCompare(a.date))
          .map((e) => `<li><time>${fmtDate(e.date)}</time><b>${LOG_LABELS[e.kind]}</b>${e.hours ? ` · ${e.hours} h` : ''}${e.text ? ` · ${esc(e.text)}` : ''}${e.cost ? ` <span class="muted">· ${eur(e.cost)}</span>` : ''}</li>`)
          .join('') || '<li class="muted">Aucune intervention enregistrée.</li>'
      }</ul>
      <div class="pp-add">
        <input type="date" data-l="date" value="${today()}">
        <select data-l="kind">${(Object.keys(LOG_LABELS) as LogKind[]).filter((k) => k !== 'commissioning').map((k) => `<option value="${k}">${LOG_LABELS[k]}</option>`).join('')}</select>
        <input data-l="text" placeholder="Ex. couture reprise côté plot bleu">
        <input type="number" min="0" step="10" data-l="hours" placeholder="Heures" title="Heures d'utilisation de la saison">
        <input type="number" min="0" step="10" data-l="cost" placeholder="Coût €">
        <button class="btn" data-a="log">Ajouter</button>
      </div>
    </div>
    <div class="dlg-foot"><button class="btn danger" data-a="del">Supprimer</button><span class="spacer"></span><button class="btn" data-a="print">${icon('file', 15)} Imprimer</button><button class="btn" data-a="cancel">Fermer</button><button class="btn primary" data-a="save">Enregistrer</button></div>`;
  const q = <T extends HTMLElement>(sel: string) => dlg.querySelector<T>(sel)!;
  const collect = () => {
    const val = (k: string) => q<HTMLInputElement>(`[data-k=${k}]`).value;
    u.serial = val('serial').trim();
    u.status = val('status') as UnitStatus;
    u.commissioned = val('commissioned') || null;
    u.nextCheck = val('nextCheck') || null;
    u.location = val('location').trim();
    u.notes = val('notes').trim();
    const uv = (k: string) => q<HTMLInputElement>(`[data-u=${k}]`).value;
    u.usage = { days: Math.max(0, Math.min(366, Number(uv('days')) || 0)), hours: Math.max(0, Math.min(24, Number(uv('hours')) || 0)), intensity: uv('intensity') as Intensity };
  };
  const kindSel = q<HTMLSelectElement>('[data-l=kind]');
  kindSel.onchange = () => (q<HTMLInputElement>('[data-l=hours]').hidden = kindSel.value !== 'season');
  dlg.querySelectorAll<HTMLInputElement>('[data-u]').forEach((x) => {
    x.onchange = () => {
      collect();
      save(host);
      openPassport(host, id, rerender);
      rerender();
    };
  });
  q('[data-a=cancel]').onclick = () => dlg.close();
  q('[data-a=save]').onclick = () => {
    collect();
    save(host);
    dlg.close();
    rerender();
  };
  q('[data-a=log]').onclick = () => {
    collect();
    const l = (k: string) => q<HTMLInputElement>(`[data-l=${k}]`).value;
    const kind = l('kind') as LogKind;
    const hrs = Math.max(0, Math.round(Number(l('hours')) || 0));
    if (kind === 'season' && !hrs) return host.toast("Indiquez les heures d'utilisation de la saison.");
    u.log.push({ date: l('date') || today(), kind, text: l('text').trim(), cost: Math.max(0, Math.round(Number(l('cost')) || 0)), ...(kind === 'season' ? { hours: hrs } : {}) });
    // après un contrôle, le suivant est dans un an ; une réparation met le module en réparation s'il était en service
    if (kind === 'inspection') {
      const d = new Date(`${l('date') || today()}T12:00:00Z`);
      d.setUTCFullYear(d.getUTCFullYear() + 1);
      u.nextCheck = d.toISOString().slice(0, 10);
    }
    save(host);
    openPassport(host, id, rerender);
    rerender();
  };
  q('[data-a=del]').onclick = () => {
    if (!confirm('Supprimer ce passeport et son historique ?')) return;
    units = units.filter((x) => x.id !== id);
    save(host);
    dlg.close();
    rerender();
  };
  q('[data-a=print]').onclick = () => printPassport(u);
  if (!dlg.open) dlg.showModal();
}

function printPassport(u: Unit) {
  const s = safeSpec(u.type);
  const w = window.open('', '_blank');
  if (!w) return;
  w.document.write(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Passeport ${esc(s?.name ?? u.type)}</title>
    <style>body{font:14px/1.5 Inter,Arial,sans-serif;color:#0f172a;margin:32px}h1{color:#003865;margin:0}table{border-collapse:collapse;width:100%;margin-top:12px}td,th{border:1px solid #d1dae5;padding:6px 8px;text-align:left}th{background:#f1f5f9}.k{color:#64748b;width:200px}img{float:right;width:180px}</style></head><body>
    ${thumbs.get(u.type) ? `<img src="${thumbs.get(u.type)}">` : ''}
    <h1>Passeport du module</h1><h2 style="margin:4px 0 16px">${esc(s?.name ?? u.type)}</h2>
    <table>${[
      ['N° de série', u.serial || '—'],
      ['Statut', STATUS_LABELS[u.status]],
      ['Mise en service', fmtDate(u.commissioned)],
      ['Prochain contrôle', fmtDate(u.nextCheck)],
      ['Usure estimée', `${pct(wearOf(u).wear)} · ${wearOf(u).hours} h d'exploitation${wearOf(u).replaceYear ? ` · module neuf à prévoir pour ${wearOf(u).replaceYear}` : ''}`],
      ['Emplacement', u.location || '—'],
      ['Dimensions', s ? `${s.L} × ${s.W} × ${s.H} m · profondeur mini ${s.depth} m` : '—'],
      ['Notes', u.notes || '—'],
    ]
      .map(([k, v]) => `<tr><td class="k">${k}</td><td>${esc(v)}</td></tr>`)
      .join('')}</table>
    <h3 style="margin-top:24px">Historique</h3>
    <table><tr><th>Date</th><th>Intervention</th><th>Détail</th><th>Coût</th></tr>${[...u.log]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((e) => `<tr><td>${fmtDate(e.date)}</td><td>${LOG_LABELS[e.kind]}</td><td>${esc(e.text)}</td><td>${e.cost ? eur(e.cost) : ''}</td></tr>`)
      .join('')}</table>
    <script>window.onload=()=>window.print()</script></body></html>`);
  w.document.close();
}

function exportCsv() {
  const rows = [['Module', 'N° de série', 'Statut', 'Mise en service', 'Prochain contrôle', 'Emplacement', 'Interventions', 'Coût entretien (€)', 'Heures', 'Usure (%)', 'Remplacement (saison)', 'Notes']];
  for (const u of units)
    rows.push([safeSpec(u.type)?.name ?? u.type, u.serial, STATUS_LABELS[u.status], u.commissioned ?? '', u.nextCheck ?? '', u.location, String(u.log.length), String(u.log.reduce((a, e) => a + e.cost, 0)), String(wearOf(u).hours), String(Math.round(wearOf(u).wear * 100)), String(wearOf(u).replaceYear ?? ''), u.notes]);
  const csv = '﻿' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = 'passeports-modules.csv';
  a.click();
}

/** Réinitialise la bibliothèque en mémoire (déconnexion). */
export function resetFleet() {
  units = [];
  loadedFor = null;
  proposals = [];
}
