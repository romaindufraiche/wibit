import { APP_NAME } from '../brand';
import { MODULES, applyOverrides, spec } from '../catalog/modules';
import {
  DEFAULT_USAGE,
  HORIZON_LABELS,
  INTENSITY_LABELS,
  LOG_LABELS,
  STATUS_LABELS,
  ageYears,
  checkDue,
  fleetValue,
  horizonOf,
  lifeHours,
  newUnit,
  nextSeason,
  safeSpec,
  today,
  wearOf,
  type Intensity,
  type LogKind,
  type Unit,
  type UnitStatus,
} from '../core/fleet';
import { eur, num } from '../io/export';
import { loadRealModels } from '../models/glb';
import { renderThumbnails } from '../scene/thumbnails';
import { account } from '../ui/account';
import { LOGO, icon } from '../ui/icons';
import { parseInventory } from '../ui/season';

/*
 * Espace client (/compte) : pages de gestion à part entière, sans le moteur 3D.
 *   Tableau de bord · Mes parcs (projets, devis) · Mes modules (registre et passeports) ·
 *   Entretien (contrôles, renouvellements, historique) · Mon profil.
 * L'outil de conception reste à « / » ; un projet s'y ouvre avec /?park=ID.
 */

// ------------------------------------------------------------ types et état

type ParkStatus = 'draft' | 'quote_requested' | 'quote_sent' | 'won' | 'lost';
interface Park {
  id: number;
  name: string;
  status: ParkStatus;
  updated_at: string;
  created_at?: string;
  modules: number;
  stats?: { modules?: number; capacity?: number; total?: number; errors?: number; warnings?: number; types?: Record<string, number>; kind?: 'pool' | 'lake' };
  quote?: { requested_at?: string; message?: string; total?: number } | null;
}
type View = 'tableau' | 'parcs' | 'modules' | 'entretien' | 'profil';

const app = document.getElementById('app')!;
let view: View = 'tableau';
let parks: Park[] = [];
let units: Unit[] = [];
const thumbs = new Map<string, string>();

const PARK_STATUS: Record<ParkStatus, string> = {
  draft: 'Brouillon',
  quote_requested: 'Devis demandé',
  quote_sent: 'Devis reçu',
  won: 'Commandé',
  lost: 'Abandonné',
};
const UNIT_PILL: Record<UnitStatus, string> = { service: 's-won', repair: 's-quote_requested', stored: 's-projet', retired: 's-perdu' };

// ------------------------------------------------------------ utilitaires

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const h = (html: string) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild as HTMLElement;
};
const date = (d?: string | null) => (d ? new Date(d.length === 10 ? `${d}T12:00:00Z` : d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const days = (d: string) => Math.round((Date.parse(`${d}T12:00:00Z`) - Date.now()) / 864e5);
const modName = (id: string) => safeSpec(id)?.name ?? id;
const pct = (w: number) => `${Math.min(100, Math.round(w * 100))} %`;
const thumb = (id: string, size = 44) => `<span class="thumb" data-thumb="${esc(id)}" style="width:${size}px;height:${Math.round(size * 0.7)}px">${thumbs.get(id) ? `<img alt="" src="${thumbs.get(id)}">` : ''}</span>`;
const wearBar = (w: number) => `<span class="wear"><i class="${w >= 0.85 ? 'hi' : w >= 0.6 ? 'mid' : ''}" style="width:${Math.min(100, Math.round(w * 100))}%"></i></span>`;
const parkKind = (p: Park) => (p.stats?.kind === 'pool' ? 'Piscine' : 'Lac');
const maintenanceCost = (u: Unit) => u.log.reduce((a, e) => a + e.cost, 0);
const toReplace = (u: Unit) => u.status !== 'retired' && ['now', 'next'].includes(horizonOf(wearOf(u)));

function toast(msg: string) {
  const t = document.getElementById('toast')!;
  t.textContent = msg;
  t.hidden = false;
  clearTimeout((t as unknown as { _t: number })._t);
  (t as unknown as { _t: number })._t = window.setTimeout(() => (t.hidden = true), 3200);
}
function download(name: string, content: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name;
  a.click();
}
const csv = (rows: (string | number)[][]) => '﻿' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n');

/** Vignettes 3D des modules présents (rendues hors écran, puis injectées dans la page). */
function ensureThumbs(ids: string[]) {
  const missing = [...new Set(ids)].filter((id) => !thumbs.has(id) && safeSpec(id));
  if (!missing.length) return;
  for (const id of missing) thumbs.set(id, '');
  renderThumbnails(
    missing.map((id) => spec(id)),
    (id, url) => {
      thumbs.set(id, url);
      document.querySelectorAll<HTMLElement>(`[data-thumb="${id}"]`).forEach((el) => (el.innerHTML = `<img alt="" src="${url}">`));
    },
  );
}

// ------------------------------------------------------------ données

let saveTimer = 0;
function saveUnits() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    try {
      units = (await account.call<{ units: Unit[] }>('PUT', '/fleet', { units })).units;
    } catch (e) {
      toast(`Enregistrement impossible : ${(e as Error).message}`);
    }
  }, 300);
}
async function loadData() {
  const [p, f] = await Promise.all([account.call<{ parks: Park[] }>('GET', '/parks'), account.call<{ units: Unit[] }>('GET', '/fleet')]);
  parks = p.parks;
  units = f.units;
}

// ------------------------------------------------------------ cadre

function shell() {
  const u = account.user!;
  app.innerHTML = `
    <header class="top">
      <a class="mark" href="/" title="Ouvrir l'outil de conception"><span class="logo">${LOGO}</span><div>${APP_NAME}<br><small>Mon espace</small></div></a>
      <div class="spacer"></div>
      <span class="who">${esc(u.name || u.email)}${u.company ? ` · ${esc(u.company)}` : ''}</span>
      ${account.isAdmin ? `<a class="btn" href="/admin">${icon('chart', 16)} Administration</a>` : ''}
      <a class="btn" href="/">${icon('cube', 16)} Concevoir un parc</a>
      <button class="btn" data-a="logout">${icon('logout', 16)} Déconnexion</button>
    </header>
    <nav class="side"></nav>
    <main id="main"></main>`;
  app.querySelector<HTMLElement>('[data-a=logout]')!.onclick = () => {
    account.logout();
    location.href = '/';
  };
  renderNav();
}

function renderNav() {
  const nav = app.querySelector<HTMLElement>('.side')!;
  const alerts = units.filter((u) => checkDue(u) || toReplace(u)).length;
  const items: [View, string, string, number?][] = [
    ['tableau', 'home', 'Tableau de bord'],
    ['parcs', 'folder', 'Mes parcs', parks.length],
    ['modules', 'package', 'Mes modules', units.filter((u) => u.status !== 'retired').length],
    ['entretien', 'wrench', 'Entretien', alerts],
    ['profil', 'user', 'Mon profil'],
  ];
  nav.innerHTML = '';
  for (const [id, ic, label, badge] of items) {
    const b = h(`<button class="${view === id ? 'on' : ''}">${icon(ic, 18)}<span>${label}</span>${badge ? `<span class="badge ${id === 'entretien' ? 'warn' : ''}">${badge}</span>` : ''}</button>`);
    b.onclick = () => (location.hash = id);
    nav.appendChild(b);
  }
  nav.appendChild(h(`<div class="side-foot"><a href="/">${icon('cube', 16)} Outil de conception</a><a href="/catalogue">${icon('grid', 16)} Catalogue des modules</a></div>`));
}

function go() {
  const v = (location.hash.slice(1) || 'tableau') as View;
  view = ['tableau', 'parcs', 'modules', 'entretien', 'profil'].includes(v) ? v : 'tableau';
  renderNav();
  const main = document.getElementById('main')!;
  main.innerHTML = '';
  window.scrollTo(0, 0);
  if (view === 'tableau') renderDashboard(main);
  if (view === 'parcs') renderParks(main);
  if (view === 'modules') renderModules(main);
  if (view === 'entretien') renderMaintenance(main);
  if (view === 'profil') renderProfile(main);
}

