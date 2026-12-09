// Cash Cows — main game orchestration: renderer, camera, game states,
// throw/hook logic and the bet flows. Every bet is a Rollerz SDK Pick One
// round played through the bank (game/rollerz.js): the rope lands → play()
// decides the round on the server → the fight plays that result out →
// Ragency gets the shown win → collect() pays it.

import './style.css';
import * as THREE from 'three';
import { World, RANGE_HALF } from './world/world.js';
import { Player } from './entities/horse.js';
import { Herd } from './entities/herd.js';
import { Bots } from './entities/bots.js';
import { Lasso } from './lasso/lasso.js';
import { Effects } from './core/effects.js';
import { sfx } from './core/sfx.js';
import { Input } from './input/input.js';
import { UI, tmpl, esc } from './ui/ui.js';
import { Minimap } from './ui/minimap.js';
import { getSpecies, speciesStats, movementParams } from './game/horses.js';
import { loadHorseType, SkinnedHorseRider } from './entities/horseModel.js';
import { loadCowboy, SkinnedCowboy, playerOutfit } from './entities/cowboyModel.js';
import { COWBOY_COLORS } from './entities/horse.js';
import { Profile, wrangleDuration, drawOfferTierFrac, cowsToUnlock, BULL_RIDE_SECONDS } from './game/economy.js';
import { Bank, classify, oddsLabel } from './game/rollerz.js';

// ---------------------------------------------------------------------------

const canvas = document.getElementById('game-canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 2000);

const profile = new Profile();   // the player's saved look; no money in it
const bank = new Bank();         // the Rollerz session: balance, bets, payouts
// ?seed=N pins the range layout (handy for comparing builds); otherwise a fresh valley each session
const urlSeed = parseInt(new URLSearchParams(location.search).get('seed'), 10);
// phones and small machines get a thinner grass carpet, fewer backdrop trees and a smaller shadow map
const lowEnd = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent) || (navigator.hardwareConcurrency || 8) <= 4;
const urlQuality = new URLSearchParams(location.search).get('quality');   // ?quality=low|high overrides
const world = new World(scene, Number.isFinite(urlSeed) ? urlSeed >>> 0 : (Math.random() * 0xffffffff) >>> 0, { quality: urlQuality || (lowEnd ? 'low' : 'high') });
const player = new Player(scene, world);
const herd = new Herd(scene, world);
const lasso = new Lasso(scene, world);
const effects = new Effects(scene);
const ui = new UI(profile, bank);
const minimap = new Minimap();
const input = new Input(canvas);

// ---- floating win tags above cows caught by bot cowboys ----
const floaters = [];
function spawnFloater(worldPos, text, big) {
  const el = document.createElement('div');
  el.className = 'floater' + (big ? ' big' : '');
  el.textContent = text;
  document.getElementById('hud').appendChild(el);
  floaters.push({ el, pos: worldPos.clone().add(new THREE.Vector3(0, 1.7, 0)), age: 0 });
}

function updateFloaters(dt) {
  for (let i = floaters.length - 1; i >= 0; i--) {
    const f = floaters[i];
    f.age += dt;
    f.pos.y += dt * 0.55;
    if (f.age > 2.8) { f.el.remove(); floaters.splice(i, 1); continue; }
    _proj.copy(f.pos).project(camera);
    let x = (_proj.x * 0.5 + 0.5) * window.innerWidth;
    let y = (-_proj.y * 0.5 + 0.5) * window.innerHeight;
    // only shown while the spot is actually in frame
    const visible = _proj.z < 1 && x > -20 && x < window.innerWidth + 20 && y > -20 && y < window.innerHeight + 20;
    f.el.style.display = visible ? '' : 'none';
    if (visible) {
      // keep the pill fully readable when the catch is near a screen edge
      x = Math.min(Math.max(x, 70), window.innerWidth - 70);
      y = Math.min(Math.max(y, 44), window.innerHeight - 14);
      f.el.style.left = `${x}px`;
      f.el.style.top = `${y}px`;
      f.el.style.opacity = f.age > 2 ? String(1 - (f.age - 2) / 0.8) : '1';
    }
  }
}

