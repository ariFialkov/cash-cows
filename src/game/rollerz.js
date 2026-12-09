// ============================================================================
// The bank: the one place money moves. Every bet in Cash Cows is a Rollerz
// SDK "Pick One" round, decided on the server before the cow fights back:
//
//   connect()  init({ engineId: PICK_ONE }) → openGame()   (session, balance)
//   play()     setPreset(tier.preset) → play(amount, { choice })
//                → { roundId, hit, odds }; the stake is already taken
//   settle()   ragency.reportResult(shown win) → collect(roundId)
//                → the win is paid; the next play is allowed
//
// The game never computes a balance. It shows result.balance after a play and
// collected.balance after a collect, and draws the round from result.data.
//
// Cow multipliers are Pick One's own odds. A preset's options pay rtp / p
// (option drawn with chance p), so each (preset, option) pair is a "tier":
// e.g. coin 1.9×, three 2.85×, weighted 1.9× / 3.17× / 4.75×, five 4.75×.
// ============================================================================

import { formatAmount, createDevPanel } from '@rollerz/framework';

const SESSION_END = new Set(['SESSION_EXPIRED', 'PLAYER_UNAUTHORIZED', 'SERVER_UNAUTHORIZED', 'LAUNCH_CREDENTIAL_MISSING']);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// what the game should do about a failed call
//   end      session over → lobby / relaunch       blocked  territory → stop
//   reload   unknown outcome → reload the game     window   open elsewhere
//   retry    nothing happened, try again           refused  shown as a toast
export function classify(err) {
  const code = err && err.code;
  if (SESSION_END.has(code)) return 'end';
  if (code === 'BLOCKED_TERRITORY') return 'blocked';
  if (code === 'RECOVER_REQUIRED' || code === 'CLIENT_TIMEOUT') return 'reload';
  if (code === 'LAUNCH_KEY_IN_USE') return 'window';
  if (code === 'BRIDGE_NOT_READY' || code === 'PLAY_IN_PROGRESS' || code === 'OPEN_TIMEOUT' || code === 'BRIDGE_READY_TIMEOUT') return 'retry';
  return 'refused';
}

// The odds a Pick One preset pays per option: rtp / p, p from its option count
// (equally likely) or its weights. Server odds replace these once a round on
// the preset has come back (result.data.options).
function presetOptions(params) {
  if (!params || typeof params !== 'object') return [];
  const rtp = Number(params.rtp);
  if (!(rtp > 0)) return [];
  let ps = [];
  if (Array.isArray(params.weights) && params.weights.length) {
    const sum = params.weights.reduce((a, b) => a + Number(b), 0);
    if (sum > 0) ps = params.weights.map((w) => Number(w) / sum);
  } else if (Number.isInteger(params.n) && params.n > 0) {
    ps = new Array(params.n).fill(1 / params.n);
  }
  return ps.map((p) => ({ p, odds: rtp / p }));
}

export const oddsLabel = (odds) => `${Number(odds.toFixed(2))}×`;

export class Bank {
  constructor() {
    this.status = 'idle';        // idle | connecting | ready | error | ended
    this.session = null;
    this.currency = null;
    this.balance = null;         // minor units, as the server last told us
    this.mode = null;            // 'demo' | 'real'
    this.amounts = [];
    this.defaultAmount = null;
    this.tiers = [];             // [{ odds, p, preset, choice }] by odds, low → high
    this.preset = null;          // preset in force on the server
    this.round = null;           // the open round, between play and collect
    this.lastError = null;
    this.devPanel = null;
    this.testCheat = null;       // dev builds only: forced outcome for automated tests

    this._inflight = null;       // the SDK call in flight (one at a time)
    this._connecting = null;
    this._settling = null;       // roundId of the collect in flight
    this._inited = false;
    this._listeners = new Set();
    this.onMute = null;          // (muted) from the platform
    this.onClosed = null;        // the platform closed the game
  }

  get sdk() { return window.RollerzSDK; }
  get ready() { return this.status === 'ready'; }
  get busy() { return !!this._inflight || !!this.round; }
  // a new round may start: connected, and no round open except one already
  // being collected (play() queues behind that collect)
  get canPlay() { return this.ready && (!this.round || this._settling === this.round.roundId); }

  // amounts as the session formats them ("€2.00"); a dash before the session
  fmt(minor) {
    if (!this.currency || !Number.isFinite(minor)) return '—';
    return formatAmount(Math.round(minor), this.currency);
  }

