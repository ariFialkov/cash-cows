// DOM overlay: the start screen (cowboy portraits, shirt, horse, lasso tier),
// HUD, toasts, the stable storefront and the popup that floats above the
// rider (wrangle progress / offer deal / bull ride). Every amount shown is
// formatted by the bank from the session's currency.

import { ropeFor, cowsToUnlock } from '../game/economy.js';
import { oddsLabel } from '../game/rollerz.js';
import { COWBOYS, GARMENTS, PALETTE, playerOutfit } from '../entities/cowboyModel.js';
import { HORSE_TYPES, HORSE_SPECIES, RARITY, speciesStats, getSpecies } from '../game/horses.js';
import { cowboyPortrait } from './portraits.js';

const $ = (id) => document.getElementById(id);
// text from the server (currency symbols, error messages) going into HTML
export const esc = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const hex = (n) => '#' + n.toString(16).padStart(6, '0');
const icon = (id, cls = 'ico') => `<svg class="${cls}"><use href="#${id}"/></svg>`;

export class UI {
  constructor(profile, bank) {
    this.wallet = profile;
    this.bank = bank;
    this.onStart = null;
    this.onCustomize = null;   // (kind, index)
    this.onBetCycle = null;
    this.onMenu = null;
    this.onPreview = null;     // (speciesId) — stable card selected
    this.onBuy = null;         // (speciesId)
    this.onEquip = null;       // (speciesId)
    this.onStableClose = null;

    this.menuEl = $('menu');
    this.hudEl = $('hud');
    this.popupEl = $('rider-popup');
    this.popupInner = $('rp-inner');
    this.stableEl = $('stable');
    this.stableTab = 'light';
    this.previewId = null;

    this._buildPickers();
    this._buildStable();
    $('start-btn').addEventListener('click', () => this.onStart?.());
    $('bet-prev').addEventListener('click', () => this.onBetCycle?.(-1));
    $('bet-next').addEventListener('click', () => this.onBetCycle?.(1));
    $('menu-btn').addEventListener('click', () => this.onMenu?.());
    $('stable-btn').addEventListener('click', () => this.openStable());
    $('stable-close').addEventListener('click', () => this.closeStable());
    $('notice-btn').addEventListener('click', () => this._noticeAction?.());
  }

  // ---- start screen pickers ----
  _select(rowEl, cls, el) {
    rowEl.querySelectorAll('.' + cls).forEach((s) => s.classList.remove('sel'));
    el.classList.add('sel');
  }

  _cowboyCards() {
    const row = $('cowboy-picks');
    row.innerHTML = '';
    const sel = this.wallet.custom.cowboy;
    this._portraits = [];
    COWBOYS.forEach((cb, i) => {
      const el = document.createElement('button');
      el.className = 'cowboy-card' + (i === sel ? ' sel' : '');
      el.title = cb.name;
      el.innerHTML = `<img class="portrait pending" alt="${cb.name}" draggable="false"><span class="cc-name">${cb.name}</span><span class="cc-check">${icon('i-check')}</span>`;
      el.addEventListener('click', () => { this._select(row, 'cowboy-card', el); this.onCustomize?.('cowboy', i); });
      row.appendChild(el);
      this._portraits.push(el.querySelector('.portrait'));
    });
    this.refreshPortraits();
  }

  // (re)render the three portraits in the current outfit
  refreshPortraits() {
    const custom = this.wallet.custom.outfit;
    const token = (this._portraitToken = (this._portraitToken || 0) + 1);
    this._portraits.forEach((img, i) => {
      cowboyPortrait(i, playerOutfit(i, custom)).then((url) => {
        if (token !== this._portraitToken) return;
        img.src = url;
        img.classList.remove('pending');
      }).catch(() => {});
    });
  }