// rival cowboys working the same range: scenery only (no bets, no amounts)
const bots = new Bots(scene, world, (bot, cowPos) => {
  spawnFloater(cowPos, `${bot.name} roped one!`, false);
});

let state = 'menu';            // menu | transition | playing
let wrangle = null;            // active bet flow
let transT = 0;
const transFrom = new THREE.Vector3();
const transLook = new THREE.Vector3();

// the camera sits 44° above the horizon at a standstill and eases down toward
// 24° at a gallop (widening a touch), so the horizon, the ridges and the
// valley open up ahead as you ride
const CAM_DIST = 16.1;
const CAM_PITCH_IDLE = 44 * Math.PI / 180, CAM_PITCH_RUN = 24 * Math.PI / 180;
const CAM_FOV_IDLE = 50, CAM_FOV_RUN = 55;
const CAM_OFFSET = new THREE.Vector3(0, Math.sin(CAM_PITCH_IDLE) * CAM_DIST, Math.cos(CAM_PITCH_IDLE) * CAM_DIST);
let camRun = 0;
let menuOffset = false;
const camLook = new THREE.Vector3();

function applyCustomization() {
  player.rig.setColors(0, profile.custom.shirt);
  lasso.setColor(ui.currentRope().color);
  ui.refreshBet();
}
applyCustomization();
ui.showMenu();

// ---------------------------------------------------------------------------
// The bank: connect on load; RIDE OUT waits for it.

bank.onMute = (muted) => sfx.setMuted(muted);
bank.onClosed = () => {
  stopPlay();
  ui.showNotice('Game closed', 'This game was closed by the platform.', null);
};
bank.subscribe(() => {
  ui.refreshBalance();
  ui.refreshConnection();
  if (!bank.amounts.length) ui.refreshTiers();
});

function connectBank() {
  bank.connect().then(() => {
    // keep the saved lasso if the session offers that amount
    if (!bank.amounts.includes(profile.custom.bet)) {
      profile.custom.bet = bank.defaultAmount;
      profile.save();
    }
    ui.refreshTiers();
    applyCustomization();
    ui.refreshBalance();
    if (bank.resumed) {
      const won = bank.resumed.win;
      ui.toast(won > 0 ? `Your last round paid out: +${esc(bank.fmt(won))}` : 'Your last round was settled', won > 0 ? 'win' : '');
      bank.resumed = null;
    }
  }).catch((err) => onBankError(err, 'connect'));
}
connectBank();

// back to the menu and hands off the controls (session over, game closed)
function stopPlay() {
  input.enabled = false;
  lasso.cancelAim();
  if (state !== 'menu') { state = 'menu'; ui.showMenu(); }
}

// One place decides what a failed bank call means for the player.
function onBankError(err, where) {
  const kind = classify(err);
  const msg = (err && err.message) || 'Something went wrong';
  console.warn(`[bank] ${where} failed`, err && err.code, msg);
  if (kind === 'end') {
    stopPlay();
    ui.showNotice('Session ended', msg, err.lobbyUrl ? 'BACK TO LOBBY' : 'RELAUNCH', () => bank.exitToLobby(err));
  } else if (kind === 'blocked') {
    stopPlay();
    ui.showNotice('Not available here', msg, null);
  } else if (kind === 'window') {
    stopPlay();
    ui.showNotice('Already riding', 'Cash Cows is open in another window. Keep playing there.', null);
  } else if (kind === 'reload') {
    stopPlay();
    ui.showNotice('Connection hiccup', "We couldn't confirm your last move with the bank. Reload to carry on: an open round is settled automatically.", 'RELOAD', () => location.reload());
  } else if (where === 'connect') {
    ui.toast(esc(msg), 'lose');
  } else {
    ui.toast(`No bet placed: ${esc(msg)}`, 'lose');
  }
  ui.refreshConnection();
}

// ---- the player's cowboy: the picked model in the saddle ----
let dressToken = 0;
async function dressPlayer(rig) {
  const token = ++dressToken;
  const idx = profile.custom.cowboy;
  try {
    const ct = await loadCowboy(idx);
    if (token !== dressToken || !rig.mountCowboy) return;
    rig.mountCowboy(new SkinnedCowboy(ct, playerOutfit(idx, profile.custom.outfit)));
  } catch (err) {
    console.warn('cowboy model failed to load, keeping the built-in rider', err);
  }
}

