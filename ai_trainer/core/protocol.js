/**
 * Shared PvP Room protocol message constants & team/action/state sanitizers.
 * Used by both browser client and Cloudflare Worker room server.
 */

import {
  clamp,
  calcStats,
  maxExtraPoints,
  getMonsterOpenSkill,
  getLearnableSkills,
  getDefaultSkills
} from './stats.js';
import { validateRankedTeam, canonicalSkillId } from './ranked.js';

export const MSG = {
  // Client -> Server
  JOIN_ROOM: 'join_room',
  SUBMIT_TEAM: 'submit_team',
  SET_READY: 'set_ready',
  SET_POWERUP: 'set_powerup',
  PREVIEW_READY: 'preview_ready',
  ANIM_DONE: 'anim_done',
  EXTEND_BAG_TIME: 'extend_bag_time',
  SUBMIT_ACTION: 'submit_action',
  REMATCH: 'rematch',
  PING: 'ping',

  // Server -> Client
  ROOM_STATE: 'room_state',
  BATTLE_START: 'battle_start',
  TURN_WAIT: 'turn_wait',
  POTION_RESULT: 'potion_result',
  TURN_RESULT: 'turn_result',
  BATTLE_END: 'battle_end',
  ERROR: 'error',
  PONG: 'pong'
};

export const ACTION_TYPE = {
  SKILL: 'skill',
  SWITCH: 'switch',
  POTION: 'potion',
  FORFEIT: 'forfeit'
};

export function sanitizeRules(raw = {}) {
  const rankedMode = Boolean(raw.rankedMode);
  const noItems = Boolean(raw.noItems || rankedMode);
  const lvCap = rankedMode ? 100 : (Number(raw.lvCap) === 50 ? 50 : 100);
  const potionCap = noItems ? 0 : Math.max(0, Math.min(20, Math.floor(Number(raw.potionCap ?? 0) || 0)));
  const potionPerTurn = noItems ? 0 : Math.max(0, Math.min(5, Math.floor(Number(raw.potionPerTurn ?? 1) || 0)));
  const turnTimeoutSec = raw.turnTimeoutSec === 0
    ? 0
    : clamp(Math.floor(Number(raw.turnTimeoutSec ?? 10) || 10), 10, 120);
  return {
    rankedMode,
    noItems,
    lvCap,
    potionCap,
    potionPerTurn,
    allowPotential: raw.allowPotential !== false,
    puCap: rankedMode ? 0 : 8,
    turnTimeoutSec
  };
}

export function sanitizeMonsterConfig(raw) {
  return {
    id: Number(raw.id) || 1,
    lv: Math.max(1, Math.min(100, Math.floor(Number(raw.lv) || 100))),
    idv: Math.max(0, Math.min(120, Math.floor(Number(raw.idv) || 0))),
    train: Math.max(0, Math.min(2, Math.floor(Number(raw.train) || 0))),
    shiny: Boolean(raw.shiny),
    personality: Number(raw.personality) || 0,
    pts: Array.isArray(raw.pts)
      ? [Number(raw.pts[0]) || 0, Number(raw.pts[1]) || 0, Number(raw.pts[2]) || 0]
      : [0, 0, 0],
    pu: Math.max(0, Math.min(8, Math.floor(Number(raw.pu) || 0))),
    potential: Number(raw.potential) || 0,
    open: Number(raw.open) || 0,
    skills: Array.isArray(raw.skills) ? raw.skills.map(Number).filter(Boolean).slice(0, 4) : []
  };
}