  subscribe(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
  _emit() { for (const fn of this._listeners) { try { fn(this); } catch (e) { console.error(e); } } }
  _setStatus(s) { this.status = s; this._emit(); }

  canAfford(amount) { return this.ready && Number.isFinite(this.balance) && this.balance >= amount; }

  // the tier at fraction f ∈ [0, 1) of the odds ladder (cows store a fraction,
  // so they map onto whatever tiers the session offers)
  tierAt(f) {
    if (!this.tiers.length) return null;
    const i = Math.min(this.tiers.length - 1, Math.max(0, Math.floor(f * this.tiers.length)));
    return this.tiers[i];
  }
  get topTier() { return this.tiers[this.tiers.length - 1] || null; }

  // ---- session --------------------------------------------------------------
  connect() {
    if (this.ready) return Promise.resolve(this);
    if (this._connecting) return this._connecting;
    this._connecting = this._connect().then(
      () => { this._connecting = null; return this; },
      (err) => {
        this._connecting = null;
        this.lastError = err;
        this._setStatus(classify(err) === 'end' || classify(err) === 'blocked' ? 'ended' : 'error');
        throw err;
      }
    );
    return this._connecting;
  }

  async _connect() {
    this._setStatus('connecting');
    const sdk = this.sdk;
    if (!sdk) {
      const e = new Error("Couldn't reach the game server. Check your connection and try again.");
      e.code = 'SDK_MISSING';
      throw e;
    }

    if (!this._inited) {
      for (let attempt = 0; ; attempt++) {
        try {
          await sdk.init({
            engineId: sdk.Engines.PICK_ONE,
            enableLogging: !!import.meta.env.DEV,
            platformEvents: {
              MUTE_CHANGED: (msg) => this.onMute?.(!!(msg && msg.payload && msg.payload.muted)),
              // the SDK closes the session itself; we only stop the game
              GAME_CLOSE_REQUESTED: () => { this._setStatus('ended'); this.onClosed?.(); },
            },
          });
          this._inited = true;
          break;
        } catch (err) {
          if (err && err.code === 'BRIDGE_READY_TIMEOUT' && attempt < 2) continue;
          throw err;
        }
      }
    }

    let session = null;
    for (let attempt = 0; ; attempt++) {
      try { session = await sdk.openGame(); break; } catch (err) {
        if (classify(err) === 'retry' && attempt < 3) { await wait(600 * (attempt + 1)); continue; }
        throw err;
      }
    }
    this._adopt(session);

    // a round left open by a reload or a dropped connection: pay it out first
    const resumeId = session && session.resume && session.resume.roundId;
    if (resumeId && sdk.canCollect(resumeId)) {
      const collected = await this._collectWithRetry(resumeId);
      const won = (collected && collected.result && collected.result.totalWinAmount) || 0;
      this.resumed = { roundId: resumeId, win: won };
      this.log('info', 'round_resumed', { round_id: resumeId, win_amount: won });
    }

    await this._maybeDevPanel();
    this._setStatus('ready');
  }

  _adopt(session) {
    const sdk = this.sdk;
    this.session = session;
    this.currency = session.currency;
    this.balance = session.balance;
    this.mode = session.mode;
    this.amounts = sdk.getPlayAmounts().slice().sort((a, b) => a - b);
    const def = (session.choices || []).find((c) => c.choice === (session.defaultChoice || sdk.getDefaultChoice()));
    this.defaultAmount = def && this.amounts.includes(def.defaultPlayAmount) ? def.defaultPlayAmount : this.amounts[0];
    this.preset = session.preset || session.defaultPreset || null;
    this._buildTiers(session);
  }

  // one tier per distinct payout; prefer the preset already in force, then the
  // preset that covers the most tiers (fewer preset switches between throws)
  _buildTiers(session) {
    const choices = this.sdk.getChoices();
    const presets = session.presets || {};
    const cover = {};
    const cands = [];
    for (const [name, params] of Object.entries(presets)) {
      const opts = (this._serverOdds && this._serverOdds[name]) || presetOptions(params);
      cover[name] = opts.length;
      opts.forEach((o, i) => {
        if (i < choices.length && o.odds > 1) cands.push({ odds: o.odds, p: o.p, preset: name, choice: choices[i] });
      });
    }
    const byOdds = new Map();
    for (const c of cands) {
      const key = c.odds.toFixed(2);
      const cur = byOdds.get(key);
      const score = (t) => (t.preset === this.preset ? 100 : 0) + cover[t.preset];
      if (!cur || score(c) > score(cur)) byOdds.set(key, c);
    }
    this.tiers = [...byOdds.values()].sort((a, b) => a.odds - b.odds);
    // an engine with no presets: play the default choice as-is (odds from the first round)
    if (!this.tiers.length) this.tiers = [{ odds: 0, p: 0, preset: null, choice: this.sdk.getDefaultChoice() }];
  }

  // The dev panel exists only in dev builds (npm run dev, or a build with
  // VITE_DEV_PANEL=true), only on demo sessions, and only where the server
  // answers getCheats() — production never does. Its code is not in a
  // production bundle at all.
  async _maybeDevPanel() {
    if (!(import.meta.env.DEV || import.meta.env.VITE_DEV_PANEL === 'true')) return;
    if (this.mode !== 'demo' || this.devPanel) return;
    try {
      const { cheats } = await this.sdk.getCheats();
      this.devPanel = createDevPanel({ cheats, position: 'bottom-left' });
    } catch (_) { /* no test outcomes on this server */ }
  }

  // serialize SDK calls: one at a time, in order
  _run(fn) {
    const prev = this._inflight || Promise.resolve();
    const p = prev.catch(() => {}).then(fn);
    const tracked = p.finally(() => { if (this._inflight === tracked) this._inflight = null; this._emit(); });
    tracked.catch(() => {});      // the caller handles p's failure
    this._inflight = tracked;
    this._emit();
    return p;
  }

  // ---- a round ---------------------------------------------------------------
  // Plays `amount` on `tier`. Resolves with the round (stake taken, balance
  // updated); rejects without a round if nothing was played.
  play(amount, tier) {
    if (!this.ready) return Promise.reject(Object.assign(new Error('Still connecting to the bank…'), { code: 'NOT_READY' }));
    if (!this.canPlay) return Promise.reject(Object.assign(new Error('Finish the last round first'), { code: 'ROUND_OPEN_LOCAL' }));
    if (!this.amounts.includes(amount)) return Promise.reject(new Error("That bet isn't available"));
    return this._run(async () => {
      const sdk = this.sdk;
      // queued behind a collect that failed: the round is still open
      if (this.round) throw Object.assign(new Error('Finish the last round first'), { code: 'ROUND_OPEN_LOCAL' });
      if (tier.preset && tier.preset !== this.preset) {
        await sdk.setPreset(tier.preset);
        this.preset = tier.preset;
      }
      // a test outcome only from the dev panel (dev builds, demo sessions)
      const opts = { choice: tier.choice };
      if (this.devPanel) {
        const cheat = this.devPanel.getCheat(tier.choice) || this.testCheat;
        if (cheat) opts.cheat = cheat;
      }

      let result;
      try {
        result = await sdk.play(amount, opts);
      } catch (err) {
        if (Number.isFinite(err && err.balance)) this.balance = err.balance;
        throw err;
      }
      const d = result.data || {};
      // learn the server's exact odds for this preset
      if (Array.isArray(d.options) && tier.preset) {
        this._serverOdds = this._serverOdds || {};
        this._serverOdds[tier.preset] = d.options.map((o) => ({ p: Number(o.p), odds: Number(o.odds) }));
      }
      this.balance = result.balance;
      const odds = Number(d.odds) || tier.odds;
      this.round = {
        roundId: result.roundId,
        amount: result.playAmount ?? amount,
        hit: !!d.hit,
        odds,
        backed: d.backed,
        winner: d.winner,
        serverWin: result.totalWinAmount || 0,
        tier,
      };
      if (Math.abs(odds - tier.odds) > 0.005) tier.odds = odds;  // keep the cow labels honest
      return this.round;
    });
  }

  // What the game shows as the round's win, computed from its own state: the
  // stake times the odds the cow showed, or nothing.
  shownWin(round) {
    return round.hit ? Math.round(round.amount * round.odds) : 0;
  }

  // The round has been played out on screen: report it to Ragency, then
  // collect. Resolves with the collected win; retries safely on failure.
  settle(round, shownWin) {
    try {
      const rep = window.ragency && window.ragency.reportResult({ roundId: round.roundId, winAmount: shownWin });
      if (rep && rep.ok === false) this.log('warn', 'ragency_mismatch', { round_id: round.roundId, shown: shownWin, server: round.serverWin });
    } catch (_) { /* Ragency never throws; belt and braces */ }
    this._settling = round.roundId;
    if (shownWin !== round.serverWin) {
      this.log('error', 'win_mismatch', { round_id: round.roundId, shown: shownWin, server: round.serverWin });
    }
    return this._run(async () => {
      try {
        const collected = await this._collectWithRetry(round.roundId);
        if (this.round && this.round.roundId === round.roundId) this.round = null;
        try { window.ragency && window.ragency.updateWin({ winAmount: 0 }); } catch (_) { /* */ }
        return (collected && collected.result && collected.result.totalWinAmount) ?? round.serverWin;
      } finally {
        if (this._settling === round.roundId) this._settling = null;
      }
    });
  }

  async _collectWithRetry(roundId) {
    const sdk = this.sdk;
    for (let attempt = 0; ; attempt++) {
      try {
        const collected = await sdk.collect(roundId);
        if (Number.isFinite(collected && collected.balance)) this.balance = collected.balance;
        return collected;
      } catch (err) {
        const k = classify(err);
        // collect is safe to retry: transient failures and timeouts alike
        if ((k === 'retry' || k === 'reload' || k === 'refused') && attempt < 4) {
          await wait(500 * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }
  }

  // retry the collect of a round that is stuck open (after settle failed)
  retrySettle() {
    const r = this.round;
    if (!r) return Promise.resolve(null);
    return this._run(async () => {
      const collected = await this._collectWithRetry(r.roundId);
      if (this.round === r) this.round = null;
      return collected;
    });
  }

  log(level, event, data) {
    try { this.sdk && this._inited && this.sdk.log(level, event, data); } catch (_) { /* fire and forget */ }
  }

  // send the player back to the platform after the session ended
  exitToLobby(err) {
    const url = err && err.lobbyUrl;
    if (url) window.open(url, err.exitTarget === 'parent' ? '_parent' : '_self');
    else location.reload();
  }
}