// ---- horse breeds: load the equipped species' model and mount the rider ----
let shownSpecies = null;
let equipToken = 0;
async function showSpecies(id) {
  const species = getSpecies(id);
  const token = ++equipToken;
  player.setMovement(movementParams(speciesStats(species)));
  try {
    const template = await loadHorseType(species.type);
    if (token !== equipToken) return; // superseded by a newer request
    const rig = new SkinnedHorseRider(template, species, profile.custom.shirt);
    rig.phase = player.rig.phase;
    rig.speedSm = player.rig.speedSm;
    player.setRig(rig);
    shownSpecies = species.id;
    dressPlayer(rig);
  } catch (err) {
    console.warn('horse model failed to load, keeping the built-in horse', err);
  }
}
showSpecies(profile.custom.horse);

// ---- stable storefront wiring ----
ui.onPreview = (id) => { sfx.click(); showSpecies(id); };
ui.onBuy = (id) => {
  const sp = getSpecies(id);
  if (profile.custom.owned.includes(id)) return;
  if (profile.custom.wrangled < cowsToUnlock(sp.price)) { ui.toast('Wrangle a few more cows to unlock that horse', 'lose'); return; }
  profile.custom.owned.push(id);
  profile.custom.horse = id;
  profile.save();
  sfx.win(true);
  ui.previewId = id;
  ui.renderStable();
  ui.refreshHorseName();
  showSpecies(id);
};
ui.onEquip = (id) => {
  if (!profile.custom.owned.includes(id)) return;
  sfx.click();
  profile.custom.horse = id;
  profile.save();
  ui.previewId = id;
  ui.renderStable();
  ui.refreshHorseName();
  showSpecies(id);
};
ui.onStableClose = () => {
  if (shownSpecies !== profile.custom.horse) showSpecies(profile.custom.horse);
};

// ---------------------------------------------------------------------------
// UI wiring

ui.onCustomize = (kind, i) => {
  sfx.click();
  if (kind === 'outfit') {
    // i = { part, index }: re-tint the rider in place and refresh the portraits
    profile.custom.outfit[i.part] = i.index;
    profile.save();
    const cb = player.rig.cowboy;
    if (cb && cb.setOutfit) cb.setOutfit(playerOutfit(profile.custom.cowboy, profile.custom.outfit));
    else dressPlayer(player.rig);
    ui.refreshPortraits();
    return;
  }
  if (kind === 'bet' && !bank.amounts.includes(i)) return;
  profile.custom[kind] = i;
  profile.save();
  applyCustomization();
  if (kind === 'cowboy') { dressPlayer(player.rig); ui.refreshOutfitRows(); }
};

ui.onStart = () => {
  if (bank.status === 'error') {
    // the SDK script itself never loaded: only a reload fetches it again
    if (bank.lastError && bank.lastError.code === 'SDK_MISSING') location.reload();
    else connectBank();
    return;
  }
  if (!bank.ready) return;
  sfx.unlock();
  sfx.click();
  state = 'transition';
  transT = 0;
  transFrom.copy(camera.position);
  transLook.copy(camLook);
  ui.startGame();
};

ui.onMenu = () => {
  if (wrangle) { ui.toast('Finish the wrangle first, partner'); return; }
  sfx.click();
  state = 'menu';
  input.enabled = false;
  lasso.cancelAim();
  ui.showMenu();
};

ui.onBetCycle = (dir = 1) => {
  if (wrangle || !bank.amounts.length) return;
  sfx.click();
  const a = bank.amounts, n = a.length;
  const i = Math.max(0, a.indexOf(profile.custom.bet));
  profile.custom.bet = a[((i + dir) % n + n) % n];
  profile.save();
  applyCustomization();
  ui.refreshTiers();
};

input.onAnyPress = () => sfx.unlock();

// ---------------------------------------------------------------------------
// Aiming & throwing. Screen deltas map to the ground plane: the camera looks
// down the -z axis at a fixed azimuth, so screen (dx, dy) → world (dx, dy).