  // one swatch row per garment: "as painted" first, then the palette
  refreshOutfitRows() {
    const box = $('outfit-rows');
    box.innerHTML = '';
    const cowboy = COWBOYS[this.wallet.custom.cowboy];
    const custom = this.wallet.custom.outfit;
    for (const g of GARMENTS) {
      if (g.needsCoat && !cowboy.hasCoat) continue;
      const row = document.createElement('div');
      row.className = 'outfit-row';
      const label = document.createElement('span');
      label.className = 'outfit-label';
      label.textContent = g.name;
      row.appendChild(label);
      const sw = document.createElement('div');
      sw.className = 'swatch-row';
      const cur = custom[g.key] ?? -1;
      const add = (index, bg, title) => {
        const el = document.createElement('div');
        el.className = 'swatch' + (index < 0 ? ' orig' : '') + (index === cur ? ' sel' : '');
        el.style.background = bg;
        el.title = title;
        el.addEventListener('click', () => { this._select(sw, 'swatch', el); this.onCustomize?.('outfit', { part: g.key, index }); });
        sw.appendChild(el);
      };
      add(-1, 'repeating-linear-gradient(135deg, #6b4a2a 0 4px, #8a6a45 4px 8px)', 'As painted');
      PALETTE[g.key].forEach((c, i) => add(i, `radial-gradient(circle at 35% 30%, rgba(255,255,255,.35), transparent 45%), ${hex(c)}`, '#' + c.toString(16)));
      row.appendChild(sw);
      box.appendChild(row);
    }
  }

  // one lasso per amount the session offers (cheapest → dearest)
  refreshTiers() {
    const row = $('lasso-swatches');
    row.innerHTML = '';
    const amounts = this.bank.amounts;
    row.classList.toggle('many', amounts.length > 4);
    if (!amounts.length) {
      const st = this.bank.status, err = this.bank.lastError;
      row.innerHTML = `<div class="tier-wait${st === 'error' ? ' err' : ''}">${
        st === 'error' ? esc((err && err.message) || "Couldn't reach the bank.") : 'Opening your table&hellip;'}</div>`;
      return;
    }
    amounts.forEach((amount, i) => {
      const rope = ropeFor(i, amounts.length);
      const el = document.createElement('button');
      el.className = 'tier' + (amount === this.wallet.custom.bet ? ' sel' : '');
      el.style.color = hex(rope.color);
      el.title = `${rope.name} — ${this.bank.fmt(amount)} per throw`;
      el.innerHTML = `${icon('i-rope')}<span class="t-bet">${esc(this.bank.fmt(amount))}</span><span class="t-name">${rope.name}</span>`;
      el.addEventListener('click', () => { this._select(row, 'tier', el); this.onCustomize?.('bet', amount); });
      row.appendChild(el);
    });
    // a scrolling row keeps the chosen lasso in view
    const sel = row.querySelector('.tier.sel');
    if (sel && row.scrollWidth > row.clientWidth) row.scrollLeft = sel.offsetLeft - (row.clientWidth - sel.offsetWidth) / 2;
  }

  // the rope the current bet uses
  currentRope() {
    const amounts = this.bank.amounts;
    const i = Math.max(0, amounts.indexOf(this.wallet.custom.bet));
    return ropeFor(i, Math.max(1, amounts.length));
  }

  _buildPickers() {
    this._cowboyCards();
    this.refreshOutfitRows();
    this.refreshTiers();
    this.refreshHorseName();
  }

  // the horse card on the start screen: name, rarity, coat-coloured mark, stats
  refreshHorseName() {
    const sp = getSpecies(this.wallet.custom.horse);
    const r = RARITY[sp.rarity];
    $('horse-name').textContent = sp.name;
    const rar = $('horse-rarity');
    rar.textContent = r.label;
    rar.style.color = r.color;
    this._coatIcon($('horse-mini-ico'), sp);
    $('horse-mini-stats').innerHTML = this._statBars(speciesStats(sp));
  }

  _coatIcon(svg, sp) {
    svg.style.color = hex(sp.coat.base);
    svg.querySelector('use')?.setAttribute('href', '#i-horse');
    // the mane takes the mane colour: paint it via a CSS variable on the <use>
    svg.style.setProperty('--mane', hex(sp.coat.mane));
  }

  // ---- stable storefront ----
  _buildStable() {
    const tabs = $('stable-tabs');
    tabs.innerHTML = '';
    for (const [key, t] of Object.entries(HORSE_TYPES)) {
      const b = document.createElement('button');
      b.className = 'stable-tab';
      b.textContent = t.name;
      b.dataset.type = key;
      b.addEventListener('click', () => { this.stableTab = key; this.renderStable(); });
      tabs.appendChild(b);
    }
  }

