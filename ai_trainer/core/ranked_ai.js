/**
 * Ranked AI ("AI Chuẩn") — Pure ESM team builder & tactical battle AI.
 * Strictly obeys PvP Chuẩn rules: 6 unique monsters, Lv.100, IDV 120, Train 2,
 * no Shiny, no Power-Up, no Items, 4 unique real learnable skills per monster.
 */

import {
  calcStats,
  maxExtraPoints,
  getLearnableSkills,
  getMonsterOpenSkill,
  getMonsterDefaultPotential
} from './stats.js';
import {
  activeFighter,
  effStat,
  computeSkillDamage,
  getTypeMult,
  getUsableSkills,
  isPotentialEnvActive,
  getActivePotential,
  stepTurn,
  resolveSkill,
  FALLBACK_SKILL_ID
} from './battle_engine.js';
import { ACTION_TYPE } from './protocol.js';
import { canonicalSkillId, DEFAULT_START_ELO, ELO_FLOOR } from './ranked.js';

export const AI_RANKED_TIERS = [
  { key: 'silver',   label: 'Bạc',        elo: 1200, eloMult: 1.35, poolRatio: 0.35, lookahead: 0, noise: 0.22 },
  { key: 'gold',     label: 'Vàng',       elo: 1400, eloMult: 1.45, poolRatio: 0.24, lookahead: 0, noise: 0.12 },
  { key: 'diamond',  label: 'Kim Cương',  elo: 1600, eloMult: 1.60, poolRatio: 0.16, lookahead: 1, noise: 0.05 },
  { key: 'master',   label: 'Cao Thủ',    elo: 1800, eloMult: 1.75, poolRatio: 0.10, lookahead: 1, noise: 0.02 },
  { key: 'mythic',   label: 'Thần Thoại', elo: 2100, eloMult: 1.90, poolRatio: 0.04, lookahead: 2, noise: 0.00 }
];

export function getAiRankedTier(key = 'gold') {
  return AI_RANKED_TIERS.find(t => t.key === key) || AI_RANKED_TIERS[1];
}

function getSkillFxTypes(sk) {
  return new Set((sk?.fx || []).map(([t]) => Number(t)));
}

function isEnvOpenSkill(D, openId) {
  const sk = openId ? D?.S?.[openId] : null;
  if (!sk) return false;
  return Boolean(sk.fx?.some(([t]) => t === 12));
}

function getEnvTableFromOpen(D, openId) {
  const sk = openId ? D?.S?.[openId] : null;
  if (!sk) return null;
  const fx = sk.fx?.find(([t]) => t === 12);
  if (!fx) return null;
  const rec = D.SP?.['12']?.[fx[1]];
  if (!rec) return null;
  return {
    skillId: sk.id,
    name: rec[4] || sk.name,
    turns: Number(rec[2]) || 5,
    rev: rec[1] === '10001',
    table: rec[rec.length - 1]
  };
}

function detectMonsterRole(st) {
  // Real 6★ avg (0 PT): HP=644, ATK=286, DEF=295, SPD=255
  // True tanks have high DEF relative to ATK (atk/def < 0.92); sweepers/bruisers have atk/def >= 0.92
  return st.atk / Math.max(1, st.def) < 0.92 ? 'tank' : 'sweeper';
}

function scoreSkillEffectDetails(D, sk, role) {
  let sc = 0;
  let validFx = 0;
  for (const [t, sid] of sk?.fx || []) {
    const rec = D?.SP?.[String(t)]?.[sid];
    if (!rec) continue;
    validFx++;
    if (t === 1) {
      const isSelf = rec[4] === 'self';
      const dAtk = Math.round((Number(rec[1]) || 100) - 100);
      const dDef = Math.round((Number(rec[2]) || 100) - 100);
      const dSpd = Math.round((Number(rec[3]) || 100) - 100);
      const mag = (isSelf ? (dAtk + dDef + dSpd) : -(dAtk + dDef + dSpd));
      if (mag > 0) sc += mag * (role === 'tank' ? 2.1 : 1.4);
    } else if (t === 2) {
      if (rec[4] !== 'self') {
        const turns = Math.min(10, Number(rec[1]) || 1);
        const pct = Number(rec[3]) || 10;
        sc += Math.min(160, turns * pct * 0.9) * (role === 'tank' ? 1.45 : 0.9);
      }
    } else if (t === 3) {
      const pct = Number(rec[1]) || 0;
      sc += pct * 0.9;
    } else if (t === 4) {
      const turns = Math.min(10, Number(rec[2]) || 1);
      const pct = Number(rec[1]) || 10;
      sc += Math.min(150, turns * pct * 0.85) * (role === 'tank' ? 1.25 : 0.65);
    } else if (t === 5) {
      const pct = Number(rec[1]) || 0;
      sc += pct * (role === 'tank' ? 3.2 : 1.5);
    } else if (t === 6) {
      if (rec[2] !== 'self') {
        const pct = Number(rec[1]) || 0;
        sc += pct * 4.5;
      }
    } else if (t === 9) {
      const hits = Number(rec[1]) || 1;
      sc += hits * (role === 'tank' ? 48 : 28);
    } else if (t === 10) {
      if (rec[2] !== 'self') sc += 80;
    } else if (t === 13) {
      sc += (Number(rec[2]) || 1) * 18;
    } else if (t === 16) {
      if (rec[1] !== 'self') sc += (Number(rec[3]) || 1) * 20;
    } else if (t === 17) {
      if (rec[1] !== 'self') sc += (Number(rec[2]) || 1) * 32;
    } else if (t === 21 || t === 26) {
      sc += 42;
    }
  }
  // Stacked multi-effect signature skill bonus (Sheeplight, Sheepjudge, Shield Absorb, Aqua Shield!)
  if (validFx >= 2) sc += 38 * (validFx - 1);
  if (validFx >= 3) sc += 45;
  return sc;
}