const aimTarget = new THREE.Vector3();
const _hand = new THREE.Vector3();
const ASSIST_RADIUS = 6; // aim assist: throws magnetize to a cow this close to the target point
let assistCow = null;

function aimVectorToTarget(dx, dy) {
  const len = Math.hypot(dx, dy);
  const strength = THREE.MathUtils.clamp((len - 20) / 240, 0.1, 1);
  const dist = 5 + strength * 17;
  const inv = 1 / (len || 1);
  aimTarget.set(
    player.pos.x + dx * inv * dist,
    0,
    player.pos.z + dy * inv * dist
  );
  assistCow = herd.cowNear(aimTarget, ASSIST_RADIUS) || bots.near(aimTarget, ASSIST_RADIUS * 0.75);
  if (assistCow) {
    aimTarget.x = assistCow.pos.x;
    aimTarget.z = assistCow.pos.z;
  }
  const B = RANGE_HALF - 1;
  aimTarget.x = THREE.MathUtils.clamp(aimTarget.x, -B, B);
  aimTarget.z = THREE.MathUtils.clamp(aimTarget.z, -B, B);
  aimTarget.y = world.heightAt(aimTarget.x, aimTarget.z) + 0.15;
  return len;
}

function canThrow() {
  return state === 'playing' && !wrangle && bank.canPlay && (lasso.state === 'idle' || lasso.state === 'aiming');
}

input.onAim = (dx, dy) => {
  if (!canThrow()) return;
  if (Math.hypot(dx, dy) < 18) { lasso.cancelAim(); return; }
  aimVectorToTarget(dx, dy);
  lasso.aimAt(aimTarget, aimTarget.y - 0.15, !!assistCow);
  document.getElementById('aim-hint').classList.remove('hidden');
};

input.onAimEnd = (dx, dy) => {
  document.getElementById('aim-hint').classList.add('hidden');
  if (!canThrow()) return;
  if (Math.hypot(dx, dy) < 24) { lasso.cancelAim(); return; }
  const bet = profile.custom.bet;
  if (!bank.canAfford(bet)) {
    lasso.cancelAim();
    ui.toast(`Your balance is too low for a ${esc(bank.fmt(bet))} lasso`, 'lose');
    return;
  }
  aimVectorToTarget(dx, dy);
  sfx.whoosh();
  lasso.throwTo(aimTarget, player.rig.handWorldPos(_hand), onLassoLand, assistCow);
};

function onLassoLand(pt) {
  const cow = herd.cowNear(pt, 1.7);
  if (cow) { hook(cow); return; }
  // a rival in the loop? rope him off his horse (just for laughs)
  const bot = bots.near(pt, 1.8);
  if (bot && ropeBot(bot)) return;
  effects.burst(pt, 0xc9b48a, 10, 2, 1.5); // dust poof
}

// The gag: no bet, no payout. He's dragged for a couple of seconds, then let
// go to sulk, dust off and climb back on.
function ropeBot(bot) {
  if (!bot.rope(player.pos, (b, pos, text) => spawnFloater(pos, text, false))) return false;
  sfx.rope();
  lasso.attach(bot.ropeTarget);
  wrangle = { mode: 'joke', cow: null, bot, t: 0, duration: 2.6 };
  ui.toast(`You roped ${bot.name} clean off his horse!`, 'gold');
  return true;
}

// ---------------------------------------------------------------------------
// Bet flows

// Every flow below ends in startRound(): the rope is on, the bank plays the
// round, and the fight on screen plays the server's result out. Until the
// result is back the cow just struggles (no outcome is hinted).

