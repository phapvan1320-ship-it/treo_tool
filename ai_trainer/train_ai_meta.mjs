/**
 * Bulu Monster PvP — Full Evolutionary Self-Play & Meta Trainer (v2)
 *
 * Jointly optimizes ALL real game factors using headless battle simulation:
 *   1. True Monster Strength (1v1 Elo + 6v6 Team Elo, zero hardcoded bias)
 *      - Smart compute focus: 1–4★ get fast screening; 5–6★ + any high-Elo dark horse get heavy training
 *   2. Optimal 4-Skill Loadouts (real learnable skills, no duplicate base IDs, no unfinished skills)
 *   3. Optimal ATK / DEF PT Split (STRICTLY 0 SPD!)
 *   4. Real Counter Matrix: counters[winMonId][loseMonId] = [wins, games]
 *   5. Environment + Potential Synergy: envSynergy[envSkillId][monId] = [wins, games]
 *   6. Teammate Synergy Pairs: synergy[monA][monB] = [wins, games]
 *   7. Champion 6v6 Teams (genetic population evolution)
 *   8. Auto-detects new monsters/skills after game updates & gives them priority calibration matches
 *
 * Usage:
 *   node scripts/train_ai_meta.mjs                  # Train continuously (Ctrl+C saves safely)
 *   node scripts/train_ai_meta.mjs --minutes 60     # Train for 60 minutes then save & exit
 *   node scripts/train_ai_meta.mjs --rounds 30      # Train for 30 rounds then save & exit
 *   node scripts/train_ai_meta.mjs --batch 250      # Matches per round/checkpoint
 *   node scripts/train_ai_meta.mjs --report         # Print detailed report from saved ai_meta.json
 *   node scripts/train_ai_meta.mjs --reset          # Wipe checkpoint & train fresh
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBattleState, stepTurn } from './core/battle_engine.js';
import {
  getLearnableSkills,
  getMonsterOpenSkill,
  getMonsterDefaultPotential,
  maxExtraPoints
} from './core/stats.js';
import { canonicalSkillId } from './core/ranked.js';
import { pickAiRankedAction, pickAiRankedSwitch } from './core/ranked_ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.join(__dirname, 'data/game_data.min.json');
const OUT_PATH = path.join(__dirname, 'data/ai_meta.json');

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const MAX_ROUNDS = Number(getArg('--rounds', 0));
const MAX_MINUTES = Number(getArg('--minutes', 0));
const BATCH_SIZE = Math.max(40, Number(getArg('--batch', 240)));
const RESET = args.includes('--reset');
const REPORT_ONLY = args.includes('--report');

const D = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));

// ATK/DEF PT split profiles (STRICTLY 0 SPD!)
const PT_SPLITS = [1.0, 0.8, 0.6, 0.4, 0.2, 0.0];

function makePts(monId, atkRatio) {
  const maxEp = maxExtraPoints(D, monId, 100, false);
  const atk = Math.round(maxEp * atkRatio);
  return [atk, maxEp - atk, 0];
}

function isEnvOpen(openId) {
  const sk = openId ? D?.S?.[openId] : null;
  return Boolean(sk?.fx?.some(([t]) => t === 12));
}

function isAtkOpen(openId) {
  const sk = openId ? D?.S?.[openId] : null;
  if (!sk || isEnvOpen(openId)) return false;
  return sk.power > 0 || Boolean(sk.fx?.some(([t]) => t === 17 || t === 10 || t === 6));
}

function isShieldOpen(openId) {
  const sk = openId ? D?.S?.[openId] : null;
  if (!sk || isEnvOpen(openId)) return false;
  return Boolean(sk.fx?.some(([t]) => t === 9));
}

function getAllValidSkills(monId, pers) {
  const learn = getLearnableSkills(D, monId, 100, pers);
  const byBase = new Map();
  for (const x of learn.combined) {
    const sk = D?.S?.[x.skillId];
    if (!sk || sk.unfinished || sk.power < 0 || sk.id <= 0 || sk.id >= 10000 || sk.id === 999) continue;
    const base = canonicalSkillId(sk.id);
    const prev = byBase.get(base);
    if (!prev || sk.id > prev.id) byBase.set(base, sk);
  }
  return [...byBase.values()];
}

function smartSeedSkills(pool, mon) {
  // Better starting point than pure random: favor multi-effect, high power, shield, DoT, HoT, pierce
  const scored = pool.map(sk => {
    let sc = Math.max(0, sk.power || 0) * 0.65;
    if (sk.blockable === 0) sc += 45;
    if (sk.priority > 0) sc += 25;
    const fx = sk.fx || [];
    for (const [t] of fx) {
      if (t === 1) sc += 22;
      else if (t === 2) sc += 32;
      else if (t === 4) sc += 30;
      else if (t === 5) sc += 32;
      else if (t === 6) sc += 38;
      else if (t === 9) sc += 45;
      else if (t === 10) sc += 42;
      else if (t === 17) sc += 45;
      else if (t === 7) sc -= 110;
    }
    if (fx.length >= 2) sc += 30 * (fx.length - 1);
    if (sk.elem === mon.elem) sc += 10;
    if (sk.id >= 5000) sc += 12;
    sc += (Math.random() - 0.5) * 30;
    return { id: sk.id, sc };
  });
  scored.sort((a, b) => b.sc - a.sc);
  return scored.slice(0, 4).map(x => x.id);
}

function buildEligibleMonsters() {
  const list = [];
  for (const m of Object.values(D.M || {})) {
    if (!m?.id) continue;
    const pers = D.EXT?.[m.id]?.personalities?.[0]?.id || 0;
    const skillPool = getAllValidSkills(m.id, pers);
    if (skillPool.length < 4) continue;
    const open = getMonsterOpenSkill(D, m.id);
    const potential = getMonsterDefaultPotential(D, m.id);
    list.push({
      id: m.id,
      name: m.name,
      star: m.star || 1,
      elem: m.elem,
      pers,
      open,
      openIsEnv: isEnvOpen(open),
      openIsAtk: isAtkOpen(open),
      openIsShield: isShieldOpen(open),
      potential,
      skillPool
    });
  }
  return list;
}

const ELIGIBLE = buildEligibleMonsters();
const ELIGIBLE_BY_ID = new Map(ELIGIBLE.map(m => [m.id, m]));
const CORE_IDS = ELIGIBLE.filter(m => m.star >= 5 || m.openIsAtk || m.openIsShield).map(m => m.id);
const LOW_STAR_IDS = ELIGIBLE.filter(m => m.star < 5 && !m.openIsAtk && !m.openIsShield).map(m => m.id);

function initMonsterRecord(e) {
  const atkRatio = e.openIsAtk ? 1.0 : (e.openIsShield ? 0.6 : 0.5);
  return {
    id: e.id,
    name: e.name,
    star: e.star,
    elem: e.elem,
    open: e.open || 0,
    potential: e.potential || 0,
    // Start 5-6★ slightly higher only to speed up convergence — Elo quickly corrects any mismatch
    elo: e.star >= 6 ? 1280 : e.star === 5 ? 1220 : 1120,
    w: 0, l: 0, d: 0,
    elo6: e.star >= 6 ? 1280 : e.star === 5 ? 1220 : 1120,
    w6: 0, l6: 0, d6: 0,
    atkRatio,
    skills: smartSeedSkills(e.skillPool, e),
    mutWins: 0,
    isNew: true
  };
}

function createDefaultMeta() {
  const monsters = {};
  for (const e of ELIGIBLE) monsters[e.id] = initMonsterRecord(e);
  return {
    version: 2,
    updatedAt: new Date().toISOString(),
    totalRounds: 0,
    total1v1: 0,
    total6v6: 0,
    monsters,
    counters: {},    // counters[winId][loseId] = [wins, total]
    synergy: {},     // synergy[idA][idB] = [wins, total] (idA < idB)
    envSynergy: {},  // envSynergy[envSkillId][monId] = [wins, total]
    topTeams: []     // [{ ids: [...], wins, games, elo }]
  };
}

let meta = (!RESET && fs.existsSync(OUT_PATH))
  ? JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'))
  : createDefaultMeta();

// Upgrade v1 -> v2 fields safely & register any newly added monsters after game updates
if (meta.version !== 2) {
  meta.version = 2;
  meta.synergy = meta.synergy || {};
  meta.envSynergy = meta.envSynergy || {};
  meta.topTeams = meta.topTeams || [];
}
let addedNew = 0;
for (const e of ELIGIBLE) {
  if (!meta.monsters[e.id]) {
    meta.monsters[e.id] = initMonsterRecord(e);
    addedNew++;
  } else {
    meta.monsters[e.id].open = e.open || 0;
    meta.monsters[e.id].potential = e.potential || 0;
    meta.monsters[e.id].star = e.star;
    meta.monsters[e.id].elem = e.elem;
    meta.monsters[e.id].name = e.name;
  }
}
if (addedNew > 0) console.log(`Detected ${addedNew} new monster(s) — added for calibration!`);

function monsterScore(id) {
  const r = meta.monsters[id];
  if (!r) return 0;
  return r.elo * 0.35 + r.elo6 * 0.65;
}

function toFighterCfg(monId, overrideSkills = null, overrideAtkRatio = null) {
  const e = ELIGIBLE_BY_ID.get(monId);
  const r = meta.monsters[monId];
  const atkRatio = overrideAtkRatio ?? r.atkRatio ?? 0.5;
  return {
    id: monId,
    lv: 100,
    idv: 120,
    train: 2,
    shiny: false,
    personality: e.pers,
    pts: makePts(monId, atkRatio),
    pu: 0,
    potential: e.potential,
    open: e.open,
    skills: overrideSkills || r.skills
  };
}

function bumpPair(obj, k1, k2, won) {
  const a = String(k1);
  const b = String(k2);
  if (!obj[a]) obj[a] = {};
  const row = obj[a][b] || [0, 0];
  if (won) row[0] += 1;
  row[1] += 1;
  obj[a][b] = row;
}

function recordCounter(winId, loseId) {
  bumpPair(meta.counters, winId, loseId, true);
  bumpPair(meta.counters, loseId, winId, false);
}

function updateEloPair(a, b, scoreA, k, field) {
  const ea = 1 / (1 + Math.pow(10, (b[field] - a[field]) / 400));
  const delta = k * (scoreA - ea);
  a[field] = Math.round((a[field] + delta) * 10) / 10;
  b[field] = Math.round((b[field] - delta) * 10) / 10;
}

function mutateBuild(monId) {
  const e = ELIGIBLE_BY_ID.get(monId);
  const r = meta.monsters[monId];
  const skills = r.skills.slice();
  if (e.skillPool.length > 4 && Math.random() < 0.78) {
    const usedBases = new Set(skills.map(canonicalSkillId));
    const alts = e.skillPool.filter(s => !usedBases.has(canonicalSkillId(s.id)));
    if (alts.length) {
      const slot = Math.floor(Math.random() * skills.length);
      skills[slot] = alts[Math.floor(Math.random() * alts.length)].id;
    }
  }
  const atkRatio = Math.random() < 0.55
    ? PT_SPLITS[Math.floor(Math.random() * PT_SPLITS.length)]
    : r.atkRatio;
  return { skills, atkRatio };
}

function runBattle(teamA, teamB, seed, maxTurns, aiTier) {
  const st = createBattleState(D, teamA, teamB, { rankedMode: true, noItems: true, lvCap: 100 }, seed);
  let turns = 0;
  while (!st.winner && turns < maxTurns) {
    if (st.pendingSwitch?.includes('A')) {
      const idx = pickAiRankedSwitch(D, st, 'A', aiTier);
      if (idx < 0) break;
      st.sides.A.active = idx;
      st.pendingSwitch = st.pendingSwitch.filter(s => s !== 'A');
      continue;
    }
    if (st.pendingSwitch?.includes('B')) {
      const idx = pickAiRankedSwitch(D, st, 'B', aiTier);
      if (idx < 0) break;
      st.sides.B.active = idx;
      st.pendingSwitch = st.pendingSwitch.filter(s => s !== 'B');
      continue;
    }
    const a = pickAiRankedAction(D, st, 'A', aiTier);
    const b = pickAiRankedAction(D, st, 'B', aiTier);
    stepTurn(D, st, a, b);
    turns++;
  }
  return st.winner || 'draw';
}

function getRankedIds() {
  return ELIGIBLE.map(m => m.id).sort((a, b) => monsterScore(b) - monsterScore(a));
}

function run1v1Batch(count) {
  const ranked = getRankedIds();
  const elitePool = ranked.slice(0, Math.min(70, ranked.length));
  const newOnes = ELIGIBLE.filter(m => (meta.monsters[m.id].w + meta.monsters[m.id].l) < 10).map(m => m.id);

  for (let i = 0; i < count; i++) {
    let idA, idB, tryMut = false;
    const roll = Math.random();
    if (newOnes.length && roll < 0.15) {
      // Priority calibration for new / under-tested monsters (including 1–4★!)
      idA = newOnes[Math.floor(Math.random() * newOnes.length)];
      idB = CORE_IDS[Math.floor(Math.random() * CORE_IDS.length)];
    } else if (roll < 0.72) {
      // Heavy focus on elite 5–6★ + top dark horses + moveset/PT evolution!
      idA = elitePool[Math.floor(Math.random() * elitePool.length)];
      idB = elitePool[Math.floor(Math.random() * elitePool.length)];
      tryMut = Math.random() < 0.40;
    } else if (roll < 0.90) {
      // All 5–6★ + Open Skill monsters
      idA = CORE_IDS[Math.floor(Math.random() * CORE_IDS.length)];
      idB = CORE_IDS[Math.floor(Math.random() * CORE_IDS.length)];
      tryMut = Math.random() < 0.25;
    } else {
      // Dark-horse check: let 1–4★ challenge the core!
      idA = LOW_STAR_IDS.length ? LOW_STAR_IDS[Math.floor(Math.random() * LOW_STAR_IDS.length)] : CORE_IDS[0];
      idB = elitePool[Math.floor(Math.random() * elitePool.length)];
    }
    if (idA === idB) continue;

    const mut = tryMut ? mutateBuild(idA) : null;
    const tA = { monsters: [toFighterCfg(idA, mut?.skills, mut?.atkRatio)], potions: [] };
    const tB = { monsters: [toFighterCfg(idB)], potions: [] };

    const win = runBattle(tA, tB, (Date.now() + i * 37) & 0x7fffffff, 26, 'gold');
    const recA = meta.monsters[idA];
    const recB = meta.monsters[idB];

    if (win === 'A') {
      recA.w++; recB.l++;
      updateEloPair(recA, recB, 1.0, 22, 'elo');
      recordCounter(idA, idB);
      if (tryMut && recB.elo >= recA.elo - 100) {
        // Confirm mutation with a quick 2-game check before overwriting
        const rem = runBattle(tA, tB, (Date.now() + i * 101 + 7) & 0x7fffffff, 26, 'gold');
        if (rem === 'A') {
          recA.skills = mut.skills;
          recA.atkRatio = mut.atkRatio;
          recA.mutWins = (recA.mutWins || 0) + 1;
        }
      }
    } else if (win === 'B') {
      recA.l++; recB.w++;
      updateEloPair(recA, recB, 0.0, 22, 'elo');
      recordCounter(idB, idA);
    } else {
      recA.d++; recB.d++;
      updateEloPair(recA, recB, 0.5, 10, 'elo');
    }
    meta.total1v1++;
  }
}

function teamKey(ids) {
  return ids.slice().sort((a, b) => a - b).join('-');
}

function buildEvolvedTeam(topPool) {
  // 50% mutate a top champion team, 50% sample a fresh strong team with diversity
  if (meta.topTeams.length >= 4 && Math.random() < 0.5) {
    const base = meta.topTeams[Math.floor(Math.random() * Math.min(8, meta.topTeams.length))].ids.slice();
    const used = new Set(base);
    const slot = Math.floor(Math.random() * base.length);
    for (let tries = 0; tries < 10; tries++) {
      const cand = topPool[Math.floor(Math.pow(Math.random(), 1.5) * topPool.length)];
      if (!used.has(cand)) {
        base[slot] = cand;
        break;
      }
    }
    return base;
  }
  const picked = [];
  const used = new Set();
  while (picked.length < 6 && topPool.length) {
    const idx = Math.floor(Math.pow(Math.random(), 1.45) * topPool.length);
    const id = topPool[idx];
    if (used.has(id)) continue;
    used.add(id);
    picked.push(id);
  }
  return picked;
}

function updateTopTeam(ids, won, draw, oppElo) {
  const key = teamKey(ids);
  let entry = meta.topTeams.find(t => t.key === key);
  if (!entry) {
    entry = { key, ids: ids.slice(), wins: 0, games: 0, elo: 1200 };
    meta.topTeams.push(entry);
  }
  entry.games++;
  const score = won ? 1.0 : draw ? 0.5 : 0.0;
  if (won) entry.wins++;
  const ea = 1 / (1 + Math.pow(10, (oppElo - entry.elo) / 400));
  entry.elo = Math.round((entry.elo + 24 * (score - ea)) * 10) / 10;
  return entry;
}

function recordTeamSynergies(ids, won) {
  // Pairwise teammate synergy
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = Math.min(ids[i], ids[j]);
      const b = Math.max(ids[i], ids[j]);
      bumpPair(meta.synergy, a, b, won);
    }
  }
  // Environment + Potential synergy
  const envIds = ids
    .map(id => ELIGIBLE_BY_ID.get(id))
    .filter(e => e?.openIsEnv && e.open)
    .map(e => e.open);
  if (envIds.length) {
    for (const eid of envIds) {
      for (const id of ids) {
        const e = ELIGIBLE_BY_ID.get(id);
        if (e?.potential) bumpPair(meta.envSynergy, eid, id, won);
      }
    }
  }
}

function run6v6Batch(count) {
  const ranked = getRankedIds();
  const topPool = ranked.slice(0, Math.min(64, ranked.length));

  for (let i = 0; i < count; i++) {
    const idsA = buildEvolvedTeam(topPool);
    const idsB = buildEvolvedTeam(topPool);
    const tA = { monsters: idsA.map(id => toFighterCfg(id)), potions: [] };
    const tB = { monsters: idsB.map(id => toFighterCfg(id)), potions: [] };

    const win = runBattle(tA, tB, (Date.now() + i * 97 + 19) & 0x7fffffff, 38, 'diamond');
    const avgA = idsA.reduce((s, id) => s + meta.monsters[id].elo6, 0) / idsA.length;
    const avgB = idsB.reduce((s, id) => s + meta.monsters[id].elo6, 0) / idsB.length;
    const scoreA = win === 'A' ? 1.0 : win === 'B' ? 0.0 : 0.5;
    const ea = 1 / (1 + Math.pow(10, (avgB - avgA) / 400));
    const delta = 18 * (scoreA - ea);

    for (const id of idsA) {
      const r = meta.monsters[id];
      r.elo6 = Math.round((r.elo6 + delta) * 10) / 10;
      if (win === 'A') r.w6++; else if (win === 'B') r.l6++; else r.d6++;
    }
    for (const id of idsB) {
      const r = meta.monsters[id];
      r.elo6 = Math.round((r.elo6 - delta) * 10) / 10;
      if (win === 'B') r.w6++; else if (win === 'A') r.l6++; else r.d6++;
    }

    if (win === 'A' || win === 'B') {
      recordTeamSynergies(idsA, win === 'A');
      recordTeamSynergies(idsB, win === 'B');
    }
    updateTopTeam(idsA, win === 'A', win === 'draw', avgB);
    updateTopTeam(idsB, win === 'B', win === 'draw', avgA);
    meta.total6v6++;
  }

  // Keep only top 40 evolved teams to stay fast & compact
  meta.topTeams.sort((a, b) => b.elo - a.elo);
  meta.topTeams = meta.topTeams.slice(0, 40);
}

function pruneMap(obj, keepKeys, maxInner = 40) {
  const out = {};
  for (const [k, row] of Object.entries(obj || {})) {
    if (keepKeys && !keepKeys.has(k)) continue;
    const entries = Object.entries(row || {})
      .filter(([ik]) => !keepKeys || keepKeys.has(ik))
      .sort((a, b) => b[1][1] - a[1][1])
      .slice(0, maxInner);
    if (entries.length) out[k] = Object.fromEntries(entries);
  }
  return out;
}

function saveCheckpoint() {
  const top80 = new Set(getRankedIds().slice(0, 80).map(String));
  meta.counters = pruneMap(meta.counters, top80, 40);
  meta.synergy = pruneMap(meta.synergy, top80, 30);
  meta.envSynergy = pruneMap(meta.envSynergy, null, 30);
  meta.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(meta));
}

function printReport(full = false) {
  const ranked = getRankedIds();
  const limit = full ? 25 : 12;
  console.log(`\n[Round ${meta.totalRounds}] 1v1=${meta.total1v1} | 6v6=${meta.total6v6} | Updated: ${meta.updatedAt}`);
  console.log(`Top ${limit} Monsters (1v1 + 6v6 Combined Elo, 0 SPD PT):`);
  for (let i = 0; i < Math.min(limit, ranked.length); i++) {
    const m = meta.monsters[ranked[i]];
    const e = ELIGIBLE_BY_ID.get(m.id);
    const sc = monsterScore(m.id).toFixed(0);
    const pt = `${Math.round(m.atkRatio * 100)}A/${Math.round((1 - m.atkRatio) * 100)}D`;
    const openStr = e?.open ? D.S[e.open]?.name || `O:${e.open}` : '-';
    const skStr = full ? ` | [${m.skills.map(id => D.S[id]?.name || id).join(', ')}]` : '';
    console.log(`  #${String(i + 1).padStart(2)} ${m.name.padEnd(16)} (${m.star}★ ${m.elem.padEnd(9)}) S:${sc} (1v1:${m.elo.toFixed(0)} ${m.w}/${m.l} | 6v6:${m.elo6.toFixed(0)} ${m.w6}/${m.l6}) PT:${pt} Open:${openStr}${skStr}`);
  }
  const darkHorses = ranked.filter(id => meta.monsters[id].star <= 4 && (meta.monsters[id].w + meta.monsters[id].l) >= 5).slice(0, 5);
  if (darkHorses.length) {
    console.log('Top 1–4★ Dark Horses:', darkHorses.map(id => `${meta.monsters[id].name}(${meta.monsters[id].star}★ S:${monsterScore(id).toFixed(0)})`).join(', '));
  }
  if (full && meta.topTeams.length) {
    console.log('\nTop 5 Evolved 6v6 Teams:');
    for (const t of meta.topTeams.slice(0, 5)) {
      console.log(`  Elo:${t.elo.toFixed(0)} (${t.wins}/${t.games}W) -> ${t.ids.map(id => meta.monsters[id]?.name || id).join(', ')}`);
    }
  }
}

if (REPORT_ONLY) {
  printReport(true);
  process.exit(0);
}

let stopRequested = false;
process.on('SIGINT', () => {
  console.log('\nStopping & saving checkpoint safely...');
  stopRequested = true;
});

const startTime = Date.now();
console.log(`Bulu AI Meta Trainer v2 started!`);
console.log(`Roster: ${ELIGIBLE.length} total (${CORE_IDS.length} core 5–6★/Open, ${LOW_STAR_IDS.length} lower 1–4★ dark-horse pool)`);
console.log(`Checkpoint: ${OUT_PATH} | Batch: ${BATCH_SIZE} (1v1=${Math.round(BATCH_SIZE * 0.72)}, 6v6=${Math.round(BATCH_SIZE * 0.28)})`);

let roundCount = 0;
while (!stopRequested) {
  const t0 = Date.now();
  run1v1Batch(Math.round(BATCH_SIZE * 0.72));
  run6v6Batch(Math.round(BATCH_SIZE * 0.28));
  meta.totalRounds++;
  roundCount++;
  saveCheckpoint();
  const ms = Date.now() - t0;
  printReport(false);
  console.log(`  Batch time: ${(ms / 1000).toFixed(2)}s (~${Math.round(BATCH_SIZE / (ms / 1000) * 60)} matches/min) — saved!`);

  if (MAX_ROUNDS > 0 && roundCount >= MAX_ROUNDS) break;
  if (MAX_MINUTES > 0 && (Date.now() - startTime) >= MAX_MINUTES * 60_000) break;
}

console.log('\nDone! Run `node scripts/train_ai_meta.mjs --report` anytime to inspect full rankings, skills & evolved teams.');