function scorePotentialValue(D, potId, availableEnvIds, fighterObj) {
  if (!potId) return 0;
  const pot = D?.P?.[potId];
  if (!pot) return 0;
  // Potential ONLY counts if a matching environment actually exists in the match!
  let usable = false;
  for (const envId of availableEnvIds) {
    if (isPotentialEnvActive(pot, { skillId: envId }, fighterObj)) {
      usable = true;
      break;
    }
  }
  if (!usable) return 0;
  const tr = pot.triggerType;
  let score = 9;
  if (tr === 19 || tr === 20 || tr === 28) score += 7;
  if (tr === 26 || tr === 25 || tr === 29 || tr === 30) score += 5;
  if (tr === 23 || tr === 22 || tr === 31) score += 6;
  if ((pot.fx || []).some(([t]) => t === 5 || t === 4 || t === 9)) score += 4;
  return score;
}

function isAttackOpenSkill(D, openId) {
  const sk = openId ? D?.S?.[openId] : null;
  if (!sk) return false;
  if (sk.fx?.some(([t]) => t === 12)) return false;
  return sk.power > 0 || sk.fx?.some(([t]) => t === 17 || t === 10 || t === 6);
}

function isShieldOpenSkill(D, openId) {
  const sk = openId ? D?.S?.[openId] : null;
  if (!sk) return false;
  return Boolean(sk.fx?.some(([t]) => t === 9) && !sk.fx?.some(([t]) => t === 12));
}

function scoreOpenSkillValue(D, openId, monHp, enemyElems = []) {
  if (!openId) return 0;
  const sk = D?.S?.[openId];
  if (!sk) return 0;
  if (isEnvOpenSkill(D, openId)) {
    const bulkFactor = Math.max(0.45, Math.min(1.0, (monHp - 220) / 360));
    const env = getEnvTableFromOpen(D, openId);
    let score = 11 * bulkFactor;
    if (env?.table && enemyElems.length) {
      let bonus = 0;
      for (const el of enemyElems) {
        if (getTypeMult(D, env.table, sk.elem, el) > 1.2) bonus += 1.6;
      }
      score += Math.min(6, bonus);
    }
    return score;
  }
  const fxT = getSkillFxTypes(sk);
  // Real Bulu Monster meta: Switch-in Opening Skills execute in Step 1 with priority AND repeat on every switch-in!
  let score = 16;
  if (sk.power > 0) score += 10 + Math.min(12, (sk.power / 120) * 10);
  if (fxT.has(17)) score += 14; // Free STUN on switch-in (Thousand Bird!)
  if (fxT.has(6)) score += 10;  // Free % HP burst (Hammer strike / Heat wave!)
  if (fxT.has(10)) score += 8;  // Free shield break (Sneak Strike!)
  if (fxT.has(9)) score += 20;  // Free shield on switch-in (Solar Edict / Ancient Protect!)
  if (fxT.has(16)) score += 8;  // Free seal
  if (fxT.has(2)) score += 6;   // Free DoT
  if (sk.power > 0 && enemyElems.length) {
    let hitSuper = 0;
    for (const el of enemyElems) {
      const mu = getTypeMult(D, 'attrib_battle', sk.elem, el);
      if (mu >= 2.0) hitSuper += 3.5;
      else if (mu >= 1.5) hitSuper += 1.8;
    }
    score += Math.min(14, hitSuper);
  }
  return score;
}

function scoreSkillForRole(D, sk, role, monElem, monAtk, usedElems) {
  if (!sk || sk.unfinished || sk.power < 0 || sk.id >= 10000 || sk.id === 999) return -999;
  const fxT = getSkillFxTypes(sk);
  const hitMult = Math.min(100, Math.max(20, sk.hit || 100)) / 100;
  let score = 0;

  if (sk.power > 0) {
    // Low-ATK tanks deal negligible raw damage; value raw power far less than DoT/Heal/Buff/Direct%
    const atkFactor = role === 'tank' ? Math.max(0.32, Math.min(0.85, monAtk / 340)) : Math.max(0.75, Math.min(1.4, monAtk / 270));
    score += sk.power * hitMult * atkFactor;
    if (sk.blockable === 0) score += 52; // Pierce shield (Cannon Blast!)
    if (sk.priority > 0) score += 28;
    score += Math.min(20, (sk.crit || 0) * 0.4);
  }
  score += Math.min(8, (sk.pp || 5) * 0.9);
  if (!usedElems.has(sk.elem)) score += 10;
  if (sk.elem === monElem) score += 6;

  // Real SP record power scoring (captures Sheeplight / Sheepjudge / Shield Absorb / Aqua Shield!)
  score += scoreSkillEffectDetails(D, sk, role);

  if (fxT.has(7)) score -= 130; // Strongly avoid 2-turn prep moves that give free KOs!
  if (sk.id >= 5000 && sk.id < 10000) score += 12;
  return score;
}

