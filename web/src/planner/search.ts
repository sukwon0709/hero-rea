// Multi-turn real-engine beam search, leaf evaluation with V(s), multi-seed MC verification, and per-unit refinement.

import { DirectKind, executeDirectUnit, type DirectAction } from '../direct';
import { evaluateValueModel, extractValueFeatures, VALUE_MODEL } from '../valuefunc';
import { actionOrder, aiPrepare, aiTakeTurn, onRecoveryTerrain, type AiState } from '../engine/battle/ai';
import { unitLeaves, type CombatState } from '../engine/battle/combat';
import { neighbour, terrainAt, unitAt } from '../engine/battle/hex';
import {
  attackPower,
  castableTactics,
  defencePower,
  maxHp,
  movePoints,
  physicalDamage,
  tryCure,
} from '../engine/battle/rules';
import {
  AiMode,
  CLASS_BAND,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  Status,
  UNIT_SLOTS,
  UnitFlag,
  moveCost,
  terrainDefence,
} from '../engine/battle/types';
import {
  applySideRegen,
  cloneWorkingState,
  computeEnemyThreatMaps,
  getActableOurs,
  getAliveEnemies,
} from './context';
import { actionSignature, generatePolicyPlan, makePolicyById } from './policy';
import {
  manhattan,
  type BattleContext,
  type BeamNode,
  type MultiSeedEval,
  type PolicyId,
  type SearchSnapshot,
  type TacticalPolicy,
  type WorkingState,
} from './types';

export function createSearchSnapshot(
  baseWork: WorkingState,
  ctx: BattleContext,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): SearchSnapshot {
  const { ai, controllable } = baseWork;
  const initEnemies = getAliveEnemies(ai);
  const initBossHp =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  let initEnemyHpBars = 0;
  for (const es of initEnemies) {
    const eo = ai.officers[ai.units[es].officer];
    const m = maxHp(eo);
    initEnemyHpBars += m > 0 ? eo.hp / m : 0;
  }

  const initAllyExp = new Int32Array(PLAYER_SLOTS);
  const initCombatDist = new Int32Array(PLAYER_SLOTS);
  const initEscapeDist = new Int32Array(PLAYER_SLOTS);
  const trackedOurs: number[] = [];
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    const u = ai.units[s];
    if (u.status === Status.Field && controllable.has(s)) {
      trackedOurs.push(s);
      const o = ai.officers[u.officer];
      initAllyExp[s] = o.level * 100 + o.exp;
      initCombatDist[s] = progressMap ? progressMap[u.y * ai.width + u.x] : 0xffff;
      initEscapeDist[s] = escapeMap ? escapeMap[u.y * ai.width + u.x] : 0xffff;
    }
  }

  return {
    initEnemyCount: initEnemies.length,
    initBossHp,
    initEnemyHpBars,
    trackedOurs,
    initAllyExp,
    initCombatDist,
    initEscapeDist,
  };
}