function hook(cow) {
  sfx.rope();
  sfx.moo();
  cow.state = 'lassoed';
  cow.struggleIntensity = 0.5;
  lasso.attach(cow);
  const amount = profile.custom.bet;

  if (cow.kind === 'offer') {
    // the deal: a random tier, taken or passed before anything is staked
    if (cow.tierFrac == null) cow.tierFrac = drawOfferTierFrac();
    const tier = bank.tierAt(cow.tierFrac);
    wrangle = { mode: 'offer', cow, amount, tier, t: 0, timeout: 8 };
    const el = ui.showPopup(tmpl.offer(bank, tier, amount));
    el.querySelector('#rp-yes').addEventListener('click', () => acceptOffer());
    el.querySelector('#rp-no').addEventListener('click', () => declineOffer());
    return;
  }

  const tier = bank.tierAt(cow.tierFrac);
  startRound(cow, amount, tier, cow.kind === 'crash' ? 'bull' : 'wrangle', cow.kind === 'mystery');
}

function prizeText(w) {
  if (w.mystery) return '???';
  return esc(bank.fmt(Math.round(w.amount * w.tier.odds)));
}

function startRound(cow, amount, tier, mode, mystery) {
  const w = { mode, cow, amount, tier, mystery, t: 0, round: null, pending: true };
  w.full = mode === 'bull' ? BULL_RIDE_SECONDS : wrangleDuration(tier.odds);
  wrangle = w;
  ui.showPopup(mode === 'bull'
    ? tmpl.bull(bank, tier, amount, BULL_RIDE_SECONDS)
    : tmpl.wrangle(prizeText(w), mystery ? 'Mystery cow &mdash; hold on!' : `${oddsLabel(tier.odds)} &middot; ${tmpl.holdPct(tier.p)} to hold`));
  try { window.ragency && window.ragency.updateWin({ winAmount: 0 }); } catch (_) { /* */ }

  bank.play(amount, tier).then((round) => {
    ui.refreshBalance();                     // the stake is taken now
    if (wrangle !== w) { settleRound(round, bank.shownWin(round)); return; }
    w.round = round;
    w.pending = false;
    bank.log('info', 'cow_round', { kind: cow.kind, odds: round.odds, amount: round.amount, hit: round.hit });
    // a win holds for the full fight; a loss snaps partway through
    w.duration = round.hit
      ? Math.max(w.full, w.t + 0.6)
      : Math.max(w.t + 0.5, (0.3 + Math.random() * 0.6) * w.full);
    if (!mystery && mode === 'wrangle') {
      const big = ui.popupInner.querySelector('.rp-big');
      if (big) big.innerHTML = prizeText(w);   // server odds, if they moved
    }
  }).catch((err) => {
    // nothing was staked: let the cow go
    if (wrangle === w) {
      wrangle = null;
      ui.hidePopup();
      releaseCow(cow);
      lasso.releaseToIdle();
    }
    onBankError(err, 'play');
  });
}

function acceptOffer() {
  if (!wrangle || wrangle.mode !== 'offer') return;
  sfx.click();
  const { cow, amount, tier } = wrangle;
  if (!bank.canAfford(amount)) { declineOffer(); ui.toast('Your balance is too low for that deal', 'lose'); return; }
  startRound(cow, amount, tier, 'wrangle', false);
}

function declineOffer() {
  if (!wrangle || wrangle.mode !== 'offer') return;
  sfx.click();
  releaseCow(wrangle.cow);
  wrangle = null;
  ui.hidePopup();
  lasso.releaseToIdle();
}

// the round has played out on screen: report what was shown, then collect
function settleRound(round, shownWin) {
  bank.settle(round, shownWin).then(() => {
    ui.refreshBalance();
  }).catch((err) => {
    const kind = classify(err);
    if (kind === 'end' || kind === 'blocked' || kind === 'window') { onBankError(err, 'collect'); return; }
    // the win is safe on the server: the round stays open until collected
    const retry = () => {
      ui.hideNotice();
      bank.retrySettle().then(() => ui.refreshBalance()).catch((e) => {
        if (['end', 'blocked', 'window'].includes(classify(e))) onBankError(e, 'collect');
        else ui.showNotice('Still reconnecting', "The bank hasn't confirmed your last round yet. Your result is safe.", 'TRY AGAIN', retry);
      });
    };
    ui.showNotice('Connection lost', "We couldn't reach the bank to settle your last round. Your result is safe on the server.", 'TRY AGAIN', retry);
  });
}

