// ============================================================================
// Cash Cows game rules that are NOT money. Every bet, odds and payout comes
// from the Rollerz SDK (see rollerz.js); this file only decides how a round
// looks: which cows carry which odds tier, how long a fight lasts, rope
// colours, and the player's saved look (cowboy, outfit, horse, lasso size).
// ============================================================================

// rope colours, cheapest → dearest; spread over however many amounts the
// session offers
export const ROPES = [
  { color: 0xb98a5a, name: 'Hemp' },
  { color: 0xcf3b30, name: 'Red Rider' },
  { color: 0x4fa64a, name: 'Prairie' },
  { color: 0x3f7fd6, name: 'Blue Steel' },
  { color: 0x8a5cc9, name: 'Purple Sage' },
  { color: 0xc9ced6, name: 'Silver Spur' },
  { color: 0xf2b632, name: 'Gold Rush' },
];

export function ropeFor(index, count) {
  if (count <= 1) return ROPES[0];
  const i = Math.round((index * (ROPES.length - 1)) / (count - 1));
  return ROPES[Math.min(ROPES.length - 1, Math.max(0, i))];
}

// Standard cows: the odds tier is drawn first (most cows are the safe end of
// the ladder), and the cow's size follows from it — bigger cow, bigger odds.
// A cow keeps a fraction f ∈ [0, 1) along the ladder; bank.tierAt(f) maps it
// onto the session's tiers.
export function drawStandardTierFrac() {
  const r = Math.random();
  if (r < 0.42) return 0.0 + Math.random() * 0.25;
  if (r < 0.68) return 0.25 + Math.random() * 0.25;
  if (r < 0.88) return 0.5 + Math.random() * 0.25;
  return 0.75 + Math.random() * 0.2499;
}
export function sizeForTierFrac(f) {
  return 0.85 + clamp01(f) * 0.7;       // 0.85 (small) … 1.55 (huge)
}

// Offer cows deal a random tier, leaning toward the bigger ones.
export function drawOfferTierFrac() {
  return 0.25 + Math.random() * 0.7499;
}

// How long the fight plays out: bigger odds, longer fight.
export function wrangleDuration(odds) {
  return 2.6 + Math.min(odds, 12) * 0.45; // seconds
}
// The bull ride: stay on this long and he's tamed.
export const BULL_RIDE_SECONDS = 7;

// ---------------- the player's saved look (no money in here) ----------------
const LS_KEY = 'cashcows.v1';

export class Profile {
  constructor() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (_) { /* ignore */ }
    const c = { cowboy: 0, shirt: 0, bet: null, horse: 'quarter', owned: ['quarter'], wrangled: 0, ...((saved && saved.custom) || {}) };
    // migrate pre-cowboy-model saves (cowboy was the shirt colour index)
    if (typeof c.shirt !== 'number') { c.shirt = (c.cowboy | 0) % 4; c.cowboy = 0; }
    c.cowboy = ((c.cowboy | 0) % 3 + 3) % 3;
    // outfit: a palette index per garment, -1 keeps the model's painted look
    const outfit = { hat: -1, shirt: -1, scarf: -1, pants: -1, boots: -1, coat: -1 };
    c.outfit = { ...outfit, ...((c.outfit && typeof c.outfit === 'object') ? c.outfit : {}) };
    // migrate pre-stable saves (horse was a coat index)
    if (typeof c.horse !== 'string') c.horse = 'quarter';
    if (!Array.isArray(c.owned)) c.owned = ['quarter'];
    if (!c.owned.includes('quarter')) c.owned.push('quarter');
    if (!c.owned.includes(c.horse)) c.horse = 'quarter';
    // the bet is the amount in minor units the session offers (set on connect)
    if (!Number.isInteger(c.bet)) c.bet = null;
    c.wrangled = Math.max(0, c.wrangled | 0);
    delete c.lasso;
    this.custom = c;
    this.save(); // drops any balance an older build kept locally
  }
  save() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ custom: this.custom }));
    } catch (_) { /* private mode */ }
  }
}

// Horses are earned, not bought: a lifetime tally of cows wrangled unlocks
// them. (Real money only ever moves through the bank's rounds.)
export function cowsToUnlock(price) {
  return price > 0 ? Math.max(1, Math.round(price / 5)) : 0;
}

export function clamp01(x) { return Math.min(1, Math.max(0, x)); }