function pickOptimalSkillsForMonster(D, monId, pers, role, monElem, monAtk) {
  const learn = getLearnableSkills(D, monId, 100, pers);
  const candidates = learn.combined
    .map(x => D?.S?.[x.skillId])
    .filter(sk => sk && !sk.unfinished && sk.power >= 0 && sk.id > 0 && sk.id < 10000 && sk.id !== 999);

  const bestByBase = new Map();
  for (const sk of candidates) {
    const base = canonicalSkillId(sk.id);
    const sc = scoreSkillForRole(D, sk, role, monElem, monAtk, new Set());
    const prev = bestByBase.get(base);
    if (!prev || sc > prev.sc) bestByBase.set(base, { sk, sc });
  }
  const uniqueList = [...bestByBase.values()].map(x => x.sk);
  if (uniqueList.length < 4) return [];

  const chosen = [];
  const usedElems = new Set();
  const hasGoal = { dot: false, sustain: false, shield: false, attack: false, breakShield: false };

  while (chosen.length < 4 && uniqueList.length) {
    let bestIdx = 0;
    let bestSc = -1e9;
    for (let i = 0; i < uniqueList.length; i++) {
      const sk = uniqueList[i];
      if (chosen.some(c => canonicalSkillId(c.id) === canonicalSkillId(sk.id))) continue;
      let sc = scoreSkillForRole(D, sk, role, monElem, monAtk, usedElems);
      const fxT = getSkillFxTypes(sk);
      if (role === 'tank') {
        if (!hasGoal.dot && fxT.has(2)) sc += 30;
        if (!hasGoal.sustain && (fxT.has(4) || fxT.has(5))) sc += 32;
        if (!hasGoal.shield && fxT.has(9)) sc += 30;
        if (!hasGoal.attack && (sk.power >= 100 || fxT.has(6))) sc += 18;
      } else {
        if (!hasGoal.attack && sk.power >= 100) sc += 38;
        if (!hasGoal.breakShield && (fxT.has(10) || sk.blockable === 0)) sc += 26;
      }
      if (sc > bestSc) {
        bestSc = sc;
        bestIdx = i;
      }
    }
    const picked = uniqueList.splice(bestIdx, 1)[0];
    chosen.push(picked);
    usedElems.add(picked.elem);
    const fxT = getSkillFxTypes(picked);
    if (fxT.has(2)) hasGoal.dot = true;
    if (fxT.has(4) || fxT.has(5)) hasGoal.sustain = true;
    if (fxT.has(9)) hasGoal.shield = true;
    if (picked.power >= 100 || fxT.has(6)) hasGoal.attack = true;
    if (fxT.has(10) || picked.blockable === 0) hasGoal.breakShield = true;
  }
  return chosen.map(s => s.id);
}

function allocateOptimalPts(D, monId, role, isOpenAtk = false) {
  const maxEp = maxExtraPoints(D, monId, 100, false);
  // NEVER allocate extra PT into SPD — only ATK and DEF matter!
  // Switch-in Opening Skills ignore SPD and execute in Step 1.
  if (isOpenAtk) {
    return [maxEp, 0, 0]; // 100% ATK for lethal free switch-in Opening Attack!
  }
  if (role === 'tank') {
    return [0, maxEp, 0]; // 100% DEF to survive enemy Opening Attack bursts!
  }
  const atkShare = Math.round(maxEp * 0.72);
  return [atkShare, maxEp - atkShare, 0]; // 72% ATK / 28% DEF (0 SPD)
}

function analyzeEnemyTeam(D, enemyTeam) {
  const monsters = enemyTeam?.monsters || [];
  const elems = [];
  const envIds = new Set();
  const elemFreq = {};
  const openAtkElems = [];
  let hasShield = 0;
  let hasDot = 0;
  let hasHot = 0;
  let hasHeal = 0;
  for (const cfg of monsters) {
    const mon = D?.M?.[cfg.id];
    if (mon?.elem) {
      elems.push(mon.elem);
      elemFreq[mon.elem] = (elemFreq[mon.elem] || 0) + 1;
    }
    const oid = Number(cfg.open) || getMonsterOpenSkill(D, cfg.id);
    if (oid && isEnvOpenSkill(D, oid)) envIds.add(oid);
    else if (oid && isAttackOpenSkill(D, oid)) {
      const osk = D?.S?.[oid];
      if (osk?.elem) openAtkElems.push(osk.elem);
    }
    for (const sid of cfg.skills || []) {
      const sk = D?.S?.[sid];
      if (!sk) continue;
      for (const [t] of sk.fx || []) {
        if (t === 9) hasShield++;
        else if (t === 2) hasDot++;
        else if (t === 4) hasHot++;
        else if (t === 5) hasHeal++;
      }
    }
  }
  return {
    count: monsters.length,
    elems,
    elemFreq,
    envIds,
    openAtkElems,
    hasShield,
    hasDot,
    hasHot,
    hasHeal
  };
}