  openStable() {
    this.stableTab = getSpecies(this.wallet.custom.horse).type;
    this.previewId = this.wallet.custom.horse;
    this.menuEl.classList.add('hidden');
    this.stableEl.classList.remove('hidden');
    this.renderStable();
  }

  closeStable() {
    this.stableEl.classList.add('hidden');
    this.menuEl.classList.remove('hidden');
    this.previewId = null;
    this.refreshHorseName();
    this.onStableClose?.();
  }

  get stableOpen() { return !this.stableEl.classList.contains('hidden'); }

  _statBars(stats, cls = 'stat') {
    const row = (label, v) => `<div class="${cls}">${label}<div class="bar"><div style="width:${Math.round(v * 100)}%"></div></div></div>`;
    return row('Speed', stats.speed) + row('Agility', stats.agility) + row('Handling', stats.handling);
  }

  renderStable() {
    const c = this.wallet.custom;
    $('stable-balance-value').textContent = `${c.wrangled} wrangled`;
    document.querySelectorAll('.stable-tab').forEach((b) => b.classList.toggle('sel', b.dataset.type === this.stableTab));

    const type = HORSE_TYPES[this.stableTab];
    $('stable-type').innerHTML = `<b>${type.name} horses</b> — ${type.blurb}<div class="type-stats">${this._statBars(type.stats)}</div>`;

    const grid = $('stable-grid');
    grid.innerHTML = '';
    for (const sp of HORSE_SPECIES.filter((s) => s.type === this.stableTab)) {
      const owned = c.owned.includes(sp.id);
      const equipped = c.horse === sp.id;
      const stats = speciesStats(sp);
      const r = RARITY[sp.rarity];
      const need = cowsToUnlock(sp.price);
      const canUnlock = c.wrangled >= need;
      const card = document.createElement('div');
      card.className = 'horse-card' + (equipped ? ' equipped' : '') + (this.previewId === sp.id ? ' previewing' : '');
      card.innerHTML = `
        <div class="card-top">
          <svg class="coat-ico" style="color:${hex(sp.coat.base)}"><use href="#i-horse"/></svg>
          <div class="card-name"><b>${sp.name}</b><span class="rarity" style="color:${r.color}">${r.label}</span></div>
          <div class="card-price ${owned ? 'owned' : ''}" title="Unlocks after ${need} cows wrangled">${owned ? (equipped ? 'EQUIPPED' : 'OWNED') : `${icon('i-cow')}${need}`}</div>
        </div>
        <div class="card-blurb">${sp.blurb}</div>
        <div class="card-stats">${this._statBars(stats)}</div>
        <div class="card-actions">
          ${owned
            ? (equipped ? '<button class="btn-equipped" disabled>Riding this horse</button>' : '<button class="btn-equip">EQUIP</button>')
            : `<button class="btn-buy" ${canUnlock ? '' : 'disabled'}>${canUnlock ? 'UNLOCK' : `WRANGLE ${need - c.wrangled} MORE`}</button>`}
        </div>`;
      card.addEventListener('click', () => {
        if (this.previewId !== sp.id) { this.previewId = sp.id; this.onPreview?.(sp.id); this.renderStable(); }
      });
      card.querySelector('.btn-buy')?.addEventListener('click', (e) => { e.stopPropagation(); this.onBuy?.(sp.id); });
      card.querySelector('.btn-equip')?.addEventListener('click', (e) => { e.stopPropagation(); this.onEquip?.(sp.id); });
      grid.appendChild(card);
    }
  }

  showMenu() {
    this.refreshBalance();
    this.menuEl.classList.remove('hidden', 'fading');
    this.hudEl.classList.add('hidden');
    this.hidePopup();
  }

  startGame() {
    this.menuEl.classList.add('fading');
    setTimeout(() => this.menuEl.classList.add('hidden'), 500);
    this.hudEl.classList.remove('hidden');
    this.refreshBalance();
    this.refreshBet();
  }

  refreshBalance() {
    const b = this.bank;
    const text = b.fmt(b.balance);
    $('balance-value').textContent = text;
    $('menu-balance-value').textContent = text;
    // a demo session plays for fun money: say so
    document.querySelectorAll('.demo-tag').forEach((el) => el.classList.toggle('hidden', b.mode !== 'demo'));
  }