/** Extracts the 32-dimensional pure-Markov feature vector for the learned value function V(s). */
export function extractNodeValueFeatures(
  ai: AiState,
  cs: CombatState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  meta: {
    vipMinHpRatio: number;
    itemsUsed: number;
    depth: number;
    escapeTurnsNeeded: number;
  },
): Float32Array {
  let aliveOurs = 0;
  let allyPower = 0;
  let allyLvSum = 0;
  let totalAllyMp = 0;
  let concaveHpSum = 0;
  let criticallyLowAllies = 0;
  let healerAllies = 0;
  let confusedAllies = 0;
  let terrainDefSum = 0;
  let cohesiveAllies = 0;
  let vipSlot = NONE;
  const allyCoords: [number, number][] = [];

  for (const s of snap.trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    aliveOurs++;
    const o = ai.officers[u.officer];
    const m = maxHp(o);
    const ratio = m > 0 ? o.hp / m : 1;
    concaveHpSum += Math.sqrt(Math.max(0, ratio));
    if (ratio < 0.35) criticallyLowAllies++;
    if (u.flags & UnitFlag.Confused) confusedAllies++;
    allyLvSum += o.level;
    totalAllyMp += u.mp;
    if (
      o.cls === CLASS_BAND ||
      o.cls === CLASS_SUPPLY ||
      castableTactics(o, u.mp, ai.learn).some((tid) => tid >= 24 && tid <= 29)
    ) {
      healerAllies++;
    }
    terrainDefSum += terrainDefence(ai.terrain[u.y * ai.width + u.x]);
    const atk = attackPower(o, u.morale, ai.items);
    const def = defencePower(o, u.morale, ai.items);
    allyPower += (o.hp * (atk + def)) / 1000;
    allyCoords.push([u.x, u.y]);
    if (ctx.isVipSlot(ai, cs, s)) vipSlot = s;
  }

  for (let i = 0; i < allyCoords.length; i++) {
    let near = 0;
    for (let j = 0; j < allyCoords.length; j++) {
      if (i !== j && manhattan(allyCoords[i][0], allyCoords[i][1], allyCoords[j][0], allyCoords[j][1]) <= 3) {
        near++;
      }
    }
    if (near >= Math.min(2, Math.max(0, allyCoords.length - 1))) cohesiveAllies++;
  }

  const aliveEnemySlots = getAliveEnemies(ai);
  let enemyPower = 0;
  let enemyConcaveHpSum = 0;
  let enemyLvSum = 0;
  let confusedEnemies = 0;
  let vipAttackers = 0;
  let vipIncomingDmg = 0;
  const vipUnit = vipSlot !== NONE ? ai.units[vipSlot] : null;
  const vipOff = vipUnit ? ai.officers[vipUnit.officer] : null;
  const allyThreatCounts = new Uint8Array(allyCoords.length);
  const enemyCoords: [number, number][] = [];

  for (const es of aliveEnemySlots) {
    const eu = ai.units[es];
    const eo = ai.officers[eu.officer];
    const em = maxHp(eo);
    const eRatio = em > 0 ? eo.hp / em : 1;
    enemyConcaveHpSum += Math.sqrt(Math.max(0, eRatio));
    const atk = attackPower(eo, eu.morale, ai.items);
    const def = defencePower(eo, eu.morale, ai.items);
    enemyPower += (eo.hp * (atk + def)) / 1000;
    enemyLvSum += eo.level;
    enemyCoords.push([eu.x, eu.y]);
    if (eu.flags & UnitFlag.Confused) {
      confusedEnemies++;
      continue;
    }
    const reach = (eu.mode === AiMode.Hold ? 0 : movePoints(eo, ai.items)) + (CLASS_RANGE[eo.cls] >= 2 ? 2 : 1);
    for (let i = 0; i < allyCoords.length; i++) {
      if (manhattan(eu.x, eu.y, allyCoords[i][0], allyCoords[i][1]) <= reach) {
        allyThreatCounts[i]++;
      }
    }
    if (vipUnit && vipOff && manhattan(eu.x, eu.y, vipUnit.x, vipUnit.y) <= reach) {
      vipAttackers++;
      vipIncomingDmg += physicalDamage({
        attack: atk,
        defence: defencePower(vipOff, vipUnit.morale, ai.items),
        attackerClass: eo.cls,
        defenderClass: vipOff.cls,
        defenderTerrain: terrainAt(ai, vipUnit.x, vipUnit.y),
        defenderHp: vipOff.hp,
        counter: false,
      });
    }
  }

  let threatenedAllies = 0;
  for (let i = 0; i < allyThreatCounts.length; i++) {
    if (allyThreatCounts[i] >= 2) threatenedAllies++;
  }

  const avgEnemyLv = aliveEnemySlots.length > 0 ? enemyLvSum / aliveEnemySlots.length : 1;
  const avgAllyLv = aliveOurs > 0 ? allyLvSum / aliveOurs : 1;
  let vipHpRatio = 0;
  let vipOpenExits = 0;
  let vipDistToEscorts = 12;
  let vipLevelAdvantage = 0;
  if (vipUnit && vipOff) {
    const vm = maxHp(vipOff);
    vipHpRatio = vm > 0 ? vipOff.hp / vm : 1;
    vipLevelAdvantage = (vipOff.level - avgEnemyLv) / 10;
    const vMt = CLASS_MOVE_TYPE[vipOff.cls] ?? 0;
    for (let d = 0; d < 4; d++) {
      const nb = neighbour(ai, vipUnit.x, vipUnit.y, d);
      if (!nb) continue;
      if (moveCost(vMt, ai.terrain[nb[1] * ai.width + nb[0]]) >= 100) continue;
      const occ = unitAt(ai, nb[0], nb[1]);
      if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
      vipOpenExits++;
    }
    const escortDists: number[] = [];
    for (const s of snap.trackedOurs) {
      if (s === vipSlot) continue;
      const u = ai.units[s];
      if (u.status !== Status.Field) continue;
      escortDists.push(manhattan(vipUnit.x, vipUnit.y, u.x, u.y));
    }
    escortDists.sort((a, b) => a - b);
    if (escortDists.length >= 2) vipDistToEscorts = (escortDists[0] + escortDists[1]) / 2;
    else if (escortDists.length === 1) vipDistToEscorts = escortDists[0];
    else vipDistToEscorts = 0;
  }

  const simTurn1Based = ctx.currentTurn1Based + meta.depth;
  let upcomingReinforcements = 0;
  for (const r of ctx.turnReinforcements) {
    if (r.turn > simTurn1Based) upcomingReinforcements += r.spawnCount;
  }

  const hasBoss = ctx.bossSlot !== NONE && !ctx.routVictoryOnly && ai.units[ctx.bossSlot]?.status === Status.Field ? 1 : 0;
  let bossHpRatio = 0;
  let bossOnRecoveryTerrain = 0;
  if (hasBoss) {
    const bu = ai.units[ctx.bossSlot];
    const bo = ai.officers[bu.officer];
    const bm = maxHp(bo);
    bossHpRatio = bm > 0 ? bo.hp / bm : 0;
    bossOnRecoveryTerrain = onRecoveryTerrain(ai, bu.x, bu.y) ? 1 : 0;
  }

  let distSum = 0;
  if (allyCoords.length > 0 && enemyCoords.length > 0) {
    const bu = hasBoss ? ai.units[ctx.bossSlot] : null;
    for (const [ax, ay] of allyCoords) {
      if (bu) {
        distSum += manhattan(ax, ay, bu.x, bu.y);
      } else {
        let best = 40;
        for (const [ex, ey] of enemyCoords) {
          const d = manhattan(ax, ay, ex, ey);
          if (d < best) best = d;
        }
        distSum += best;
      }
    }
  }
  const avgDistToObjective = allyCoords.length > 0 ? distSum / allyCoords.length : 20;

  let activeUnresolvedEvents = ctx.treasures.length;
  for (const d of ctx.activeDuels) {
    if (
      !d.endsBattle &&
      ai.units[d.allySlot]?.status === Status.Field &&
      ai.units[d.enemySlot]?.status === Status.Field
    ) {
      activeUnresolvedEvents++;
    }
  }

  const remTurnsLeft = Math.max(1, ctx.remTurns - meta.depth);
  return extractValueFeatures({
    aliveOurs,
    aliveEnemies: aliveEnemySlots.length,
    allyPower,
    enemyPower,
    upcomingReinforcements,
    allyConcaveHpAvg: aliveOurs > 0 ? concaveHpSum / aliveOurs : 0,
    enemyConcaveHpAvg: aliveEnemySlots.length > 0 ? enemyConcaveHpSum / aliveEnemySlots.length : 0,
    criticallyLowAllyFrac: aliveOurs > 0 ? criticallyLowAllies / aliveOurs : 0,
    threatenedAllyFrac: aliveOurs > 0 ? threatenedAllies / aliveOurs : 0,
    hasBoss,
    bossHpRatio,
    isRoutOnly: ctx.routVictoryOnly || ctx.bossSlot === NONE ? 1 : 0,
    bossOnRecoveryTerrain,
    vipHpRatio,
    vipMinHpRatio: meta.vipMinHpRatio,
    vipThreatRatio: vipOff && vipOff.hp > 0 ? vipIncomingDmg / vipOff.hp : 2,
    vipAttackers,
    vipOpenExits,
    vipDistToEscorts,
    vipLevelAdvantage,
    remTurns: remTurnsLeft,
    estFinishTurns: ctx.finishBuffer,
    totalTeamHpItems: Math.max(0, ctx.totalTeamHpItems - meta.itemsUsed),
    avgTerrainDef: aliveOurs > 0 ? terrainDefSum / aliveOurs : 0,
    squadCohesion: aliveOurs > 0 ? cohesiveAllies / aliveOurs : 0,
    hasEscapeExit: ctx.escapeCoords.length > 0 && meta.escapeTurnsNeeded < 900 ? 1 : 0,
    escapeTurnsNeeded: meta.escapeTurnsNeeded,
    teamLevelAdvantage: (avgAllyLv - avgEnemyLv) / 10,
    totalAllyMp,
    healerAliveFrac: aliveOurs > 0 ? healerAllies / aliveOurs : 0,
    confusedEnemyFrac: aliveEnemySlots.length > 0 ? confusedEnemies / aliveEnemySlots.length : 0,
    confusedAllyFrac: aliveOurs > 0 ? confusedAllies / aliveOurs : 0,
    avgDistToObjective,
    activeUnresolvedEvents,
  });
}