export function buildRankedAiTeam(D, tierKey = 'gold', enemyTeam = null, rngFn = Math.random) {
  const tier = getAiRankedTier(tierKey);
  const intel = analyzeEnemyTeam(D, enemyTeam);
  const enemyElems = intel.elems;
  const enemyEnvIds = intel.envIds;
  // Higher tiers counter the player's team much harder; lower tiers counter lightly
  const counterStrength =
    tier.key === 'mythic' ? 1.0 :
    tier.key === 'master' ? 0.85 :
    tier.key === 'diamond' ? 0.70 :
    tier.key === 'gold' ? 0.45 : 0.25;

  const candidates = [];
  for (const m of Object.values(D.M || {})) {
    if (!m || !m.id) continue;
    const persList = D.EXT?.[m.id]?.personalities || [];
    const pers = persList[0]?.id || 0;
    const open = getMonsterOpenSkill(D, m.id);
    const potential = getMonsterDefaultPotential(D, m.id);
    const tmpCfg = { id: m.id, lv: 100, idv: 120, train: 2, shiny: false, pts: [0, 0, 0], pu: 0 };
    const baseSt = calcStats(D, tmpCfg);
    const openIsAtk = isAttackOpenSkill(D, open);
    const openIsShield = isShieldOpenSkill(D, open);
    const role = detectMonsterRole(baseSt);
    const pts = allocateOptimalPts(D, m.id, role, openIsAtk);
    const st = calcStats(D, { ...tmpCfg, pts });
    const skills = pickOptimalSkillsForMonster(D, m.id, pers, role, m.elem, st.atk);
    if (skills.length !== 4) continue;

    // Opening-Skill Attack/Stun/Shield monsters define the real Bulu Monster PvP meta!
    const starBonus = (m.star || 1) >= 6 ? 12 : (m.star || 1) === 5 ? (openIsAtk || openIsShield ? 10 : 2) : -14;
    const bulkPenalty = (openIsAtk || openIsShield) ? (st.hp < 320 ? -8 : 0) : (st.hp < 460 ? -24 : st.hp < 540 ? -10 : 0);
    const statScore = ((st.hp * 0.90 + st.def * 1.15 + st.atk * 0.80 + st.spd * 0.25) / 1600) * 40;

    // Moveset quality
    const rawMoveSum = skills.reduce((s, sid) => s + Math.max(0, scoreSkillForRole(D, D.S[sid], role, m.elem, st.atk, new Set())), 0);
    const moveScore = Math.min(54, rawMoveSum / 15.0);

    const openScore = scoreOpenSkillValue(D, open, st.hp, enemyElems);

    let matchBonus = 0;
    const hitElems = new Set();
    if (intel.count > 0) {
      let offScore = 0;
      let defScore = 0;
      let weakPenalty = 0;
      for (const el of enemyElems) {
        const atkMu = getTypeMult(D, 'attrib_battle', m.elem, el);
        const defMu = getTypeMult(D, 'attrib_battle', el, m.elem);
        if (atkMu >= 1.5) offScore += atkMu >= 2.0 ? 3.8 : 2.2;
        if (defMu <= 0.75) defScore += 2.6;
        else if (defMu >= 2.0) weakPenalty += 3.2;
        else if (defMu >= 1.5) weakPenalty += 1.4;
      }
      // Bonus for move coverage (4 skills hitting player's elements super-effectively)
      let covScore = 0;
      for (const sid of skills) {
        const sk = D?.S?.[sid];
        if (!sk || sk.power <= 0) continue;
        for (const el of Object.keys(intel.elemFreq)) {
          if (getTypeMult(D, 'attrib_battle', sk.elem, el) >= 1.5) {
            hitElems.add(el);
            covScore += Math.min(2, intel.elemFreq[el]) * 1.4;
          }
        }
      }
      // Tactical counter against player's mechanics (shields, DoT, HoT)
      let techScore = 0;
      for (const sid of skills) {
        const sk = D?.S?.[sid];
        if (!sk) continue;
        const fxT = getSkillFxTypes(sk);
        if (intel.hasShield > 0 && (fxT.has(10) || sk.blockable === 0)) techScore += Math.min(8, 3.5 + intel.hasShield * 1.5);
        if (intel.hasDot > 0 && (fxT.has(4) || fxT.has(5))) techScore += Math.min(6, 2.5 + intel.hasDot);
        if (intel.hasHot > 0 && fxT.has(2)) techScore += Math.min(6, 2.5 + intel.hasHot);
      }
      // Environment counter bonus: reward envs that flip matchups favorably vs player's team
      let envCounter = 0;
      if (isEnvOpenSkill(D, open)) {
        const env = getEnvTableFromOpen(D, open);
        if (env?.table) {
          for (const el of enemyElems) {
            const baseMu = getTypeMult(D, 'attrib_battle', m.elem, el);
            const envMu = getTypeMult(D, env.table, m.elem, el);
            if (envMu - baseMu >= 0.45) envCounter += 2.2;
          }
          if (enemyEnvIds.size > 0 && !enemyEnvIds.has(open)) envCounter += 3.5;
        }
      }
      // Avoid monsters that get OHKO'd (×2.5) by the player's Opening Attack Skills!
      if (!openIsShield && intel.openAtkElems.length) {
        let openWeak = 0;
        for (const oel of intel.openAtkElems) {
          if (getTypeMult(D, 'attrib_battle', oel, m.elem) >= 2.0) openWeak += 8.0;
        }
        weakPenalty += openWeak;
      }
      // Also avoid picking an Env opener whose table makes itself weak to player's Open Attack!
      if (isEnvOpenSkill(D, open) && intel.openAtkElems.length) {
        const env = getEnvTableFromOpen(D, open);
        if (env?.table) {
          for (const oel of intel.openAtkElems) {
            if (getTypeMult(D, env.table, oel, m.elem) >= 2.0) weakPenalty += 6.0;
          }
        }
      }
      const rawMatch =
        Math.min(7, offScore * 0.40) +
        Math.min(4, defScore * 0.35) +
        Math.min(4, covScore * 0.35) +
        Math.min(5, techScore * 0.40) +
        Math.min(3, envCounter * 0.35) -
        Math.min(14, weakPenalty * 0.60);
      matchBonus = rawMatch * counterStrength;
    }

    candidates.push({
      cfg: {
        id: m.id,
        lv: 100,
        idv: 120,
        train: 2,
        shiny: false,
        personality: pers,
        pts,
        pu: 0,
        potential,
        open,
        skills
      },
      mon: m,
      role,
      hp: st.hp,
      hitElems,
      openIsEnv: isEnvOpenSkill(D, open),
      openIsAtk,
      openIsShield,
      rawScore: statScore + starBonus + bulkPenalty + moveScore + openScore,
      matchBonus,
      baseScore: statScore + starBonus + bulkPenalty + moveScore + openScore
    });
  }

  // Stage 1: Filter strictly by PURE monster power first so weak traps (Snowlomon/Empbat) never enter Mythic pool!
  candidates.sort((a, b) => b.rawScore - a.rawScore);
  const topN = Math.max(18, Math.floor(candidates.length * tier.poolRatio));
  const pool = candidates.slice(0, topN);

  const team = [];
  const usedIds = new Set();
  const elemCount = {};
  const coveredEnemyElems = new Set();
  const activeEnvs = new Set(enemyEnvIds);
  let envCount = 0;
  let openAtkCount = 0;
  let openShieldCount = 0;
  let tankCount = 0;
  let sweeperCount = 0;

  while (team.length < 6 && pool.length) {
    const scored = [];
    for (const c of pool) {
      if (usedIds.has(c.cfg.id)) continue;
      const maxPerElem = tier.key === 'mythic' ? 1 : 2;
      if ((elemCount[c.mon.elem] || 0) >= maxPerElem) continue;
      const envSet = new Set(activeEnvs);
      if (c.openIsEnv && c.cfg.open) envSet.add(c.cfg.open);
      const potScore = scorePotentialValue(D, c.cfg.potential, envSet, c.mon);
      // Stage 2: Score dynamic counter-fit against the player's team INSIDE the elite power pool!
      let s = c.rawScore + (c.matchBonus || 0) + potScore;
      // Reward picking counters for enemy elements NOT yet covered by our team!
      if (counterStrength > 0 && c.hitElems?.size) {
        let newCov = 0;
        for (const el of c.hitElems) {
          if (!coveredEnemyElems.has(el)) newCov++;
        }
        s += Math.min(5, newCov * 2.0) * counterStrength;
      }
      // REAL META CORE: 1-2 Opening Shield walls + 2-3 Opening Attack/Stun assassins + 1-2 elite anchors!
      if (c.openIsShield && openShieldCount < (intel.openAtkElems.length > 0 ? 2 : 1)) s += 16;
      if (c.openIsAtk && openAtkCount < 3) s += 14;
      if (c.openIsEnv && envCount < 2) s += 4;
      if (c.role === 'tank') {
        if (tankCount < 2) s += 5;
        else s -= 24;
      } else {
        if (sweeperCount < 4) s += 8;
      }
      if (potScore > 0) s += 3;
      if (tier.noise > 0) s += (rngFn() - 0.5) * 20 * tier.noise;
      scored.push({ c, s });
    }
    if (!scored.length) break;
    scored.sort((a, b) => b.s - a.s);
    const pickTop = tier.key === 'mythic' ? 1 : Math.min(scored.length, tier.key === 'master' ? 2 : 3);
    const pick = scored[Math.floor(rngFn() * pickTop)].c;
    team.push(pick.cfg);
    usedIds.add(pick.cfg.id);
    elemCount[pick.mon.elem] = (elemCount[pick.mon.elem] || 0) + 1;
    if (pick.hitElems?.size) {
      for (const el of pick.hitElems) coveredEnemyElems.add(el);
    }
    if (pick.openIsEnv && pick.cfg.open) {
      activeEnvs.add(pick.cfg.open);
      envCount++;
    }
    if (pick.openIsAtk) openAtkCount++;
    if (pick.openIsShield) openShieldCount++;
    if (pick.role === 'tank') tankCount++;
    else sweeperCount++;
  }

  return {
    name: `AI ${tier.label}`,
    monsters: team,
    potions: []
  };
}