export function sanitizeAndValidateTeam(D, rawTeam, rules = {}) {
  const normRules = sanitizeRules(rules);
  if (!rawTeam || !Array.isArray(rawTeam.monsters) || !rawTeam.monsters.length) {
    return { ok: false, reason: 'Đội hình phải có ít nhất 1 Monster.' };
  }

  if (normRules.rankedMode) {
    const rawCheck = validateRankedTeam(D, { monsters: rawTeam.monsters.slice(0, 6).map(sanitizeMonsterConfig) });
    if (!rawCheck.ok) {
      return rawCheck;
    }
  }

  const monsters = [];
  for (const rawM of rawTeam.monsters.slice(0, 6)) {
    const cfg = sanitizeMonsterConfig(rawM);
    if (!D?.M?.[cfg.id]) {
      return { ok: false, reason: `Monster ID #${cfg.id} không tồn tại.` };
    }
    cfg.lv = clamp(cfg.lv, 1, normRules.lvCap);
    cfg.pu = clamp(cfg.pu, 0, normRules.puCap);

    // Validate Extra Points within growth cap
    const maxEp = maxExtraPoints(D, cfg.id, cfg.lv, cfg.shiny);
    let p0 = Math.max(0, Math.floor(cfg.pts[0] || 0));
    let p1 = Math.max(0, Math.floor(cfg.pts[1] || 0));
    let p2 = Math.max(0, Math.floor(cfg.pts[2] || 0));
    const sumEp = p0 + p1 + p2;
    if (sumEp > maxEp && sumEp > 0) {
      const k = maxEp / sumEp;
      p0 = Math.floor(p0 * k);
      p1 = Math.floor(p1 * k);
      p2 = Math.max(0, maxEp - p0 - p1);
    }
    cfg.pts = [p0, p1, p2];

    // Validate personality
    const exts = D.EXT?.[cfg.id]?.personalities || [];
    if (cfg.personality && exts.length && !exts.some(p => p.id === cfg.personality)) {
      cfg.personality = exts[0].id;
    }

    // Validate open skill & potential
    const validOpen = getMonsterOpenSkill(D, cfg.id);
    cfg.open = (cfg.open && cfg.open === validOpen) ? validOpen : 0;

    const validPots = D.MP?.[cfg.id] || [];
    cfg.potential = (cfg.potential && validPots.includes(cfg.potential)) ? cfg.potential : 0;

    // Validate learnable skills (disallow duplicate base/upgraded skills in all modes)
    const learnableSet = new Set(getLearnableSkills(D, cfg.id, cfg.lv, cfg.personality).combined.map(x => x.skillId));
    const validSkills = [];
    const seenBase = new Set();
    for (const sid of cfg.skills) {
      const base = canonicalSkillId(sid);
      if (learnableSet.has(sid) && !seenBase.has(base)) {
        seenBase.add(base);
        validSkills.push(sid);
      }
      if (validSkills.length >= 4) break;
    }
    cfg.skills = validSkills.length ? validSkills : getDefaultSkills(D, cfg.id, cfg.lv);
    if (!cfg.skills.length) {
      return { ok: false, reason: `Monster #${cfg.id} chưa có kỹ năng hợp lệ ở Lv.${cfg.lv}.` };
    }
    monsters.push(cfg);
  }

  // Validate potions (battle items only, category 8)
  const potionMap = new Map();
  for (const p of Array.isArray(rawTeam.potions) ? rawTeam.potions : []) {
    const id = Number(p?.id);
    const qty = clamp(Math.floor(Number(p?.qty) || 0), 0, 99);
    const it = D?.items?.[id];
    if (it && it.cat === 8 && it.usable && qty > 0) {
      potionMap.set(id, Math.min(99, (potionMap.get(id) || 0) + qty));
    }
  }
  const potions = [...potionMap.entries()].map(([id, qty]) => ({ id, qty }));

  return {
    ok: true,
    team: {
      name: String(rawTeam.name || 'Trainer').slice(0, 24),
      monsters,
      potions: normRules.noItems ? [] : potions
    }
  };
}

