/**
 * Ranked PvP (Elo) eligibility, Elo calculation, Daily VN (UTC+7) Leaderboard reset,
 * 3-tier weighted random item drops, Server Reward Mailbox, Daily Login rewards,
 * account Inventory caps, and Ace monster tracking.
 * Shared across Browser UI, Cloudflare Worker, and Node tests.
 */

import { getLearnableSkills, maxExtraPoints } from './stats.js';

export const ELO_FLOOR = 800;
export const DEFAULT_START_ELO = 1200;
export const VN_OFFSET_MS = 7 * 3600 * 1000;

// Tier 2 (Rare) & Tier 3 (Common). Tier 1 (Ultra Rare) is Power Potion (`power_up`).
export const RARE_BATTLE_ITEM_IDS = [225, 231, 233, 235, 239, 244]; // Sacred Potion, Max Potion, Capsule, Weak Capsule, Max Revive, Unseal Amulet
export const RARE_ITEM_WEIGHTS = {
  225: 1, // Sacred Potion — rarer within Tier 2 (~9.1% vs ~18.2% each for others)
  231: 2, // Max Potion
  233: 2, // Capsule
  235: 2, // Weak Capsule
  239: 2, // Max Revive
  244: 2  // Unseal Amulet
};
export const DAILY_CHEST_ITEM_IDS = [226, 227, 228, 229, 230, 232, 234, 236, 237, 238, 240, 241, 242, 243];

// Upgraded 7-day Daily Login reward table (3 tiers)
export const DAILY_LOGIN_TIERS = [
  { day: 1, powerUp: 0, rare: 0, common: 2 },
  { day: 2, powerUp: 0, rare: 0, common: 4 },
  { day: 3, powerUp: 0, rare: 1, common: 6 },
  { day: 4, powerUp: 0, rare: 2, common: 8 },
  { day: 5, powerUp: 1, rare: 3, common: 10 },
  { day: 6, powerUp: 1, rare: 4, common: 14 },
  { day: 7, powerUp: 3, rare: 6, common: 20 }
];
export const DAILY_STREAK_AMOUNTS = DAILY_LOGIN_TIERS.map(t => t.powerUp + t.rare + t.common);

export const DAILY_PVP_REWARD_CAP = 10;
export const DAILY_PVE_REWARD_CAP = 3;
export const MAX_MAILBOX_SIZE = 25;

export const DAILY_REWARD_CONFIG = {
  tiers: DAILY_LOGIN_TIERS,
  streakAmounts: DAILY_STREAK_AMOUNTS,
  chestItemIds: DAILY_CHEST_ITEM_IDS,
  rareItemIds: RARE_BATTLE_ITEM_IDS,
  rareItemWeights: RARE_ITEM_WEIGHTS,
  label: 'Chuỗi 7 ngày nhận Item Thường, Item Hiếm & Power Potion (reset 00:00 giờ VN)'
};

function toMs(now = Date.now()) {
  if (now instanceof Date) return now.getTime();
  const n = Number(now);
  return Number.isFinite(n) ? n : Date.now();
}

export function todayVnKey(now = Date.now()) {
  return new Date(toMs(now) + VN_OFFSET_MS).toISOString().slice(0, 10);
}

export function yesterdayVnKey(now = Date.now()) {
  return todayVnKey(toMs(now) - 86400_000);
}

// Keep legacy exported names unified on Vietnam Time (00:00 UTC+7)
export function todayUtcKey(now = Date.now()) {
  return todayVnKey(now);
}

export function yesterdayUtcKey(now = Date.now()) {
  return yesterdayVnKey(now);
}

export function formatShortVnDate(dayKey) {
  const parts = String(dayKey || '').slice(0, 10).split('-');
  if (parts.length !== 3) return String(dayKey || '');
  return `${parts[2]}/${parts[1]}`;
}

export function pickWeightedRareItemId(rngFn = Math.random) {
  const entries = RARE_BATTLE_ITEM_IDS.map(id => [id, RARE_ITEM_WEIGHTS[id] || 1]);
  const totalW = entries.reduce((s, [, w]) => s + w, 0);
  let r = Math.min(0.999999999, Math.max(0, Number(rngFn()))) * totalW;
  for (const [id, w] of entries) {
    if (r < w) return id;
    r -= w;
  }
  return entries[entries.length - 1][0];
}

export function pickCommonItemId(rngFn = Math.random) {
  const pool = DAILY_CHEST_ITEM_IDS;
  const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(Number(rngFn()) * pool.length)));
  return pool[idx];
}

export function rollTierItems({ rareCount = 0, commonCount = 0 } = {}, rngFn = Math.random) {
  const counts = {};
  for (let i = 0; i < Math.max(0, Math.floor(rareCount)); i++) {
    const id = pickWeightedRareItemId(rngFn);
    counts[id] = (counts[id] || 0) + 1;
  }
  for (let i = 0; i < Math.max(0, Math.floor(commonCount)); i++) {
    const id = pickCommonItemId(rngFn);
    counts[id] = (counts[id] || 0) + 1;
  }
  return Object.entries(counts)
    .map(([idStr, qty]) => ({ itemId: Number(idStr), qty }))
    .sort((a, b) => {
      const aRare = RARE_BATTLE_ITEM_IDS.includes(a.itemId) ? 0 : 1;
      const bRare = RARE_BATTLE_ITEM_IDS.includes(b.itemId) ? 0 : 1;
      if (aRare !== bRare) return aRare - bRare;
      return b.qty - a.qty || a.itemId - b.itemId;
    });
}