function cloneBattleLite(state) {
  const cloneFighter = (f) => ({
    ...f,
    st: { ...f.st },
    cfg: { ...f.cfg, skills: [...(f.cfg?.skills || [])], pts: [...(f.cfg?.pts || [0, 0, 0])] },
    buffs: { ...f.buffs },
    shield: f.shield ? { ...f.shield } : null,
    dot: f.dot ? { ...f.dot } : null,
    hot: f.hot ? { ...f.hot } : null,
    seal: { ...(f.seal || {}) },
    _sealNew: { ...(f._sealNew || {}) },
    pp: { ...(f.pp || {}) }
  });
  return {
    ...state,
    rules: { ...state.rules },
    env: state.env ? { ...state.env } : null,
    pendingSwitch: [...(state.pendingSwitch || [])],
    sides: {
      A: { ...state.sides.A, potions: [], team: state.sides.A.team.map(cloneFighter) },
      B: { ...state.sides.B, potions: [], team: state.sides.B.team.map(cloneFighter) }
    },
    log: [],
    debugLog: []
  };
}

function evaluateState(D, state, side) {
  const oppSide = side === 'A' ? 'B' : 'A';
  if (state.winner === side) return 10000;
  if (state.winner === oppSide) return -10000;
  const sd = state.sides[side];
  const od = state.sides[oppSide];
  const hpSide = (s) => s.team.reduce((sum, m) => sum + (m.hp > 0 ? 150 + (m.hp / m.maxHp) * 240 : 0), 0);
  let score = hpSide(sd) - hpSide(od);
  const f = activeFighter(state, side);
  const o = activeFighter(state, oppSide);
  if (f && f.hp > 0) {
    if (f.shield) score += 65;
    if (f.hot) score += 38 + Math.min(40, f.hot.n * 4);
    if (f.dot) score -= 55 + Math.min(45, f.dot.n * 5);
    if (f.stun > 0) score -= 60;
    score += (f.buffs.atk + f.buffs.def + f.buffs.spd) * 1.1;
    if (getActivePotential(D, f, state.env)) score += 30;
  }
  if (o && o.hp > 0) {
    if (o.shield) score -= 65;
    if (o.hot) score -= 38 + Math.min(40, o.hot.n * 4);
    if (o.dot) score += 55 + Math.min(45, o.dot.n * 5);
    if (o.stun > 0) score += 60;
    score -= (o.buffs.atk + o.buffs.def + o.buffs.spd) * 1.1;
    if (getActivePotential(D, o, state.env)) score -= 30;
  }
  return score;
}