function resolveRound(w) {
  const { round, cow } = w;
  const win = bank.shownWin(round);
  const above = cow.pos.clone().add(new THREE.Vector3(0, 1.2, 0));
  const odds = oddsLabel(round.odds);
  if (round.hit) {
    sfx.win(round.odds >= 4);
    sfx.coin();
    effects.burst(above, 0xf2b632, 36, 5, 5);
    const amt = esc(bank.fmt(win));
    ui.toast(
      w.mode === 'bull' ? `Bull tamed! ${odds} &middot; +${amt}`
        : w.mystery ? `Mystery revealed: ${odds} &middot; +${amt}`
        : `Wrangled! ${odds} &middot; +${amt}`,
      'win'
    );
    profile.custom.wrangled++;
    profile.save();
  } else if (w.mode === 'bull') {
    sfx.crash();
    effects.burst(above, 0xff3311, 30, 6, 3);
    ui.toast(`Bucked off at ${w.t.toFixed(1)}s! No win this time`, 'lose');
  } else {
    sfx.snap();
    effects.burst(above, 0xd96b4a, 16, 3, 2);
    ui.toast(w.mystery ? `Rope snapped! It was a ${odds} cow` : 'Rope snapped! No win this time', 'lose');
  }
  settleRound(round, win);
  finishWrangle(round.hit);
}

function finishWrangle(captured) {
  const cow = wrangle.cow;
  wrangle = null;
  ui.hidePopup();
  if (captured) {
    herd.remove(cow);
    lasso.releaseToIdle();
  } else {
    releaseCow(cow);
    lasso.snap();
  }
}

function releaseCow(cow) {
  cow.state = 'flee';
  cow.speed = cow.runSpeed * 0.8;
  cow.struggleIntensity = 0;
  if (cow.kind === 'offer') cow.tierFrac = null;   // a fresh deal next time
}

function updateWrangle(dt, time) {
  if (!wrangle) return;
  const w = wrangle;
  w.t += dt;

  if (w.mode === 'joke') {
    // drag the roped rival along behind the horse, then let him go
    const g = w.bot.ground;
    if (!g || g.mode !== 'roped') { wrangle = null; lasso.releaseToIdle(); return; }
    g.puller.copy(player.pos);
    const toP = new THREE.Vector3().subVectors(player.pos, g.pos).setY(0);
    const d = toP.length();
    // his body centre trails ~3.6 m back so the caught limb clears the horse
    if (d > 3.6) {
      toP.divideScalar(d);
      g.pos.addScaledVector(toP, Math.min(d - 3.6, 7 * dt));
      // bumping along the ground
      g.pos.x += Math.sin(time * 9) * 0.15 * dt; g.pos.z += Math.cos(time * 7) * 0.15 * dt;
    }
    if (w.t >= w.duration) {
      lasso.snap();
      w.bot.release();
      ui.toast(`Let ${w.bot.name} go. He's not happy about it.`);
      wrangle = null;
    }
    return;
  }

  const cow = w.cow;

  // the hooked cow drags away from the rider; the rider is leashed to it
  const away = new THREE.Vector3().subVectors(cow.pos, player.pos);
  const dist = away.length();
  if (dist > 1e-3) {
    away.divideScalar(dist);
    const drag = w.mode === 'bull' ? 0 : 0.7;
    cow._prev.copy(cow.pos);
    cow.pos.addScaledVector(away, drag * dt);
    // the fence, trees and buildings hold it like any other cow — a roped
    // cow backed against the rails stays inside the pen
    if (world.confine) world.confine(cow.pos, cow._prev, 0.9);
    else {
      const B = RANGE_HALF - 1.6;
      cow.pos.x = THREE.MathUtils.clamp(cow.pos.x, -B, B);
      cow.pos.z = THREE.MathUtils.clamp(cow.pos.z, -B, B);
    }
    if (dist > 14) player.pos.addScaledVector(away, (dist - 14) * 4 * dt);
  }
  cow.heading += Math.sin(time * 3.1 + cow.id) * dt * 1.5;

  if (w.mode === 'offer') {
    cow.struggleIntensity = 0.35;
    if (w.t >= w.timeout) declineOffer();
    return;
  }

  // wrangle / bull: the fight runs on time alone until the result is in,
  // then ends where the result says (full length on a win)
  const prog = Math.min(1, w.t / w.full);
  const bar = document.getElementById('rp-progress');
  if (bar) bar.style.width = `${Math.min(prog, w.pending ? 0.92 : 1) * 100}%`;
  if (w.mode === 'bull') {
    cow.struggleIntensity = 1 - Math.exp(-w.t / 2.5);
    const val = document.getElementById('rp-bull-val');
    if (val) {
      val.textContent = `${Math.min(w.t, w.full).toFixed(1)}s`;
      val.classList.toggle('hot', cow.struggleIntensity > 0.6);
    }
    if (((w.tickT = (w.tickT || 0) + dt)) > 0.25) { w.tickT = 0; sfx.tick(); }
  } else {
    cow.struggleIntensity = 0.4 + prog * 0.6;
  }
  if (!w.pending && w.t >= w.duration) resolveRound(w);
}