/**
 * Pure 5-Term + Self-Play Learned Value Function Leaf Evaluator V(state):
 *   1. Terminal Victory / Defeat (VIP survival is absolute #1)
 *   2. Material Balance (Surviving Allies + Concave HP + Enemy Kills + Enemy HP Bars)
 *   3. Exact Scenario Events (Defections, Duels, Treasures, Ambush Triggers)
 *   4. Resource & EXP Efficiency (Items saved, Weighted EXP)
 *   5. Minimal Tie-Breaker + Self-Play Learned Win Probability V_theta(s)
 */
export function evaluateBeamNode(
  node: BeamNode,
  ctx: BattleContext,
  snap: SearchSnapshot,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
  bossRushDirective = false,
  escapeTurnsNeeded = 999,
): number {
  const { ai, cs } = node.state;
  const urgentFinish = ctx.remTurns <= ctx.finishBuffer;
  const timeoutImminent = ctx.remTurns <= ctx.finishBuffer + 2 || bossRushDirective;

  // 1) Terminal Defeat / Victory
  if (node.vipDeadTurn > 0) {
    return -10_000_000 + node.vipDeadTurn * 100_000 - node.deadAllySlots.length * 10_000;
  }

  if (node.wonTurn > 0) {
    const urgent = ctx.remTurns <= ctx.finishBuffer + 1 || ctx.preferredVictory === 'exit' || escapeCommitted;
    const wantWinNow = urgent || allowEarlyWin || (!node.wonByEarlyExit && !node.wonEarlyWhileFarmable);
    if (wantWinNow) {
      const fastWinPen = ctx.remTurns <= 3 ? 22_000 : 4_000;
      const winExpW = ctx.remTurns <= 3 ? 18 : 45;
      return (
        1_000_000 -
        node.deadAllySlots.length * (urgent ? 8_000 : 40_000) -
        node.wonTurn * fastWinPen +
        (node.defectTriggered ? 28_000 : 0) +
        node.weightedExpGained * winExpW +
        node.enemiesKilled * 2_000
      );
    }
    return node.wonByEarlyExit ? -55_000 : -45_000;
  }

  // 2) Material Balance (Exact Lanchester + Concave HP Preservation)
  let concaveHpSum = 0;
  let terrainDefSum = 0;
  let aliveTracked = 0;
  for (const s of snap.trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    aliveTracked++;
    const o = ai.officers[u.officer];
    const m = maxHp(o);
    const ratio = m > 0 ? o.hp / m : 1;
    concaveHpSum += Math.sqrt(Math.max(0, ratio));
    terrainDefSum += terrainDefence(ai.terrain[u.y * ai.width + u.x]);
  }
  const endTerrainDefAvg = aliveTracked > 0 ? terrainDefSum / aliveTracked : 0;

  // Tier 0: Hard Feasibility (VIP survival + squad preservation)
  const paceTight = ctx.paceTight && !escapeCommitted;
  let sc = 0;
  sc -= node.deadAllySlots.length * (urgentFinish ? 10_000 : escapeCommitted ? 6_000 : 58_000);
  sc -= node.allyDeathsT1 * (urgentFinish ? 4_000 : escapeCommitted ? 2_000 : 12_000);
  // Tier 2: Resource-Adaptive HP Preservation (Shadow Price of HP: 9,500 at 0 items/healers, down to ~6,000 with deep heal pool)
  sc += concaveHpSum * (escapeCommitted ? 2_500 : ctx.hpShadowPrice);
  sc += node.vipMinHpRatio * (escapeCommitted ? 18_000 : 5_500);

  const sbUnit = ctx.sandbagSlot !== NONE ? ai.units[ctx.sandbagSlot] : undefined;
  const sbOnRec = Boolean(sbUnit && sbUnit.status === Status.Field && onRecoveryTerrain(ai, sbUnit.x, sbUnit.y));
  const sbOnOrNearRec = Boolean(
    sbOnRec ||
      (sbUnit &&
        sbUnit.status === Status.Field &&
        sbUnit.mode !== AiMode.Hold &&
        ctx.allRecCoords.length > 0 &&
        ctx.allRecCoords.some(
          ([rx, ry]) =>
            manhattan(sbUnit.x, sbUnit.y, rx, ry) <=
            (sbUnit.mode === AiMode.Wait
              ? Math.max(6, movePoints(ai.officers[sbUnit.officer], ai.items) + 2)
              : Math.max(8, movePoints(ai.officers[sbUnit.officer], ai.items) + 4)),
        )),
  );
  const hasFarmSustain =
    ctx.totalTeamHpItems > 0 || ctx.hasAreaHealNow || ctx.hasBandUnit;
  const farmWindowOpen =
    !escapeCommitted &&
    !paceTight &&
    ctx.allowFarmNow &&
    hasFarmSustain &&
    ctx.remTurns > ctx.finishBuffer + 1 &&
    ctx.sandbagSlot !== NONE &&
    (snap.initEnemyCount <= 2 ||
      ctx.nearbyEnemies <= 2 ||
      (sbOnOrNearRec &&
        ctx.nearbyChargingEnemies <= 1 &&
        snap.initEnemyCount <= 5 &&
        ctx.avgSquadHpRatio >= 0.65) ||
      (sbOnRec && ctx.nearbyChargingEnemies === 0 && ctx.nearbyEnemies <= 3));

  const bossOnRec =
    ctx.bossSlot !== NONE &&
    ai.units[ctx.bossSlot]?.status === Status.Field &&
    onRecoveryTerrain(ai, ai.units[ctx.bossSlot].x, ai.units[ctx.bossSlot].y);
  const regenBossCleanup =
    bossOnRec &&
    !escapeCommitted &&
    !farmWindowOpen &&
    (!hasFarmSustain || !ctx.allowFarmNow || paceTight || ctx.npcThreatensBoss || ctx.remTurns <= ctx.finishBuffer + 5) &&
    (snap.initEnemyCount <= 3 || ctx.remTurns <= ctx.finishBuffer + 6);
  const sandbagKilled =
    farmWindowOpen && ctx.sandbagSlot !== NONE && ai.units[ctx.sandbagSlot]?.status !== Status.Field;
  const sandbagNearlyKilled =
    farmWindowOpen &&
    sbOnOrNearRec &&
    node.policyChain[0] !== 'FARM' &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    sbUnit !== undefined &&
    sbUnit.status === Status.Field &&
    ai.officers[sbUnit.officer].hp < Math.max(140, Math.trunc(maxHp(ai.officers[sbUnit.officer]) * 0.16));
  sc += node.enemiesKilled * (escapeCommitted ? 4_000 : farmWindowOpen && snap.initEnemyCount <= 1 ? 0 : 18_500);
  if (sandbagKilled) sc -= 38_000;
  else if (sandbagNearlyKilled) sc -= 22_000;
  if (
    farmWindowOpen &&
    (ctx.sandbagSlot === ctx.bossSlot ||
      (sbOnOrNearRec && ctx.avgSquadHpRatio >= 0.65 && ctx.nearbyChargingEnemies <= 1)) &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    node.policyChain[0] === 'BOSS_STRIKE'
  ) {
    sc -= 32_000;
  }
  sc +=
    node.enemyHpBarsRemoved *
    (escapeCommitted ? 1_500 : farmWindowOpen ? (snap.initEnemyCount <= 1 ? 0 : 1_500) : regenBossCleanup ? 11_000 : 6_500);
  sc +=
    node.bossDmgRatio *
    (escapeCommitted
      ? 3_000
      : farmWindowOpen
        ? 0
        : timeoutImminent
          ? 95_000
          : regenBossCleanup
            ? 35_000
            : ctx.bossActivelyCharging
              ? hasFarmSustain &&
                ctx.allowFarmNow &&
                !paceTight &&
                ctx.remTurns > ctx.finishBuffer + 6 &&
                snap.initEnemyCount >= 4 &&
                ctx.avgSquadHpRatio >= 0.65
                ? 4_000
                : 18_000
              : 8_000);

  // Exact Scenario Events
  if (node.defectTriggered) sc += 28_000;
  if (node.duelTriggered) sc += 9_500;
  if (node.switchActivated) sc += 22_000;
  if (node.treasureCollected) sc += 3_500;
  if (node.ambushPopped) {
    const safeAmbushFarm =
      !escapeCommitted &&
      ctx.allowFarmNow &&
      !paceTight &&
      ctx.totalTeamHpItems >= 6 &&
      ctx.avgSquadHpRatio >= 0.72 &&
      ctx.nearbyChargingEnemies === 0 &&
      ctx.remTurns >= 14 &&
      snap.initEnemyCount <= 7 &&
      ctx.ambushAreaSpawnCount > 0 &&
      ctx.ambushAreaSpawnCount <= Math.max(6, snap.trackedOurs.length + 2) &&
      node.deadAllySlots.length === 0 &&
      node.vipMinHpRatio >= 0.70;
    sc += safeAmbushFarm
      ? 4_500
      : -(escapeCommitted
          ? 2_500
          : ctx.nearbyChargingEnemies >= 1
            ? 24_000
            : paceTight && ctx.paceRatio >= 0.85
              ? 2_000
              : 6_000);
  }

  // Tier 1 (Turn-Pace Constraint) vs Tier 3 (EXP & Resource Optimization)
  // When behind turn pace, lock out Tier 3 EXP reward hacking while letting battered 0-item squads recover on villages.
  const isFarmNode = !escapeCommitted && !paceTight && node.policyChain[0] === 'FARM';
  const activeSafeRecFarm =
    isFarmNode &&
    farmWindowOpen &&
    sbOnRec &&
    node.deadAllySlots.length === 0 &&
    node.vipMinHpRatio >= 0.65 &&
    node.weightedExpGained >= 10;
  const zeroCombatDmg = node.enemiesKilled === 0 && node.enemyHpBarsRemoved < 0.12;
  const healthyPassiveFront = ctx.nearbyChargingEnemies === 0 && ctx.avgSquadHpRatio >= 0.80;
  const idleStall = paceTight && healthyPassiveFront && zeroCombatDmg && node.combatProgress <= 0;
  sc -= node.itemsUsed * (ctx.totalTeamHpItems <= 8 ? 2_200 : 750);
  sc -= (node.tacticBooksUsed ?? 0) * 20;
  sc +=
    node.weightedExpGained *
    (escapeCommitted
      ? 6
      : isFarmNode
        ? farmWindowOpen
          ? sbOnRec
            ? 295
            : sbOnOrNearRec
              ? 240
              : 170
          : 75
        : paceTight && zeroCombatDmg
          ? 0
          : 28);
  if (activeSafeRecFarm) sc += 1_400;
  if (idleStall) {
    // Explicit turn-waste cost ONLY for healthy squads stalling with zero damage/advance on passive fronts when behind pace
    sc -= Math.min(9_000, Math.round(Math.max(0.15, ctx.paceRatio - 0.65) * 14_000));
  } else if (
    !escapeCommitted &&
    !farmWindowOpen &&
    healthyPassiveFront &&
    zeroCombatDmg &&
    node.combatProgress <= 0 &&
    node.weightedExpGained < 8
  ) {
    sc -= 2_200;
  }

  // Objective Progress & Leaf Terrain + Self-Play Value Function V_theta(s)
  if (escapeCommitted) {
    sc += node.escapeProgress * 16_000;
    if (node.policyChain[0] === 'ESCAPE' && node.escapeProgress > 0) sc += 22_000;
  } else if (!(farmWindowOpen && sbOnOrNearRec)) {
    const progW = timeoutImminent ? 520 : paceTight && healthyPassiveFront ? 190 : 110;
    sc += node.combatProgress * progW;
  }
  sc += endTerrainDefAvg * (urgentFinish ? 15 : 45);

  if (VALUE_MODEL.trained) {
    const feats = extractNodeValueFeatures(ai, cs, ctx, snap, {
      vipMinHpRatio: node.vipMinHpRatio,
      itemsUsed: node.itemsUsed,
      depth: node.depth,
      escapeTurnsNeeded,
    });
    const winProb = evaluateValueModel(feats);
    sc += (winProb - 0.5) * 8_000;
  }

  return sc;
}