function estimateOpeningSnipeBonus(D, state, side, benchMon, opp) {
  const openId = benchMon?.cfg?.open || 0;
  if (!openId || !opp || opp.hp <= 0) return 0;
  const openSk = resolveSkill(D, openId);
  if (!openSk) return 0;
  if (isEnvOpenSkill(D, openId)) {
    // NEVER switch just to re-cast the EXACT same environment that's already active!
    if (state.env?.skillId === openId) return 0;
    const newEnv = getEnvTableFromOpen(D, openId);
    if (!newEnv) return 0;
    let bonus = 0;
    const pot = benchMon.potential ? D.P?.[benchMon.potential] : null;
    if (pot && isPotentialEnvActive(pot, newEnv, benchMon)) bonus += 65;
    const oppPot = opp.potential ? D.P?.[opp.potential] : null;
    if (state.env && oppPot && isPotentialEnvActive(oppPot, state.env, opp) && !isPotentialEnvActive(oppPot, newEnv, opp)) {
      bonus += 70;
    }
    const oldMu = getTypeMult(D, state.env?.table || 'attrib_battle', benchMon.elem, opp.elem);
    const newMu = getTypeMult(D, newEnv.table, benchMon.elem, opp.elem);
    if (newMu - oldMu >= 0.45) bonus += (newMu - oldMu) * 55;
    return bonus;
  }
  let bonus = 0;
  if (openSk.power > 0) {
    const dmg = computeSkillDamage(D, benchMon, opp, openSk, state.env);
    const expectedDmg = dmg.v * Math.min(100, dmg.props.hit) / 100;
    if (expectedDmg >= opp.hp) {
      // Switch executes in Step 1 before enemy attacks -> FREE KO!
      bonus += 750;
    } else if (!opp.shield && expectedDmg >= opp.maxHp * 0.25) {
      bonus += Math.min(90, (expectedDmg / opp.maxHp) * 110);
    }
  }
  const fxT = getSkillFxTypes(openSk);
  if (fxT.has(9) && !opp.shield) bonus += 45;
  if (fxT.has(17)) bonus += 50;
  return bonus;
}

