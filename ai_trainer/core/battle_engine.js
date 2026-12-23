/**
 * Bulu Monster Turn-Based Battle Engine (Browser + Cloudflare Worker ESM).
 * Formulas & mechanics verified against libiMonster.so.c and BULU_BATTLE_RESEARCH.md.
 */

import { calcStats } from './stats.js';
import { ACTION_TYPE, sanitizeMonsterConfig } from './protocol.js';

const BUFF_CAP = 50; // [-50%, +50%] confirmed in _addSkillBuff_BattleHelperFunc
const PU_RATE = 0.25; // +25% per Power-up bottle, max 8
export const FALLBACK_SKILL_ID = 999; // Baffle (common, 120 Pwr, self -20% max HP) when all skills have 0 PP/sealed

export function createRng(seed = 1) {
  let s = (Number(seed) || 1) >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function resolveSkill(D, id) {
  const sk = D.S?.[id];
  if (!sk) return null;
  if (sk.power >= 0 || id < 5000) return sk;
  const base = D.S?.[id - 5000];
  if (!base) return sk;
  return {
    ...base,
    ...sk,
    power: sk.power < 0 ? base.power : sk.power,
    condPower: sk.condPower < 0 ? base.condPower : sk.condPower,
    effectChance: sk.effectChance === 0 && !sk.fx.length ? base.effectChance : sk.effectChance,
    fx: sk.fx.length ? sk.fx : base.fx
  };
}

export function getTypeMult(D, tableName, atkElem, defElem) {
  const idxA = D.ELEM.indexOf(atkElem);
  const idxD = D.ELEM.indexOf(defElem);
  if (idxA < 0 || idxD < 0) return 1;
  const tab = D.T?.[tableName || 'attrib_battle'] || D.T?.attrib_battle;
  return (tab?.[idxD]?.[idxA] ?? 100) / 100;
}

function makeFighter(D, rawCfg, rules) {
  const cfg = sanitizeMonsterConfig(rawCfg);
  if (rules?.lvCap && rules.lvCap > 0) {
    cfg.lv = Math.min(cfg.lv, rules.lvCap);
  }
  if (rules?.puCap !== undefined) {
    cfg.pu = Math.min(cfg.pu, rules.puCap);
  }
  if (rules?.allowPotential === false) {
    cfg.potential = 0;
  }
  const m = D.M[cfg.id] || D.M[1];
  if (!cfg.skills.length) {
    cfg.skills = (D.U?.[cfg.id] || [])
      .filter(x => x.lv >= 0 && x.lv <= cfg.lv && D.S?.[x.skillId])
      .map(x => x.skillId)
      .slice(-4);
  }
  const st = calcStats(D, cfg);
  const pp = {};
  for (const sid of cfg.skills) {
    const sk = resolveSkill(D, sid);
    if (sk) pp[sid] = sk.pp;
  }
  return {
    cfg,
    id: cfg.id,
    name: m.name,
    elem: m.elem,
    icon: m.icon,
    sprite: m.sprite,
    lv: cfg.lv,
    st,
    maxHp: st.hp,
    hp: st.hp,
    pu: cfg.pu,
    potential: cfg.potential || 0,
    buffs: { atk: 0, def: 0, spd: 0 }, // integer delta clamped [-50, +50]
    shield: null,   // { n, onBlock: [[type, id], ...] | null, onBlockChance: number }
    dot: null,      // { n, elem, pct }
    hot: null,      // { n, pct }
    stun: 0,
    seal: {},       // { [skillId]: turns }
    _sealNew: {},   // transient guard so same-turn seals aren't decremented at Step 4 of Turn N
    lastSkill: 0,
    prep: 0,
    pp
  };
}

export function effStat(fighter, key) {
  const base = fighter.st[key] || 0;
  const withPu = base * (1 + (fighter.pu || 0) * PU_RATE);
  const delta = Math.max(-BUFF_CAP, Math.min(BUFF_CAP, fighter.buffs[key] || 0));
  return withPu * (1 + delta / 100);
}

function addBuff(fighter, key, deltaPct) {
  const prev = fighter.buffs[key] || 0;
  const next = Math.max(-BUFF_CAP, Math.min(BUFF_CAP, prev + deltaPct));
  fighter.buffs[key] = next;
  return next - prev;
}

export function isPotentialEnvActive(pot, env, fighter = null) {
  if (!pot) return false;
  const req = pot.envSkillId || 0;
  const curId = env?.skillId || 0;
  if (pot.noEnv || req < 0) return curId !== Math.abs(req);
  if (req === 0) return curId > 0;
  if (curId === req) return true;
  // Monster #371 (Siggdrak) has exclusive Gravity Zone (#10001) while raw DB assigns #20047 (envSkillId 10021)
  if (fighter?.id === 371 && curId === 10001) return true;
  return false;
}

export function getActivePotential(D, fighter, env) {
  if (!fighter?.potential) return null;
  const pot = D.P?.[fighter.potential];
  if (!pot || !isPotentialEnvActive(pot, env, fighter)) return null;
  return pot;
}

function getPotentialSkillAdjust(D, fighter, def, sk, env, matched) {
  const pot = getActivePotential(D, fighter, env);
  if (!pot) return { powerAdd: 0, critSet: null, prioAdd: 0, ignoreShield: false, hitSet: null, ppExtra: 0 };

  let powerAdd = 0;
  let critSet = null;
  let prioAdd = 0;
  let ignoreShield = false;
  let hitSet = null;
  let ppExtra = 0;

  // potential_change_skill: [mode, elemMaskStr, normal(6: p,h,cr,pr,blk,dc), cond(6: p,h,cr,pr,blk,dc)]
  const chg = D.potChangeSkill?.[pot.id];
  if (chg && chg.length >= 2) {
    const mask = (chg[1] || '').split('|').map(Number);
    const elemIdx = D.ELEM.indexOf(sk.elem);
    if (elemIdx >= 0 && mask[elemIdx] === 1) {
      const useCondBlock = matched || (pot.id === 20096 && Boolean(def?.shield));
      const off = useCondBlock ? 8 : 2;
      if (chg[off] && chg[off] !== '@') powerAdd += Number(chg[off]) || 0;
      if (chg[off + 1] && chg[off + 1] !== '@') hitSet = Number(chg[off + 1]);
      if (chg[off + 2] && chg[off + 2] !== '@') critSet = Number(chg[off + 2]);
      if (chg[off + 3] && chg[off + 3] !== '@') prioAdd += Number(chg[off + 3]) || 0;
      if (chg[off + 4] === '0') ignoreShield = true;
    }
  }

  // Trigger 25 self (Hawk eye) / 26 self
  if (pot.triggerType === 25 && pot.target === 'self' && !chg) {
    if (pot.desc.toLowerCase().includes('always critical')) critSet = 100;
    if (pot.desc.toLowerCase().includes('ignore shield')) ignoreShield = true;
  }

  const ppCost = D.potPpCost?.[pot.id];
  if (ppCost && ppCost.length) {
    const elemIdx = D.ELEM.indexOf(sk.elem);
    const cost = elemIdx >= 0 ? ppCost[elemIdx] : 1;
    if (cost > 1) ppExtra = cost - 1;
  }

  return { powerAdd, critSet, prioAdd, ignoreShield, hitSet, ppExtra };
}

function elemIndexToName(D, oneBasedIdx) {
  return D.ELEM[oneBasedIdx - 1] || null;
}

export function checkSkillCondition(D, sk, att, def) {
  const c = sk.cond || 0;
  if (!c) return false;
  if (c === 1 || c === 2) return Boolean(def?.shield && def.shield.n > 0);
  if (c === 3) return Boolean(att?.shield && att.shield.n > 0);
  if ((c >= 4 && c <= 15) || c === 89) {
    const idx = c === 89 ? 13 : c <= 13 ? c - 3 : c - 2;
    const el = elemIndexToName(D, idx);
    return Boolean(def?.dot && def.dot.n > 0 && (!def.dot.kind || def.dot.kind === 'dot') && def.dot.elem === el);
  }
  if ((c >= 30 && c <= 40) || c === 87) {
    const idx = c === 87 ? 13 : c <= 39 ? c - 29 : c - 28;
    return def.elem === elemIndexToName(D, idx);
  }
  if ((c >= 41 && c <= 51) || c === 88) {
    const idx = c === 88 ? 13 : c <= 50 ? c - 40 : c - 39;
    return att.elem === elemIndexToName(D, idx);
  }
  if (c === 52) return att !== def && (def.buffs.atk > 0 || def.buffs.def > 0 || def.buffs.spd > 0);
  if (c === 53) return def.buffs.atk > 0;
  if (c === 54) return def.buffs.def > 0;
  if (c === 55) return def.buffs.spd > 0;
  if (c === 56) return def.buffs.atk < 0 || def.buffs.def < 0 || def.buffs.spd < 0;
  if (c === 57) return def.buffs.atk < 0;
  if (c === 58) return def.buffs.def < 0;
  if (c === 59) return def.buffs.spd < 0;
  if (c === 60) return att.buffs.atk > 0 || att.buffs.def > 0 || att.buffs.spd > 0;
  if (c === 61) return att.buffs.atk > 0;
  if (c === 62) return att.buffs.def > 0;
  if (c === 63) return att.buffs.spd > 0;
  if (c === 64) return att.buffs.atk < 0 || att.buffs.def < 0 || att.buffs.spd < 0;
  if (c === 65) return att.buffs.atk < 0;
  if (c === 66) return att.buffs.def < 0;
  if (c === 67) return att.buffs.spd < 0;
  if (c === 68) return def.stun > 0;
  if (c === 69) return att.maxHp > def.maxHp;
  if (c === 70) return att.maxHp >= 2 * def.maxHp;
  if (c === 71) return effStat(att, 'atk') > effStat(def, 'atk');
  if (c === 72) return effStat(att, 'atk') >= 2 * effStat(def, 'atk');
  if (c === 73) return effStat(att, 'def') > effStat(def, 'def');
  if (c === 74) return effStat(att, 'def') >= 2 * effStat(def, 'def');
  if (c === 75) return effStat(att, 'spd') > effStat(def, 'spd');
  if (c === 76) return effStat(att, 'spd') >= 2 * effStat(def, 'spd');
  if (c === 77) return att.hp / att.maxHp <= 0.75;
  if (c === 78) return att.hp / att.maxHp <= 0.66;
  if (c === 79) return att.hp / att.maxHp <= 0.5;
  if (c === 80) return att.hp / att.maxHp <= 0.33;
  if (c === 81) return att.hp / att.maxHp <= 0.25;
  if (c === 82) return def.hp / def.maxHp <= 0.75;
  if (c === 83) return def.hp / def.maxHp <= 0.66;
  if (c === 84) return def.hp / def.maxHp <= 0.5;
  if (c === 85) return def.hp / def.maxHp <= 0.33;
  if (c === 86) return def.hp / def.maxHp <= 0.25;
  return false;
}

export function getEffectiveSkillProps(D, sk, att, def, env) {
  const matched = Boolean(sk.cond && checkSkillCondition(D, sk, att, def));
  const base = matched
    ? {
        dmgCalc: sk.condDmgCalc,
        power: sk.condPower,
        hit: sk.condHit,
        crit: sk.condCrit,
        priority: sk.condPriority,
        blockable: sk.condBlockable
      }
    : {
        dmgCalc: sk.dmgCalc,
        power: sk.power,
        hit: sk.hit,
        crit: sk.crit,
        priority: sk.priority,
        blockable: sk.blockable
      };

  const adj = getPotentialSkillAdjust(D, att, def, sk, env, matched);
  return {
    matched,
    dmgCalc: base.dmgCalc,
    power: base.power > 0 ? Math.max(0, base.power + adj.powerAdd) : base.power,
    hit: adj.hitSet !== null ? adj.hitSet : base.hit,
    crit: adj.critSet !== null ? adj.critSet : base.crit,
    priority: base.priority + adj.prioAdd,
    blockable: adj.ignoreShield ? 0 : base.blockable,
    ppExtra: adj.ppExtra
  };
}

function getDefenseDamageMultiplier(D, def, sk, env) {
  const pot = getActivePotential(D, def, env);
  if (!pot) return 1;
  let mult = 1;
  for (const [t, sid] of pot.fx) {
    if (t !== 19) continue;
    const rec = D.SP?.['19']?.[sid];
    if (!rec) continue;
    const condCode = Number(rec[2]) || 0;
    const pct = Number(rec[3]) || 0; // 0 = immune, 50 = take 50%, 75 = take 75%
    let applies = false;
    if (condCode === 1) applies = sk.elem === def.elem; // Elemental: immune to same-type
    else if (condCode === 11) applies = true;           // Always applies
    else if (condCode === 5) applies = sk.elem === 'evil';
    else if (condCode === 8) applies = sk.elem === 'lightning';
    else if (condCode === 12) applies = sk.elem === 'mythic';
    if (applies) mult *= pct / 100;
  }
  return mult;
}

export function computeSkillDamage(D, att, def, sk, env) {
  const props = getEffectiveSkillProps(D, sk, att, def, env);
  const P = props.power / 100;
  if (P <= 0) {
    return { props, P: 0, X: 0, LD: 0, sub: 0, raw: 0, mu: 1, defPotMult: 1, v: 0 };
  }
  const X = props.dmgCalc === 2
    ? effStat(att, 'def')
    : props.dmgCalc === 3
      ? effStat(att, 'spd')
      : effStat(att, 'atk');
  const LD = (D.formulas?.level_bonus_damage ?? 0.6) * att.lv;
  const sub = props.dmgCalc === 4 ? 0 : effStat(def, 'def');
  const raw = P * X + LD - sub;
  const mu = getTypeMult(D, env?.table || 'attrib_battle', sk.elem, def.elem);
  const minDmg = D.formulas?.monster_minimum_damage ?? 5;
  let v = Math.max(raw * mu, minDmg);
  const defPotMult = getDefenseDamageMultiplier(D, def, sk, env);
  v = v * defPotMult;
  return { props, P, X, LD, sub, raw, mu, defPotMult, v };
}

export function createBattleState(D, teamACfg, teamBCfg, rules = {}, seed = Date.now()) {
  const normRules = {
    lvCap: Number(rules.lvCap ?? 50),
    potionCap: rules.noItems ? 0 : Number(rules.potionCap ?? 0), // 0 = unlimited
    potionPerTurn: rules.noItems ? 0 : Number(rules.potionPerTurn ?? 0), // 0 = unlimited
    noItems: Boolean(rules.noItems),
    unlimitedItems: Boolean(!rules.noItems && rules.unlimitedItems),
    rankedMode: Boolean(rules.rankedMode),
    allowPotential: rules.allowPotential !== false,
    puCap: Number(rules.puCap ?? 8)
  };
  const state = {
    turn: 1,
    seed: (Number(seed) || 1) >>> 0,
    rngState: (Number(seed) || 1) >>> 0,
    rules: normRules,
    env: null,
    winner: null,
    endedByForfeit: false,
    pendingSwitch: [], // sides needing manual replacement after faint
    sides: {
      A: {
        active: 0,
        team: (teamACfg.monsters || []).slice(0, 6).map(m => makeFighter(D, m, normRules)),
        potions: (teamACfg.potions || []).map(p => ({ id: Number(p.id), qty: Number(p.qty) || 0 })).filter(p => p.qty > 0),
        potionsUsed: 0,
        potionsUsedThisTurn: 0
      },
      B: {
        active: 0,
        team: (teamBCfg.monsters || []).slice(0, 6).map(m => makeFighter(D, m, normRules)),
        potions: (teamBCfg.potions || []).map(p => ({ id: Number(p.id), qty: Number(p.qty) || 0 })).filter(p => p.qty > 0),
        potionsUsed: 0,
        potionsUsedThisTurn: 0
      }
    },
    log: [],
    debugLog: [],
    initEvents: [],
    initTimeline: []
  };

  state.initEvents._timeline = state.initTimeline;
  // Opening Enchantment: B enters first, A enters second (so A's enchantment wins if both have one)
  for (const s of ['B', 'A']) {
    activateOpeningEnv(D, state, s, activeFighter(state, s), state.initEvents, true);
  }
  delete state.initEvents._timeline;

  pushLog(state, 'turn', `Trận đấu bắt đầu! (Lượt 1)`);
  return state;
}

function activateOpeningEnv(D, state, side, fighter, events = null, isStart = false) {
  if (!fighter || fighter.hp <= 0) return false;
  const openId = fighter?.cfg?.open;
  const sk = openId ? resolveSkill(D, openId) : null;
  if (!sk) return false;

  const envFx = sk.fx.find(([t]) => t === 12);
  if (envFx) {
    const rec = D.SP?.['12']?.[envFx[1]];
    if (!rec) return false;
    state.env = {
      skillId: sk.id,
      name: rec[4] || sk.name,
      turns: Number(rec[2]) || 5,
      rev: rec[1] === '10001',
      table: rec[rec.length - 1]
    };
    pushLog(
      state,
      isStart ? 'info' : 'fx',
      isStart
        ? `[Bên ${side}] ${fighter.name} mở màn: ${state.env.name} (${state.env.turns} lượt).`
        : `  → [Bên ${side}] ${fighter.name} kích hoạt môi trường: ${state.env.name} (${state.env.turns} lượt)!`
    );
    emitBeat(state, events, { type: 'env', side, text: state.env.name, skillId: state.env.skillId, monId: fighter.id, actorName: fighter.name, elem: sk.elem, turns: state.env.turns }, 1250);
    return true;
  }

  // Non-environment Opening Skill (shield, buff/debuff, HoT, seal, instant strike...) — free, no turn/PP cost
  const defSide = side === 'A' ? 'B' : 'A';
  const d = activeFighter(state, defSide);
  if (!d || d.hp <= 0) return false;
  const fxEvents = events || [];
  pushLog(state, isStart ? 'info' : 'fx', `[Bên ${side}] ${fighter.name} kích hoạt Open Skill: ${sk.name}!`);
  resolveSkillHit(D, state, side, defSide, fighter, d, sk, fxEvents, true);
  return true;
}

function nextRand(state) {
  let s = (state.rngState + 0x6D2B79F5) >>> 0;
  state.rngState = s;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function pushLog(state, kind, text) {
  state.log.push({ turn: state.turn, kind, text });
}

function pushDebug(state, entry) {
  if (!Array.isArray(state.debugLog)) state.debugLog = [];
  state.debugLog.push(entry);
  if (state.debugLog.length > 60) state.debugLog.shift();
}

function cloneFighterSnap(f) {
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
    pu: f.pu,
    potential: f.potential,
    shiny: Boolean(f.cfg?.shiny),
    buffs: { atk: f.buffs?.atk || 0, def: f.buffs?.def || 0, spd: f.buffs?.spd || 0 },
    shield: f.shield ? { n: f.shield.n } : null,
    dot: f.dot ? { n: f.dot.n, elem: f.dot.elem, pct: f.dot.pct } : null,
    hot: f.hot ? { n: f.hot.n, pct: f.hot.pct } : null,
    stun: f.stun || 0,
    seal: { ...(f.seal || {}) },
    effAtk: Math.floor(effStat(f, 'atk')),
    effDef: Math.floor(effStat(f, 'def')),
    effSpd: Math.floor(effStat(f, 'spd'))
  };
}

function captureSnap(state) {
  return {
    turn: state.turn,
    env: state.env ? { ...state.env } : null,
    winner: state.winner || null,
    logLen: state.log.length,
    sides: {
      A: { active: state.sides.A.active, team: state.sides.A.team.map(cloneFighterSnap) },
      B: { active: state.sides.B.active, team: state.sides.B.team.map(cloneFighterSnap) }
    }
  };
}

function emitBeat(state, events, evOrList, duration = 760) {
  if (!events) return;
  const list = Array.isArray(evOrList) ? evOrList : [evOrList];
  for (const e of list) events.push(e);
  if (Array.isArray(events._timeline)) {
    events._timeline.push({ evs: list, duration, snap: captureSnap(state) });
  }
}

export function activeFighter(state, side) {
  const sd = state.sides[side];
  return sd?.team?.[sd.active] || null;
}

export function aliveCount(state, side) {
  return (state.sides[side]?.team || []).filter(m => m.hp > 0).length;
}

export function getUsableSkills(D, fighter) {
  if (!fighter || fighter.hp <= 0) return [];
  if (fighter.prep) return [fighter.prep];
  return fighter.cfg.skills.filter(sid => {
    const sk = resolveSkill(D, sid);
    return sk && (fighter.pp[sid] ?? 0) > 0 && !(fighter.seal[sid] > 0);
  });
}

function healFighter(f, amount) {
  if (!f || f.hp <= 0) return 0;
  const n = Math.max(0, Math.floor(amount));
  const before = f.hp;
  f.hp = Math.min(f.maxHp, f.hp + n);
  return f.hp - before;
}

function isImmuneToStun(D, fighter, env) {
  const pot = getActivePotential(D, fighter, env);
  if (!pot) return false;
  return pot.fx.some(([t, sid]) => t === 18 && Number(D.SP?.['18']?.[sid]?.[3]) === 1);
}

function checkEffectCond(D, condId, a, d, ctx) {
  const c = Number(condId) || 0;
  if (c <= 0) return true;
  if (c === 1 || c === 2) {
    return ctx?.hadShield !== undefined ? Boolean(ctx.hadShield) : Boolean(d?.shield && d.shield.n > 0);
  }
  if (c === 3) {
    return ctx?.hadOwnShield !== undefined ? Boolean(ctx.hadOwnShield) : Boolean(a?.shield && a.shield.n > 0);
  }
  const aView = ctx?.preAtt ? { ...a, buffs: ctx.preAtt.buffs, dot: ctx.preAtt.dot } : a;
  const dView = ctx?.preDef ? { ...d, buffs: ctx.preDef.buffs, dot: ctx.preDef.dot } : d;
  return checkSkillCondition(D, { cond: c }, aView, dView);
}

function applyEffects(D, state, attSide, defSide, fxList, ctx, events) {
  const a = activeFighter(state, attSide);
  const d = activeFighter(state, defSide);
  if (!a || !d) return false;

  const baseCtx = {
    ...(ctx || {}),
    hadShield: ctx?.hadShield !== undefined ? Boolean(ctx.hadShield) : Boolean(d.shield && d.shield.n > 0),
    hadOwnShield: ctx?.hadOwnShield !== undefined ? Boolean(ctx.hadOwnShield) : Boolean(a.shield && a.shield.n > 0),
    preAtt: ctx?.preAtt || { buffs: { ...a.buffs }, dot: a.dot ? { ...a.dot } : null },
    preDef: ctx?.preDef || { buffs: { ...d.buffs }, dot: d.dot ? { ...d.dot } : null }
  };

  const srcMeta = {
    skillId: baseCtx.skillId || 0,
    potId: baseCtx.potId || 0,
    fromShield: Boolean(baseCtx.blocked)
  };
  let appliedAny = false;
  for (const [t, sid] of fxList) {
    const rec = D.SP?.[String(t)]?.[sid];
    if (!rec) continue;
    const targetFor = (tok) => (tok === 'self' ? a : d);
    const targetSideFor = (tok) => (tok === 'self' ? attSide : defSide);

    if (t === 1) {
      const condId = Number(rec[5]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const g = targetFor(rec[4]);
      const gSide = targetSideFor(rec[4]);
      let buffed = false;
      let debuffed = false;
      const changes = [];
      ['atk', 'def', 'spd'].forEach((k, idx) => {
        const pct = Math.round(Number(rec[idx + 1]) - 100);
        if (pct !== 0) {
          const applied = addBuff(g, k, pct);
          if (pct > 0 && applied > 0) buffed = true;
          if (pct < 0 && applied < 0) debuffed = true;
          if (applied !== 0) {
            appliedAny = true;
            const cur = g.buffs[k];
            changes.push(`${k.toUpperCase()} ${applied > 0 ? '+' : ''}${applied}% (hiện ${cur > 0 ? '+' : ''}${cur}%)`);
          }
        }
      });
      if (changes.length) {
        pushLog(state, 'fx', `  → ${g.name}: ${changes.join(', ')}.`);
      }
      if (buffed) {
        emitBeat(state, events, { type: 'buff', side: gSide, text: 'BUFF +', ...srcMeta, monId: g.id, actorName: g.name, detail: changes.join(', ') }, 760);
        triggerPotentials(D, state, gSide, gSide === 'A' ? 'B' : 'A', 1, 0, events);
      }
      if (debuffed) {
        emitBeat(state, events, { type: 'debuff', side: gSide, text: 'DEBUFF -', ...srcMeta, monId: g.id, actorName: g.name, detail: changes.join(', ') }, 760);
        triggerPotentials(D, state, gSide, gSide === 'A' ? 'B' : 'A', 18, 0, events);
      }
    } else if (t === 2) {
      const condId = Number(rec[5]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const g = targetFor(rec[4]);
      const gSide = targetSideFor(rec[4]);
      const hadHot = Boolean(g.hot);
      g.hot = null;
      g.dot = { n: Number(rec[1]) || 1, elem: rec[2] || 'fire', pct: Number(rec[3]) || 10 };
      appliedAny = true;
      pushLog(state, 'fx', `  → ${g.name} dính DoT (${g.dot.elem}, ${g.dot.n} lượt)${hadHot ? ' — xóa hồi máu theo lượt' : ''}.`);
      emitBeat(state, events, { type: 'dot', side: gSide, elem: g.dot.elem, text: 'DOT', ...srcMeta, monId: g.id, actorName: g.name, turns: g.dot.n, pct: g.dot.pct }, 760);
      if (g !== a) {
        triggerPotentials(D, state, attSide, defSide, 2, 0, events);
      }
    } else if (t === 3) {
      const condId = Number(rec[2]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const h = healFighter(a, ((baseCtx.dmg || 0) * (Number(rec[1]) || 0)) / 100);
      if (h > 0) {
        appliedAny = true;
        pushLog(state, 'fx', `  → ${a.name} hút +${h} HP.`);
        emitBeat(state, events, { type: 'heal', side: attSide, fromSide: defSide, sub: 'drain', text: `+${h}`, ...srcMeta, monId: a.id, actorName: a.name, amount: h }, 820);
      }
    } else if (t === 4) {
      const condId = Number(rec[3]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const hadDot = Boolean(a.dot);
      a.dot = null;
      a.hot = { n: Number(rec[2]) || 1, pct: Number(rec[1]) || 10 };
      appliedAny = true;
      pushLog(state, 'fx', `  → ${a.name} nhận hồi máu theo lượt (${a.hot.n} lượt)${hadDot ? ' — xóa hiệu ứng đốt' : ''}.`);
      emitBeat(state, events, { type: 'heal', side: attSide, sub: 'hot', text: `HOI ${a.hot.n}L`, ...srcMeta, monId: a.id, actorName: a.name, turns: a.hot.n, pct: a.hot.pct }, 760);
    } else if (t === 5) {
      const condId = Number(rec[2]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const h = healFighter(a, (a.maxHp * (Number(rec[1]) || 0)) / 100);
      if (h > 0) {
        appliedAny = true;
        pushLog(state, 'fx', `  → ${a.name} hồi +${h} HP.`);
        emitBeat(state, events, { type: 'heal', side: attSide, text: `+${h}`, ...srcMeta, monId: a.id, actorName: a.name, amount: h }, 820);
      }
    } else if (t === 6) {
      const condId = Number(rec[3]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const g = targetFor(rec[2]);
      const gSide = targetSideFor(rec[2]);
      const loss = Math.floor((g.maxHp * (Number(rec[1]) || 0)) / 100);
      g.hp = Math.max(0, g.hp - loss);
      if (loss > 0) {
        appliedAny = true;
        pushLog(state, 'fx', `  → ${g.name} mất ${loss} HP (${g.hp}/${g.maxHp}).`);
        emitBeat(state, events, { type: 'dmg', side: gSide, text: `-${loss}`, ...srcMeta, monId: g.id, actorName: g.name, amount: loss, pct: Number(rec[1]) || 0 }, 820);
      }
    } else if (t === 9) {
      const condId = Number(rec[12]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const onBlock = [];
      for (let i = 0; i < 4; i++) {
        const obt = Number(rec[2 + i * 2]) || 0;
        const obId = rec[3 + i * 2];
        if (obt > 0 && obId && obId !== '0') onBlock.push([obt, obId]);
      }
      const rawChance = Number(rec[10]);
      const onBlockChance = Number.isFinite(rawChance) && rawChance > 0 ? rawChance : 100;
      a.shield = { n: Number(rec[1]) || 1, onBlock: onBlock.length ? onBlock : null, onBlockChance };
      appliedAny = true;
      pushLog(state, 'fx', `  → ${a.name} tạo khiên chặn ${a.shield.n} đòn.`);
      emitBeat(state, events, { type: 'shield', side: attSide, elem: a.elem, text: `KHIÊN ×${a.shield.n}`, ...srcMeta, monId: a.id, actorName: a.name, hits: a.shield.n }, 780);
      triggerPotentials(D, state, attSide, defSide, 9, 0, events);
    } else if (t === 10) {
      const targetTok = rec[2] || 'opponent';
      const condId = Number(rec[3]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      if (targetTok === 'self') {
        if (a.shield && a.shield.n > 0) {
          a.shield = null;
          appliedAny = true;
          pushLog(state, 'fx', `  → ${a.name} tiêu thụ khiên!`);
          emitBeat(state, events, { type: 'blk', side: attSide, sub: 'consume', text: 'TIÊU THỤ KHIÊN', ...srcMeta, monId: a.id, actorName: a.name }, 720);
        }
      } else if (d.shield && d.shield.n > 0) {
        d.shield = null;
        appliedAny = true;
        pushLog(state, 'fx', `  → Khiên của ${d.name} bị phá vỡ!`);
        emitBeat(state, events, { type: 'blk', side: defSide, sub: 'shatter', text: 'VỠ KHIÊN!', ...srcMeta, monId: d.id, actorName: d.name }, 780);
        triggerPotentials(D, state, defSide, attSide, 31, 0, events, { role: 'def' });
        triggerPotentials(D, state, attSide, defSide, 31, 0, events, { role: 'att' });
      }
    } else if (t === 12) {
      state.env = {
        skillId: baseCtx.skillId || 0,
        name: rec[4] || 'Enchantment',
        turns: Number(rec[2]) || 5,
        rev: rec[1] === '10001',
        table: rec[rec.length - 1]
      };
      appliedAny = true;
      pushLog(state, 'fx', `  → Môi trường chuyển sang ${state.env.name} (${state.env.turns} lượt).`);
      emitBeat(state, events, { type: 'env', side: attSide, skillId: state.env.skillId, text: state.env.name, monId: a.id, actorName: a.name, elem: a.elem, turns: state.env.turns }, 1250);
      triggerPotentials(D, state, defSide, attSide, 12, 0, events);
    } else if (t === 13) {
      if (d.lastSkill && d.pp[d.lastSkill] != null) {
        const sub = Number(rec[2]) || 1;
        const skName = resolveSkill(D, d.lastSkill)?.name || d.lastSkill;
        d.pp[d.lastSkill] = Math.max(0, d.pp[d.lastSkill] - sub);
        appliedAny = true;
        pushLog(state, 'fx', `  → Giảm ${sub} PP skill dùng gần nhất (${skName}) của ${d.name}.`);
        emitBeat(state, events, { type: 'debuff', side: defSide, sub: 'pp', text: `-${sub} PP`, ...srcMeta, monId: d.id, actorName: d.name, targetSkillId: d.lastSkill, amount: sub }, 720);
      }
    } else if (t === 16) {
      const turns = Number(rec[3]) || 1;
      if (rec[1] === 'self' && baseCtx.skillId) {
        a.seal[baseCtx.skillId] = turns;
        a._sealNew = a._sealNew || {};
        a._sealNew[baseCtx.skillId] = true;
        appliedAny = true;
        emitBeat(state, events, { type: 'debuff', side: attSide, sub: 'seal', text: 'PHONG ẤN', ...srcMeta, monId: a.id, actorName: a.name, targetSkillId: baseCtx.skillId, turns }, 720);
      } else if (d.lastSkill) {
        const skName = resolveSkill(D, d.lastSkill)?.name || d.lastSkill;
        d.seal[d.lastSkill] = turns;
        d._sealNew = d._sealNew || {};
        d._sealNew[d.lastSkill] = true;
        appliedAny = true;
        pushLog(state, 'fx', `  → Skill dùng gần nhất (${skName}) của ${d.name} bị phong ấn ${turns} lượt.`);
        emitBeat(state, events, { type: 'debuff', side: defSide, sub: 'seal', text: 'PHONG ẤN', ...srcMeta, monId: d.id, actorName: d.name, targetSkillId: d.lastSkill, turns }, 720);
      }
    } else if (t === 17) {
      const g = rec[1] === 'self' ? a : d;
      const gSide = rec[1] === 'self' ? attSide : defSide;
      const condId = Number(rec[4]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      if (isImmuneToStun(D, g, state.env)) {
        pushLog(state, 'fx', `  → ${g.name} miễn nhiễm choáng nhờ Potential!`);
      } else {
        const minTurns = Math.max(1, (Number(rec[2]) || 2) - 1);
        const maxTurns = Math.max(minTurns, (Number(rec[3]) || 2) - 1);
        const turns = maxTurns > minTurns
          ? minTurns + Math.floor(nextRand(state) * (maxTurns - minTurns + 1))
          : minTurns;
        g.stun = Math.max(g.stun, turns);
        appliedAny = true;
        pushLog(state, 'fx', `  → ${g.name} bị choáng (${g.stun} lượt)!`);
        emitBeat(state, events, { type: 'stun', side: gSide, text: 'CHOÁNG!', ...srcMeta, monId: g.id, actorName: g.name, turns: g.stun }, 780);
        triggerPotentials(D, state, gSide, gSide === 'A' ? 'B' : 'A', 22, 0, events);
      }
    } else if (t === 21 || t === 26) {
      const condId = Number(rec[5]) || 0;
      if (!checkEffectCond(D, condId, a, d, baseCtx)) continue;
      const g = targetFor(rec[4]);
      const gSide = targetSideFor(rec[4]);
      let changed = false;
      ['atk', 'def', 'spd'].forEach((k, idx) => {
        const flag = Number(rec[idx + 1]);
        if (t === 21) {
          if (flag === 1 && g.buffs[k] > 0) { g.buffs[k] = 0; changed = true; }
          if (flag === -1 && g.buffs[k] < 0) { g.buffs[k] = 0; changed = true; }
        } else if (flag === 1 && d.buffs[k] > 0) {
          addBuff(a, k, d.buffs[k]);
          d.buffs[k] = 0;
          changed = true;
        }
      });
      if (changed) {
        appliedAny = true;
        emitBeat(
          state,
          events,
          t === 21
            ? { type: 'heal', side: gSide, sub: 'cleanse', text: 'XÓA BUFF', ...srcMeta, monId: g.id, actorName: g.name }
            : { type: 'buff', side: attSide, fromSide: defSide, sub: 'steal', text: 'CƯỚP BUFF', ...srcMeta, monId: a.id, actorName: a.name },
          750
        );
      }
    }
  }
  return appliedAny;
}

function getPotentialTriggerRole(pot) {
  const tr = pot?.triggerType;
  const desc = pot?.desc || '';
  if (tr === 31) {
    return /breaking shield/i.test(desc) ? 'att' : 'def';
  }
  if (tr === 29 || tr === 30) {
    return /deals?\s+damage|cost\s*2\s*pp/i.test(desc) ? 'att' : 'def';
  }
  if (tr === 26) {
    return /when enemy uses|immune to/i.test(desc) ? 'def' : 'att';
  }
  if (tr === 25) {
    return pot.target === 'opponent' ? 'def' : 'att';
  }
  return null;
}

function triggerPotentials(D, state, ownerSide, oppSide, triggerType, param = 0, events = [], opts = {}) {
  const owner = activeFighter(state, ownerSide);
  const opp = activeFighter(state, oppSide);
  if (!owner || !opp) return;
  if (owner.hp <= 0 && triggerType !== 32) return;
  const pot = getActivePotential(D, owner, state.env);
  if (!pot || pot.triggerType !== triggerType) return;

  if (opts.role) {
    const potRole = getPotentialTriggerRole(pot);
    if (potRole && potRole !== opts.role) return;
  }

  if (triggerType === 28) {
    if ((owner.hp / owner.maxHp) * 100 > pot.triggerParam) return;
  } else if (pot.triggerParam > 0 && param > 0 && pot.triggerParam !== param) {
    return;
  }

  if (nextRand(state) * 100 >= (pot.chance ?? 100)) return;
  const logIdx = state.log.length;
  const tlIdx = events._timeline ? events._timeline.length : 0;
  const prePotSnap = events._timeline ? captureSnap(state) : null;
  const applied = applyEffects(D, state, ownerSide, oppSide, pot.fx, { dmg: opts.dmg || 0, hadShield: Boolean(opp.shield), skillId: 0, potId: pot.id }, events);
  if (applied) {
    state.log.splice(logIdx, 0, { kind: 'fx', text: `  ✦ Potential [${owner.name}]: ${pot.name} kích hoạt!` });
    if (events._timeline) {
      prePotSnap.logLen = logIdx + 1;
      events._timeline.splice(tlIdx, 0, { evs: [{ type: 'pot', side: ownerSide, elem: pot.elem || owner.elem, potId: pot.id, potName: pot.name, monId: owner.id, actorName: owner.name, text: `✦ ${pot.name}` }], duration: 720, snap: prePotSnap });
      for (let i = tlIdx + 1; i < events._timeline.length; i++) {
        if (events._timeline[i].snap) events._timeline[i].snap.logLen = Math.max(events._timeline[i].snap.logLen, logIdx + 1);
      }
    } else {
      events.push({ type: 'pot', side: ownerSide, elem: pot.elem || owner.elem, potId: pot.id, potName: pot.name, monId: owner.id, actorName: owner.name, text: `✦ ${pot.name}` });
    }
  }
}

function doSwitch(D, state, side, targetIdx, events) {
  const sd = state.sides[side];
  const prev = activeFighter(state, side);
  const next = sd.team[targetIdx];
  if (!next || next.hp <= 0 || targetIdx === sd.active) return false;

  if (prev && prev.hp > 0) {
    emitBeat(state, events, { type: 'switch_out', side, monId: prev.id, actorName: prev.name, text: `← ${prev.name}` }, 460);
  }
  if (prev) {
    // Match libiMonster.so.c switch behavior: clear shield & stat buffs, preserve DoT/HoT/stun/seal on living bench
    prev.shield = null;
    prev.buffs = { atk: 0, def: 0, spd: 0 };
    prev.prep = 0;
    prev.lastSkill = 0;
    if (prev.hp <= 0) {
      prev.dot = null;
      prev.hot = null;
      prev.stun = 0;
      prev.seal = {};
      prev._sealNew = {};
    }
  }
  sd.active = targetIdx;
  pushLog(state, 'info', `[Bên ${side}] ${next.name} vào sân!`);
  emitBeat(state, events, { type: 'switch', side, monId: next.id, actorName: next.name, text: `🔄 ${next.name}`, name: next.name }, 880);
  activateOpeningEnv(D, state, side, next, events, false);
  return true;
}

export function canUsePotion(D, state, side, itemId, targetIdx = null, skillId = null) {
  if (!state || state.winner) return { ok: false, reason: 'Trận đấu đã kết thúc.' };
  if (state.rules?.noItems) return { ok: false, reason: 'Trận PvP Chuẩn cấm dùng Item.' };
  const activeF = activeFighter(state, side);
  if (activeF && activeF.hp > 0 && activeF.prep) {
    return { ok: false, reason: 'Monster đang tụ lực xuất chiêu — không thể dùng vật phẩm!' };
  }
  const sd = state.sides?.[side];
  if (!sd) return { ok: false, reason: 'Không tìm thấy đội.' };
  const item = D.items?.[itemId];
  const unlimited = Boolean(state.rules?.unlimitedItems);
  const bagSlot = sd.potions.find(p => p.id === itemId && p.qty > 0);
  if (!item || !item.usable || (!unlimited && !bagSlot)) return { ok: false, reason: 'Không có vật phẩm này.' };
  if (state.rules.potionCap > 0 && sd.potionsUsed >= state.rules.potionCap) {
    return { ok: false, reason: `Đã dùng tối đa ${state.rules.potionCap} Potion trong trận.` };
  }
  if (state.rules.potionPerTurn > 0 && sd.potionsUsedThisTurn >= state.rules.potionPerTurn) {
    return { ok: false, reason: `Mỗi lượt chỉ dùng tối đa ${state.rules.potionPerTurn} Potion.` };
  }

  const f = targetIdx !== null ? sd.team[targetIdx] : activeFighter(state, side);
  if (!f) return { ok: false, reason: 'Không tìm thấy Monster.' };

  const isPureRevive = Boolean(
    item.revive && !item.cleanseStats && !item.cleanseDot && !item.cleanseStun && !item.cleanseSeal && !item.ppAmount
  );

  if (f.hp <= 0) {
    return item.revive ? { ok: true } : { ok: false, reason: 'Monster đã gục, cần dùng Revive.' };
  }
  if (isPureRevive) return { ok: false, reason: 'Monster chưa gục.' };

  const needHeal = item.hpHeal > 0 && f.hp < f.maxHp;
  const needPp = item.ppAmount > 0 && (
    item.ppSingle && skillId != null && f.pp[skillId] != null
      ? (f.pp[skillId] || 0) < (resolveSkill(D, skillId)?.pp || 10)
      : f.cfg.skills.some(sid => (f.pp[sid] || 0) < (resolveSkill(D, sid)?.pp || 10))
  );
  const needCleanseStats = item.cleanseStats && (f.buffs.atk < 0 || f.buffs.def < 0 || f.buffs.spd < 0);
  const needCleanseDot = Boolean(item.cleanseDot && f.dot);
  const needCleanseStun = item.cleanseStun && f.stun > 0;
  const needCleanseSeal = item.cleanseSeal && Object.keys(f.seal || {}).length > 0;

  if (!needHeal && !needPp && !needCleanseStats && !needCleanseDot && !needCleanseStun && !needCleanseSeal) {
    return { ok: false, reason: `${f.name} hiện không cần dùng ${item.name}.` };
  }
  return { ok: true };
}

export function applyPotion(D, state, side, itemId, targetIdx = null, skillId = null) {
  const check = canUsePotion(D, state, side, itemId, targetIdx, skillId);
  if (!check.ok) return check;
  const sd = state.sides[side];
  const item = D.items?.[itemId];
  const bagSlot = sd.potions.find(p => p.id === itemId && p.qty > 0);
  const f = targetIdx !== null ? sd.team[targetIdx] : activeFighter(state, side);

  let revivedActive = false;
  if (f.hp <= 0) {
    f.hp = Math.min(f.maxHp, item.hpHeal || f.maxHp);
    f.shield = null;
    f.buffs = { atk: 0, def: 0, spd: 0 };
    f.dot = null;
    f.hot = null;
    f.stun = 0;
    f.prep = 0;
    f.seal = {};
    f._sealNew = {};
    if (item.ppAmount > 0) {
      for (const sid of f.cfg.skills) {
        const maxPp = resolveSkill(D, sid)?.pp || 10;
        f.pp[sid] = Math.min(maxPp, (f.pp[sid] || 0) + item.ppAmount);
      }
    }
    if (f === activeFighter(state, side)) {
      state.pendingSwitch = state.pendingSwitch.filter(s => s !== side);
      revivedActive = true;
    }
    pushLog(state, 'fx', `[Bên ${side}] Dùng ${item.name} hồi sinh ${f.name} (${f.hp}/${f.maxHp} HP).`);
  } else {
    let didSomething = false;
    if (item.hpHeal > 0 && f.hp < f.maxHp) {
      const h = healFighter(f, item.hpHeal);
      if (h > 0) {
        didSomething = true;
        pushLog(state, 'fx', `[Bên ${side}] Dùng ${item.name} cho ${f.name}: +${h} HP (${f.hp}/${f.maxHp}).`);
      }
    }
    if (item.ppAmount > 0) {
      let restored = 0;
      if (item.ppSingle) {
        const targetSid = (skillId && f.pp[skillId] != null)
          ? skillId
          : f.cfg.skills.find(sid => (f.pp[sid] || 0) < (resolveSkill(D, sid)?.pp || 10));
        if (targetSid && f.pp[targetSid] != null) {
          const maxPp = resolveSkill(D, targetSid)?.pp || 10;
          const nextPp = Math.min(maxPp, f.pp[targetSid] + item.ppAmount);
          restored += nextPp - f.pp[targetSid];
          f.pp[targetSid] = nextPp;
        }
      } else {
        for (const sid of f.cfg.skills) {
          const maxPp = resolveSkill(D, sid)?.pp || 10;
          const prevPp = f.pp[sid] || 0;
          const nextPp = Math.min(maxPp, prevPp + item.ppAmount);
          restored += nextPp - prevPp;
          f.pp[sid] = nextPp;
        }
      }
      if (restored > 0) {
        didSomething = true;
        pushLog(state, 'fx', `[Bên ${side}] Dùng ${item.name} hồi +${restored} PP cho ${f.name}.`);
      }
    }
    let cleansed = false;
    if (item.cleanseStats && (f.buffs.atk < 0 || f.buffs.def < 0 || f.buffs.spd < 0)) {
      if (f.buffs.atk < 0) f.buffs.atk = 0;
      if (f.buffs.def < 0) f.buffs.def = 0;
      if (f.buffs.spd < 0) f.buffs.spd = 0;
      cleansed = true;
    }
    if (item.cleanseDot && f.dot) {
      f.dot = null;
      cleansed = true;
    }
    if (item.cleanseStun && f.stun > 0) {
      f.stun = 0;
      cleansed = true;
    }
    if (item.cleanseSeal && Object.keys(f.seal || {}).length > 0) {
      f.seal = {};
      cleansed = true;
    }
    if (cleansed) {
      didSomething = true;
      pushLog(state, 'fx', `[Bên ${side}] Dùng ${item.name} giải hiệu ứng cho ${f.name}.`);
    }
    if (!didSomething) {
      return { ok: false, reason: `${f.name} hiện không cần dùng ${item.name}.` };
    }
  }

  if (!state.rules?.unlimitedItems && bagSlot) {
    bagSlot.qty--;
  }
  sd.potionsUsed++;
  sd.potionsUsedThisTurn++;
  const ev = [];
  ev._timeline = [];
  const potText = item.revive && f.hp > 0 ? `HỒI SINH: ${f.name}` : item.hpHeal > 0 ? `+${item.hpHeal} HP` : item.ppAmount > 0 ? '+PP' : 'GIẢI HIỆU ỨNG';
  emitBeat(state, ev, { type: item.revive ? 'switch' : 'heal', side, sub: 'potion', itemId: item.id, monId: f.id, actorName: f.name, text: potText }, 820);
  if (revivedActive) {
    activateOpeningEnv(D, state, side, f, ev, false);
  }
  const tl = ev._timeline;
  delete ev._timeline;
  return { ok: true, events: ev, timeline: tl };
}

export function resolvePendingSwitch(D, state, side, idx, outEvents = null) {
  if (!state.pendingSwitch.includes(side)) return false;
  const ev = Array.isArray(outEvents) ? outEvents : [];
  ev._timeline = ev._timeline || [];
  const ok = doSwitch(D, state, side, idx, ev);
  if (ok) {
    state.pendingSwitch = state.pendingSwitch.filter(s => s !== side);
  }
  if (Array.isArray(outEvents)) {
    outEvents.timeline = ev._timeline;
  }
  delete ev._timeline;
  return ok;
}

function handleFaint(D, state, side, events) {
  const f = activeFighter(state, side);
  if (!f || f.hp > 0) return;
  const oppSide = side === 'A' ? 'B' : 'A';
  pushLog(state, 'info', `[Bên ${side}] ${f.name} đã gục!`);
  emitBeat(state, events, { type: 'faint', side, monId: f.id, actorName: f.name, text: `💀 ${f.name} GỤC!` }, 920);
  triggerPotentials(D, state, side, oppSide, 32, 0, events);
  f.shield = null;
  f.buffs = { atk: 0, def: 0, spd: 0 };
  f.dot = null;
  f.hot = null;
  f.stun = 0;
  f.prep = 0;
  f.seal = {};
  f._sealNew = {};

  const aliveIndices = state.sides[side].team
    .map((m, i) => (m.hp > 0 ? i : -1))
    .filter(i => i >= 0);
  if (!aliveIndices.length) {
    state.winner = oppSide;
    pushLog(state, 'turn', `Kết quả: Bên ${oppSide} chiến thắng!`);
    emitBeat(state, events, { type: 'win', side: oppSide, text: `🏆 BÊN ${oppSide} THẮNG!` }, 900);
    return;
  }
  if (!state.pendingSwitch.includes(side)) {
    state.pendingSwitch.push(side);
  }
}

function applyShieldOnBlock(D, state, defSide, attSide, d, a, dmgInfo, events, shieldSnapshot = null) {
  const ob = shieldSnapshot?.onBlock ?? d.shield?.onBlock;
  if (!ob) return;
  const chance = shieldSnapshot?.onBlockChance ?? 100;
  if (chance < 100 && nextRand(state) * 100 >= chance) return;

  const list = Array.isArray(ob[0]) ? ob : [ob];
  const standardFx = [];
  for (const [obType, obId] of list) {
    if (obType === 11) {
      const rec = D.SP?.['11']?.[obId];
      if (rec) {
        const ref = Math.floor(dmgInfo.v * (Number(rec[1]) || 0));
        if (ref > 0) {
          a.hp = Math.max(0, a.hp - ref);
          pushLog(state, 'fx', `  → Phản sát thương: ${a.name} mất ${ref} HP.`);
          emitBeat(state, events, { type: 'dmg', side: attSide, sub: 'reflect', fromShield: true, monId: a.id, actorName: a.name, amount: ref, text: `-${ref}` }, 800);
        }
      }
    } else if (obType > 0) {
      standardFx.push([obType, obId]);
    }
  }
  if (standardFx.length) {
    applyEffects(D, state, defSide, attSide, standardFx, { dmg: dmgInfo.v, hadShield: true, skillId: 0, blocked: true }, events);
  }
}

function doesSkillAffectEnemy(D, sk) {
  if (!sk?.fx?.length) return false;
  return sk.fx.some(([t, sid]) => {
    const rec = D.SP?.[String(t)]?.[sid];
    if (!rec) return false;
    if (t === 1 || t === 2 || t === 21) return rec[4] === 'opponent';
    if (t === 6 || t === 10) return rec[2] === 'opponent';
    if (t === 13) return rec[3] === 'opponent';
    if (t === 16 || t === 17) return rec[1] === 'opponent';
    if (t === 26) return true;
    return false;
  });
}

function resolveSkillHit(D, state, attSide, defSide, a, d, sk, events, isOpening = false) {
  let dmgInfo = computeSkillDamage(D, a, d, sk, state.env);
  if (!isOpening) {
    if (sk.id !== FALLBACK_SKILL_ID) {
      const ppCost = 1 + (dmgInfo.props.ppExtra || 0);
      if (a.pp[sk.id] != null) a.pp[sk.id] = Math.max(0, a.pp[sk.id] - ppCost);
    }
    a.lastSkill = sk.id;
  }

  if (nextRand(state) * 100 >= Math.min(100, dmgInfo.props.hit)) {
    pushLog(state, 'act', `[Bên ${attSide}] ${a.name} dùng ${sk.name}: Trượt!`);
    emitBeat(state, events, [
      { type: 'lunge', side: attSide, elem: sk.elem, skillId: sk.id, name: sk.name, power: dmgInfo.props.power, miss: true, monId: a.id, actorName: a.name, targetName: d.name, matched: Boolean(dmgInfo.props.matched), isOpening },
      { type: 'blk', side: defSide, text: 'TRƯỢT!', sub: 'miss' }
    ], 820);
    return;
  }

  const elemIdx = D.ELEM.indexOf(sk.elem) + 1; // 1-based for Potential triggerParam
  if (!isOpening && dmgInfo.P > 0) {
    triggerPotentials(D, state, attSide, defSide, 26, elemIdx, events, { role: 'att' });
    triggerPotentials(D, state, defSide, attSide, 26, elemIdx, events, { role: 'def' });
    dmgInfo = computeSkillDamage(D, a, d, sk, state.env);
  }

  const hadShield = Boolean(d.shield && d.shield.n > 0);
  const hadOwnShield = Boolean(a.shield && a.shield.n > 0);
  const preAtt = { buffs: { ...a.buffs }, dot: a.dot ? { ...a.dot } : null };
  const preDef = { buffs: { ...d.buffs }, dot: d.dot ? { ...d.dot } : null };

  let dealt = 0;
  let blocked = false;
  let isCrit = false;

  if (dmgInfo.P > 0) {
    if (dmgInfo.props.blockable === 1 && d.shield && d.shield.n > 0) {
      blocked = true;
      const shieldSnap = { onBlock: d.shield.onBlock, onBlockChance: d.shield.onBlockChance ?? 100 };
      d.shield.n -= Math.max(1, sk.blockCount || 1);
      const broke = d.shield.n <= 0;
      if (broke) d.shield = null;
      pushLog(state, 'act', `[Bên ${attSide}] ${a.name} dùng ${sk.name}: Bị khiên của ${d.name} chặn!`);
      emitBeat(state, events, [
        { type: 'lunge', side: attSide, elem: sk.elem, skillId: sk.id, name: sk.name, power: dmgInfo.props.power, blocked: true, brokeShield: broke, mu: dmgInfo.mu, monId: a.id, actorName: a.name, targetName: d.name, matched: Boolean(dmgInfo.props.matched), isOpening },
        { type: 'blk', side: defSide, text: broke ? 'VỠ KHIÊN!' : 'CHẶN ĐÒN!', sub: broke ? 'shatter' : 'block' }
      ], 860);
      applyShieldOnBlock(D, state, defSide, attSide, d, a, dmgInfo, events, shieldSnap);
      if (broke) {
        pushLog(state, 'fx', `  → Khiên của ${d.name} đã vỡ.`);
        triggerPotentials(D, state, defSide, attSide, 31, 0, events, { role: 'def' });
        triggerPotentials(D, state, attSide, defSide, 31, 0, events, { role: 'att' });
      }
    } else {
      isCrit = Math.floor(nextRand(state) * 100) < Math.min(100, dmgInfo.props.crit);
      dealt = Math.min(9999, Math.round(dmgInfo.v * (isCrit ? 1.5 : 1)));
      d.hp = Math.max(0, d.hp - dealt);
      pushLog(
        state,
        'act',
        `[Bên ${attSide}] ${a.name} dùng ${sk.name}${isCrit ? ' (Chí mạng!)' : ''}: ${dealt} sát thương (×${dmgInfo.mu}) → ${d.name} ${d.hp}/${d.maxHp}`
      );
      emitBeat(state, events, [
        { type: 'lunge', side: attSide, elem: sk.elem, skillId: sk.id, name: sk.name, power: dmgInfo.props.power, isCrit, dealt, mu: dmgInfo.mu, monId: a.id, actorName: a.name, targetName: d.name, matched: Boolean(dmgInfo.props.matched), isOpening },
        { type: isCrit ? 'crit' : 'dmg', side: defSide, elem: sk.elem, text: `-${dealt}` }
      ], 920);

      if (dealt > 0) {
        if (!isOpening) {
          triggerPotentials(D, state, attSide, defSide, 25, 0, events, { role: 'att', dmg: dealt });
        }
        triggerPotentials(D, state, defSide, attSide, 29, 0, events, { role: 'def', dmg: dealt });
        triggerPotentials(D, state, attSide, defSide, 29, 0, events, { role: 'att', dmg: dealt });
        triggerPotentials(D, state, defSide, attSide, 30, elemIdx, events, { role: 'def', dmg: dealt });
        triggerPotentials(D, state, attSide, defSide, 30, elemIdx, events, { role: 'att', dmg: dealt });
        if (dmgInfo.mu > 1) triggerPotentials(D, state, defSide, attSide, 21, 0, events, { dmg: dealt });
      }
    }
  } else if (!isOpening) {
    pushLog(state, 'act', `[Bên ${attSide}] ${a.name} dùng ${sk.name}.`);
    const evType = doesSkillAffectEnemy(D, sk) ? 'lunge' : 'cast';
    emitBeat(state, events, { type: evType, side: attSide, elem: sk.elem, skillId: sk.id, name: sk.name, power: 0, monId: a.id, actorName: a.name, targetName: d.name, matched: Boolean(dmgInfo.props.matched), isOpening: false, text: sk.name }, 740);
  }

  pushDebug(state, {
    turn: state.turn,
    side: attSide,
    attName: a.name,
    defName: d.name,
    skillId: sk.id,
    skillName: sk.name,
    isOpening,
    power: dmgInfo.props.power,
    matched: dmgInfo.props.matched,
    dmgCalc: dmgInfo.props.dmgCalc,
    X: Number(dmgInfo.X.toFixed(2)),
    LD: Number(dmgInfo.LD.toFixed(2)),
    sub: Number(dmgInfo.sub.toFixed(2)),
    raw: Number(dmgInfo.raw.toFixed(2)),
    mu: dmgInfo.mu,
    defPotMult: dmgInfo.defPotMult,
    v: Number(dmgInfo.v.toFixed(2)),
    hit: dmgInfo.props.hit,
    crit: dmgInfo.props.crit,
    isCrit,
    blocked,
    dealt,
    env: state.env?.name || 'Đấu trường',
    table: state.env?.table || 'attrib_battle'
  });

  // Side effects (apply even when blocked, per user-confirmed rule I.1.6)
  const sureParalyzeOnShield = hadShield && sk.fx.some(([t, sid]) => t === 17 && Number(D.SP?.['17']?.[sid]?.[4]) === 2);
  const ec = sk.effectChance === 0 ? 100 : sk.effectChance;
  if (sk.fx.length && (sureParalyzeOnShield || nextRand(state) * 100 < ec)) {
    applyEffects(D, state, attSide, defSide, sk.fx, { dmg: dealt, hadShield, hadOwnShield, preAtt, preDef, skillId: sk.id, blocked }, events);
  }

  if (d.hp <= 0) handleFaint(D, state, defSide, events);
  if (a.hp <= 0 && !state.winner) handleFaint(D, state, attSide, events);
}

function executeAttack(D, state, attSide, skillId, events) {
  const defSide = attSide === 'A' ? 'B' : 'A';
  const a = activeFighter(state, attSide);
  const d = activeFighter(state, defSide);
  if (!a || !d || a.hp <= 0 || d.hp <= 0) return;

  const sk = resolveSkill(D, skillId);
  if (!sk) return;

  const attPot = getActivePotential(D, a, state.env);
  const skipPrep = attPot && attPot.triggerType === 7;
  if (sk.fx.some(([t]) => t === 7) && !a.prep && !skipPrep) {
    a.prep = sk.id;
    pushLog(state, 'act', `[Bên ${attSide}] ${a.name} đang chuẩn bị ${sk.name}...`);
    emitBeat(state, events, { type: 'buff', side: attSide, sub: 'prep', skillId: sk.id, monId: a.id, actorName: a.name, elem: sk.elem, text: `CHUẨN BỊ: ${sk.name}` }, 820);
    return;
  }
  a.prep = 0;

  resolveSkillHit(D, state, attSide, defSide, a, d, sk, events, false);
}

export function stepTurn(D, state, actA, actB) {
  if (state.winner) return { state, events: [], timeline: [] };
  const events = [];
  events._timeline = [];
  state.sides.A.potionsUsedThisTurn = 0;
  state.sides.B.potionsUsedThisTurn = 0;

  // Handle forfeit immediately
  if (actA?.type === ACTION_TYPE.FORFEIT) {
    state.winner = 'B';
    state.endedByForfeit = true;
    pushLog(state, 'turn', 'Bên A đầu hàng. Bên B thắng!');
    emitBeat(state, events, { type: 'win', side: 'B', text: '🏆 BÊN B THẮNG!' }, 800);
    const tl = events._timeline; delete events._timeline;
    return { state, events, timeline: tl };
  }
  if (actB?.type === ACTION_TYPE.FORFEIT) {
    state.winner = 'A';
    state.endedByForfeit = true;
    pushLog(state, 'turn', 'Bên B đầu hàng. Bên A thắng!');
    emitBeat(state, events, { type: 'win', side: 'A', text: '🏆 BÊN A THẮNG!' }, 800);
    const tl = events._timeline; delete events._timeline;
    return { state, events, timeline: tl };
  }

  // 1. Switches execute before attacks
  for (const [side, act] of [['A', actA], ['B', actB]]) {
    if (act?.type === ACTION_TYPE.SWITCH) {
      doSwitch(D, state, side, Number(act.index), events);
    }
  }

  // 2. Determine attack order
  const attackers = [];
  for (const [side, act] of [['A', actA], ['B', actB]]) {
    const f = activeFighter(state, side);
    if (!f || f.hp <= 0) continue;
    if (act?.type !== ACTION_TYPE.SKILL) continue;
    const skillId = f.prep ? f.prep : Number(act.skillId);
    const sk = resolveSkill(D, skillId);
    if (!sk) continue;
    const opp = activeFighter(state, side === 'A' ? 'B' : 'A');
    const props = getEffectiveSkillProps(D, sk, f, opp, state.env);
    attackers.push({ side, fighter: f, skillId, prio: props.priority, spd: effStat(f, 'spd') });
  }

  attackers.sort((x, y) => {
    if (y.prio !== x.prio) return y.prio - x.prio;
    if (y.spd !== x.spd) {
      return state.env?.rev ? x.spd - y.spd : y.spd - x.spd;
    }
    return state.env?.rev ? (x.side === 'B' ? -1 : 1) : (x.side === 'A' ? -1 : 1);
  });

  // 3. Execute attacks in turn order
  for (const atk of attackers) {
    if (state.winner || state.pendingSwitch.length) break;
    const f = activeFighter(state, atk.side);
    if (!f || f !== atk.fighter || f.hp <= 0) continue;
    if (f.stun > 0) {
      f.stun--;
      f.prep = 0;
      const sk = resolveSkill(D, atk.skillId);
      if (sk) {
        const opp = activeFighter(state, atk.side === 'A' ? 'B' : 'A');
        const props = opp ? getEffectiveSkillProps(D, sk, f, opp, state.env) : { ppExtra: 0 };
        if (sk.id !== FALLBACK_SKILL_ID) {
          const ppCost = 1 + (props.ppExtra || 0);
          if (f.pp[sk.id] != null) f.pp[sk.id] = Math.max(0, f.pp[sk.id] - ppCost);
        }
        f.lastSkill = sk.id;
        pushLog(state, 'act', `[Bên ${atk.side}] ${f.name} tung ${sk.name} nhưng bị choáng nên chiêu bị vô hiệu hóa!`);
      } else {
        pushLog(state, 'info', `[Bên ${atk.side}] ${f.name} bị choáng!`);
      }
      emitBeat(state, events, { type: 'stun', side: atk.side, sub: 'stun_null', skillId: sk?.id || 0, monId: f.id, actorName: f.name, elem: sk?.elem || f.elem, text: sk ? `${sk.name} (VÔ HIỆU!)` : 'BỊ CHOÁNG!' }, 800);
      continue;
    }
    executeAttack(D, state, atk.side, atk.skillId, events);
  }

  // Decrement stun for any stunned monster that didn't attack (e.g. switched/no attack)
  for (const side of ['A', 'B']) {
    const f = activeFighter(state, side);
    if (f && f.hp > 0 && f.stun > 0 && !attackers.some(x => x.side === side)) {
      f.stun--;
      pushLog(state, 'info', `[Bên ${side}] ${f.name} bị choáng.`);
    }
  }

  // 4. Post-fight DoT / HoT, Seal tick, and Environment duration (run for surviving active fighters while match hasn't ended)
  if (!state.winner) {
    for (const side of ['A', 'B']) {
      const f = activeFighter(state, side);
      if (!f || f.hp <= 0) continue;

      if (f.dot) {
        const dotElem = f.dot.elem;
        const mu = getTypeMult(D, state.env?.table || 'attrib_battle', dotElem, f.elem);
        const dmg = Math.min(9999, Math.ceil((Math.max(1, f.maxHp * mu) * f.dot.pct) / 100));
        f.hp = Math.max(0, f.hp - dmg);
        if (--f.dot.n <= 0) f.dot = null;
        pushLog(state, 'fx', `  DoT lên ${f.name}: -${dmg} HP (${f.hp}/${f.maxHp}).`);
        emitBeat(state, events, [{ type: 'dot', side, elem: dotElem, sub: 'dot_tick', monId: f.id, actorName: f.name, amount: dmg, turnsLeft: f.dot ? f.dot.n : 0 }, { type: 'dmg', side, elem: dotElem, text: `-${dmg}` }], 820);
        if (f.hp <= 0) {
          handleFaint(D, state, side, events);
          if (state.winner) break;
          continue;
        }
      }

      if (f.hot && f.hp > 0) {
        const h = healFighter(f, (f.maxHp * f.hot.pct) / 100);
        if (--f.hot.n <= 0) f.hot = null;
        if (h > 0) {
          pushLog(state, 'fx', `  Hồi máu lên ${f.name}: +${h} HP (${f.hp}/${f.maxHp}).`);
          emitBeat(state, events, { type: 'heal', side, sub: 'hot_tick', monId: f.id, actorName: f.name, amount: h, turnsLeft: f.hot ? f.hot.n : 0, text: `+${h}` }, 820);
        }
      }

      for (const sid of Object.keys(f.seal)) {
        if (f._sealNew?.[sid]) {
          delete f._sealNew[sid];
          continue;
        }
        if (--f.seal[sid] <= 0) delete f.seal[sid];
      }
    }

    // 5. "At turn end" Potentials (19, 20, 28) run BEFORE environment expires so Turn 5 still gets env Potentials
    if (!state.winner && !state.pendingSwitch.length) {
      for (const side of ['A', 'B']) {
        if (state.winner || state.pendingSwitch.length) break;
        const f = activeFighter(state, side);
        const oppSide = side === 'A' ? 'B' : 'A';
        const opp = activeFighter(state, oppSide);
        if (!f || f.hp <= 0 || !opp || opp.hp <= 0) continue;
        if (f.shield) triggerPotentials(D, state, side, oppSide, 19, 0, events);
        triggerPotentials(D, state, side, oppSide, 20, 0, events);
        triggerPotentials(D, state, side, oppSide, 28, 0, events);
        if (f.hp <= 0 && !state.winner) handleFaint(D, state, side, events);
        if (opp.hp <= 0 && !state.winner) handleFaint(D, state, oppSide, events);
      }
    }

    if (!state.winner && state.env && --state.env.turns <= 0) {
      const ended = state.env.name;
      pushLog(state, 'info', `Môi trường ${ended} đã kết thúc.`);
      state.env = null;
      emitBeat(state, events, { type: 'env_end', text: `${ended} kết thúc` }, 920);
    }
  }

  if (!state.winner) {
    state.turn++;
    pushLog(state, 'turn', `— Lượt ${state.turn} —`);
  }

  const timeline = events._timeline;
  delete events._timeline;
  return { state, events, timeline };
}

export function pickAiAction(D, state, side, mode = 'smart') {
  const f = activeFighter(state, side);
  const opp = activeFighter(state, side === 'A' ? 'B' : 'A');
  const usable = getUsableSkills(D, f);
  if (!usable.length) {
    if (D.S?.[FALLBACK_SKILL_ID]) return { type: ACTION_TYPE.SKILL, skillId: FALLBACK_SKILL_ID };
    const benchIdx = state.sides[side].team.findIndex((m, i) => i !== state.sides[side].active && m.hp > 0);
    if (benchIdx >= 0) return { type: ACTION_TYPE.SWITCH, index: benchIdx };
    return { type: ACTION_TYPE.FORFEIT };
  }

  if (mode === 'random') {
    const sid = usable[Math.floor(nextRand(state) * usable.length)];
    return { type: ACTION_TYPE.SKILL, skillId: sid };
  }

  let bestId = usable[0];
  let bestScore = -1e9;
  for (const sid of usable) {
    const sk = resolveSkill(D, sid);
    const dmg = computeSkillDamage(D, f, opp, sk, state.env);
    let score = (dmg.v * Math.min(100, dmg.props.hit)) / 100;
    const baseAiW = sk.aiWeights?.[0] ?? 100;
    score += baseAiW * 0.25;

    // Avoid wasting shield when already shielded or DoT when enemy already has DoT
    if (sk.fx.some(([t]) => t === 9) && f.shield) score -= 200;
    if (sk.fx.some(([t]) => t === 2) && opp.dot) score -= 120;
    if (sk.fx.some(([t]) => t === 5) && f.hp > f.maxHp * 0.85) score -= 180;
    if (opp.shield && (sk.fx.some(([t]) => t === 10) || dmg.props.blockable === 0)) score += 140;

    if (score > bestScore) {
      bestScore = score;
      bestId = sid;
    }
  }
  return { type: ACTION_TYPE.SKILL, skillId: bestId };
}