  // RIDE OUT waits for the bank; a failed connect turns it into a retry
  refreshConnection() {
    const btn = $('start-btn');
    const label = btn.querySelector('span');
    const st = this.bank.status;
    btn.disabled = st === 'connecting' || st === 'ended' || st === 'idle';
    btn.classList.toggle('waiting', st !== 'ready');
    label.textContent = st === 'ready' ? 'RIDE OUT'
      : st === 'error' ? 'RETRY CONNECTION'
      : st === 'ended' ? 'SESSION ENDED'
      : 'CONNECTING…';
  }

  refreshBet() {
    const amount = this.wallet.custom.bet;
    $('bet-value').textContent = this.bank.fmt(amount);
    $('bet-rope-swatch').style.color = hex(this.currentRope().color);
    // a little bounce on the number so the change registers
    const body = $('bet-pill').querySelector('.bet-body');
    body.classList.remove('bump');
    void body.offsetWidth;
    body.classList.add('bump');
  }

  // a blocking message over everything (session over, connection lost)
  showNotice(title, body, button, action) {
    $('notice-title').textContent = title;
    $('notice-body').textContent = body;
    const btn = $('notice-btn');
    btn.textContent = button || '';
    btn.classList.toggle('hidden', !button);
    this._noticeAction = action || null;
    $('notice').classList.remove('hidden');
  }
  hideNotice() { $('notice').classList.add('hidden'); this._noticeAction = null; }

  toast(msg, cls = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + cls;
    el.innerHTML = msg;
    $('toast-stack').appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  // ---- rider popup ----
  showPopup(html) {
    this.popupInner.innerHTML = html;
    this.popupEl.classList.remove('hidden');
    return this.popupInner;
  }

  positionPopup(x, y, visible) {
    if (!visible) return;
    const pad = 8;
    const r = this.popupInner.getBoundingClientRect();
    const hw = r.width / 2;
    x = Math.round(Math.min(Math.max(x, hw + pad), window.innerWidth - hw - pad));
    y = Math.round(Math.max(y, r.height + pad + 4));
    // damp writes so buttons stay steady under a slowly-drifting camera
    if (this._px === undefined) { this._px = x; this._py = y; }
    this._px += (x - this._px) * 0.25;
    this._py += (y - this._py) * 0.25;
    const nx = Math.round(this._px), ny = Math.round(this._py);
    if (nx !== this._lx || ny !== this._ly) {
      this._lx = nx; this._ly = ny;
      this.popupEl.style.left = `${nx}px`;
      this.popupEl.style.top = `${ny}px`;
    }
  }

  hidePopup() {
    this.popupEl.classList.add('hidden');
    this.popupInner.innerHTML = '';
  }

  get popupVisible() {
    return !this.popupEl.classList.contains('hidden');
  }
}

// ---- popup templates ----
const pct = (p) => `${Math.round(p * 100)}%`;
export const tmpl = {
  // prizeLabel / sub are built from bank-formatted amounts and numbers only
  wrangle(prizeLabel, sub) {
    return `<div class="rp-title">Wrangling</div>
      <div class="rp-big">${prizeLabel}</div>
      <div class="rp-sub">${sub}</div>
      <div class="rp-bar"><div id="rp-progress"></div></div>`;
  },
  offer(bank, tier, amount) {
    return `<div class="rp-title">The Deal</div>
      <div class="rp-big">${oddsLabel(tier.odds)}</div>
      <div class="rp-sub">Risk ${esc(bank.fmt(amount))} to win ${esc(bank.fmt(Math.round(amount * tier.odds)))} &middot; ${pct(tier.p)} to hold</div>
      <div class="rp-row">
        <button class="rp-yes" id="rp-yes">TAKE IT</button>
        <button class="rp-no" id="rp-no">PASS</button>
      </div>`;
  },
  bull(bank, tier, amount, seconds) {
    return `<div class="rp-title">Bull ride &middot; ${oddsLabel(tier.odds)}</div>
      <div class="rp-big" id="rp-bull-val">0.0s</div>
      <div class="rp-sub">Hold on ${seconds}s to win ${esc(bank.fmt(Math.round(amount * tier.odds)))} &middot; ${pct(tier.p)} to hold</div>
      <div class="rp-bar"><div id="rp-progress"></div></div>`;
  },
  holdPct: pct,
};