export function pickAiRankedSwitch(D, state, side, tierKey = 'gold') {
  const tier = getAiRankedTier(tierKey);
  const sd = state.sides[side];
  const oppSide = side === 'A' ? 'B' : 'A';
  const opp = activeFighter(state, oppSide);
  const alive = sd.team
    .map((m, idx) => ({ m, idx }))
    .filter(x => x.m.hp > 0 && x.idx !== sd.active);
  if (!alive.length) return -1;
  if (tier.key === 'silver') return alive[0].idx;

  let bestIdx = alive[0].idx;
  let bestScore = -1e9;
  const oppSideObj = state.sides[oppSide];
  const oppOpenBenchElems = oppSideObj.team
    .filter((bm, bi) => bm.hp > 0 && bi !== oppSideObj.active && isAttackOpenSkill(D, bm.cfg?.open))
    .map(bm => D?.S?.[bm.cfg.open]?.elem)
    .filter(Boolean);
  for (const { m, idx } of alive) {
    let sc = (m.hp / m.maxHp) * 60 + (m.maxHp / 800) * 40;
    if (opp) {
      const atkMu = getTypeMult(D, state.env?.table || 'attrib_battle', m.elem, opp.elem);
      const defMu = getTypeMult(D, state.env?.table || 'attrib_battle', opp.elem, m.elem);
      sc += (atkMu - defMu) * 85;
      sc += estimateOpeningSnipeBonus(D, state, side, m, opp);
    }
    // Heavily penalize sending out fodder that gets OHKO'd by an enemy bench Opening Attack Skill!
    if (!isShieldOpenSkill(D, m.cfg?.open)) {
      for (const oel of oppOpenBenchElems) {
        const threatMu = getTypeMult(D, state.env?.table || 'attrib_battle', oel, m.elem);
        if (threatMu >= 2.0) sc -= 180;
        else if (threatMu >= 1.5) sc -= 75;
      }
    } else {
      sc += 95; // Shield openers safely absorb enemy bench Opening Attacks!
    }
    if (sc > bestScore) {
      bestScore = sc;
      bestIdx = idx;
    }
  }
  return bestIdx;
}