export function buildTeamPreviewPayload(D, team) {
  return (team?.monsters || []).map((rawCfg) => {
    const cfg = sanitizeMonsterConfig(rawCfg);
    const m = D?.M?.[cfg.id] || null;
    const stats = m ? calcStats(D, cfg) : { hp: 0, atk: 0, def: 0, spd: 0 };
    return {
      id: cfg.id,
      name: m?.name || `#${cfg.id}`,
      elem: m?.elem || 'common',
      icon: m?.icon || '',
      sprite: m?.sprite || '',
      star: m?.star || 1,
      lv: cfg.lv,
      shiny: Boolean(cfg.shiny),
      pu: cfg.pu || 0,
      stats,
      potential: cfg.potential || 0,
      open: cfg.open || 0,
      skills: [...(cfg.skills || [])]
    };
  });
}

function maskFighterSlot(f) {
  if (!f) return null;
  return {
    id: f.id,
    name: f.name,
    elem: f.elem,
    icon: f.icon,
    sprite: f.sprite,
    lv: f.lv,
    hp: f.hp,
    maxHp: f.maxHp,
    pu: f.pu || 0,
    prep: f.prep || 0,
    potential: f.potential || 0,
    shiny: Boolean(f.shiny ?? f.cfg?.shiny),
    st: f.st ? { ...f.st } : undefined,
    cfg: f.cfg ? {
      id: f.cfg.id,
      lv: f.cfg.lv,
      shiny: Boolean(f.cfg.shiny),
      pu: f.pu || 0,
      open: f.cfg.open || 0,
      potential: f.cfg.potential || 0,
      skills: [...(f.cfg.skills || [])]
    } : undefined,
    buffs: { atk: f.buffs?.atk || 0, def: f.buffs?.def || 0, spd: f.buffs?.spd || 0 },
    shield: f.shield ? { n: f.shield.n } : null,
    dot: f.dot ? { n: f.dot.n, elem: f.dot.elem, pct: f.dot.pct } : null,
    hot: f.hot ? { n: f.hot.n, pct: f.hot.pct } : null,
    stun: f.stun || 0,
    seal: { ...(f.seal || {}) },
    effAtk: f.effAtk,
    effDef: f.effDef,
    effSpd: f.effSpd
  };
}

export function sanitizeBattleViewForSide(state, viewerSide = 'A') {
  if (!state) return null;
  const maskSide = (sd, sideKey) => {
    if (!sd) return sd;
    if (sideKey === viewerSide) {
      return {
        active: sd.active,
        potions: (sd.potions || []).map(p => ({ ...p })),
        potionsUsed: sd.potionsUsed || 0,
        potionsUsedThisTurn: sd.potionsUsedThisTurn || 0,
        team: (sd.team || []).map(f => ({
          ...f,
          buffs: { ...(f.buffs || {}) },
          shield: f.shield ? { n: f.shield.n } : null,
          dot: f.dot ? { ...f.dot } : null,
          hot: f.hot ? { ...f.hot } : null,
          seal: { ...(f.seal || {}) },
          pp: { ...(f.pp || {}) }
        }))
      };
    }
    return {
      active: sd.active,
      potions: [],
      potionsUsed: sd.potionsUsed || 0,
      potionsUsedThisTurn: sd.potionsUsedThisTurn || 0,
      team: (sd.team || []).map((f, idx) => maskFighterSlot(f, idx === sd.active || f.hp <= 0))
    };
  };

  return {
    turn: state.turn,
    rules: state.rules ? { ...state.rules } : undefined,
    env: state.env ? { ...state.env } : null,
    winner: state.winner || null,
    pendingSwitch: Array.isArray(state.pendingSwitch) ? [...state.pendingSwitch] : [],
    sides: {
      A: maskSide(state.sides?.A, 'A'),
      B: maskSide(state.sides?.B, 'B')
    },
    log: Array.isArray(state.log) ? state.log : [],
    debugLog: [] // hide opponent's internal formula trace during PvP
  };
}

export function sanitizeTimelineForSide(timeline, viewerSide = 'A') {
  if (!Array.isArray(timeline)) return [];
  return timeline.map((beat) => ({
    evs: beat.evs || [],
    duration: beat.duration || 760,
    snap: beat.snap ? sanitizeBattleViewForSide(beat.snap, viewerSide) : null
  }));
}