/**
 * Advances a BeamNode by EXACTLY 1 full MAIN.EXE turn:
 *   Player actions -> Allied NPCs -> Enemy Regen & Phase -> Next-Turn Player Regen & Cure.
 */
export function stepFullTurn(
  parentState: WorkingState,
  parentMeta: {
    rootIndex: number;
    depth: number;
    policyChain: PolicyId[];
    vipMinHpRatio: number;
    deadAllySlots: number[];
    allyDeathsT1: number;
    itemsUsed: number;
    tacticBooksUsed?: number;
    ambushPopped: boolean;
    duelTriggered: boolean;
    defectTriggered: boolean;
    duelBonusExp: number;
    treasureCollected: boolean;
    switchActivated?: boolean;
  },
  plan: readonly DirectAction[],
  policyId: PolicyId,
  ctx: BattleContext,
  snap: SearchSnapshot,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): BeamNode {
  const sim = cloneWorkingState(parentState, seed);
  const { ai, cs, controllable } = sim;
  const turnNum = parentMeta.depth + 1;

  let wonTurn = 0;
  let wonByEarlyExit = false;
  let vipDeadTurn = 0;
  let vipMinHpRatio = parentMeta.vipMinHpRatio;
  const deadAllySlots = parentMeta.deadAllySlots.slice();
  let allyDeathsT1 = parentMeta.allyDeathsT1;
  let itemsUsed = parentMeta.itemsUsed;
  let tacticBooksUsed = parentMeta.tacticBooksUsed ?? 0;
  let ambushPopped = parentMeta.ambushPopped;
  let duelTriggered = parentMeta.duelTriggered;
  let defectTriggered = parentMeta.defectTriggered;
  let duelBonusExp = parentMeta.duelBonusExp;
  let treasureCollected = parentMeta.treasureCollected;
  let switchActivated = Boolean(parentMeta.switchActivated);

  const onLeave = (s: number) => {
    unitLeaves(ai, s);
    if (s < PLAYER_SLOTS && (controllable.has(s) || ctx.isVipSlot(ai, cs, s))) {
      if (!deadAllySlots.includes(s)) {
        deadAllySlots.push(s);
        if (turnNum === 1) allyDeathsT1++;
      }
      if (ctx.isVipSlot(ai, cs, s)) {
        vipDeadTurn = turnNum;
        vipMinHpRatio = 0;
      }
    }
  };

  const checkCombatWin = (): boolean => {
    const enemiesNow = getAliveEnemies(ai);
    const bossDead =
      ctx.bossSlot !== NONE &&
      !ctx.routVictoryOnly &&
      ctx.victoryOfficerOnField &&
      ai.units[ctx.bossSlot].status !== Status.Field;
    return bossDead || (enemiesNow.length === 0 && ctx.escapeCoords.length === 0);
  };

  const checkPlayerStepTriggers = (act: DirectAction, usedItemId: number): boolean => {
    const u = ai.units[act.slot];
    if (u.status !== Status.Field) return false;
    if (act.kind === DirectKind.Item) {
      if (usedItemId >= 0x22 && usedItemId <= 0x2a) tacticBooksUsed++;
      else itemsUsed++;
    }
    const key = u.y * ai.width + u.x;
    if (ctx.ambushCells.has(key) && getAliveEnemies(ai).length >= 2) ambushPopped = true;
    for (const tr of ctx.treasures) {
      if (u.x === tr.x && u.y === tr.y && (tr.whoOfficer === null || cs.officerIds?.[u.officer] === tr.whoOfficer)) {
        if (tr.isSwitch) switchActivated = true;
        else treasureCollected = true;
      }
    }
    if (ctx.canUnitTriggerExit(ai, cs, act.slot) && ctx.escapeCells.has(key)) {
      wonTurn = turnNum;
      wonByEarlyExit = ctx.hasMultipleVictory;
      return true;
    }
    for (const d of ctx.activeDuels) {
      const au = ai.units[d.allySlot];
      const eu = ai.units[d.enemySlot];
      if (au.status !== Status.Field || eu.status !== Status.Field) continue;
      if (manhattan(au.x, au.y, eu.x, eu.y) !== 1) continue;
      duelTriggered = true;
      if (d.isDefect) {
        defectTriggered = true;
        unitLeaves(ai, d.enemySlot);
      } else if (d.givesDuelExp) {
        duelBonusExp += 100 * (ctx.expWeights.get(d.allySlot) ?? 1.0);
        unitLeaves(ai, d.enemySlot);
      }
      if (d.endsBattle) {
        wonTurn = turnNum;
        return true;
      }
    }
    if (checkCombatWin()) {
      wonTurn = turnNum;
      return true;
    }
    return false;
  };

  const runSideAi = (playerSide: boolean) => {
    const simCombined = { ...ai, closeup: cs.closeup, officerIds: cs.officerIds };
    if (!playerSide) {
      applySideRegen(simCombined, false);
      for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
        const eu = simCombined.units[s];
        if (eu.status !== Status.Field) continue;
        eu.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
        tryCure(simCombined.rng, eu, simCombined.officers[eu.officer].lead);
      }
    }
    for (const s of actionOrder(simCombined, playerSide)) {
      if (playerSide && controllable.has(s)) continue;
      const u = simCombined.units[s];
      if (u.status !== Status.Field) continue;
      aiPrepare(simCombined, u);
      const res = aiTakeTurn(simCombined, u);
      if (!res) continue;
      if (res.hit) for (const l of res.hit.left) onLeave(l);
      if (res.cast) for (const l of res.cast.left) onLeave(l);
      if (vipDeadTurn > 0) break;
    }
    if (!wonTurn && vipDeadTurn === 0 && checkCombatWin()) {
      wonTurn = turnNum;
    }
  };

  // 1) Player phase
  for (const act of plan) {
    if (vipDeadTurn > 0 || wonTurn > 0) break;
    let usedItemId = NONE;
    if (act.kind === DirectKind.Item) {
      const pu = ai.units[act.slot];
      if (pu && pu.status === Status.Field) {
        usedItemId = ai.officers[pu.officer]?.items[act.id] ?? NONE;
      }
    }
    executeDirectUnit(ai, cs, act, onLeave);
    if (checkPlayerStepTriggers(act, usedItemId)) break;
  }

  // 2) Allied green NPCs
  if (!wonTurn && vipDeadTurn === 0 && ctx.alliedNpcCount > 0) runSideAi(true);

  // 3) Enemy phase
  if (!wonTurn && vipDeadTurn === 0) runSideAi(false);

  // Inspect VIP HP after enemy phase (before player start-of-next-turn regen!)
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (!ctx.isVipSlot(ai, cs, s)) continue;
    const vu = ai.units[s];
    if (vu.status !== Status.Field) {
      vipMinHpRatio = 0;
      if (vipDeadTurn === 0) vipDeadTurn = turnNum;
    } else {
      const vo = ai.officers[vu.officer];
      const m = maxHp(vo);
      const r = m > 0 ? vo.hp / m : 1;
      if (r < vipMinHpRatio) vipMinHpRatio = r;
    }
  }

  // 4) Prepare start of next Player turn (regen + clear flags + cure confusion)
  if (!wonTurn && vipDeadTurn === 0) {
    applySideRegen(ai, true);
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const u = ai.units[s];
      if (u.status !== Status.Field) continue;
      u.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
      tryCure(ai.rng, u, ai.officers[u.officer].lead);
    }
  }

  // Compute cumulative metrics vs initial snapshot
  const endEnemies = getAliveEnemies(ai);
  const enemiesKilled = Math.max(0, snap.initEnemyCount - endEnemies.length);
  let endEnemyHpBars = 0;
  for (const es of endEnemies) {
    const eo = ai.officers[ai.units[es].officer];
    const m = maxHp(eo);
    endEnemyHpBars += m > 0 ? eo.hp / m : 0;
  }
  const enemyHpBarsRemoved = Math.max(0, snap.initEnemyHpBars - endEnemyHpBars);

  const endBossHp =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  const bossDmgRatio = snap.initBossHp > 0 ? Math.max(0, (snap.initBossHp - endBossHp) / snap.initBossHp) : 0;

  let weightedExpGained = duelBonusExp;
  let combatProgress = 0;
  let escapeProgress = 0;
  let bestAnyAllyEscProg = -1e9;
  for (const s of snap.trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    const o = ai.officers[u.officer];
    const expDiff = Math.max(0, o.level * 100 + o.exp - snap.initAllyExp[s]);
    weightedExpGained += expDiff * (ctx.expWeights.get(s) ?? 1.0);
    const isVip = ctx.isVipSlot(ai, cs, s);
    if (progressMap) {
      const d0 = snap.initCombatDist[s];
      const d1 = progressMap[u.y * ai.width + u.x];
      if (d0 < 0xffff && d1 < 0xffff) {
        combatProgress += (d0 - d1) * (isVip ? 0.45 : 1.0);
      }
    }
    if (escapeMap && (isVip || ctx.anyAllyExit)) {
      const d0 = snap.initEscapeDist[s];
      const d1 = escapeMap[u.y * ai.width + u.x];
      if (d0 < 0xffff && d1 < 0xffff) {
        const p = (d0 - d1) * 4.0;
        if (ctx.anyAllyExit) {
          if (p > bestAnyAllyEscProg) bestAnyAllyEscProg = p;
        } else {
          escapeProgress += p;
        }
      }
    }
  }
  if (ctx.anyAllyExit && bestAnyAllyEscProg > -1e8) {
    escapeProgress = bestAnyAllyEscProg;
  }

  const hasSustainStep =
    ctx.totalTeamHpItems > 0 || ctx.hasAreaHealNow || ctx.hasBandUnit;
  const wonEarlyWhileFarmable =
    wonTurn > 0 &&
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + (hasSustainStep ? 1 : 2) &&
    !ctx.npcThreatensBoss &&
    (snap.initEnemyCount > 1 || ctx.sandbagSlot !== NONE);

  return {
    state: sim,
    rootIndex: parentMeta.rootIndex,
    depth: turnNum,
    policyChain: [...parentMeta.policyChain, policyId],
    wonTurn,
    wonByEarlyExit,
    wonEarlyWhileFarmable,
    vipDeadTurn,
    vipMinHpRatio,
    deadAllySlots,
    allyDeathsT1,
    itemsUsed,
    tacticBooksUsed,
    ambushPopped,
    duelTriggered,
    defectTriggered,
    duelBonusExp,
    treasureCollected,
    switchActivated,
    enemiesKilled,
    enemyHpBarsRemoved,
    bossDmgRatio,
    weightedExpGained,
    combatProgress,
    escapeProgress,
    score: 0,
  };
}