export function pickAiRankedAction(D, state, side, tierKey = 'gold') {
  const tier = getAiRankedTier(tierKey);
  const oppSide = side === 'A' ? 'B' : 'A';
  const sd = state.sides[side];
  const f = activeFighter(state, side);
  const opp = activeFighter(state, oppSide);
  if (!f || !opp) return { type: ACTION_TYPE.FORFEIT };
  if (f.prep) return { type: ACTION_TYPE.SKILL, skillId: f.prep };

  const usable = getUsableSkills(D, f);
  const candidates = [];
  if (usable.length) {
    for (const sid of usable) candidates.push({ type: ACTION_TYPE.SKILL, skillId: sid });
  } else if (D.S?.[FALLBACK_SKILL_ID]) {
    candidates.push({ type: ACTION_TYPE.SKILL, skillId: FALLBACK_SKILL_ID });
  }

  // Anti-switch-loop guard: never switch twice in a row unless forced or guaranteed Opening-Skill KO!
  const lastSwTurn = state._aiLastSwitchTurn?.[side] || -10;
  const justSwitched = state.turn - lastSwTurn <= 1;

  if (tier.key !== 'silver') {
    for (let i = 0; i < sd.team.length; i++) {
      if (i === sd.active || sd.team[i].hp <= 0) continue;
      const bench = sd.team[i];
      const snipeVal = estimateOpeningSnipeBonus(D, state, side, bench, opp);
      const isFreeKo = snipeVal >= 700;
      const curDefMu = getTypeMult(D, state.env?.table || 'attrib_battle', opp.elem, f.elem);
      const benchDefMu = getTypeMult(D, state.env?.table || 'attrib_battle', opp.elem, bench.elem);
      const isUrgentEscape = curDefMu >= 2.0 && benchDefMu <= 1.0 && f.hp < f.maxHp * 0.65;
      if (justSwitched && !isFreeKo) continue;
      if (!isFreeKo && !isUrgentEscape && snipeVal < 95) continue;
      candidates.push({ type: ACTION_TYPE.SWITCH, index: i, _isFreeKo: isFreeKo });
    }
  }
  if (!candidates.length) return { type: ACTION_TYPE.FORFEIT };

  // Check guaranteed free KO switch immediately!
  const freeKoSw = candidates.find(c => c.type === ACTION_TYPE.SWITCH && c._isFreeKo);
  if (freeKoSw && tier.key !== 'silver') {
    state._aiLastSwitchTurn = { ...(state._aiLastSwitchTurn || {}), [side]: state.turn };
    return { type: ACTION_TYPE.SWITCH, index: freeKoSw.index };
  }

  const scoreHeuristic = (act) => {
    if (act.type === ACTION_TYPE.SWITCH) {
      const bench = sd.team[act.index];
      let sc = estimateOpeningSnipeBonus(D, state, side, bench, opp) - 135; // strong anti-loop penalty!
      const curAtkMu = getTypeMult(D, state.env?.table || 'attrib_battle', f.elem, opp.elem);
      const curDefMu = getTypeMult(D, state.env?.table || 'attrib_battle', opp.elem, f.elem);
      const benchDefMu = getTypeMult(D, state.env?.table || 'attrib_battle', opp.elem, bench.elem);
      if (curDefMu >= 2.0 && benchDefMu <= 1.0) sc += 155;
      if (curAtkMu >= 1.5 && curDefMu <= 1.0) sc -= 120;
      if (f.buffs.atk + f.buffs.def + f.buffs.spd >= 30) sc -= 140; // don't throw away buffs!
      if (f.shield) sc -= 110; // don't waste active shield!
      return sc;
    }
    const sk = resolveSkill(D, act.skillId);
    if (!sk) return -999;
    const dmg = computeSkillDamage(D, f, opp, sk, state.env);
    const fxT = getSkillFxTypes(sk);
    const hitRate = Math.min(100, dmg.props.hit) / 100;
    const expDmg = dmg.v * hitRate;
    let sc = expDmg * 0.85;

    if (dmg.P > 0 && !opp.shield && expDmg >= opp.hp) {
      sc += 460 * hitRate + (dmg.props.priority > 0 ? 120 : 0) + (effStat(f, 'spd') >= effStat(opp, 'spd') ? 80 : 0);
    }
    if (opp.shield) {
      if (fxT.has(10) || dmg.props.blockable === 0) sc += 170;
      else if (fxT.has(7)) sc -= 140;
    }
    if (fxT.has(4) && f.dot) sc += 200; // HoT clears DoT immediately!
    if (fxT.has(2) && !opp.dot) sc += opp.hot ? 185 : 110;
    if (fxT.has(2) && opp.dot) sc -= 130;
    if (fxT.has(9) && !f.shield) sc += 125;
    if (fxT.has(9) && f.shield) sc -= 220;
    if (fxT.has(5)) sc += f.hp < f.maxHp * 0.58 ? 175 : -160;
    if (fxT.has(6)) sc += opp.maxHp * 0.14;
    if (fxT.has(1) && f.hp > f.maxHp * 0.55) sc += 95;
    if (fxT.has(17) && opp.stun <= 0) sc += 95;
    if (fxT.has(7) && f.hp < f.maxHp * 0.45) sc -= 100;
    return sc;
  };

  let chosen;
  if (tier.lookahead === 0) {
    let best = candidates[0];
    let bestSc = -1e9;
    for (const act of candidates) {
      const sc = scoreHeuristic(act) + (tier.noise > 0 ? (Math.random() - 0.5) * 40 * tier.noise : 0);
      if (sc > bestSc) {
        bestSc = sc;
        best = act;
      }
    }
    chosen = best;
  } else {
    const oppUsable = getUsableSkills(D, opp);
    const oppMoves = (oppUsable.length ? oppUsable : [FALLBACK_SKILL_ID])
      .filter(sid => D.S?.[sid])
      .map(sid => ({ type: ACTION_TYPE.SKILL, skillId: sid }));
    if (tier.lookahead >= 2) {
      for (let i = 0; i < state.sides[oppSide].team.length; i++) {
        if (i === state.sides[oppSide].active || state.sides[oppSide].team[i].hp <= 0) continue;
        if (state.sides[oppSide].team[i].cfg?.open) {
          oppMoves.push({ type: ACTION_TYPE.SWITCH, index: i });
        }
      }
    }
    if (!oppMoves.length) oppMoves.push({ type: ACTION_TYPE.SWITCH, index: 99 });

    let bestAct = candidates[0];
    let bestVal = -1e9;
    for (const aiAct of candidates) {
      const cleanAct = aiAct.type === ACTION_TYPE.SWITCH ? { type: ACTION_TYPE.SWITCH, index: aiAct.index } : aiAct;
      const prior = scoreHeuristic(aiAct) * 0.25;
      const switchTax = aiAct.type === ACTION_TYPE.SWITCH ? -120 : 0;
      let worstVal = Infinity;
      for (const oppAct of oppMoves) {
        const sim = cloneBattleLite(state);
        sim.rngState = 1337;
        if (side === 'B') stepTurn(D, sim, oppAct, cleanAct);
        else stepTurn(D, sim, cleanAct, oppAct);
        const val = evaluateState(D, sim, side);
        if (val < worstVal) worstVal = val;
      }
      const finalVal = (Number.isFinite(worstVal) ? worstVal : 0) + prior + switchTax + (tier.noise > 0 ? (Math.random() - 0.5) * 30 * tier.noise : 0);
      if (finalVal > bestVal) {
        bestVal = finalVal;
        bestAct = cleanAct;
      }
    }
    chosen = bestAct;
  }

  if (chosen.type === ACTION_TYPE.SWITCH) {
    state._aiLastSwitchTurn = { ...(state._aiLastSwitchTurn || {}), [side]: state.turn };
    return { type: ACTION_TYPE.SWITCH, index: chosen.index };
  }
  return { type: ACTION_TYPE.SKILL, skillId: chosen.skillId };
}

export function calcAiRankedEloDelta(playerElo = DEFAULT_START_ELO, tierKey = 'gold', { isWin = true, isForfeit = false, turn = 1 } = {}) {
  const tier = getAiRankedTier(tierKey);
  const rP = Math.max(ELO_FLOOR, Number(playerElo) || DEFAULT_START_ELO);
  const rA = tier.elo;
  const expectedP = 1 / (1 + Math.pow(10, (rA - rP) / 400));
  const K = 32;

  if (!isWin) {
    const dropBase = isForfeit && turn <= 1 ? 6 : Math.max(1, Math.round(K * expectedP));
    const nextP = Math.max(ELO_FLOOR, rP - dropBase);
    return {
      delta: nextP - rP,
      newElo: nextP,
      note: `Thua AI ${tier.label} (${tier.elo} Elo)`
    };
  }
  const gain = Math.max(2, Math.round(K * (1 - expectedP) * tier.eloMult));
  return {
    delta: gain,
    newElo: rP + gain,
    note: `Thắng AI ${tier.label} (${tier.elo} Elo · ×${tier.eloMult} thưởng Elo)`
  };
}