// ---------------------------------------------------------------------------
// Camera

function updateCamera(dt, time) {
  if (state === 'menu') {
    // hero shot: a slow orbit round the rider, framed beside the panel
    // (left of it on a wide screen, above it on a phone)
    const az = time * 0.18;
    camera.position.set(
      player.pos.x + Math.sin(az) * 6.4,
      player.pos.y + 2.1,
      player.pos.z + Math.cos(az) * 6.4
    );
    camLook.set(player.pos.x, player.pos.y + 1.25, player.pos.z);
    camera.lookAt(camLook);
    const w = window.innerWidth, h = window.innerHeight;
    const sheet = w <= 700 || h >= w;
    camera.setViewOffset(w, h, sheet ? 0 : w * 0.28, sheet ? h * 0.2 : 0, w, h);
    menuOffset = true;
    return;
  }
  if (menuOffset) { camera.clearViewOffset(); menuOffset = false; }

  const runK = THREE.MathUtils.clamp((player.speed - 2) / (player.maxSpeed - 2), 0, 1);
  camRun += (runK - camRun) * (1 - Math.exp(-dt * 1.4));
  const pitch = THREE.MathUtils.lerp(CAM_PITCH_IDLE, CAM_PITCH_RUN, camRun);
  const dist = CAM_DIST + camRun * 3;
  CAM_OFFSET.set(0, Math.sin(pitch) * dist, Math.cos(pitch) * dist);
  const fov = THREE.MathUtils.lerp(CAM_FOV_IDLE, CAM_FOV_RUN, camRun);
  if (Math.abs(camera.fov - fov) > 0.05) { camera.fov = fov; camera.updateProjectionMatrix(); }
  const goal = new THREE.Vector3().addVectors(player.pos, CAM_OFFSET);
  const goalLook = new THREE.Vector3(player.pos.x, player.pos.y + 1, player.pos.z);

  if (state === 'transition') {
    transT += dt;
    const t = Math.min(1, transT / 1.4);
    const e = t * t * (3 - 2 * t);
    camera.position.lerpVectors(transFrom, goal, e);
    camLook.lerpVectors(transLook, goalLook, e);
    camera.lookAt(camLook);
    if (t >= 1) {
      state = 'playing';
      input.enabled = true;
    }
    return;
  }

  const k = 1 - Math.exp(-dt * 5);
  camera.position.lerp(goal, k);
  camLook.lerp(goalLook, k);
  camera.lookAt(camLook);
}

// jump the chase camera straight to its goal (used by the test harness)
function snapCamera() {
  camera.position.addVectors(player.pos, CAM_OFFSET);
  camLook.set(player.pos.x, player.pos.y + 1, player.pos.z);
  camera.lookAt(camLook);
}

// popup floats above the rider (or the crash bull)
const _proj = new THREE.Vector3();
function updatePopupAnchor() {
  if (!ui.popupVisible) return;
  const anchor = wrangle && wrangle.mode === 'bull' ? wrangle.cow.pos : player.pos;
  _proj.set(anchor.x, anchor.y + 2.7, anchor.z).project(camera);
  ui.positionPopup(
    (_proj.x * 0.5 + 0.5) * window.innerWidth,
    (-_proj.y * 0.5 + 0.5) * window.innerHeight,
    true
  );
}