// ============================================================================
// 6. True 3-4 Turn (6-8 Ply) Beam Search & 5-Seed Monte Carlo Verifier
// ============================================================================

/** Prunes a beam layer to width B while preserving top distinct rootIndex diversity. */
export function pruneBeamDiverse(nodes: BeamNode[], beamWidth: number): BeamNode[] {
  const sorted = nodes.slice().sort((a, b) => b.score - a.score);
  const picked: BeamNode[] = [];
  const usedIdx = new Set<number>();
  const seenRoots = new Set<number>();

  // First pass: keep the single best surviving node for up to (beamWidth - 1) distinct Turn-1 roots
  for (let i = 0; i < sorted.length && picked.length < Math.max(1, beamWidth - 1); i++) {
    const n = sorted[i];
    if (seenRoots.has(n.rootIndex)) continue;
    seenRoots.add(n.rootIndex);
    picked.push(n);
    usedIdx.add(i);
  }
  // Fill remaining slots with highest overall scores
  for (let i = 0; i < sorted.length && picked.length < beamWidth; i++) {
    if (usedIdx.has(i)) continue;
    picked.push(sorted[i]);
  }
  return picked;
}

export function continuationPoliciesFor(
  node: BeamNode,
  ctx: BattleContext,
  isLastDepth: boolean,
): PolicyId[] {
  const rootPol = node.policyChain[0];
  if (rootPol === 'ESCAPE') return isLastDepth ? ['ESCAPE'] : ['ESCAPE', 'REGROUP_HEAL'];
  if (rootPol === 'FARM') {
    const spareTurns = ctx.remTurns - node.depth > ctx.finishBuffer + 1;
    if (spareTurns) return isLastDepth ? ['FARM'] : ['FARM', 'TERRAIN_PHALANX'];
    return isLastDepth ? ['FARM', 'ASSAULT'] : ['FARM', 'TERRAIN_PHALANX', 'ASSAULT'];
  }

  const curEnemies = getAliveEnemies(node.state.ai).length;
  const hasSustainCont =
    ctx.totalTeamHpItems > 0 || ctx.hasAreaHealNow || ctx.hasBandUnit;
  const farmContOpen =
    hasSustainCont &&
    ctx.allowFarmNow &&
    !ctx.paceTight &&
    !ctx.npcThreatensBoss &&
    !ctx.bossActivelyCharging &&
    ctx.sandbagSlot !== NONE &&
    ctx.remTurns - node.depth > ctx.finishBuffer + 2 &&
    curEnemies <= 3 &&
    ctx.avgSquadHpRatio >= 0.65;
  const wantBoss =
    !farmContOpen &&
    ctx.bossSlot !== NONE &&
    node.state.ai.units[ctx.bossSlot]?.status === Status.Field &&
    (ctx.remTurns - node.depth <= ctx.finishBuffer + 6 || curEnemies <= 4 || ctx.bossActivelyCharging);

  if (isLastDepth) {
    const out: PolicyId[] = farmContOpen ? ['FARM', 'ASSAULT', 'REGROUP_HEAL'] : ['ASSAULT', 'REGROUP_HEAL'];
    if (wantBoss) out.push('BOSS_STRIKE');
    return out;
  }
  const out: PolicyId[] = farmContOpen
    ? ['FARM', 'TERRAIN_PHALANX', 'ASSAULT', 'REGROUP_HEAL']
    : ['TERRAIN_PHALANX', 'ASSAULT', 'REGROUP_HEAL'];
  if (wantBoss) out.push('BOSS_STRIKE');
  return out;
}

