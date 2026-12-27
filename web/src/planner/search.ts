// Multi-turn real-engine beam search, leaf evaluation with V(s), multi-seed MC verification, and per-unit refinement.

import { DirectKind, executeDirectUnit, type DirectAction } from '../direct';
import { evaluateValueModel, extractValueFeatures, VALUE_MODEL } from '../valuefunc';
import { actionOrder, aiPrepare, aiTakeTurn, onRecoveryTerrain, type AiState } from '../engine/battle/ai';
import { healingItemSpec, unitLeaves, type CombatState } from '../engine/battle/combat';
import { neighbour, rangeCells, rebuildUnitMap, terrainAt, unitAt, unitsInRange } from '../engine/battle/hex';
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
  TACTIC_POWER,
  UNIT_SLOTS,
  UnitFlag,
  moveCost,
  terrainDefence,
} from '../engine/battle/types';
import {
  applySideRegen,
  cellIncomingThreat,
  cloneWorkingState,
  computeEnemyThreatMaps,
  getActableOurs,
  getAliveEnemies,
  reachableTiles,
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

  const farmWindowOpen =
    !escapeCommitted &&
    !paceTight &&
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    ctx.sandbagSlot !== NONE &&
    snap.initEnemyCount <= 2;

  const bossOnRec =
    ctx.bossSlot !== NONE &&
    ai.units[ctx.bossSlot]?.status === Status.Field &&
    onRecoveryTerrain(ai, ai.units[ctx.bossSlot].x, ai.units[ctx.bossSlot].y);
  const regenBossCleanup =
    bossOnRec && !escapeCommitted && !farmWindowOpen && (snap.initEnemyCount <= 3 || ctx.remTurns <= ctx.finishBuffer + 6);
  sc += node.enemiesKilled * (escapeCommitted ? 4_000 : farmWindowOpen && snap.initEnemyCount <= 1 ? 0 : 18_500);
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
              ? 18_000
              : 8_000);

  // Exact Scenario Events
  if (node.defectTriggered) sc += 28_000;
  if (node.duelTriggered) sc += 9_500;
  if (node.switchActivated) sc += 22_000;
  if (node.treasureCollected) sc += 3_500;
  if (node.ambushPopped) {
    sc -= escapeCommitted
      ? 2_500
      : ctx.nearbyChargingEnemies >= 1
        ? 24_000
        : paceTight && ctx.paceRatio >= 0.85
          ? 2_000
          : 6_000;
  }

  // Tier 1 (Turn-Pace Constraint) vs Tier 3 (EXP & Resource Optimization)
  // When behind turn pace, lock out Tier 3 EXP reward hacking while letting battered 0-item squads recover on villages.
  const isFarmNode = !escapeCommitted && !paceTight && node.policyChain[0] === 'FARM';
  const zeroCombatDmg = node.enemiesKilled === 0 && node.enemyHpBarsRemoved < 0.12;
  const healthyPassiveFront = ctx.nearbyChargingEnemies === 0 && ctx.avgSquadHpRatio >= 0.80;
  const idleStall = paceTight && healthyPassiveFront && zeroCombatDmg && node.combatProgress <= 0;
  sc -= node.itemsUsed * (ctx.totalTeamHpItems <= 8 ? 2_200 : 750);
  sc +=
    node.weightedExpGained *
    (escapeCommitted ? 6 : isFarmNode ? (farmWindowOpen ? 120 : 62) : paceTight && zeroCombatDmg ? 0 : 28);
  if (idleStall) {
    // Explicit turn-waste cost ONLY for healthy squads stalling with zero damage/advance on passive fronts when behind pace
    sc -= Math.min(9_000, Math.round(Math.max(0.15, ctx.paceRatio - 0.65) * 14_000));
  }

  // Objective Progress & Leaf Terrain + Self-Play Value Function V_theta(s)
  if (escapeCommitted) {
    sc += node.escapeProgress * 16_000;
    if (node.policyChain[0] === 'ESCAPE' && node.escapeProgress > 0) sc += 22_000;
  } else {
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

  const checkPlayerStepTriggers = (act: DirectAction): boolean => {
    const u = ai.units[act.slot];
    if (u.status !== Status.Field) return false;
    if (act.kind === DirectKind.Item) itemsUsed++;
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
    executeDirectUnit(ai, cs, act, onLeave);
    if (checkPlayerStepTriggers(act)) break;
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

  const wonEarlyWhileFarmable =
    wonTurn > 0 &&
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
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
    const spareTurns = ctx.remTurns - node.depth > ctx.finishBuffer + 2;
    if (spareTurns) return isLastDepth ? ['FARM'] : ['FARM', 'TERRAIN_PHALANX'];
    return isLastDepth ? ['FARM', 'ASSAULT'] : ['FARM', 'TERRAIN_PHALANX', 'ASSAULT'];
  }

  const curEnemies = getAliveEnemies(node.state.ai).length;
  const wantBoss =
    ctx.bossSlot !== NONE &&
    node.state.ai.units[ctx.bossSlot]?.status === Status.Field &&
    (ctx.remTurns - node.depth <= ctx.finishBuffer + 6 || curEnemies <= 4 || ctx.bossActivelyCharging);

  if (isLastDepth) {
    const out: PolicyId[] = ['ASSAULT', 'REGROUP_HEAL'];
    if (wantBoss) out.push('BOSS_STRIKE');
    return out;
  }
  const out: PolicyId[] = ['TERRAIN_PHALANX', 'ASSAULT', 'REGROUP_HEAL'];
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

// ============================================================================
// 7. Per-Unit Multi-Seed Rescue & Hybrid Best-Response Refinement
// ============================================================================

export function rescueOrRefinePlan(
  baseWork: WorkingState,
  acts: DirectAction[],
  baseEval: MultiSeedEval,
  policy: TacticalPolicy,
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
  portfolioPlans: readonly (readonly DirectAction[])[] = [],
  baseRawMc?: MultiSeedEval,
): { actions: DirectAction[]; evalRes: MultiSeedEval; isEmergency: boolean; changed: boolean } {
  const { ai, cs, officerNames } = baseWork;
  const nameOf = (slot: number) => officerNames[ai.units[slot]?.officer] || `부대#${slot}`;
  const aliveEnemies = getAliveEnemies(ai);
  const baseThreat = computeEnemyThreatMaps(ai, aliveEnemies);

  const isEmergency = baseEval.vipDeadCount > 0 || baseEval.vipMinHpRatio < 0.35 || baseEval.maxAllyDeaths > 0;
  let bestActs = acts.map((a) => ({ ...a }));
  let bestEval = isEmergency ? baseEval : (baseRawMc ?? baseEval);
  let changed = false;
  const fastSeed = [seeds[0]];

  const sameAction = (a: DirectAction, b: DirectAction): boolean =>
    a.destX === b.destX && a.destY === b.destY && a.kind === b.kind && a.id === b.id && a.target === b.target;

  const getPortfolioAlts = (
    slot: number,
    curAct: DirectAction,
    taken: ReadonlySet<number>,
    vipTarget: boolean,
  ): DirectAction[] => {
    const out: DirectAction[] = [];
    for (const plan of portfolioPlans) {
      const a = plan.find((p) => p.slot === slot);
      if (!a || sameAction(a, curAct)) continue;
      const k = a.destY * ai.width + a.destX;
      if (taken.has(k)) continue;
      if (vipTarget && !policy.escapeMode && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) continue;
      if (out.some((prev) => sameAction(prev, a))) continue;
      out.push({ ...a });
      if (out.length >= 3) break;
    }
    return out;
  };

  const tryCandidate = (trial: DirectAction[], minGain = 0): boolean => {
    const quick = verifyPlanMultiSeed(
      baseWork,
      trial,
      policyChain,
      ctx,
      snap,
      fastSeed,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
    );
    if (quick.vipDeadCount > 0 && bestEval.vipDeadCount === 0) return false;
    if (minGain > 0 ? quick.score <= bestEval.score + minGain : quick.score <= bestEval.score - 3000) return false;
    const ev = verifyPlanMultiSeed(
      baseWork,
      trial,
      policyChain,
      ctx,
      snap,
      seeds,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
    );
    if (ev.vipDeadCount > bestEval.vipDeadCount) return false;
    if (ev.score > bestEval.score + minGain) {
      bestActs = trial;
      bestEval = ev;
      changed = true;
      return true;
    }
    return false;
  };

  const reserved = (arr: readonly DirectAction[]) => new Set(arr.map((a) => a.destY * ai.width + a.destX));

  // --- Phase A: Emergency VIP / Ally Rescue (verified across all 5-9 RNG seeds!) ---
  if (isEmergency) {
    const targetsToFix: number[] = [];
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      if (ctx.isVipSlot(ai, cs, s) && (bestEval.vipDeadCount > 0 || bestEval.vipMinHpRatio < 0.35)) {
        targetsToFix.push(s);
      }
    }
    for (const ds of bestEval.deadAllySlots) {
      if (!targetsToFix.includes(ds)) targetsToFix.push(ds);
    }

    // First try direct portfolio crossover actions for endangered units (e.g. REGROUP_HEAL / ESCAPE / BAIT_ONE)
    for (const ds of targetsToFix) {
      const curIdx0 = bestActs.findIndex((a) => a.slot === ds);
      if (curIdx0 < 0) continue;
      const curAct0 = bestActs[curIdx0];
      const taken = reserved(bestActs);
      taken.delete(curAct0.destY * ai.width + curAct0.destX);
      const vipTarget = ctx.isVipSlot(ai, cs, ds);
      for (const pAlt of getPortfolioAlts(ds, curAct0, taken, vipTarget)) {
        const curIdx = bestActs.findIndex((a) => a.slot === ds);
        if (curIdx < 0) break;
        const trial = bestActs.slice();
        trial.splice(curIdx, 1);
        trial.unshift(pAlt);
        tryCandidate(trial);
        if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
      }
    }

    for (const ds of targetsToFix) {
      if (bestActs.findIndex((a) => a.slot === ds) < 0) continue;
      const u = ai.units[ds];
      const o = ai.officers[u.officer];
      const vipTarget = ctx.isVipSlot(ai, cs, ds);

      const tiles = reachableTiles(ai, ds);
      const ranked: { x: number; y: number; sc: number; blockerSlot: number }[] = [];
      const res0 = reserved(bestActs);
      const curAct0 = bestActs.find((a) => a.slot === ds)!;
      res0.delete(curAct0.destY * ai.width + curAct0.destX);

      let escortCx = u.x;
      let escortCy = u.y;
      let hasEscort = false;
      if (vipTarget && !policy.escapeMode) {
        let sx = 0;
        let sy = 0;
        let cnt = 0;
        for (const a of bestActs) {
          if (a.slot === ds || ctx.isVipSlot(ai, cs, a.slot)) continue;
          sx += a.destX;
          sy += a.destY;
          cnt++;
        }
        if (cnt > 0) {
          escortCx = Math.round(sx / cnt);
          escortCy = Math.round(sy / cnt);
          hasEscort = true;
        }
      }

      for (const [tx, ty] of tiles) {
        const k = ty * ai.width + tx;
        if (vipTarget && !policy.escapeMode && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) continue;
        if (!vipTarget && ctx.escapeCells.has(k)) continue;
        let blockerSlot = NONE;
        if (res0.has(k)) {
          const bAct = bestActs.find((a) => a.slot !== ds && a.destX === tx && a.destY === ty);
          if (!bAct || !vipTarget || ctx.isVipSlot(ai, cs, bAct.slot)) continue;
          blockerSlot = bAct.slot;
        }
        const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach, undefined, baseThreat.cellEnemyCount);
        const ambushPen = ctx.ambushCells.has(k) && aliveEnemies.length >= 2 ? 3500 : 0;
        let vipGeoPen = 0;
        if (vipTarget && !(policy.escapeMode && ctx.escapeCells.has(k))) {
          const vMt = CLASS_MOVE_TYPE[o.cls] ?? 0;
          let openExits = 0;
          for (let d = 0; d < 4; d++) {
            const nb = neighbour(ai, tx, ty, d);
            if (!nb) continue;
            if (moveCost(vMt, ai.terrain[nb[1] * ai.width + nb[0]]) >= 100) continue;
            const occ = unitAt(ai, nb[0], nb[1]);
            if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
            openExits++;
          }
          if (openExits <= 1) vipGeoPen += 1200;
          let minEnemyDist = 99;
          for (const es of aliveEnemies) {
            const eu = ai.units[es];
            if (eu.flags & UnitFlag.Confused) continue;
            const d = manhattan(tx, ty, eu.x, eu.y);
            if (d < minEnemyDist) minEnemyDist = d;
          }
          if (minEnemyDist <= 1) vipGeoPen += 1400;
          else if (minEnemyDist === 2) vipGeoPen += 350;
          if (!policy.escapeMode && !onRecoveryTerrain(ai, tx, ty) && (tx <= 0 || tx >= ai.width - 1 || ty <= 0 || ty >= ai.height - 1)) {
            vipGeoPen += 450;
          }
        }
        const sc =
          -thr.totalDmg * 5 -
          (vipTarget && thr.hasControlTactic ? 800 : 0) -
          ambushPen -
          vipGeoPen +
          terrainDefence(ai.terrain[k]) * 5 +
          (onRecoveryTerrain(ai, tx, ty) ? 240 : 0) +
          (hasEscort ? -manhattan(tx, ty, escortCx, escortCy) * 80 : 0) +
          (policy.escapeMode && vipTarget && ctx.escapeCells.has(k) ? 9000 : 0) -
          (blockerSlot !== NONE ? 60 : 0);
        ranked.push({ x: tx, y: ty, sc, blockerSlot });
      }
      ranked.sort((a, b) => b.sc - a.sc);

      let healItemIdx = -1;
      let bestPrio = -1;
      for (let k = 0; k < o.items.length; k++) {
        const hs = healingItemSpec(o.items[k]);
        if (!hs || hs.area) continue;
        if ((hs.kind & 1) && o.hp < maxHp(o) && hs.power > bestPrio) {
          bestPrio = hs.power;
          healItemIdx = k;
        }
      }

      for (const t of ranked.slice(0, 6)) {
        const cands: DirectAction[] = [
          { slot: ds, destX: t.x, destY: t.y, kind: DirectKind.Wait, id: 0, target: NONE, text: `안전 후퇴 (${t.x},${t.y})` },
        ];
        if (healItemIdx >= 0) {
          cands.push({
            slot: ds,
            destX: t.x,
            destY: t.y,
            kind: DirectKind.Item,
            id: healItemIdx,
            target: ds,
            text: `안전 후퇴·회복 (${t.x},${t.y})`,
          });
        }
        for (const candAct of cands) {
          for (const putAtEnd of [false, true]) {
            const curIdx = bestActs.findIndex((a) => a.slot === ds);
            if (curIdx < 0) break;
            const trial = bestActs.slice();
            trial.splice(curIdx, 1);
            if (putAtEnd) trial.push(candAct);
            else trial.unshift(candAct);

            if (t.blockerSlot !== NONE) {
              const bIdx = trial.findIndex((a) => a.slot === t.blockerSlot);
              if (bIdx >= 0 && trial[bIdx].destX === t.x && trial[bIdx].destY === t.y) {
                const bu = ai.units[t.blockerSlot];
                const bo = ai.officers[bu.officer];
                const taken = reserved(trial);
                const bTiles = reachableTiles(ai, t.blockerSlot);
                let alt: [number, number] | null = null;
                let altSc = -1e9;
                for (const [bx, by] of bTiles) {
                  const bk = by * ai.width + bx;
                  if (taken.has(bk)) continue;
                  const bThr = cellIncomingThreat(ai, bu, bo, bx, by, baseThreat.enemyReach, undefined, baseThreat.cellEnemyCount);
                  const bSc = -bThr.totalDmg * 2 + terrainDefence(ai.terrain[bk]) * 3 - manhattan(bx, by, t.x, t.y) * 15;
                  if (bSc > altSc) {
                    altSc = bSc;
                    alt = [bx, by];
                  }
                }
                if (!alt) continue;
                trial[bIdx] = {
                  slot: t.blockerSlot,
                  destX: alt[0],
                  destY: alt[1],
                  kind: DirectKind.Wait,
                  id: 0,
                  target: NONE,
                  text: `양보 이동 (${alt[0]},${alt[1]})`,
                };
              }
            }

            tryCandidate(trial);
            if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
          }
          if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
        }
        if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
      }
    }

    // Teammate rescue heal or ZOC bodyguard wall if VIP is still endangered
    if (bestEval.vipDeadCount > 0 || bestEval.vipMinHpRatio < 0.35) {
      const vipAct = bestActs.find((a) => ctx.isVipSlot(ai, cs, a.slot));
      if (vipAct) {
        const vx = vipAct.destX;
        const vy = vipAct.destY;
        const helperSlots = bestActs.map((a) => a.slot).filter((s) => !ctx.isVipSlot(ai, cs, s));
        for (const helperSlot of helperSlots) {
          if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4) break;
          if (bestActs.findIndex((a) => a.slot === helperSlot) < 0) continue;
          const hu = ai.units[helperSlot];
          const ho = ai.officers[hu.officer];
          const hTiles = reachableTiles(ai, helperSlot);
          const res = reserved(bestActs);

          let rKind: DirectKind | null = null;
          let rId = 0;
          let rShape = 0x80;
          for (const tid of castableTactics(ho, hu.mp, ai.learn)) {
            if (tid >= 24 && tid <= 29) {
              rKind = DirectKind.Tactic;
              rId = tid;
              rShape = TACTIC_POWER[tid] | 0x80;
              break;
            }
          }
          if (rKind === null) {
            for (let k = 0; k < ho.items.length; k++) {
              const hs = healingItemSpec(ho.items[k]);
              if (hs && !hs.area && (hs.kind & 1)) {
                rKind = DirectKind.Item;
                rId = k;
                rShape = hs.rangeShape;
                break;
              }
            }
          }
          if (rKind !== null) {
            for (const [hx, hy] of hTiles) {
              const k = hy * ai.width + hx;
              if ((res.has(k) && !(hx === hu.x && hy === hu.y)) || (hx === vx && hy === vy)) continue;
              if (!rangeCells(ai, hx, hy, rShape, true).some(([rx, ry]) => rx === vx && ry === vy)) continue;
              const curH = bestActs.findIndex((a) => a.slot === helperSlot);
              if (curH < 0) break;
              const trial = bestActs.slice();
              trial.splice(curH, 1);
              const vIdx = trial.findIndex((a) => a.slot === vipAct.slot);
              trial.splice(vIdx >= 0 ? vIdx + 1 : 0, 0, {
                slot: helperSlot,
                destX: hx,
                destY: hy,
                kind: rKind,
                id: rId,
                target: vipAct.slot,
                text: `긴급 구원 → ${nameOf(vipAct.slot)}`,
              });
              if (tryCandidate(trial)) break;
            }
          }

          if (bestEval.vipDeadCount > 0 || bestEval.vipMinHpRatio < 0.35) {
            const hSet = new Set(hTiles.map(([x, y]) => y * ai.width + x));
            for (let d = 0; d < 4; d++) {
              const nb = neighbour(ai, vx, vy, d);
              if (!nb) continue;
              const k = nb[1] * ai.width + nb[0];
              const resNow = reserved(bestActs);
              if (!hSet.has(k) || (resNow.has(k) && !(nb[0] === hu.x && nb[1] === hu.y))) continue;
              const curH = bestActs.findIndex((a) => a.slot === helperSlot);
              if (curH < 0) break;
              const trial = bestActs.slice();
              trial[curH] = {
                slot: helperSlot,
                destX: nb[0],
                destY: nb[1],
                kind: DirectKind.Wait,
                id: 0,
                target: NONE,
                text: `유비 호위 (${nb[0]},${nb[1]})`,
              };
              if (tryCandidate(trial) && bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4) break;
            }
          }
        }
      }
    }
    return { actions: bestActs, evalRes: bestEval, isEmergency: true, changed };
  }

  // --- Phase B: Lightweight 1-Pass Per-Unit Crossover & Best-Response Refinement ---
  if (bestEval.wonRate >= 1 || policy.escapeMode || policy.farmMode || aliveEnemies.length === 0) {
    return { actions: bestActs, evalRes: bestEval, isEmergency: false, changed };
  }

  const slotPriority = bestActs
    .map((a) => {
      const u = ai.units[a.slot];
      const o = ai.officers[u.officer];
      const hpR = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
      const hasDuel = ctx.activeDuels.some(
        (d) =>
          d.allySlot === a.slot &&
          !d.endsBattle &&
          (d.givesDuelExp || d.isDefect || d.isMapUnlock) &&
          ai.units[d.enemySlot]?.status === Status.Field &&
          manhattan(u.x, u.y, ai.units[d.enemySlot].x, ai.units[d.enemySlot].y) <= movePoints(o, ai.items) + 2,
      );
      const hasCrossover = portfolioPlans.some((plan) => {
        const p = plan.find((x) => x.slot === a.slot);
        return p !== undefined && !sameAction(p, a);
      });
      let prio = 0;
      if (hasDuel) prio += 300;
      if (hasCrossover) prio += 240;
      if (hpR < 0.65) prio += 200;
      if (ctx.isVipSlot(ai, cs, a.slot)) prio += 140;
      if (a.kind === DirectKind.Wait) prio += 80;
      return { slot: a.slot, prio };
    })
    .sort((a, b) => b.prio - a.prio)
    .slice(0, Math.min(5, bestActs.length));

  for (const { slot: ds } of slotPriority) {
    const curIdx0 = bestActs.findIndex((a) => a.slot === ds);
    if (curIdx0 < 0) continue;
    const curAct = bestActs[curIdx0];
    const u = ai.units[ds];
    const o = ai.officers[u.officer];
    const vipTarget = ctx.isVipSlot(ai, cs, ds);
    const hpR = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
    const atkRange = CLASS_RANGE[o.cls];
    const tiles = reachableTiles(ai, ds);
    const taken = reserved(bestActs);
    taken.delete(curAct.destY * ai.width + curAct.destX);

    // 1) Portfolio crossover actions (tactics, heals, items, boss strikes, terrain holds, duel approaches)
    const alts: DirectAction[] = getPortfolioAlts(ds, curAct, taken, vipTarget);

    // 2) Geometric Alt: Safest high-defense / recovery tile hold
    let bestHold: DirectAction | null = null;
    let bestHoldSc = -1e9;
    for (const [tx, ty] of tiles) {
      const k = ty * ai.width + tx;
      if (taken.has(k)) continue;
      if (vipTarget && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) continue;
      const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach, undefined, baseThreat.cellEnemyCount);
      if (thr.totalDmg >= o.hp * (vipTarget ? 0.55 : 0.85)) continue;
      const recBonus = onRecoveryTerrain(ai, tx, ty) && hpR < 0.85 ? 420 : 0;
      const sc = -thr.totalDmg * 4.5 + terrainDefence(ai.terrain[k]) * 7 + recBonus;
      if (sc > bestHoldSc) {
        bestHoldSc = sc;
        bestHold = {
          slot: ds,
          destX: tx,
          destY: ty,
          kind: DirectKind.Wait,
          id: 0,
          target: NONE,
          text: tx === u.x && ty === u.y ? '현위치 사수' : `유리 지형 이동 (${tx},${ty})`,
        };
      }
    }
    if (bestHold && !sameAction(bestHold, curAct) && !alts.some((prev) => sameAction(prev, bestHold!))) {
      alts.push(bestHold);
    }

    // 3) Geometric Alt: Best focus-fire kill / duel strike
    const duelTarget = ctx.activeDuels.find(
      (d) =>
        d.allySlot === ds &&
        !d.endsBattle &&
        (d.givesDuelExp || d.isDefect || d.isMapUnlock) &&
        ai.units[d.enemySlot]?.status === Status.Field,
    );
    if (duelTarget) {
      const eu = ai.units[duelTarget.enemySlot];
      for (const [tx, ty] of tiles) {
        const k = ty * ai.width + tx;
        if (taken.has(k) || manhattan(tx, ty, eu.x, eu.y) !== 1) continue;
        const dAct: DirectAction = {
          slot: ds,
          destX: tx,
          destY: ty,
          kind: DirectKind.Wait,
          id: 0,
          target: NONE,
          text: `일기토 유도 (${tx},${ty})`,
        };
        if (!sameAction(dAct, curAct) && !alts.some((prev) => sameAction(prev, dAct))) {
          alts.push(dAct);
        }
        break;
      }
    } else if (!vipTarget && atkRange !== NONE && o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY) {
      const atk = attackPower(o, u.morale, ai.items);
      let bestAtk: DirectAction | null = null;
      let bestAtkSc = -1e9;
      for (const [tx, ty] of tiles) {
        const k = ty * ai.width + tx;
        if (taken.has(k)) continue;
        const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach, undefined, baseThreat.cellEnemyCount);
        const tDef = terrainDefence(ai.terrain[k]);
        for (const es of unitsInRange(ai, u, atkRange, tx, ty, false)) {
          if (policy.protectBoss && es === ctx.bossSlot) continue;
          if (
            ctx.remTurns > 3 &&
            ctx.activeDuels.some(
              (d) =>
                (d.isDefect || d.isMapUnlock) &&
                d.enemySlot === es &&
                d.allySlot !== ds &&
                ai.units[d.allySlot]?.status === Status.Field,
            )
          ) {
            continue;
          }
          const eu = ai.units[es];
          const eo = ai.officers[eu.officer];
          const dmg = physicalDamage({
            attack: atk,
            defence: defencePower(eo, eu.morale, ai.items),
            attackerClass: o.cls,
            defenderClass: eo.cls,
            defenderTerrain: terrainAt(ai, eu.x, eu.y),
            defenderHp: eo.hp,
            counter: false,
          });
          const kills = dmg >= eo.hp;
          const effThr = kills ? Math.max(0, thr.totalDmg - 180) : thr.totalDmg;
          if (effThr >= o.hp * 0.88) continue;
          const sc = (kills ? 2500 : 0) + dmg * 2.2 - eo.hp * 0.4 - effThr * 2.5 + tDef * 5;
          if (sc > bestAtkSc) {
            bestAtkSc = sc;
            bestAtk = {
              slot: ds,
              destX: tx,
              destY: ty,
              kind: DirectKind.Attack,
              id: 0,
              target: es,
              text: `${nameOf(es)} 집중공격${kills ? '(격파)' : ''}`,
            };
          }
        }
      }
      if (bestAtk && !sameAction(bestAtk, curAct) && !alts.some((prev) => sameAction(prev, bestAtk!))) {
        alts.push(bestAtk);
      }
    }

    for (const alt of alts.slice(0, 4)) {
      const curIdx = bestActs.findIndex((a) => a.slot === ds);
      if (curIdx < 0) break;
      const trial = bestActs.slice();
      trial[curIdx] = alt;
      tryCandidate(trial, 2_200);
    }
  }

  return { actions: bestActs, evalRes: bestEval, isEmergency: false, changed };
}