// ---------------------------------------------------------------------------
// Grass brushing: every body moving through the carpet pushes the blades over.
// Velocities are finite-differenced from last frame's positions.

const movers = [];
const lastPos = new Map();
function grassMovers() {
  movers.length = 0;
  const add = (key, pos, r, dt) => {
    const last = lastPos.get(key);
    let vx = 0, vz = 0;
    if (last) { vx = (pos.x - last.x) / dt; vz = (pos.z - last.z) / dt; last.x = pos.x; last.z = pos.z; }
    else lastPos.set(key, { x: pos.x, z: pos.z });
    movers.push({ x: pos.x, z: pos.z, vx, vz, r });
  };
  const dt = Math.max(1e-3, lastDt);
  add(player, player.pos, 1.15, dt);
  for (const b of bots.list) {
    if (Math.abs(b.pos.x - player.pos.x) > 44 || Math.abs(b.pos.z - player.pos.z) > 44) continue;
    add(b, b.pos, 1.15, dt);
    if (b.ground && b.ground.pos) add(b.ground, b.ground.pos, 0.8, dt);
  }
  for (const c of herd.cows) {
    if (c.captured || Math.abs(c.pos.x - player.pos.x) > 44 || Math.abs(c.pos.z - player.pos.z) > 44) continue;
    add(c, c.pos, 0.95, dt);
    if (movers.length > 40) break;
  }
  return movers;
}

// hooves through the shallows throw up spray
let splashT = 0;
const _splash = new THREE.Vector3();
function updateSplashes(dt) {
  if (player.waterDepth > 0.12 && player.speed > 2.5) {
    splashT -= dt;
    if (splashT <= 0) {
      splashT = 0.11 - Math.min(0.06, player.speed * 0.004);
      _splash.set(player.pos.x - Math.sin(player.heading) * 0.6, player.pos.y + player.waterDepth, player.pos.z - Math.cos(player.heading) * 0.6);
      effects.burst(_splash, 0xd8eef5, 4 + Math.round(player.speed * 0.5), 1.6, 2.4 + player.speed * 0.15);
    }
  }
}

// ---------------------------------------------------------------------------
// Main loop

const clock = new THREE.Clock();
const moveDir = new THREE.Vector3();
let lastDt = 1 / 60;

function frame() {
  const dt = Math.min(clock.getDelta(), 0.05);
  lastDt = dt;
  const time = clock.elapsedTime;

  // movement: screen up = world -z (camera looks along -z from +z offset)
  let strength = 0;
  if (state === 'playing') {
    strength = Math.min(1, Math.hypot(input.move.x, input.move.y));
    if (strength > 0.05) moveDir.set(input.move.x, 0, -input.move.y).normalize();
  }

  player.rig.group.visible = true;
  player.armPose =
    state !== 'playing' ? 'rest'
    : lasso.state === 'flying' ? 'throw'
    : lasso.state === 'attached' ? 'pull'
    : 'spin';
  // the cowboy's arm follows the rope's spin; he watches what he's working
  player.rig.lassoAngle = lasso.spinAngle;
  player.rig.lookTarget = wrangle ? (wrangle.cow ? wrangle.cow.pos : wrangle.bot.ground?.pos ?? null) : (lasso.state === 'aiming' || lasso.state === 'flying') ? aimTarget : null;

  player.update(dt, moveDir, wrangle ? Math.min(strength, 0.6) : strength, time);
  herd.update(dt, player, time, bots.list);
  bots.update(dt, player, herd, effects, time);
  updateWrangle(dt, time);
  lasso.update(dt, player, time);
  updateSplashes(dt);
  effects.update(dt);
  world.update(player.pos, dt, time, grassMovers(), camera.position);
  updateCamera(dt, time);
  updatePopupAnchor();
  updateFloaters(dt);
  if (state !== 'menu') minimap.update(player, herd.cows, bots.list, world);

  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}
frame();

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// debug/testing handle
window.__cc = { player, herd, profile, bank, hook, lasso, input, bots, world, camera, renderer, snapCamera, showSpecies, getState: () => state, getWrangle: () => wrangle, onLassoLand };

// PWA
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