/** Runs true multi-turn (3-4 full turns = 6-8 plies) beam search from a list of Turn-1 candidates. */
export function runMultiTurnBeam(
  baseWork: WorkingState,
  roots: { policy: TacticalPolicy; actions: DirectAction[] }[],
  ctx: BattleContext,
  snap: SearchSnapshot,
  searchDepth: number,
  beamWidth: number,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
  bossRushDirective = false,
  escapeTurnsNeeded = 999,
): Map<number, BeamNode> {
  const emptyMeta = (rootIndex: number) => ({
    rootIndex,
    depth: 0,
    policyChain: [] as PolicyId[],
    vipMinHpRatio: 1,
    deadAllySlots: [] as number[],
    allyDeathsT1: 0,
    itemsUsed: 0,
    ambushPopped: false,
    duelTriggered: false,
    defectTriggered: false,
    duelBonusExp: 0,
    treasureCollected: false,
  });

  // Depth 1: expand every unique Turn-1 root plan
  let layer: BeamNode[] = roots.map((r, idx) => {
    const node = stepFullTurn(
      baseWork,
      emptyMeta(idx),
      r.actions,
      r.policy.id,
      ctx,
      snap,
      seed + 101,
      progressMap,
      escapeMap,
    );
    node.score = evaluateBeamNode(node, ctx, snap, allowEarlyWin, escapeCommitted, bossRushDirective, escapeTurnsNeeded);
    return node;
  });

  // Depth 2..searchDepth: branch surviving nodes forward through exact MAIN.EXE turns
  for (let d = 2; d <= searchDepth; d++) {
    const isLast = d === searchDepth;
    const pruned = d === 2 ? pruneBeamDiverse(layer, Math.min(layer.length, beamWidth + 1)) : pruneBeamDiverse(layer, beamWidth);
    const nextLayer: BeamNode[] = [];

    for (let pIdx = 0; pIdx < pruned.length; pIdx++) {
      const parent = pruned[pIdx];
      // Carry terminal (won or vipDead) branches straight through
      if (parent.wonTurn > 0 || parent.vipDeadTurn > 0) {
        nextLayer.push(parent);
        continue;
      }

      const curOurs = getActableOurs(parent.state.ai, parent.state.controllable).length;
      const curEnemies = getAliveEnemies(parent.state.ai).length;
      if (curOurs === 0 || curEnemies === 0) {
        nextLayer.push(parent);
        continue;
      }

      const contIds = continuationPoliciesFor(parent, ctx, isLast);
      const sharedThreat = computeEnemyThreatMaps(parent.state.ai, getAliveEnemies(parent.state.ai));
      const seenChildSigs = new Set<string>();

      for (let cIdx = 0; cIdx < contIds.length; cIdx++) {
        const pid = contIds[cIdx];
        const pol = makePolicyById(pid, ctx, curEnemies, curOurs);
        const plan = generatePolicyPlan(parent.state, ctx, pol, sharedThreat);
        if (plan.actions.length === 0) continue;
        const sig = actionSignature(plan.actions);
        if (seenChildSigs.has(sig)) continue;
        seenChildSigs.add(sig);

        const child = stepFullTurn(
          parent.state,
          parent,
          plan.actions,
          pid,
          ctx,
          snap,
          seed + d * 997 + cIdx * 17,
          progressMap,
          escapeMap,
        );
        child.score = evaluateBeamNode(child, ctx, snap, allowEarlyWin, escapeCommitted, bossRushDirective, escapeTurnsNeeded);
        nextLayer.push(child);
      }
    }
    if (nextLayer.length > 0) layer = nextLayer;
  }

  // Best leaf achieved by each Turn-1 rootIndex
  const bestByRoot = new Map<number, BeamNode>();
  for (const node of layer) {
    const prev = bestByRoot.get(node.rootIndex);
    if (!prev || node.score > prev.score) bestByRoot.set(node.rootIndex, node);
  }
  return bestByRoot;
}