function drawer(): { el: HTMLElement; close: () => void } {
  document.querySelector('.drawer-back')?.remove();
  document.querySelector('.drawer')?.remove();
  const back = h(`<div class="drawer-back"></div>`);
  const el = h(`<aside class="drawer"></aside>`);
  const close = () => {
    back.remove();
    el.remove();
  };
  back.onclick = close;
  document.body.append(back, el);
  return { el, close };
}

// ------------------------------------------------------------ tableau de bord

function renderDashboard(main: HTMLElement) {
  const u = account.user!;
  const active = units.filter((x) => x.status !== 'retired');
  const due = active.filter(checkDue);
  const repl = active.filter(toReplace);
  const quotes = parks.filter((p) => p.status === 'quote_requested' || p.status === 'quote_sent');
  const season = nextSeason();
  main.innerHTML = `
    <h1>Bonjour${u.name ? ` ${esc(u.name.split(' ')[0])}` : ''}</h1>
    <p class="sub">Vos projets de parcs, vos modules et leur entretien, au même endroit.</p>
    <div class="kpis">
      <div class="kpi"><span>Projets</span><b class="num">${parks.length}</b><small>${quotes.length} devis en cours · ${parks.filter((p) => p.status === 'won').length} commandé${parks.filter((p) => p.status === 'won').length > 1 ? 's' : ''}</small></div>
      <div class="kpi"><span>Modules possédés</span><b class="num">${active.length}</b><small>${eur(fleetValue(units))} à neuf</small></div>
      <div class="kpi ${due.length ? 'accent' : ''}"><span>Contrôles à prévoir</span><b class="num">${due.length}</b><small>en retard ou dans les 30 jours</small></div>
      <div class="kpi ${repl.length ? 'accent' : ''}"><span>À remplacer</span><b class="num">${repl.length}</b><small>pour la saison ${season} ou ${season + 1}</small></div>
    </div>
    <div class="two">
      <div class="card"><div class="card-head"><h2>Derniers projets</h2><a class="btn sm" href="#parcs">Tous les projets</a></div><div data-recent></div></div>
      <div class="card"><div class="card-head"><h2>À faire</h2></div><div data-todo></div></div>
    </div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h2>Actions rapides</h2></div>
      <div class="quick">
        <a href="/" class="q">${icon('plus', 22)}<b>Nouveau parc</b><span>Lac, piscine ou votre vrai plan d'eau</span></a>
        <a href="#modules" class="q" data-a="add">${icon('package', 22)}<b>Ajouter des modules</b><span>Un passeport par module possédé</span></a>
        <a href="/?panel=fleet" class="q">${icon('shuffle', 22)}<b>Réagencer mes modules</b><span>Nouveaux agencements, avec ou sans budget</span></a>
        <a href="/catalogue" class="q">${icon('grid', 22)}<b>Catalogue</b><span>Les modules en 2D et en 3D</span></a>
      </div>
    </div>`;
  const recent = main.querySelector<HTMLElement>('[data-recent]')!;
  if (!parks.length) recent.innerHTML = `<div class="empty">Aucun projet enregistré. <a href="/">Concevez votre premier parc</a>, puis enregistrez-le (Ctrl+S).</div>`;
  else
    recent.innerHTML = `<table class="compact"><tbody>${parks
      .slice(0, 5)
      .map((p) => `<tr><td><a class="strong" href="/?park=${p.id}">${esc(p.name)}</a><br><span class="muted">${parkKind(p)} · ${p.modules} modules · modifié le ${date(p.updated_at)}</span></td><td class="r num">${p.stats?.total ? eur(p.stats.total) : '—'}</td><td>${parkPill(p.status)}</td></tr>`)
      .join('')}</tbody></table>`;
  const todo = main.querySelector<HTMLElement>('[data-todo]')!;
  const items: string[] = [];
  for (const x of due.sort((a, b) => (a.nextCheck ?? '').localeCompare(b.nextCheck ?? '')).slice(0, 5)) {
    const d = days(x.nextCheck!);
    items.push(`<li class="${d < 0 ? 'late' : ''}">${icon('calendar', 16)}<span><b>Contrôle ${esc(modName(x.type))}</b>${x.serial ? ` · ${esc(x.serial)}` : ''}<br><span class="muted">${d < 0 ? `en retard de ${-d} j` : d === 0 ? "aujourd'hui" : `dans ${d} j`} · ${date(x.nextCheck)}</span></span></li>`);
  }
  if (repl.length) items.push(`<li>${icon('rotr', 16)}<span><b>${repl.length} module${repl.length > 1 ? 's' : ''} à remplacer</b><br><span class="muted">Usure estimée : à prévoir pour ${season} ou ${season + 1} · <a href="#entretien">voir le détail</a></span></span></li>`);
  for (const p of parks.filter((x) => x.status === 'draft' && (x.stats?.total ?? 0) > 0).slice(0, 2))
    items.push(`<li>${icon('file', 16)}<span><b>« ${esc(p.name)} »</b> sans devis<br><span class="muted">${eur(p.stats?.total ?? 0)} HT estimés · <a href="#parcs" data-quote="${p.id}">demander un devis</a></span></span></li>`);
  todo.innerHTML = items.length ? `<ul class="todo">${items.join('')}</ul>` : '<div class="empty">Rien à signaler pour le moment.</div>';
  todo.querySelectorAll<HTMLElement>('[data-quote]').forEach((a) => (a.onclick = (e) => (e.preventDefault(), requestQuote(parks.find((p) => p.id === Number(a.dataset.quote))!))));
  main.querySelector<HTMLElement>('[data-a=add]')!.onclick = (e) => {
    e.preventDefault();
    location.hash = 'modules';
    setTimeout(openAddUnits, 50);
  };
}

// ------------------------------------------------------------ mes parcs

const parkPill = (s: ParkStatus) => `<span class="pill s-${s}"><i></i>${PARK_STATUS[s]}</span>`;
let parkFilter: 'all' | ParkStatus = 'all';
let parkQuery = '';