export function createDefaultInventory() {
  return {
    power_up: 5,
    items: {
      225: 5, // Sacred Potion
      231: 5, // Max Potion
      233: 5, // Capsule
      235: 5, // Weak Capsule
      239: 5, // Max Revive
      244: 5  // Unseal Amulet
    },
    daily_streak: 0,
    free_wins: 0,
    free_losses: 0,
    daily_rank: null,
    rank_history_days: [],
    settled_rank_days: [],
    rank_stats: { best_elo: DEFAULT_START_ELO, best_rank: null, settled_days: 0, sum_ranks: 0 },
    daily_counters: { day: todayVnKey(), pve_normal: 0, pve_hard: 0, pvp_rewards: 0 },
    mailbox: []
  };
}

function normalizeDaySnap(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const day = String(raw.day || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  return {
    day,
    elo: Math.max(ELO_FLOOR, Math.floor(Number(raw.elo ?? DEFAULT_START_ELO) || DEFAULT_START_ELO)),
    wins: Math.max(0, Math.floor(Number(raw.wins ?? 0) || 0)),
    losses: Math.max(0, Math.floor(Number(raw.losses ?? 0) || 0)),
    reached_at: Math.max(0, Math.floor(Number(raw.reached_at ?? 0) || 0))
  };
}

function normalizeMail(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const title = String(raw.title || 'Phần thưởng').slice(0, 100);
  if (!id) return null;
  const powerUp = Math.max(0, Math.floor(Number(raw.powerUp || 0)));
  const items = Array.isArray(raw.items)
    ? raw.items
        .map(x => ({ itemId: Math.floor(Number(x?.itemId) || 0), qty: Math.floor(Number(x?.qty) || 0) }))
        .filter(x => x.itemId > 0 && x.qty > 0)
    : [];
  if (!powerUp && !items.length) return null;
  return {
    id,
    kind: String(raw.kind || 'system').slice(0, 24),
    title,
    sub: String(raw.sub || '').slice(0, 140),
    createdAt: Math.max(0, Math.floor(Number(raw.createdAt || Date.now()))),
    powerUp,
    items
  };
}

export function normalizeInventory(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const powerUp = Math.max(0, Math.floor(Number(base.power_up ?? 0) || 0));
  const dailyStreak = Math.max(0, Math.min(7, Math.floor(Number(base.daily_streak ?? 0) || 0)));
  const freeWins = Math.max(0, Math.floor(Number(base.free_wins ?? 0) || 0));
  const freeLosses = Math.max(0, Math.floor(Number(base.free_losses ?? 0) || 0));
  const items = {};
  if (base.items && typeof base.items === 'object') {
    for (const [k, v] of Object.entries(base.items)) {
      const id = Number(k);
      const qty = Math.max(0, Math.floor(Number(v) || 0));
      if (id > 0 && qty > 0) items[id] = qty;
    }
  }
  let lastDailyReward = null;
  if (base.last_daily_reward && typeof base.last_daily_reward === 'object') {
    const rwDate = String(base.last_daily_reward.date || '').slice(0, 10);
    const rwStreak = Math.max(1, Math.min(7, Math.floor(Number(base.last_daily_reward.streak) || 1)));
    const rwPowerUp = Math.max(0, Math.floor(Number(base.last_daily_reward.powerUp || 0)));
    let rewards = [];
    if (Array.isArray(base.last_daily_reward.rewards)) {
      rewards = base.last_daily_reward.rewards
        .map(r => ({
          itemId: Math.floor(Number(r?.itemId) || 0),
          qty: Math.floor(Number(r?.qty) || 0)
        }))
        .filter(r => r.itemId > 0 && r.qty > 0);
    } else {
      const rwId = Math.floor(Number(base.last_daily_reward.itemId) || 0);
      const rwQty = Math.floor(Number(base.last_daily_reward.qty) || 0);
      if (rwId > 0 && rwQty > 0) rewards = [{ itemId: rwId, qty: rwQty }];
    }
    if (rwDate && (rewards.length || rwPowerUp > 0)) {
      const totalQty = rewards.reduce((s, r) => s + r.qty, 0) + rwPowerUp;
      lastDailyReward = { date: rwDate, streak: rwStreak, powerUp: rwPowerUp, totalQty, rewards };
    }
  }

  const dailyRank = normalizeDaySnap(base.daily_rank);
  const rankHistoryDays = Array.isArray(base.rank_history_days)
    ? base.rank_history_days.map(normalizeDaySnap).filter(Boolean).slice(0, 7)
    : [];
  const settledRankDays = Array.isArray(base.settled_rank_days)
    ? [...new Set(base.settled_rank_days.map(d => String(d || '').slice(0, 10)).filter(Boolean))].slice(-14)
    : [];

  const rsRaw = base.rank_stats && typeof base.rank_stats === 'object' ? base.rank_stats : {};
  const rankStats = {
    best_elo: Math.max(DEFAULT_START_ELO, Math.floor(Number(rsRaw.best_elo ?? DEFAULT_START_ELO) || DEFAULT_START_ELO)),
    best_rank: rsRaw.best_rank > 0 ? Math.floor(Number(rsRaw.best_rank)) : null,
    settled_days: Math.max(0, Math.floor(Number(rsRaw.settled_days ?? 0) || 0)),
    sum_ranks: Math.max(0, Math.floor(Number(rsRaw.sum_ranks ?? 0) || 0))
  };

  const dcRaw = base.daily_counters && typeof base.daily_counters === 'object' ? base.daily_counters : {};
  const dcDay = String(dcRaw.day || '').slice(0, 10);
  const dailyCounters = {
    day: /^\d{4}-\d{2}-\d{2}$/.test(dcDay) ? dcDay : '',
    pve_normal: Math.max(0, Math.floor(Number(dcRaw.pve_normal ?? 0) || 0)),
    pve_hard: Math.max(0, Math.floor(Number(dcRaw.pve_hard ?? 0) || 0)),
    pvp_rewards: Math.max(0, Math.floor(Number(dcRaw.pvp_rewards ?? 0) || 0))
  };

  const mailbox = Array.isArray(base.mailbox)
    ? base.mailbox.map(normalizeMail).filter(Boolean).slice(0, MAX_MAILBOX_SIZE)
    : [];

  return {
    power_up: powerUp,
    items,
    daily_streak: dailyStreak,
    free_wins: freeWins,
    free_losses: freeLosses,
    last_daily_reward: lastDailyReward,
    daily_rank: dailyRank,
    rank_history_days: rankHistoryDays,
    settled_rank_days: settledRankDays,
    rank_stats: rankStats,
    daily_counters: dailyCounters,
    mailbox
  };
}

export function getEffectiveDailyCounters(inventory, now = Date.now()) {
  const inv = normalizeInventory(inventory);
  const today = todayVnKey(now);
  if (inv.daily_counters?.day === today) {
    return { ...inv.daily_counters };
  }
  return { day: today, pve_normal: 0, pve_hard: 0, pvp_rewards: 0 };
}

export function getEffectiveDailyRank(inventory, now = Date.now()) {
  const inv = normalizeInventory(inventory);
  const today = todayVnKey(now);
  if (inv.daily_rank && inv.daily_rank.day === today) {
    return {
      ...inv.daily_rank,
      onBoard: inv.daily_rank.wins >= 1
    };
  }
  return {
    day: today,
    elo: DEFAULT_START_ELO,
    wins: 0,
    losses: 0,
    reached_at: 0,
    onBoard: false
  };
}

export function getDailySnapshotForDay(inventory, dayKey) {
  const inv = normalizeInventory(inventory);
  if (inv.daily_rank?.day === dayKey) return inv.daily_rank;
  return inv.rank_history_days.find(d => d.day === dayKey) || null;
}

function archiveStaleDailyRank(inv, today) {
  if (inv.daily_rank && inv.daily_rank.day < today) {
    const old = inv.daily_rank;
    if (old.wins >= 1 && !inv.rank_history_days.some(d => d.day === old.day)) {
      inv.rank_history_days = [old, ...inv.rank_history_days].slice(0, 7);
    }
    inv.daily_rank = null;
    return true;
  }
  return false;
}

export function computeDayLeaderboard(profiles, dayKey = todayVnKey()) {
  const rows = [];
  for (const p of profiles || []) {
    if (!p?.id) continue;
    const inv = normalizeInventory(p.inventory);
    const snap = getDailySnapshotForDay(inv, dayKey);
    if (!snap || snap.wins < 1) continue;
    rows.push({
      ...p,
      inventory: inv,
      dailyDay: dayKey,
      dailyElo: snap.elo,
      dailyWins: snap.wins,
      dailyLosses: snap.losses,
      reachedAt: snap.reached_at || Number.MAX_SAFE_INTEGER
    });
  }
  rows.sort((a, b) => {
    if (b.dailyElo !== a.dailyElo) return b.dailyElo - a.dailyElo;
    if (a.reachedAt !== b.reachedAt) return a.reachedAt - b.reachedAt;
    if (b.dailyWins !== a.dailyWins) return b.dailyWins - a.dailyWins;
    return String(a.id).localeCompare(String(b.id));
  });
  return rows.map((r, idx) => ({ ...r, rank: idx + 1 }));
}

export function getDailyLeaderboardRewardTier(rank) {
  const r = Math.max(1, Math.floor(Number(rank) || 1));
  if (r === 1) return { label: 'Top 1', powerUp: 10, rare: 8, common: 20 };
  if (r === 2) return { label: 'Top 2', powerUp: 7, rare: 6, common: 15 };
  if (r === 3) return { label: 'Top 3', powerUp: 5, rare: 5, common: 12 };
  if (r <= 10) return { label: 'Top 4–10', powerUp: 3, rare: 3, common: 8 };
  if (r <= 100) return { label: 'Top 11–100', powerUp: 2, rare: 2, common: 5 };
  return { label: 'Top 101+', powerUp: 1, rare: 1, common: 3 };
}

export function pushMailToInventory(inv, mail) {
  const clean = normalizeMail(mail);
  if (!clean) return false;
  if (!Array.isArray(inv.mailbox)) inv.mailbox = [];
  if (inv.mailbox.some(m => m.id === clean.id)) return false;
  inv.mailbox = [clean, ...inv.mailbox].slice(0, MAX_MAILBOX_SIZE);
  return true;
}

export function claimMailFromInventory(inventory, mailId) {
  const inv = normalizeInventory(inventory);
  const idx = inv.mailbox.findIndex(m => m.id === mailId);
  if (idx < 0) {
    return { inventory: inv, claimedCount: 0, gainedPowerUp: 0, gainedItems: [] };
  }
  const [mail] = inv.mailbox.splice(idx, 1);
  inv.power_up += mail.powerUp || 0;
  for (const it of mail.items || []) {
    inv.items[it.itemId] = (inv.items[it.itemId] || 0) + it.qty;
  }
  return {
    inventory: inv,
    claimedCount: 1,
    gainedPowerUp: mail.powerUp || 0,
    gainedItems: mail.items || []
  };
}

export function claimAllMailsFromInventory(inventory) {
  const inv = normalizeInventory(inventory);
  const mails = inv.mailbox;
  if (!mails.length) {
    return { inventory: inv, claimedCount: 0, gainedPowerUp: 0, gainedItems: [] };
  }
  let gainedPowerUp = 0;
  const counts = {};
  for (const mail of mails) {
    gainedPowerUp += mail.powerUp || 0;
    for (const it of mail.items || []) {
      counts[it.itemId] = (counts[it.itemId] || 0) + it.qty;
    }
  }
  inv.power_up += gainedPowerUp;
  for (const [idStr, qty] of Object.entries(counts)) {
    const id = Number(idStr);
    inv.items[id] = (inv.items[id] || 0) + qty;
  }
  const gainedItems = Object.entries(counts)
    .map(([idStr, qty]) => ({ itemId: Number(idStr), qty }))
    .sort((a, b) => {
      const aRare = RARE_BATTLE_ITEM_IDS.includes(a.itemId) ? 0 : 1;
      const bRare = RARE_BATTLE_ITEM_IDS.includes(b.itemId) ? 0 : 1;
      if (aRare !== bRare) return aRare - bRare;
      return b.qty - a.qty || a.itemId - b.itemId;
    });
  inv.mailbox = [];
  return { inventory: inv, claimedCount: mails.length, gainedPowerUp, gainedItems };
}

export function settleDailyLeaderboardForProfile(profile, allProfiles, now = Date.now(), rngFn = Math.random) {
  const inv = normalizeInventory(profile?.inventory);
  const today = todayVnKey(now);
  let changed = archiveStaleDailyRank(inv, today);
  let nextElo = getEffectiveDailyRank(inv, now).elo;
  const addedMails = [];

  if (Number(profile?.elo) !== nextElo) {
    changed = true;
  }

  // Find all past days with >= 1 win not yet settled
  const candidateDays = [...new Set(inv.rank_history_days.filter(d => d.day < today && d.wins >= 1).map(d => d.day))]
    .filter(day => !inv.settled_rank_days.includes(day))
    .sort();

  for (const day of candidateDays) {
    const board = computeDayLeaderboard(allProfiles, day);
    const entry = board.find(r => r.id === profile.id);
    if (!entry) continue;
    const rank = entry.rank;
    const tier = getDailyLeaderboardRewardTier(rank);
    const items = rollTierItems({ rareCount: tier.rare, commonCount: tier.common }, rngFn);
    const mail = {
      id: `rank_${day}_${profile.id}`,
      kind: 'daily_rank',
      title: `🏆 BXH Ngày ${formatShortVnDate(day)} — Hạng #${rank} (${tier.label})`,
      sub: `Elo tổng kết ${entry.dailyElo} · ${entry.dailyWins}W/${entry.dailyLosses}L (trong ${board.length} đấu thủ)`,
      createdAt: toMs(now),
      powerUp: tier.powerUp,
      items
    };
    if (pushMailToInventory(inv, mail)) {
      addedMails.push(mail);
    }
    inv.rank_stats.settled_days += 1;
    inv.rank_stats.sum_ranks += rank;
    inv.rank_stats.best_rank = inv.rank_stats.best_rank ? Math.min(inv.rank_stats.best_rank, rank) : rank;
    inv.rank_stats.best_elo = Math.max(inv.rank_stats.best_elo, entry.dailyElo);
    inv.settled_rank_days = [...new Set([...inv.settled_rank_days, day])].slice(-14);
    changed = true;
  }

  return { changed, nextElo, inventory: inv, addedMails };
}

export function recordRankedMatchOutcome(curProfile, { isWin, newElo, teamMonsters = [], turn = 3, now = Date.now(), rngFn = Math.random } = {}) {
  const nowMs = toMs(now);
  const today = todayVnKey(nowMs);
  const inv = normalizeInventory(curProfile?.inventory);
  archiveStaleDailyRank(inv, today);

  const prevSnap = (inv.daily_rank && inv.daily_rank.day === today)
    ? inv.daily_rank
    : { day: today, elo: DEFAULT_START_ELO, wins: 0, losses: 0, reached_at: 0 };

  const cleanElo = Math.max(ELO_FLOOR, Math.floor(Number(newElo ?? prevSnap.elo) || DEFAULT_START_ELO));
  const reachedAt = (cleanElo !== prevSnap.elo || prevSnap.wins + prevSnap.losses === 0)
    ? nowMs
    : (prevSnap.reached_at || nowMs);

  inv.daily_rank = {
    day: today,
    elo: cleanElo,
    wins: prevSnap.wins + (isWin ? 1 : 0),
    losses: prevSnap.losses + (isWin ? 0 : 1),
    reached_at: reachedAt
  };
  inv.rank_stats.best_elo = Math.max(inv.rank_stats.best_elo || DEFAULT_START_ELO, cleanElo);

  const counters = getEffectiveDailyCounters(inv, nowMs);
  let addedMail = null;
  if (turn >= 3 && counters.pvp_rewards < DAILY_PVP_REWARD_CAP) {
    counters.pvp_rewards += 1;
    inv.daily_counters = counters;
    const mail = isWin
      ? {
          id: `pvpr_w_${today}_${nowMs}_${Math.floor(Number(rngFn()) * 1e6)}`,
          kind: 'pvp_ranked',
          title: `⚔️ Thắng PvP Chuẩn (${counters.pvp_rewards}/${DAILY_PVP_REWARD_CAP} hôm nay)`,
          sub: `Đạt ${cleanElo} Elo · Trận ${turn} lượt`,
          createdAt: nowMs,
          powerUp: 1,
          items: rollTierItems({ rareCount: 1, commonCount: 2 }, rngFn)
        }
      : {
          id: `pvpr_l_${today}_${nowMs}_${Math.floor(Number(rngFn()) * 1e6)}`,
          kind: 'pvp_ranked',
          title: `⚔️ Hoàn thành PvP Chuẩn (${counters.pvp_rewards}/${DAILY_PVP_REWARD_CAP} hôm nay)`,
          sub: `Quà khích lệ trận ${turn} lượt`,
          createdAt: nowMs,
          powerUp: 0,
          items: rollTierItems({ rareCount: 0, commonCount: 1 }, rngFn)
        };
    if (pushMailToInventory(inv, mail)) addedMail = mail;
  } else {
    inv.daily_counters = counters;
  }

  return {
    elo: cleanElo,
    wins: (curProfile?.wins || 0) + (isWin ? 1 : 0),
    losses: (curProfile?.losses || 0) + (isWin ? 0 : 1),
    streak: isWin ? (curProfile?.streak || 0) + 1 : 0,
    ace_usage: mergeAceUsage(curProfile?.ace_usage, teamMonsters),
    inventory: inv,
    addedMail
  };
}

export function recordFreePvpMatchOutcome(curProfile, { isWin, turn = 3, now = Date.now(), rngFn = Math.random } = {}) {
  const nowMs = toMs(now);
  const today = todayVnKey(nowMs);
  const inv = normalizeInventory(curProfile?.inventory);
  if (isWin) inv.free_wins = (inv.free_wins || 0) + 1;
  else inv.free_losses = (inv.free_losses || 0) + 1;

  const counters = getEffectiveDailyCounters(inv, nowMs);
  let addedMail = null;
  if (isWin && turn >= 3 && counters.pvp_rewards < DAILY_PVP_REWARD_CAP) {
    counters.pvp_rewards += 1;
    const mail = {
      id: `pvpf_w_${today}_${nowMs}_${Math.floor(Number(rngFn()) * 1e6)}`,
      kind: 'pvp_free',
      title: `⚔️ Thắng PvP Tự do (${counters.pvp_rewards}/${DAILY_PVP_REWARD_CAP} hôm nay)`,
      sub: `Trận ${turn} lượt`,
      createdAt: nowMs,
      powerUp: 0,
      items: rollTierItems({ rareCount: 1, commonCount: 2 }, rngFn)
    };
    if (pushMailToInventory(inv, mail)) addedMail = mail;
  }
  inv.daily_counters = counters;
  return { inventory: inv, addedMail };
}

export function recordPveMatchOutcome(inventory, { pveMode, isWin, now = Date.now(), rngFn = Math.random } = {}) {
  const nowMs = toMs(now);
  const today = todayVnKey(nowMs);
  const inv = normalizeInventory(inventory);
  const counters = getEffectiveDailyCounters(inv, nowMs);
  let addedMail = null;

  if (isWin && pveMode === 'ai-hard' && counters.pve_hard < DAILY_PVE_REWARD_CAP) {
    counters.pve_hard += 1;
    const firstHardWin = counters.pve_hard === 1;
    const mail = {
      id: `pve_h_${today}_${counters.pve_hard}_${nowMs}`,
      kind: 'pve',
      title: `🤖 Thắng AI Mạnh (${counters.pve_hard}/${DAILY_PVE_REWARD_CAP} hôm nay)`,
      sub: firstHardWin ? 'Thưởng đặc biệt trận thắng đầu ngày (+1 Power Potion)!' : 'Quà luyện tập AI Mạnh',
      createdAt: nowMs,
      powerUp: firstHardWin ? 1 : 0,
      items: rollTierItems({ rareCount: 1, commonCount: 3 }, rngFn)
    };
    if (pushMailToInventory(inv, mail)) addedMail = mail;
  } else if (isWin && pveMode === 'ai-normal' && counters.pve_normal < DAILY_PVE_REWARD_CAP) {
    counters.pve_normal += 1;
    const bonusRare = Number(rngFn()) < 0.25 ? 1 : 0;
    const mail = {
      id: `pve_n_${today}_${counters.pve_normal}_${nowMs}`,
      kind: 'pve',
      title: `🤖 Thắng AI Thường (${counters.pve_normal}/${DAILY_PVE_REWARD_CAP} hôm nay)`,
      sub: bonusRare ? 'May mắn rơi thêm 1 Item Hiếm!' : 'Quà luyện tập AI Thường',
      createdAt: nowMs,
      powerUp: 0,
      items: rollTierItems({ rareCount: bonusRare, commonCount: 2 }, rngFn)
    };
    if (pushMailToInventory(inv, mail)) addedMail = mail;
  }

  inv.daily_counters = counters;
  return { inventory: inv, addedMail, counters };
}

export function recordAiRankedMatchOutcome(curProfile, { tierLabel = 'Vàng', tierElo = 1400, powerUp = 1, rare = 1, common = 3, isWin = true, newElo, teamMonsters = [], turn = 1, now = Date.now(), rngFn = Math.random } = {}) {
  const nowMs = toMs(now);
  const today = todayVnKey(nowMs);
  const inv = normalizeInventory(curProfile?.inventory);
  archiveStaleDailyRank(inv, today);

  const prevSnap = (inv.daily_rank && inv.daily_rank.day === today)
    ? inv.daily_rank
    : { day: today, elo: DEFAULT_START_ELO, wins: 0, losses: 0, reached_at: 0 };

  const cleanElo = Math.max(ELO_FLOOR, Math.floor(Number(newElo ?? prevSnap.elo) || DEFAULT_START_ELO));
  const reachedAt = (cleanElo !== prevSnap.elo || prevSnap.wins + prevSnap.losses === 0)
    ? nowMs
    : (prevSnap.reached_at || nowMs);

  inv.daily_rank = {
    day: today,
    elo: cleanElo,
    wins: prevSnap.wins + (isWin ? 1 : 0),
    losses: prevSnap.losses + (isWin ? 0 : 1),
    reached_at: reachedAt
  };
  inv.rank_stats.best_elo = Math.max(inv.rank_stats.best_elo || DEFAULT_START_ELO, cleanElo);

  let addedMail = null;
  if (isWin) {
    // Unlimited mailbox reward per user request (AI Chuẩn is genuinely tough!)
    const mail = {
      id: `ai_rank_${today}_${nowMs}_${Math.floor(Number(rngFn()) * 1e6)}`,
      kind: 'ai_ranked',
      title: `🏆 Thắng AI Chuẩn (${tierLabel})`,
      sub: `Elo ${cleanElo} (đối thủ ${tierElo}) · Trận ${turn} lượt`,
      createdAt: nowMs,
      powerUp: Math.max(0, Math.floor(powerUp)),
      items: rollTierItems({ rareCount: rare, commonCount: common }, rngFn)
    };
    if (pushMailToInventory(inv, mail)) addedMail = mail;
  }

  return {
    elo: cleanElo,
    wins: (curProfile?.wins || 0) + (isWin ? 1 : 0),
    losses: (curProfile?.losses || 0) + (isWin ? 0 : 1),
    streak: isWin ? (curProfile?.streak || 0) + 1 : 0,
    ace_usage: mergeAceUsage(curProfile?.ace_usage, teamMonsters),
    inventory: inv,
    addedMail
  };
}

export function buildPublicPlayerStats(profileRow, todayBoard = [], now = Date.now()) {
  const inv = normalizeInventory(profileRow?.inventory);
  const effDaily = getEffectiveDailyRank(inv, now);
  const rankedWins = Number(profileRow?.wins ?? 0) || 0;
  const rankedLosses = Number(profileRow?.losses ?? 0) || 0;
  const freeWins = inv.free_wins || 0;
  const freeLosses = inv.free_losses || 0;
  const totalWins = rankedWins + freeWins;
  const totalLosses = rankedLosses + freeLosses;
  const totalPvp = totalWins + totalLosses;
  const winrate = totalPvp > 0 ? Math.round((totalWins / totalPvp) * 100) : 0;
  const boardEntry = (todayBoard || []).find(r => r.id === profileRow?.id) || null;
  const rs = inv.rank_stats || { best_elo: DEFAULT_START_ELO, best_rank: null, settled_days: 0, sum_ranks: 0 };
  const avgRank = rs.settled_days > 0 ? Math.round((rs.sum_ranks / rs.settled_days) * 10) / 10 : null;
  return {
    id: profileRow?.id || '',
    nickname: profileRow?.nickname || 'Trainer',
    avatarMonsterId: Number(profileRow?.avatar_monster_id) || 3,
    aceUsage: profileRow?.ace_usage || {},
    totalPvp,
    totalWins,
    totalLosses,
    rankedWins,
    rankedLosses,
    freeWins,
    freeLosses,
    winrate,
    streak: Number(profileRow?.streak ?? 0) || 0,
    currentElo: effDaily.elo,
    bestElo: Math.max(rs.best_elo || DEFAULT_START_ELO, effDaily.elo),
    currentRank: boardEntry ? boardEntry.rank : null,
    avgRank,
    bestRank: rs.best_rank || (boardEntry ? boardEntry.rank : null),
    settledDays: rs.settled_days || 0,
    dailyWins: effDaily.wins,
    dailyLosses: effDaily.losses
  };
}

export function canClaimDaily(lastClaimDateStr, now = new Date()) {
  if (!lastClaimDateStr) return true;
  return String(lastClaimDateStr).slice(0, 10) < todayVnKey(now);
}

export function getNextDailyStreak(inventory, lastClaimDateStr, now = new Date()) {
  const inv = normalizeInventory(inventory);
  const lastDay = lastClaimDateStr ? String(lastClaimDateStr).slice(0, 10) : '';
  const prev = inv.daily_streak || 0;
  const continued = Boolean(lastDay && lastDay === yesterdayVnKey(now) && prev >= 1 && prev < 7);
  const streak = continued ? prev + 1 : 1;
  const tier = DAILY_LOGIN_TIERS[streak - 1] || DAILY_LOGIN_TIERS[0];
  const qty = tier.powerUp + tier.rare + tier.common;
  return { streak, qty, tier };
}

export function applyDailyReward(inventory, lastClaimDateStr = null, now = new Date(), rngFn = Math.random) {
  const inv = normalizeInventory(inventory);
  const { streak, qty, tier } = getNextDailyStreak(inv, lastClaimDateStr, now);
  const rewards = rollTierItems({ rareCount: tier.rare, commonCount: tier.common }, rngFn);
  for (const r of rewards) {
    inv.items[r.itemId] = (inv.items[r.itemId] || 0) + r.qty;
  }
  inv.power_up += tier.powerUp || 0;
  const firstItemId = rewards[0]?.itemId || 0;
  const claimDate = todayVnKey(now);
  inv.daily_streak = streak;
  inv.last_daily_reward = {
    date: claimDate,
    streak,
    powerUp: tier.powerUp || 0,
    totalQty: qty,
    rewards
  };
  return { inventory: inv, claimDate, itemId: firstItemId, qty, powerUp: tier.powerUp || 0, tier, streak, rewards };
}

export function validateTeamAgainstInventory(team, inventory) {
  const inv = normalizeInventory(inventory);
  const monsters = Array.isArray(team?.monsters) ? team.monsters : [];
  const potions = Array.isArray(team?.potions) ? team.potions : [];

  let totalPu = 0;
  for (const m of monsters) {
    totalPu += Math.max(0, Math.floor(Number(m?.pu) || 0));
  }
  if (totalPu > inv.power_up) {
    return {
      ok: false,
      reason: `Tổng bình Power-Up đang dùng (${totalPu}) vượt quá số sở hữu (${inv.power_up}).`
    };
  }

  for (const p of potions) {
    const id = Number(p?.id);
    const qty = Math.max(0, Math.floor(Number(p?.qty) || 0));
    if (qty <= 0) continue;
    const owned = inv.items[id] || 0;
    if (qty > owned) {
      return {
        ok: false,
        reason: `Item #${id} chọn ${qty} nhưng tài khoản chỉ có ${owned}.`
      };
    }
  }

  return { ok: true, totalPu };
}

export function canonicalSkillId(skillId) {
  const id = Number(skillId) || 0;
  return id >= 5000 && id < 10000 ? id - 5000 : id;
}

export function validateRankedTeam(D, team) {
  const monsters = Array.isArray(team?.monsters) ? team.monsters : [];
  if (monsters.length !== 6) {
    return { ok: false, reason: `PvP Chuẩn yêu cầu đủ 6 Monster (hiện có ${monsters.length}/6).` };
  }

  const seenMonIds = new Set();
  for (let i = 0; i < monsters.length; i++) {
    const m = monsters[i];
    const id = Number(m?.id);
    const mon = D?.M?.[id];
    if (!mon) {
      return { ok: false, reason: `Slot #${i + 1}: Monster không hợp lệ.` };
    }
    if (seenMonIds.has(id)) {
      return { ok: false, reason: `Không được chọn trùng Monster (${mon.name}).` };
    }
    seenMonIds.add(id);

    if ((Number(m?.lv) || 0) !== 100) {
      return { ok: false, reason: `${mon.name} cần đạt Lv.100 để đấu PvP Chuẩn.` };
    }
    if ((Number(m?.idv) || 0) !== 120) {
      return { ok: false, reason: `${mon.name} cần IDV 120 để đấu PvP Chuẩn.` };
    }
    if ((Number(m?.train) || 0) !== 2) {
      return { ok: false, reason: `${mon.name} cần Train 2 để đấu PvP Chuẩn.` };
    }
    if (m?.shiny) {
      return { ok: false, reason: `${mon.name}: PvP Chuẩn không cho phép dùng Shiny.` };
    }
    if ((Number(m?.pu) || 0) !== 0) {
      return { ok: false, reason: `${mon.name}: PvP Chuẩn không cho phép dùng bình Power-Up.` };
    }
    const maxEp = maxExtraPoints(D, id, 100, false);
    const pts = Array.isArray(m?.pts) ? m.pts : [0, 0, 0];
    const sumEp = (Number(pts[0]) || 0) + (Number(pts[1]) || 0) + (Number(pts[2]) || 0);
    if (sumEp !== maxEp) {
      return { ok: false, reason: `${mon.name}: Cần cộng đủ ${maxEp} điểm PT (hiện ${sumEp}/${maxEp}).` };
    }

    const skills = Array.isArray(m?.skills) ? m.skills.map(Number).filter(Boolean) : [];
    if (skills.length !== 4) {
      return { ok: false, reason: `${mon.name} cần đủ 4 skill hợp lệ (hiện có ${skills.length}/4).` };
    }

    const learnableSet = new Set(
      getLearnableSkills(D, id, Number(m.lv) || 100, Number(m.personality) || 0).combined.map(x => x.skillId)
    );
    const seenBase = new Set();
    for (const sid of skills) {
      if (!learnableSet.has(sid)) {
        const sName = D?.S?.[sid]?.name || `#${sid}`;
        return { ok: false, reason: `${mon.name}: Skill ${sName} không thuộc bộ kỹ năng của Monster này.` };
      }
      const base = canonicalSkillId(sid);
      if (seenBase.has(base)) {
        const sName = D?.S?.[sid]?.name || `#${sid}`;
        return { ok: false, reason: `${mon.name}: Không được chọn trùng skill (${sName}, kể cả bản nâng cấp & thường).` };
      }
      seenBase.add(base);
    }
  }

  return { ok: true };
}

export function isRankedMatchEligible(battleState, seats = null) {
  if (!battleState || !battleState.winner) return { ok: false, reason: 'Trận chưa kết thúc.' };
  const sA = battleState.sides?.A;
  const sB = battleState.sides?.B;
  if (!sA || !sB) return { ok: false, reason: 'Thiếu dữ liệu đội.' };

  if (seats) {
    const uidA = seats.A?.userId;
    const uidB = seats.B?.userId;
    if (!uidA || !uidB) return { ok: false, reason: 'Cần cả 2 người chơi đăng nhập tài khoản.' };
    if (uidA === uidB) return { ok: false, reason: 'Không tính Elo khi 2 bên dùng cùng 1 tài khoản.' };
  }

  if (sA.team.length !== 6 || sB.team.length !== 6) {
    return { ok: false, reason: 'PvP Chuẩn yêu cầu mỗi bên đủ 6 Monster.' };
  }
  if (!sA.team.every(m => m.lv === 100) || !sB.team.every(m => m.lv === 100)) {
    return { ok: false, reason: 'PvP Chuẩn yêu cầu toàn bộ Monster đạt Lv.100.' };
  }
  if (new Set(sA.team.map(m => Number(m.id))).size !== 6 || new Set(sB.team.map(m => Number(m.id))).size !== 6) {
    return { ok: false, reason: 'PvP Chuẩn không cho phép trùng Monster trong cùng đội.' };
  }
  for (const sideTeam of [sA.team, sB.team]) {
    for (const f of sideTeam) {
      if (f?.cfg?.shiny) {
        return { ok: false, reason: 'PvP Chuẩn không cho phép dùng Shiny.' };
      }
      if ((Number(f?.pu) || 0) !== 0) {
        return { ok: false, reason: 'PvP Chuẩn không cho phép dùng Power-Up.' };
      }
      const skills = f?.cfg?.skills || [];
      if (skills.length !== 4 || new Set(skills.map(canonicalSkillId)).size !== 4) {
        return { ok: false, reason: 'PvP Chuẩn yêu cầu mỗi Monster đủ 4 skill không trùng.' };
      }
    }
  }
  if ((sA.potionsUsed || 0) > 0 || (sB.potionsUsed || 0) > 0) {
    return { ok: false, reason: 'Đã dùng Item trong trận — không tính Elo chuẩn.' };
  }

  return { ok: true };
}

/**
 * Ranked Elo formula (K = 32):
 * - High Elo vs much lower Elo (diff >= 400): winner +0 (prevents clone farming).
 * - Early forfeit: turn <= 1 -> winner +0, quitter -6; turn === 2 -> 0.35x scale; turn >= 3 or normal KO -> 1.0x.
 * - Normal ranked win vs <= 400 diff grants at least +1 Elo; loser clamped >= ELO_FLOOR (800).
 */
export function calcRankedEloDelta(winnerElo = DEFAULT_START_ELO, loserElo = DEFAULT_START_ELO, { isForfeit = false, turn = 1 } = {}) {
  const rW = Math.max(ELO_FLOOR, Number(winnerElo) || DEFAULT_START_ELO);
  const rL = Math.max(ELO_FLOOR, Number(loserElo) || DEFAULT_START_ELO);
  const expectedW = 1 / (1 + Math.pow(10, (rL - rW) / 400));
  const K = 32;
  const diff = rW - rL;

  if (isForfeit && turn <= 1) {
    return {
      winnerDelta: 0,
      loserDelta: Math.max(ELO_FLOOR, rL - 6) - rL,
      newWinnerElo: rW,
      newLoserElo: Math.max(ELO_FLOOR, rL - 6),
      note: 'Đầu hàng quá sớm (Lượt 1): người thắng +0, người bỏ cuộc -6 Elo.'
    };
  }

  const mult = isForfeit && turn === 2 ? 0.35 : 1;
  let winGain = Math.round(K * (1 - expectedW) * mult);
  let loseDrop = Math.round(K * (1 - expectedW) * mult);

  if (diff >= 400) {
    winGain = 0;
    loseDrop = Math.min(loseDrop, 1);
  } else {
    winGain = Math.max(1, winGain);
    loseDrop = Math.max(1, loseDrop);
  }

  const nextW = rW + winGain;
  const nextL = Math.max(ELO_FLOOR, rL - loseDrop);
  return {
    winnerDelta: nextW - rW,
    loserDelta: nextL - rL,
    newWinnerElo: nextW,
    newLoserElo: nextL,
    note: isForfeit && turn === 2 ? 'Đầu hàng sớm (Lượt 2): giảm hệ số Elo.' : 'Trận PvP Chuẩn hợp lệ.'
  };
}

export function mergeAceUsage(prevUsage, teamMonsters) {
  const next = { ...(prevUsage && typeof prevUsage === 'object' ? prevUsage : {}) };
  for (const m of teamMonsters || []) {
    const id = Number(m?.id);
    if (!id) continue;
    next[id] = (Number(next[id]) || 0) + 1;
  }
  return next;
}

export function getTopAceMonsterId(aceUsage, fallbackId = 3) {
  if (!aceUsage || typeof aceUsage !== 'object') return fallbackId;
  let bestId = fallbackId;
  let bestCnt = -1;
  for (const [k, v] of Object.entries(aceUsage)) {
    const id = Number(k);
    const cnt = Number(v) || 0;
    if (id > 0 && cnt > bestCnt) {
      bestCnt = cnt;
      bestId = id;
    }
  }
  return bestId;
}