/** Replays a Turn-1 action list + continuation policy chain across multiple RNG seeds for Monte Carlo safety! */
export function verifyPlanMultiSeed(
  baseWork: WorkingState,
  planT1: readonly DirectAction[],
  policyChain: readonly PolicyId[],
  ctx: BattleContext,
  snap: SearchSnapshot,
  seeds: readonly number[],
  verifyTurns: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
  bossRushDirective = false,
  escapeTurnsNeeded = 999,
): MultiSeedEval {
  const seedScores: number[] = [];
  let sumScore = 0;
  let vipDeadCount = 0;
  let vipMinHpRatio = 1;
  let maxAllyDeaths = 0;
  let wonCount = 0;
  let sumExp = 0;
  const deadSet = new Set<number>();
  const rootId = policyChain[0] ?? 'TERRAIN_PHALANX';

  for (const sd of seeds) {
    let cur = stepFullTurn(
      baseWork,
      {
        rootIndex: 0,
        depth: 0,
        policyChain: [],
        vipMinHpRatio: 1,
        deadAllySlots: [],
        allyDeathsT1: 0,
        itemsUsed: 0,
        ambushPopped: false,
        duelTriggered: false,
        defectTriggered: false,
        duelBonusExp: 0,
        treasureCollected: false,
      },
      planT1,
      rootId,
      ctx,
      snap,
      sd + 101,
      progressMap,
      escapeMap,
    );

    // Closed-Loop Adaptive Rollout: react to actual Turn-1 RNG outcomes instead of blindly replaying an open-loop chain!
    for (let d = 2; d <= verifyTurns; d++) {
      if (cur.wonTurn > 0 || cur.vipDeadTurn > 0) break;
      const curOursList = getActableOurs(cur.state.ai, cur.state.controllable);
      const curEnemiesList = getAliveEnemies(cur.state.ai);
      const curOurs = curOursList.length;
      const curEnemies = curEnemiesList.length;
      if (curOurs === 0 || curEnemies === 0) break;

      let pid: PolicyId =
        policyChain[d - 1] ?? (rootId === 'ESCAPE' ? 'ESCAPE' : rootId === 'FARM' ? 'FARM' : 'ASSAULT');
      if (escapeCommitted) {
        pid = 'ESCAPE';
      } else if (d < verifyTurns) {
        // Closed-loop adaptation only when >=1 turn remains after adapting so the bailout itself is verified!
        let curVipHpRatio = 1;
        let lowHpAllies = 0;
        for (const os of curOursList) {
          const o = cur.state.ai.officers[cur.state.ai.units[os].officer];
          const r = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
          if (ctx.isVipSlot(cur.state.ai, cur.state.cs, os) && r < curVipHpRatio) curVipHpRatio = r;
          if (r < 0.45) lowHpAllies++;
        }
        if (curVipHpRatio < 0.55 || lowHpAllies >= 2) {
          pid = 'REGROUP_HEAL';
        } else if (curVipHpRatio < 0.72 && (pid === 'ASSAULT' || pid === 'BOSS_STRIKE')) {
          pid = 'TERRAIN_PHALANX';
        }
      }

      const pol = makePolicyById(pid, ctx, curEnemies, curOurs);
      const nextPlan = generatePolicyPlan(cur.state, ctx, pol);
      if (nextPlan.actions.length === 0) break;
      cur = stepFullTurn(cur.state, cur, nextPlan.actions, pid, ctx, snap, sd + d * 997, progressMap, escapeMap);
    }

    const sc = evaluateBeamNode(cur, ctx, snap, allowEarlyWin, escapeCommitted, bossRushDirective, escapeTurnsNeeded);
    seedScores.push(sc);
    sumScore += sc;
    if (cur.vipDeadTurn > 0) vipDeadCount++;
    if (cur.vipMinHpRatio < vipMinHpRatio) vipMinHpRatio = cur.vipMinHpRatio;
    if (cur.deadAllySlots.length > maxAllyDeaths) maxAllyDeaths = cur.deadAllySlots.length;
    if (cur.wonTurn > 0) wonCount++;
    sumExp += cur.weightedExpGained;
    for (const ds of cur.deadAllySlots) deadSet.add(ds);
  }

  // Tier-0 Tail Guard + CVaR-25%: keep strict worst-seed guard whenever any seed has an ally death or VIP < 55% HP;
  // otherwise use CVaR-25% (worst 2 of 9 cliff seeds) to filter single-seed non-lethal RNG noise.
  const n = Math.max(1, seedScores.length);
  seedScores.sort((a, b) => a - b);
  const kTail = maxAllyDeaths > 0 || vipMinHpRatio < 0.70 ? 1 : Math.max(1, Math.floor(n * 0.25));
  let tailSum = 0;
  for (let i = 0; i < kTail; i++) tailSum += seedScores[i];
  const meanScore = sumScore / n;
  const cvar = tailSum / kTail;
  let score = meanScore * 0.55 + cvar * 0.45;

  // Tier 0 Lexicographic VIP survival dominance: 0 deaths strictly beats >=1 death, fewer deaths strictly beats more
  if (vipDeadCount > 0) {
    const nonDeadMean = Math.max(-2_000_000, Math.min(500_000, meanScore));
    score = -5_000_000 - vipDeadCount * 1_500_000 + nonDeadMean * 0.1 + vipMinHpRatio * 20_000;
  }

  return {
    score,
    vipDeadCount,
    vipMinHpRatio,
    maxAllyDeaths,
    wonRate: wonCount / n,
    avgWeightedExp: sumExp / n,
    deadAllySlots: [...deadSet],
  };
}