function renderParks(main: HTMLElement) {
  main.innerHTML = `
    <h1>Mes parcs</h1><p class="sub">Vos projets enregistrés : ouvrez-les dans l'outil, demandez un devis, dupliquez une variante.</p>
    <div class="toolbar">
      <input type="search" placeholder="Rechercher un projet" value="${esc(parkQuery)}">
      <div class="chips"></div><span style="flex:1"></span>
      <button class="btn" data-a="csv">${icon('download', 15)} Exporter (.csv)</button>
      <a class="btn primary" href="/">${icon('plus', 15)} Nouveau parc</a>
    </div>
    <div data-list></div>`;
  const chips = main.querySelector<HTMLElement>('.chips')!;
  for (const [k, l] of [['all', 'Tous'], ...Object.entries(PARK_STATUS)] as [typeof parkFilter, string][]) {
    const n = k === 'all' ? parks.length : parks.filter((p) => p.status === k).length;
    if (k !== 'all' && !n) continue;
    const c = h(`<button class="chip ${parkFilter === k ? 'on' : ''}">${l} <small>${n}</small></button>`);
    c.onclick = () => {
      parkFilter = k;
      renderParks(main);
    };
    chips.appendChild(c);
  }
  const search = main.querySelector<HTMLInputElement>('input[type=search]')!;
  search.oninput = () => {
    parkQuery = search.value.trim().toLowerCase();
    draw();
  };
  main.querySelector<HTMLElement>('[data-a=csv]')!.onclick = () =>
    download(
      'mes-parcs.csv',
      csv([['Projet', 'Type', 'Modules', 'Capacité', 'Montant HT (€)', 'Statut', 'Créé le', 'Modifié le'], ...parks.map((p) => [p.name, parkKind(p), p.modules, p.stats?.capacity ?? '', p.stats?.total ?? '', PARK_STATUS[p.status], (p.created_at ?? '').slice(0, 10), p.updated_at.slice(0, 10)])]),
      'text/csv;charset=utf-8',
    );
  const list = main.querySelector<HTMLElement>('[data-list]')!;
  const draw = () => {
    const rows = parks.filter((p) => (parkFilter === 'all' || p.status === parkFilter) && (!parkQuery || p.name.toLowerCase().includes(parkQuery)));
    if (!parks.length) return void (list.innerHTML = `<div class="empty big">${icon('folder', 28)}<b>Aucun projet enregistré</b><span>Concevez un parc dans l'outil, puis enregistrez-le (Ctrl+S) : il apparaîtra ici.</span><a class="btn primary" href="/">Concevoir un parc</a></div>`);
    if (!rows.length) return void (list.innerHTML = '<div class="empty">Aucun projet ne correspond.</div>');
    const t = h(`<table><thead><tr><th>Projet</th><th class="r">Modules</th><th class="r">Capacité</th><th class="r">Montant HT</th><th>Statut</th><th>Modifié le</th><th></th></tr></thead><tbody></tbody></table>`);
    for (const p of rows) {
      const tr = h(`<tr class="clickable">
        <td><b>${esc(p.name)}</b><br><span class="muted">${parkKind(p)}${p.stats?.errors ? ` · <span class="warn">${p.stats.errors} point${p.stats.errors > 1 ? 's' : ''} de règles à corriger</span>` : ''}</span></td>
        <td class="r num">${p.modules}</td>
        <td class="r num">${p.stats?.capacity ? `${p.stats.capacity} pers.` : '—'}</td>
        <td class="r num">${p.stats?.total ? eur(p.stats.total) : '—'}</td>
        <td>${parkPill(p.status)}</td>
        <td>${date(p.updated_at)}</td>
        <td><div class="actions"><a class="btn sm primary" href="/?park=${p.id}">${icon('cube', 14)} Ouvrir</a></div></td>
      </tr>`);
      tr.onclick = (e) => {
        if (!(e.target as HTMLElement).closest('a,button')) openPark(p);
      };
      t.querySelector('tbody')!.appendChild(tr);
    }
    list.replaceChildren(t);
  };
  draw();
}

