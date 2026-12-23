/**
 * Confirmed stat formulas, IDV/Diamond conversion, Extra Point limits,
 * and valid skill lookup for Bulu Monster.
 * Source: BULU_BATTLE_RESEARCH.md (Appendix F) + formulas_set.txt.
 */

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function idvFromDiamond(diamonds, tier = 5) {
  const d = Number(diamonds) || 0;
  if (d <= 0) return 0;
  const k = Math.round(d / 0.25);
  const t = clamp(Math.round(Number(tier) || 1), 1, 5);
  return clamp((k - 1) * 5 + t, 0, 120);
}

export function diamondFromIdv(idv) {
  const v = clamp(Math.round(Number(idv) || 0), 0, 120);
  if (v <= 0) return { diamonds: 0, tier: 0 };
  const k = Math.ceil(v / 5);
  const tier = ((v - 1) % 5) + 1;
  return { diamonds: k * 0.25, tier };
}

export function maxExtraPoints(D, monsterId, lv, shiny = false) {
  const ep = D.EP?.[monsterId];
  if (!ep) return 0;
  const arr = shiny && ep.shiny?.length ? ep.shiny : ep.normal;
  if (!arr?.length) return 0;
  const cap = clamp(Math.floor(Number(lv) || 1), 1, arr.length);
  let sum = 0;
  for (let i = 0; i < cap; i++) sum += arr[i] || 0;
  return sum;
}

export function calcStats(D, cfg) {
  const m = D.M?.[cfg.id];
  if (!m) return { K: 1, hp: 0, atk: 0, def: 0, spd: 0 };
  const lv = clamp(Math.floor(Number(cfg.lv) || 1), 1, 100);
  const idv = clamp(Math.floor(Number(cfg.idv) || 0), 0, 120);
  const train = clamp(Math.floor(Number(cfg.train) || 0), 0, 2);
  const pts = cfg.pts || [0, 0, 0];
  const K = ((1 + train) * idv) / 1000 + 1;

  const hpFactor = D.formulas?.cap_hp_factor ?? 2;
  const hpLvFactor = D.formulas?.cap_hp_lvl_factor ?? 100;
  const hpConst = D.formulas?.cap_hp_lvl_const ?? 35;
  const statFactor = D.formulas?.cap_atk_factor ?? 0.01;
  const statConst = D.formulas?.cap_atk_const ?? 60;

  const hp = Math.min(999, Math.floor((K * m.hp * hpFactor * lv) / hpLvFactor + lv + hpConst));
  const atk = Math.floor(K * m.atk * lv * statFactor + statConst) + (Number(pts[0]) || 0);
  const def = Math.floor(K * m.def * lv * statFactor + statConst) + (Number(pts[1]) || 0);
  const spd = Math.floor(K * m.spd * lv * statFactor + statConst) + (Number(pts[2]) || 0);

  return { K, hp, atk, def, spd };
}

export const PERSONALITY_NAMES = {
  1: 'Brave', 2: 'Hasty', 3: 'Sassy', 4: 'Bold', 5: 'Adamant', 6: 'Hardy',
  7: 'Docile', 8: 'Serious', 9: 'Lonely', 10: 'Lax', 11: 'Naive', 12: 'Jolly',
  13: 'Naughty', 14: 'Impish', 15: 'Relaxed', 16: 'Calm', 17: 'Careful',
  18: 'Quiet', 19: 'Gentle', 20: 'Timid', 21: 'Modest', 22: 'Mild', 23: 'Bashful'
};

export function getPersonalityName(id) {
  return PERSONALITY_NAMES[id] || `Tính cách #${id}`;
}

export function getMonsterOpenSkill(D, monsterId) {
  const rec = (D.U?.[monsterId] || []).find(x => x.lv < 0 && D.S?.[x.skillId]);
  return rec ? rec.skillId : 0;
}

export function getMonsterDefaultPotential(D, monsterId) {
  return D.MP?.[monsterId]?.[0] || 0;
}

export function getLearnableSkills(D, monsterId, lv, personalityId = 0) {
  const levelSkills = (D.U?.[monsterId] || [])
    .filter(x => x.lv >= 0 && x.lv <= lv)
    .map(x => ({ skillId: x.skillId, source: `Lv.${x.lv}` }));

  const openSkills = (D.U?.[monsterId] || [])
    .filter(x => x.lv < 0)
    .map(x => ({ skillId: x.skillId, source: 'Mở màn' }));

  const ext = D.EXT?.[monsterId];
  const pSkills = [];
  if (ext?.personalities?.length) {
    const matched = personalityId
      ? ext.personalities.filter(p => p.id === personalityId)
      : ext.personalities;
    for (const p of matched) {
      for (const sid of p.skills) {
        pSkills.push({ skillId: sid, source: getPersonalityName(p.id) });
      }
    }
  }

  const openIds = new Set(openSkills.map(o => o.skillId));
  const seen = new Set();
  const combined = [];
  for (const entry of [...levelSkills, ...pSkills]) {
    const sk = D.S?.[entry.skillId];
    if (!sk || sk.unfinished || entry.skillId >= 10000 || entry.skillId === 999 || openIds.has(entry.skillId) || seen.has(entry.skillId)) continue;
    seen.add(entry.skillId);
    combined.push(entry);

    // Include upgraded (5000 + id) version if implemented (not unfinished power=-1)
    const upgId = entry.skillId + 5000;
    const upgSk = D.S?.[upgId];
    if (entry.skillId < 5000 && upgSk && !upgSk.unfinished && !openIds.has(upgId) && !seen.has(upgId)) {
      seen.add(upgId);
      combined.push({ skillId: upgId, source: `${entry.source} · Nâng cấp` });
    }
  }
  return { levelSkills, pSkills, openSkills, combined };
}

export function getDefaultSkills(D, monsterId, lv) {
  return (D.U?.[monsterId] || [])
    .filter(x => x.lv >= 0 && x.lv <= lv && x.skillId < 10000 && x.skillId !== 999 && D.S?.[x.skillId] && !D.S[x.skillId].unfinished)
    .map(x => x.skillId)
    .slice(-4);
}