function openPark(p: Park) {
  const { el, close } = drawer();
  const types = Object.entries(p.stats?.types ?? {}).sort((a, b) => b[1] - a[1]);
  ensureThumbs(types.map(([id]) => id));
  el.innerHTML = `
    <div class="drawer-head"><div><h1>${esc(p.name)}</h1><p class="sub">${parkKind(p)} · créé le ${date(p.created_at)} · modifié le ${date(p.updated_at)}</p></div>${parkPill(p.status)}</div>
    <div class="kpis mini">
      <div class="kpi"><span>Modules</span><b class="num">${p.modules}</b></div>
      <div class="kpi"><span>Capacité</span><b class="num">${p.stats?.capacity ?? '—'}</b><small>personnes</small></div>
      <div class="kpi"><span>Montant estimé</span><b class="num">${p.stats?.total ? eur(p.stats.total) : '—'}</b><small>HT, produits à prévoir inclus</small></div>
      <div class="kpi"><span>Règles</span><b class="num ${p.stats?.errors ? 'warn' : ''}">${p.stats?.errors ? `${p.stats.errors} erreur${p.stats.errors > 1 ? 's' : ''}` : 'Conforme'}</b><small>${p.stats?.warnings ?? 0} alerte${(p.stats?.warnings ?? 0) > 1 ? 's' : ''}</small></div>
    </div>
    <div class="btn-row">
      <a class="btn primary" href="/?park=${p.id}">${icon('cube', 15)} Ouvrir dans l'outil</a>
      ${p.status === 'draft' ? `<button class="btn" data-a="quote">${icon('file', 15)} Demander un devis</button>` : ''}
      <button class="btn" data-a="rename">Renommer</button>
      <button class="btn" data-a="dup">${icon('copy', 15)} Dupliquer</button>
      <span style="flex:1"></span>
      <button class="btn danger" data-a="del">${icon('trash', 15)} Supprimer</button>
    </div>
    ${p.quote?.requested_at ? `<section><h2>Demande de devis</h2><p>Envoyée le ${date(p.quote.requested_at)}${p.quote.total ? ` · montant du devis : <b>${eur(p.quote.total)} HT</b>` : ''}</p>${p.quote.message ? `<blockquote>${esc(p.quote.message)}</blockquote>` : ''}</section>` : ''}
    <section><h2>Composition</h2>${
      types.length
        ? `<table class="compact"><thead><tr><th>Module</th><th class="r">Quantité</th><th class="r">Prix unitaire</th><th class="r">Total</th></tr></thead><tbody>${types
            .map(([id, n]) => `<tr><td><div class="mod">${thumb(id, 40)}<b>${esc(modName(id))}</b></div></td><td class="r num">${n}</td><td class="r num">${eur(safeSpec(id)?.price ?? 0)}</td><td class="r num">${eur((safeSpec(id)?.price ?? 0) * n)}</td></tr>`)
            .join('')}</tbody></table>`
        : '<div class="empty">Composition disponible après le prochain enregistrement du projet.</div>'
    }</section>`;
  el.querySelector<HTMLElement>('[data-a=quote]')?.addEventListener('click', () => requestQuote(p, close));
  el.querySelector<HTMLElement>('[data-a=rename]')!.onclick = async () => {
    const name = prompt('Nouveau nom du projet', p.name)?.trim();
    if (!name || name === p.name) return;
    try {
      await account.call('PATCH', `/parks/${p.id}`, { name });
      p.name = name;
      toast('Projet renommé');
      close();
      go();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  el.querySelector<HTMLElement>('[data-a=dup]')!.onclick = async () => {
    try {
      await account.call('POST', `/parks/${p.id}/duplicate`);
      await loadData();
      toast('Copie créée');
      close();
      go();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  el.querySelector<HTMLElement>('[data-a=del]')!.onclick = async () => {
    if (!confirm(`Supprimer définitivement « ${p.name} » ?`)) return;
    try {
      await account.call('DELETE', `/parks/${p.id}`);
      parks = parks.filter((x) => x.id !== p.id);
      toast('Projet supprimé');
      close();
      go();
    } catch (e) {
      toast((e as Error).message);
    }
  };
}

function requestQuote(p: Park, after?: () => void) {
  const dlg = document.getElementById('dlg') as HTMLDialogElement;
  dlg.innerHTML = `<div class="dlg-head"><h2>Demander un devis</h2><p>« ${esc(p.name)} » · ${p.modules} modules · ${p.stats?.total ? `${eur(p.stats.total)} HT estimés` : ''}</p></div>
    <div class="dlg-body"><label class="field">Votre message (facultatif)<textarea rows="4" placeholder="Date d'ouverture souhaitée, accès au site, contraintes…"></textarea></label>
    <p class="muted" style="margin:10px 0 0">Nos équipes vérifient l'implantation et vous envoient un devis personnalisé.</p></div>
    <div class="dlg-foot"><button class="btn" data-a="cancel">Annuler</button><button class="btn primary" data-a="send">Envoyer la demande</button></div>`;
  dlg.querySelector<HTMLElement>('[data-a=cancel]')!.onclick = () => dlg.close();
  dlg.querySelector<HTMLElement>('[data-a=send]')!.onclick = async () => {
    try {
      await account.call('POST', `/parks/${p.id}/quote-request`, { message: dlg.querySelector('textarea')!.value });
      p.status = 'quote_requested';
      dlg.close();
      toast('Demande de devis envoyée');
      after?.();
      go();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  dlg.showModal();
}

// ------------------------------------------------------------ mes modules

type UnitFilter = 'all' | UnitStatus | 'due' | 'replace';
let unitFilter: UnitFilter = 'all';
let unitQuery = '';
let groupBy: 'none' | 'type' | 'location' = 'type';
const checked = new Set<string>();

function renderModules(main: HTMLElement) {
  const active = units.filter((u) => u.status !== 'retired');
  const cost = units.reduce((a, u) => a + maintenanceCost(u), 0);
  ensureThumbs(units.map((u) => u.type));
  main.innerHTML = `
    <h1>Mes modules</h1><p class="sub">Le registre de vos modules : un passeport par module, avec sa mise en service, son usure, ses contrôles et ses réparations.</p>
    <div class="kpis six">
      <div class="kpi"><span>Modules</span><b class="num">${active.length}</b><small>${units.length - active.length} réformé${units.length - active.length > 1 ? 's' : ''}</small></div>
      <div class="kpi"><span>En service</span><b class="num">${units.filter((u) => u.status === 'service').length}</b></div>
      <div class="kpi"><span>En réparation</span><b class="num ${units.some((u) => u.status === 'repair') ? 'warn' : ''}">${units.filter((u) => u.status === 'repair').length}</b></div>
      <div class="kpi"><span>En stock</span><b class="num">${units.filter((u) => u.status === 'stored').length}</b></div>
      <div class="kpi"><span>Valeur à neuf</span><b class="num">${eur(fleetValue(units))}</b></div>
      <div class="kpi"><span>Entretien cumulé</span><b class="num">${eur(cost)}</b></div>
    </div>
    <div class="toolbar">
      <input type="search" placeholder="Module, n° de série, emplacement…" value="${esc(unitQuery)}">
      <div class="chips"></div><span style="flex:1"></span>
      <label class="inline">Regrouper <select data-k="group"><option value="type">par module</option><option value="location">par emplacement</option><option value="none">sans regroupement</option></select></label>
    </div>
    <div class="toolbar">
      <button class="btn primary" data-a="add">${icon('plus', 15)} Ajouter des modules</button>
      <button class="btn" data-a="import">Importer (.csv / .json)</button>
      <button class="btn" data-a="csv">${icon('download', 15)} Exporter le registre</button>
      <button class="btn" data-a="print">${icon('file', 15)} Imprimer le registre</button>
      <span style="flex:1"></span>
      <a class="btn" href="/?panel=fleet">${icon('shuffle', 15)} Propositions d'agencement</a>
    </div>
    <div class="bulk" hidden></div>
    <div data-list></div>`;
  const chips = main.querySelector<HTMLElement>('.chips')!;
  const counts: Record<UnitFilter, number> = {
    all: units.length,
    service: units.filter((u) => u.status === 'service').length,
    repair: units.filter((u) => u.status === 'repair').length,
    stored: units.filter((u) => u.status === 'stored').length,
    retired: units.filter((u) => u.status === 'retired').length,
    due: units.filter(checkDue).length,
    replace: units.filter(toReplace).length,
  };
  const labels: [UnitFilter, string][] = [['all', 'Tous'], ['service', 'En service'], ['repair', 'En réparation'], ['stored', 'En stock'], ['due', 'Contrôle à prévoir'], ['replace', 'À remplacer'], ['retired', 'Réformés']];
  for (const [k, l] of labels) {
    if (k !== 'all' && !counts[k]) continue;
    const c = h(`<button class="chip ${unitFilter === k ? 'on' : ''} ${(k === 'due' || k === 'replace') && counts[k] ? 'alert' : ''}">${l} <small>${counts[k]}</small></button>`);
    c.onclick = () => {
      unitFilter = k;
      renderModules(main);
    };
    chips.appendChild(c);
  }
  const sel = main.querySelector<HTMLSelectElement>('[data-k=group]')!;
  sel.value = groupBy;
  sel.onchange = () => {
    groupBy = sel.value as typeof groupBy;
    draw();
  };
  const search = main.querySelector<HTMLInputElement>('input[type=search]')!;
  search.oninput = () => {
    unitQuery = search.value.trim().toLowerCase();
    draw();
  };
  main.querySelector<HTMLElement>('[data-a=add]')!.onclick = openAddUnits;
  main.querySelector<HTMLElement>('[data-a=import]')!.onclick = importUnits;
  main.querySelector<HTMLElement>('[data-a=csv]')!.onclick = exportRegister;
  main.querySelector<HTMLElement>('[data-a=print]')!.onclick = printRegister;

  const list = main.querySelector<HTMLElement>('[data-list]')!;
  const bulk = main.querySelector<HTMLElement>('.bulk')!;
  const shown = () =>
    units.filter((u) => {
      if (unitFilter === 'due' ? !checkDue(u) : unitFilter === 'replace' ? !toReplace(u) : unitFilter !== 'all' && u.status !== unitFilter) return false;
      return !unitQuery || `${modName(u.type)} ${u.serial} ${u.location} ${u.notes}`.toLowerCase().includes(unitQuery);
    });
  const drawBulk = () => {
    const n = [...checked].filter((id) => units.some((u) => u.id === id)).length;
    bulk.hidden = !n;
    if (!n) return;
    bulk.innerHTML = `<b>${n} module${n > 1 ? 's' : ''} sélectionné${n > 1 ? 's' : ''}</b>
      <select data-b="status"><option value="">Changer le statut…</option>${(Object.keys(STATUS_LABELS) as UnitStatus[]).map((k) => `<option value="${k}">${STATUS_LABELS[k]}</option>`).join('')}</select>
      <button class="btn sm" data-b="inspect">${icon('check', 14)} Contrôle fait aujourd'hui</button>
      <button class="btn sm" data-b="location">Changer l'emplacement</button>
      <button class="btn sm danger" data-b="del">${icon('trash', 14)} Supprimer</button>
      <button class="btn sm" data-b="none">Désélectionner</button>`;
    const targets = () => units.filter((u) => checked.has(u.id));
    bulk.querySelector<HTMLSelectElement>('[data-b=status]')!.onchange = (e) => {
      const v = (e.target as HTMLSelectElement).value as UnitStatus;
      if (!v) return;
      for (const u of targets()) u.status = v;
      saveUnits();
      toast(`Statut mis à jour (${n})`);
      renderModules(main);
    };
    bulk.querySelector<HTMLElement>('[data-b=inspect]')!.onclick = () => {
      for (const u of targets()) addLog(u, { date: today(), kind: 'inspection', text: 'Contrôle', cost: 0 });
      saveUnits();
      toast(`Contrôle enregistré sur ${n} module${n > 1 ? 's' : ''}`);
      renderModules(main);
    };
    bulk.querySelector<HTMLElement>('[data-b=location]')!.onclick = () => {
      const loc = prompt('Nouvel emplacement (site, parc, entrepôt…)')?.trim();
      if (loc === undefined) return;
      for (const u of targets()) u.location = loc;
      saveUnits();
      renderModules(main);
    };
    bulk.querySelector<HTMLElement>('[data-b=del]')!.onclick = () => {
      if (!confirm(`Supprimer ${n} passeport${n > 1 ? 's' : ''} et leur historique ?`)) return;
      units = units.filter((u) => !checked.has(u.id));
      checked.clear();
      saveUnits();
      renderModules(main);
    };
    bulk.querySelector<HTMLElement>('[data-b=none]')!.onclick = () => {
      checked.clear();
      draw();
    };
  };
  const draw = () => {
    const rows = shown();
    if (!units.length) {
      list.innerHTML = `<div class="empty big">${icon('package', 28)}<b>Aucun module enregistré</b><span>Ajoutez les modules que vous possédez : vous suivrez leurs contrôles, réparations et usure, et l'outil vous proposera des agencements à partir d'eux.</span><button class="btn primary" data-a="add2">Ajouter des modules</button></div>`;
      list.querySelector<HTMLElement>('[data-a=add2]')!.onclick = openAddUnits;
      return drawBulk();
    }
    if (!rows.length) {
      list.innerHTML = '<div class="empty">Aucun module ne correspond.</div>';
      return drawBulk();
    }
    const groups = new Map<string, Unit[]>();
    for (const u of rows) {
      const k = groupBy === 'type' ? modName(u.type) : groupBy === 'location' ? u.location || 'Emplacement non renseigné' : '';
      groups.set(k, [...(groups.get(k) ?? []), u]);
    }
    const t = h(`<table class="register"><thead><tr><th class="cb"><input type="checkbox" data-all></th><th>Module</th><th>N° de série</th><th>Emplacement</th><th>Mise en service</th><th>Statut</th><th>Prochain contrôle</th><th>Usure</th><th>Remplacement</th><th class="r">Entretien</th></tr></thead><tbody></tbody></table>`);
    const tb = t.querySelector('tbody')!;
    for (const [g, us] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (groupBy !== 'none') {
        const value = us.filter((u) => u.status !== 'retired').reduce((a, u) => a + (safeSpec(u.type)?.price ?? 0), 0);
        tb.appendChild(h(`<tr class="group"><td colspan="10">${groupBy === 'type' ? thumb(us[0].type, 34) : icon('home', 16)}<b>${esc(g)}</b><span class="muted">× ${us.length}${value ? ` · ${eur(value)} à neuf` : ''}</span></td></tr>`));
      }
      for (const u of us) {
        const w = wearOf(u);
        const hz = horizonOf(w);
        const age = ageYears(u);
        const d = u.nextCheck ? days(u.nextCheck) : null;
        const tr = h(`<tr class="clickable ${u.status === 'retired' ? 'retired' : ''}">
          <td class="cb"><input type="checkbox" ${checked.has(u.id) ? 'checked' : ''}></td>
          <td><div class="mod">${groupBy === 'type' ? '' : thumb(u.type, 36)}<b>${esc(modName(u.type))}</b></div></td>
          <td class="num">${esc(u.serial || '—')}</td>
          <td>${esc(u.location || '—')}</td>
          <td>${date(u.commissioned)}${age !== null ? `<br><span class="muted">${num(age)} an${age >= 2 ? 's' : ''}</span>` : ''}</td>
          <td><span class="pill ${UNIT_PILL[u.status]}"><i></i>${STATUS_LABELS[u.status]}</span></td>
          <td class="${checkDue(u) ? (d !== null && d < 0 ? 'late' : 'warn') : ''}">${u.status === 'retired' ? '—' : date(u.nextCheck)}${checkDue(u) && d !== null ? `<br><span class="small">${d < 0 ? `en retard de ${-d} j` : `dans ${d} j`}</span>` : ''}</td>
          <td>${u.status === 'retired' ? '—' : `${wearBar(w.wear)}<span class="num small">${pct(w.wear)}</span>`}</td>
          <td class="${hz === 'now' ? 'late' : hz === 'next' ? 'warn' : ''}">${u.status === 'retired' || !w.replaceYear ? '—' : `Saison ${w.replaceYear}`}</td>
          <td class="r num">${maintenanceCost(u) ? eur(maintenanceCost(u)) : '—'}</td>
        </tr>`);
        const cb = tr.querySelector<HTMLInputElement>('input[type=checkbox]')!;
        cb.onclick = (e) => e.stopPropagation();
        cb.onchange = () => {
          if (cb.checked) checked.add(u.id);
          else checked.delete(u.id);
          drawBulk();
        };
        tr.onclick = () => openPassport(u, () => renderModules(main));
        tb.appendChild(tr);
      }
    }
    const all = t.querySelector<HTMLInputElement>('[data-all]')!;
    all.checked = rows.length > 0 && rows.every((u) => checked.has(u.id));
    all.onchange = () => {
      for (const u of rows) all.checked ? checked.add(u.id) : checked.delete(u.id);
      draw();
    };
    list.replaceChildren(t);
    drawBulk();
  };
  draw();
}

function addLog(u: Unit, e: Unit['log'][number]) {
  u.log.push(e);
  // un contrôle reporte le suivant d'un an
  if (e.kind === 'inspection') {
    const d = new Date(`${e.date}T12:00:00Z`);
    d.setUTCFullYear(d.getUTCFullYear() + 1);
    u.nextCheck = d.toISOString().slice(0, 10);
  }
}

function openAddUnits() {
  const dlg = document.getElementById('dlg') as HTMLDialogElement;
  dlg.innerHTML = `<div class="dlg-head"><h2>Ajouter des modules</h2><p>Un passeport est créé pour chaque module.</p></div>
    <div class="dlg-body"><div class="fields">
      <label class="field full">Module<select data-k="type"><option value="">Choisir…</option>${[...MODULES]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((m) => `<option value="${m.id}">${esc(m.name)} — ${m.L} × ${m.W} m</option>`)
        .join('')}</select></label>
      <label class="field">Quantité<input data-k="qty" type="number" min="1" max="100" value="1"></label>
      <label class="field">Mise en service<input data-k="date" type="date" value="${today()}"></label>
      <label class="field">Emplacement<input data-k="location" placeholder="Site, parc, entrepôt…"></label>
      <label class="field">Préfixe des n° de série<input data-k="serial" placeholder="Ex. WB-2026-"></label>
    </div></div>
    <div class="dlg-foot"><button class="btn" data-a="cancel">Annuler</button><button class="btn primary" data-a="ok">Ajouter</button></div>`;
  const v = (k: string) => dlg.querySelector<HTMLInputElement>(`[data-k=${k}]`)!.value.trim();
  dlg.querySelector<HTMLElement>('[data-a=cancel]')!.onclick = () => dlg.close();
  dlg.querySelector<HTMLElement>('[data-a=ok]')!.onclick = () => {
    if (!v('type')) return toast('Choisissez un module.');
    const qty = Math.max(1, Math.min(100, Number(v('qty')) || 1));
    for (let i = 0; i < qty; i++) units.push(newUnit(v('type'), v('date') || null, { location: v('location'), serial: v('serial') ? `${v('serial')}${String(i + 1).padStart(2, '0')}` : '' }));
    saveUnits();
    dlg.close();
    toast(`${qty} × ${modName(v('type'))} ajouté${qty > 1 ? 's' : ''}`);
    go();
  };
  dlg.showModal();
}

function importUnits() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.csv,.txt';
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    try {
      const inv = parseInventory(await f.text());
      const n = Object.values(inv).reduce((a, b) => a + b, 0);
      if (!n) return toast('Aucun module reconnu dans ce fichier.');
      for (const [type, q] of Object.entries(inv)) for (let i = 0; i < q; i++) units.push(newUnit(type, today()));
      saveUnits();
      toast(`${n} modules importés`);
      go();
    } catch {
      toast('Fichier illisible.');
    }
  };
  input.click();
}

function exportRegister() {
  const rows: (string | number)[][] = [['Module', 'N° de série', 'Statut', 'Emplacement', 'Mise en service', 'Prochain contrôle', 'Heures', 'Usure (%)', 'Remplacement (saison)', 'Interventions', 'Coût entretien (€)', 'Notes']];
  for (const u of units) {
    const w = wearOf(u);
    rows.push([modName(u.type), u.serial, STATUS_LABELS[u.status], u.location, u.commissioned ?? '', u.nextCheck ?? '', w.hours, Math.round(w.wear * 100), w.replaceYear ?? '', u.log.length, maintenanceCost(u), u.notes]);
  }
  download('registre-modules.csv', csv(rows), 'text/csv;charset=utf-8');
}

function printDoc(title: string, body: string) {
  const w = window.open('', '_blank');
  if (!w) return toast('Autorisez les fenêtres pop-up pour imprimer.');
  w.document.write(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(title)}</title>
    <style>body{font:12.5px/1.45 Inter,Arial,sans-serif;color:#0f172a;margin:28px}h1{color:#003865;margin:0 0 2px;font-size:22px}h2{color:#003865;font-size:14px;margin:22px 0 6px}p.s{color:#64748b;margin:0 0 14px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #d1dae5;padding:5px 7px;text-align:left;vertical-align:top}th{background:#f1f5f9}.r{text-align:right}img{float:right;width:170px}</style></head><body>${body}<script>window.onload=()=>window.print()</script></body></html>`);
  w.document.close();
}

function printRegister() {
  const u = account.user!;
  printDoc(
    'Registre des modules',
    `<h1>Registre des modules</h1><p class="s">${esc(u.company || u.name)} · ${units.length} modules · édité le ${date(today())}</p>
    <table><tr><th>Module</th><th>N° de série</th><th>Statut</th><th>Emplacement</th><th>Mise en service</th><th>Prochain contrôle</th><th class="r">Usure</th><th>Remplacement</th><th class="r">Entretien</th></tr>${units
      .map((x) => {
        const w = wearOf(x);
        return `<tr><td>${esc(modName(x.type))}</td><td>${esc(x.serial)}</td><td>${STATUS_LABELS[x.status]}</td><td>${esc(x.location)}</td><td>${date(x.commissioned)}</td><td>${date(x.nextCheck)}</td><td class="r">${pct(w.wear)}</td><td>${w.replaceYear ?? ''}</td><td class="r">${eur(maintenanceCost(x))}</td></tr>`;
      })
      .join('')}</table>`,
  );
}

function openPassport(u: Unit, refresh: () => void) {
  const { el, close } = drawer();
  const s = safeSpec(u.type);
  ensureThumbs([u.type]);
  const draw = () => {
    const w = wearOf(u);
    const hz = horizonOf(w);
    const usage = u.usage ?? DEFAULT_USAGE;
    const repairs = u.log.filter((e) => e.kind === 'repair').length;
    el.innerHTML = `
      <div class="drawer-head"><div class="mod big">${thumb(u.type, 110)}<div><h1>${esc(s?.name ?? u.type)}</h1><p class="sub">${s ? `${s.L} × ${s.W} m · hauteur ${s.H} m · profondeur mini ${s.depth} m · ${s.cap} pers. · ${eur(s.price)} HT à neuf` : ''}</p></div></div><span class="pill ${UNIT_PILL[u.status]}"><i></i>${STATUS_LABELS[u.status]}</span></div>
      <div class="kpis mini">
        <div class="kpi"><span>Âge</span><b class="num">${ageYears(u) !== null ? `${num(ageYears(u)!)} an${ageYears(u)! >= 2 ? 's' : ''}` : '—'}</b><small>mis en service le ${date(u.commissioned)}</small></div>
        <div class="kpi"><span>Exploitation</span><b class="num">${w.hours.toLocaleString('fr-FR')} h</b><small>${w.measured ? 'relevées' : 'estimées'} · ${w.perSeason.toLocaleString('fr-FR')} h / saison</small></div>
        <div class="kpi"><span>Entretien</span><b class="num">${eur(maintenanceCost(u))}</b><small>${repairs} réparation${repairs > 1 ? 's' : ''}</small></div>
        <div class="kpi ${checkDue(u) ? 'accent' : ''}"><span>Prochain contrôle</span><b class="num">${date(u.nextCheck)}</b></div>
      </div>
      <section class="wearbox">
        <div class="wb-head"><b>${w.wear >= 1 ? 'Fin de vie atteinte' : `Usure estimée ${pct(w.wear)}`}</b><span class="${hz === 'now' ? 'late' : hz === 'next' ? 'warn' : 'muted'}">${u.status === 'retired' ? 'Module réformé' : w.replaceYear ? `Module neuf à prévoir pour la saison ${w.replaceYear} — ${HORIZON_LABELS[hz].toLowerCase()}` : 'Renseignez la mise en service'}</span></div>
        <span class="wear big"><i class="${w.wear >= 0.85 ? 'hi' : w.wear >= 0.6 ? 'mid' : ''}" style="width:${Math.min(100, Math.round(w.wear * 100))}%"></i></span>
        <small class="muted">${w.hours.toLocaleString('fr-FR')} h sur ${lifeHours(u.type).toLocaleString('fr-FR')} h de durée de vie de référence ; chaque réparation compte pour 4 %.</small>
      </section>
      <section><h2>Fiche</h2><div class="fields three">
        <label class="field">N° de série<input data-k="serial" value="${esc(u.serial)}"></label>
        <label class="field">Statut<select data-k="status">${(Object.keys(STATUS_LABELS) as UnitStatus[]).map((k) => `<option value="${k}" ${k === u.status ? 'selected' : ''}>${STATUS_LABELS[k]}</option>`).join('')}</select></label>
        <label class="field">Emplacement<input data-k="location" value="${esc(u.location)}"></label>
        <label class="field">Mise en service<input type="date" data-k="commissioned" value="${u.commissioned ?? ''}"></label>
        <label class="field">Prochain contrôle<input type="date" data-k="nextCheck" value="${u.nextCheck ?? ''}"></label>
        <span></span>
        <label class="field">Jours d'ouverture / saison<input type="number" min="0" max="366" data-u="days" value="${usage.days}"></label>
        <label class="field">Heures / jour<input type="number" min="0" max="24" step="0.5" data-u="hours" value="${usage.hours}"></label>
        <label class="field">Fréquentation<select data-u="intensity">${(Object.keys(INTENSITY_LABELS) as Intensity[]).map((k) => `<option value="${k}" ${k === usage.intensity ? 'selected' : ''}>${INTENSITY_LABELS[k]}</option>`).join('')}</select></label>
        <label class="field full">Notes<textarea rows="2" data-k="notes">${esc(u.notes)}</textarea></label>
      </div></section>
      <section><h2>Historique</h2>
        <div class="add-log">
          <input type="date" data-l="date" value="${today()}">
          <select data-l="kind">${(Object.keys(LOG_LABELS) as LogKind[]).filter((k) => k !== 'commissioning').map((k) => `<option value="${k}">${LOG_LABELS[k]}</option>`).join('')}</select>
          <input data-l="text" placeholder="Détail : couture reprise, valve changée…">
          <input type="number" min="0" data-l="hours" placeholder="Heures">
          <input type="number" min="0" step="10" data-l="cost" placeholder="Coût €">
          <button class="btn primary sm" data-a="log">Ajouter</button>
        </div>
        <ul class="timeline">${
          [...u.log]
            .sort((a, b) => b.date.localeCompare(a.date))
            .map((e) => `<li class="k-${e.kind}"><time>${date(e.date)}</time><div><b>${LOG_LABELS[e.kind]}</b>${e.hours ? ` · ${e.hours} h` : ''}${e.text ? `<br>${esc(e.text)}` : ''}</div><span class="num">${e.cost ? eur(e.cost) : ''}</span></li>`)
            .join('') || '<li class="muted">Aucune intervention enregistrée.</li>'
        }</ul>
      </section>
      <div class="btn-row" style="margin-top:22px"><button class="btn" data-a="print">${icon('file', 15)} Imprimer le passeport</button><span style="flex:1"></span><button class="btn danger" data-a="del">${icon('trash', 15)} Supprimer</button></div>`;
    const q = <T extends HTMLElement>(sel: string) => el.querySelector<T>(sel)!;
    el.querySelectorAll<HTMLInputElement>('[data-k],[data-u]').forEach((inp) => {
      inp.onchange = () => {
        const val = (k: string) => q<HTMLInputElement>(`[data-k=${k}]`).value;
        const uv = (k: string) => q<HTMLInputElement>(`[data-u=${k}]`).value;
        u.serial = val('serial').trim();
        u.status = val('status') as UnitStatus;
        u.location = val('location').trim();
        u.commissioned = val('commissioned') || null;
        u.nextCheck = val('nextCheck') || null;
        u.notes = val('notes').trim();
        u.usage = { days: Math.max(0, Number(uv('days')) || 0), hours: Math.max(0, Math.min(24, Number(uv('hours')) || 0)), intensity: uv('intensity') as Intensity };
        saveUnits();
        draw();
        refresh();
      };
    });
    const kind = q<HTMLSelectElement>('[data-l=kind]');
    const hoursIn = q<HTMLInputElement>('[data-l=hours]');
    hoursIn.hidden = kind.value !== 'season';
    kind.onchange = () => (hoursIn.hidden = kind.value !== 'season');
    q('[data-a=log]').onclick = () => {
      const l = (k: string) => q<HTMLInputElement>(`[data-l=${k}]`).value;
      const k = l('kind') as LogKind;
      const hrs = Math.round(Number(l('hours')) || 0);
      if (k === 'season' && !hrs) return toast("Indiquez les heures d'utilisation de la saison.");
      addLog(u, { date: l('date') || today(), kind: k, text: l('text').trim(), cost: Math.max(0, Math.round(Number(l('cost')) || 0)), ...(k === 'season' ? { hours: hrs } : {}) });
      if (k === 'repair' && u.status === 'service') u.status = 'repair';
      saveUnits();
      draw();
      refresh();
    };
    q('[data-a=print]').onclick = () => {
      const w2 = wearOf(u);
      printDoc(
        `Passeport ${s?.name ?? u.type}`,
        `${thumbs.get(u.type) ? `<img src="${thumbs.get(u.type)}">` : ''}<h1>Passeport du module</h1><p class="s">${esc(s?.name ?? u.type)} · édité le ${date(today())}</p>
        <table>${[
          ['N° de série', u.serial || '—'],
          ['Statut', STATUS_LABELS[u.status]],
          ['Emplacement', u.location || '—'],
          ['Mise en service', date(u.commissioned)],
          ['Prochain contrôle', date(u.nextCheck)],
          ['Usure estimée', `${pct(w2.wear)} · ${w2.hours} h d'exploitation${w2.replaceYear ? ` · module neuf à prévoir pour ${w2.replaceYear}` : ''}`],
          ['Dimensions', s ? `${s.L} × ${s.W} × ${s.H} m · profondeur mini ${s.depth} m` : '—'],
          ['Notes', u.notes || '—'],
        ]
          .map(([k, v]) => `<tr><th style="width:190px">${k}</th><td>${esc(v)}</td></tr>`)
          .join('')}</table>
        <h2>Historique</h2><table><tr><th>Date</th><th>Intervention</th><th>Détail</th><th class="r">Coût</th></tr>${[...u.log]
          .sort((a, b) => a.date.localeCompare(b.date))
          .map((e) => `<tr><td>${date(e.date)}</td><td>${LOG_LABELS[e.kind]}${e.hours ? ` (${e.hours} h)` : ''}</td><td>${esc(e.text)}</td><td class="r">${e.cost ? eur(e.cost) : ''}</td></tr>`)
          .join('')}</table>`,
      );
    };
    q('[data-a=del]').onclick = () => {
      if (!confirm('Supprimer ce passeport et son historique ?')) return;
      units = units.filter((x) => x.id !== u.id);
      saveUnits();
      close();
      refresh();
    };
  };
  draw();
}

// ------------------------------------------------------------ entretien

function renderMaintenance(main: HTMLElement) {
  const active = units.filter((u) => u.status !== 'retired');
  const season = nextSeason();
  const horizonDate = new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10);
  const checks = active.filter((u) => u.nextCheck && u.nextCheck <= horizonDate).sort((a, b) => a.nextCheck!.localeCompare(b.nextCheck!));
  const bySeason = [season, season + 1, season + 2].map((y) => {
    const list = active.filter((u) => wearOf(u).replaceYear === y);
    const types = new Map<string, number>();
    for (const u of list) types.set(u.type, (types.get(u.type) ?? 0) + 1);
    return { y, list, types: [...types].sort((a, b) => b[1] - a[1]), budget: list.reduce((a, u) => a + (safeSpec(u.type)?.price ?? 0), 0) };
  });
  const logs = units.flatMap((u) => u.log.filter((e) => e.kind !== 'commissioning').map((e) => ({ u, e }))).sort((a, b) => b.e.date.localeCompare(a.e.date));
  const costByYear = new Map<string, number>();
  for (const { e } of logs) costByYear.set(e.date.slice(0, 4), (costByYear.get(e.date.slice(0, 4)) ?? 0) + e.cost);
  ensureThumbs(active.map((u) => u.type));
  main.innerHTML = `
    <h1>Entretien</h1><p class="sub">Contrôles à venir, renouvellements à budgéter et historique des interventions sur tous vos modules.</p>
    <div class="card"><div class="card-head"><h2>Contrôles des 12 prochains mois</h2><button class="btn sm" data-a="ics">${icon('calendar', 14)} Exporter (.csv)</button></div><div data-checks></div></div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h2>Renouvellements à prévoir</h2></div><div class="seasons">${bySeason
      .map(
        (s) => `<div class="season ${s.y === season && s.list.length ? 'now' : ''}"><span>Saison ${s.y}</span><b class="num">${s.list.length}</b><small>module${s.list.length > 1 ? 's' : ''} · ${eur(s.budget)} HT</small>${
          s.types.length ? `<ul>${s.types.map(([id, n]) => `<li>${n} × ${esc(modName(id))}</li>`).join('')}</ul>` : '<p class="muted">Aucun</p>'
        }</div>`,
      )
      .join('')}</div><p class="muted small" style="margin:10px 0 0">Estimation d'après l'ancienneté, l'utilisation déclarée ou relevée et les réparations. Les budgets sont aux prix catalogue actuels.</p></div>
    <div class="card" style="margin-top:16px"><div class="card-head"><h2>Historique des interventions</h2><span class="muted">${[...costByYear]
      .sort()
      .reverse()
      .slice(0, 4)
      .map(([y, c]) => `${y} : <b>${eur(c)}</b>`)
      .join(' · ')}</span></div><div data-logs></div></div>`;
  const ch = main.querySelector<HTMLElement>('[data-checks]')!;
  ch.innerHTML = checks.length
    ? `<table class="compact"><thead><tr><th>Date</th><th>Module</th><th>N° de série</th><th>Emplacement</th><th>Dernier contrôle</th><th></th></tr></thead><tbody>${checks
        .map((u) => {
          const d = days(u.nextCheck!);
          const last = [...u.log].filter((e) => e.kind === 'inspection').sort((a, b) => b.date.localeCompare(a.date))[0];
          return `<tr data-id="${u.id}" class="clickable"><td class="${d < 0 ? 'late' : d < 30 ? 'warn' : ''}"><b>${date(u.nextCheck)}</b><br><span class="small">${d < 0 ? `en retard de ${-d} j` : d === 0 ? "aujourd'hui" : `dans ${d} j`}</span></td><td><div class="mod">${thumb(u.type, 36)}<b>${esc(modName(u.type))}</b></div></td><td class="num">${esc(u.serial || '—')}</td><td>${esc(u.location || '—')}</td><td>${last ? date(last.date) : '—'}</td><td><button class="btn sm" data-done="${u.id}">${icon('check', 14)} Fait</button></td></tr>`;
        })
        .join('')}</tbody></table>`
    : '<div class="empty">Aucun contrôle prévu dans les 12 prochains mois.</div>';
  ch.querySelectorAll<HTMLElement>('[data-done]').forEach((b) => {
    b.onclick = (e) => {
      e.stopPropagation();
      const u = units.find((x) => x.id === b.dataset.done)!;
      addLog(u, { date: today(), kind: 'inspection', text: 'Contrôle', cost: 0 });
      saveUnits();
      toast(`Contrôle enregistré · prochain le ${date(u.nextCheck)}`);
      renderMaintenance(main);
    };
  });
  ch.querySelectorAll<HTMLElement>('tr[data-id]').forEach((tr) => (tr.onclick = () => openPassport(units.find((x) => x.id === tr.dataset.id)!, () => renderMaintenance(main))));
  main.querySelector<HTMLElement>('[data-a=ics]')!.onclick = () =>
    download('controles.csv', csv([['Date', 'Module', 'N° de série', 'Emplacement'], ...checks.map((u) => [u.nextCheck!, modName(u.type), u.serial, u.location])]), 'text/csv;charset=utf-8');
  const lg = main.querySelector<HTMLElement>('[data-logs]')!;
  lg.innerHTML = logs.length
    ? `<table class="compact"><thead><tr><th>Date</th><th>Intervention</th><th>Module</th><th>Détail</th><th class="r">Coût</th></tr></thead><tbody>${logs
        .slice(0, 200)
        .map(({ u, e }) => `<tr data-id="${u.id}" class="clickable"><td>${date(e.date)}</td><td><span class="kind k-${e.kind}">${LOG_LABELS[e.kind]}</span>${e.hours ? ` <span class="muted">${e.hours} h</span>` : ''}</td><td>${esc(modName(u.type))}${u.serial ? ` <span class="muted">${esc(u.serial)}</span>` : ''}</td><td>${esc(e.text)}</td><td class="r num">${e.cost ? eur(e.cost) : ''}</td></tr>`)
        .join('')}</tbody></table>`
    : '<div class="empty">Aucune intervention enregistrée.</div>';
  lg.querySelectorAll<HTMLElement>('tr[data-id]').forEach((tr) => (tr.onclick = () => openPassport(units.find((x) => x.id === tr.dataset.id)!, () => renderMaintenance(main))));
}

// ------------------------------------------------------------ profil

function renderProfile(main: HTMLElement) {
  const u = account.user! as typeof account.user & { created_at?: string | null };
  main.innerHTML = `
    <h1>Mon profil</h1><p class="sub">Vos coordonnées servent à vos devis et au suivi de vos projets par nos équipes.</p>
    <div class="two">
      <div class="card"><h2>Coordonnées</h2><div class="fields">
        <label class="field full">E-mail<input value="${esc(u!.email)}" disabled></label>
        <label class="field full">Nom<input data-k="name" value="${esc(u!.name ?? '')}" autocomplete="name"></label>
        <label class="field full">Société / site<input data-k="company" value="${esc(u!.company ?? '')}" autocomplete="organization"></label>
        <label class="field full">Téléphone<input data-k="phone" type="tel" value="${esc(u!.phone ?? '')}" autocomplete="tel"></label>
      </div><div class="btn-row"><button class="btn primary" data-a="save">Enregistrer</button></div></div>
      <div class="card"><h2>Mot de passe</h2><div class="fields">
        <label class="field full">Mot de passe actuel<input data-k="password" type="password" autocomplete="current-password"></label>
        <label class="field full">Nouveau mot de passe<input data-k="newPassword" type="password" autocomplete="new-password" placeholder="8 caractères minimum"></label>
      </div><div class="btn-row"><button class="btn" data-a="pw">Changer le mot de passe</button></div>
      <h2 style="margin-top:24px">Compte</h2>
      <p>Inscrit le ${date(u!.created_at ?? null)} · ${parks.length} projet${parks.length > 1 ? 's' : ''} · ${units.length} module${units.length > 1 ? 's' : ''}</p>
      <div class="btn-row"><button class="btn" data-a="export">${icon('download', 15)} Télécharger mes données (.json)</button><button class="btn" data-a="logout">${icon('logout', 15)} Se déconnecter</button></div></div>
    </div>`;
  const v = (k: string) => main.querySelector<HTMLInputElement>(`[data-k=${k}]`)!.value;
  main.querySelector<HTMLElement>('[data-a=save]')!.onclick = async () => {
    try {
      await account.updateProfile({ name: v('name').trim(), company: v('company').trim(), phone: v('phone').trim() });
      toast('Profil enregistré');
      shell();
      go();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  main.querySelector<HTMLElement>('[data-a=pw]')!.onclick = async () => {
    try {
      await account.updateProfile({ password: v('password'), newPassword: v('newPassword') });
      main.querySelectorAll<HTMLInputElement>('input[type=password]').forEach((i) => (i.value = ''));
      toast('Mot de passe changé');
    } catch (e) {
      toast((e as Error).message);
    }
  };
  main.querySelector<HTMLElement>('[data-a=export]')!.onclick = () => download('mes-donnees-parkcraft.json', JSON.stringify({ profil: account.user, projets: parks, modules: units }, null, 2), 'application/json');
  main.querySelector<HTMLElement>('[data-a=logout]')!.onclick = () => {
    account.logout();
    location.href = '/';
  };
}

// ------------------------------------------------------------ connexion

function loginScreen(err = '') {
  let mode: 'login' | 'register' = 'login';
  const draw = (e = err) => {
    app.innerHTML = `<div class="login"><form>
      <div style="display:flex;align-items:center;gap:10px"><span style="width:40px;height:40px;display:grid;place-items:center;background:#c8d400;color:#003865;border-radius:4px">${LOGO.replace('<svg', '<svg width="28" height="28"')}</span><div><b>${APP_NAME}</b><br><span class="muted">Mon espace</span></div></div>
      <h1>${mode === 'login' ? 'Connexion' : 'Créer un compte'}</h1>
      ${mode === 'register' ? '<label class="field">Nom<input name="name" required autocomplete="name"></label><label class="field">Société / site<input name="company" autocomplete="organization"></label><label class="field">Téléphone<input name="phone" type="tel" autocomplete="tel"></label>' : ''}
      <label class="field">E-mail<input name="email" type="email" required autocomplete="email"></label>
      <label class="field">Mot de passe<input name="password" type="password" required minlength="8" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}"></label>
      ${e ? `<div class="err">${esc(e)}</div>` : ''}
      <button class="btn primary" type="submit">${mode === 'login' ? 'Se connecter' : 'Créer mon compte'}</button>
      <button class="link" type="button" data-a="switch">${mode === 'login' ? 'Pas encore de compte ? Créer un compte' : "J'ai déjà un compte"}</button>
      <a class="link" href="/">Revenir à l'outil de conception</a>
    </form></div>`;
    const form = app.querySelector('form')!;
    app.querySelector<HTMLElement>('[data-a=switch]')!.onclick = () => {
      mode = mode === 'login' ? 'register' : 'login';
      draw('');
    };
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const g = (k: string) => String(fd.get(k) ?? '');
      try {
        await account.auth(mode, g('email'), g('password'), { name: g('name'), company: g('company'), phone: g('phone') });
        void start();
      } catch (er) {
        draw((er as Error).message);
      }
    };
  };
  draw();
}

// ------------------------------------------------------------ démarrage

async function start() {
  document.title = `${APP_NAME} — Mon espace`;
  if (!account.loggedIn) return loginScreen();
  await account.refresh();
  if (!account.loggedIn) return loginScreen();
  try {
    const r = await fetch('/api/catalog').then((x) => x.json());
    if (r?.overrides) applyOverrides(r.overrides);
  } catch {
    /* catalogue par défaut */
  }
  app.innerHTML = '<main style="margin:80px auto;text-align:center" class="muted">Chargement…</main>';
  try {
    await loadData();
  } catch (e) {
    return loginScreen((e as Error).message);
  }
  shell();
  go();
  // vignettes : modèles réalistes s'il y en a, puis rendus procéduraux
  void loadRealModels((id) => MODULES.find((m) => m.id === id) ?? null, () => {
    for (const id of [...thumbs.keys()]) thumbs.delete(id);
    go();
  });
}
window.addEventListener('hashchange', () => account.loggedIn && go());
void start();
