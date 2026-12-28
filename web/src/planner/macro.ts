// Full-battle fast macro playout (reinforcement-aware strategic horizon: COMBAT / BOSS_RUSH / ESCAPE).

import { AiMode, CLASS_MOVE_TYPE, NONE, PLAYER_SLOTS, Status, UNIT_SLOTS, moveCost } from '../engine/battle/types';
import { maxHp, maxMp, movePoints } from '../engine/battle/rules';
import { rebuildUnitMap } from '../engine/battle/hex';
import type { BattleState } from '../commander';
import { cloneWorkingState, getActableOurs, getAliveEnemies } from './context';
import { generatePolicyPlan, makePolicyById } from './policy';
import { stepFullTurn } from './search';
import type {
  BattleContext,
  BeamNode,
  MacroCacheEntry,
  MacroDecision,
  MacroDirectiveKind,
  MacroPlayoutOutcome,
  PolicyId,
  SearchSnapshot,
  WorkingState,
} from './types';

let lastMacroCache: MacroCacheEntry | null = null;

/** Spawns synthetic enemy reinforcement units into free enemy slots during a macro playout. */
export function injectScheduledReinforcements(
  sim: WorkingState,
  rein: { turn: number; spawnCount: number; spawnCoords: [number, number][] },
): void {
  const { ai } = sim;
  const aliveEnemies = getAliveEnemies(ai);
  let sumLv = 0;
  let sumForce = 0;
  let sumLead = 0;
  let sumIntel = 0;
  let avgCls = 0;
  for (const es of aliveEnemies) {
    const eo = ai.officers[ai.units[es].officer];
    sumLv += eo.level;
    sumForce += eo.force;
    sumLead += eo.lead;
    sumIntel += eo.intel;
    avgCls = eo.cls;
  }
  const cnt = Math.max(1, aliveEnemies.length);
  const synLv = Math.max(1, Math.round(sumLv / cnt));
  const synForce = Math.max(55, Math.round(sumForce / cnt));
  const synLead = Math.max(55, Math.round(sumLead / cnt));
  const synIntel = Math.max(45, Math.round(sumIntel / cnt));

  const occupied = new Set<number>();
  for (let s = 0; s < UNIT_SLOTS; s++) {
    if (ai.units[s].status === Status.Field) occupied.add(ai.units[s].y * ai.width + ai.units[s].x);
  }

  // Gather candidate spawn tiles from parsed scenario coords, falling back to enemy flank / map edges
  const spawnTiles: [number, number][] = [];
  for (const [sx, sy] of rein.spawnCoords) {
    if (sx >= 0 && sy >= 0 && sx < ai.width && sy < ai.height) {
      spawnTiles.push([sx, sy]);
    }
  }
  if (spawnTiles.length < rein.spawnCount) {
    // Expand around existing coords or map bottom/east flanks
    const anchorX = spawnTiles[0]?.[0] ?? Math.trunc(ai.width * 0.5);
    const anchorY = spawnTiles[0]?.[1] ?? Math.trunc(ai.height * 0.75);
    for (let r = 1; r <= 6 && spawnTiles.length < rein.spawnCount * 2; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) + Math.abs(dy) !== r) continue;
          const nx = anchorX + dx;
          const ny = anchorY + dy;
          if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
          if (moveCost(CLASS_MOVE_TYPE[avgCls] ?? 0, ai.terrain[ny * ai.width + nx]) >= 100) continue;
          spawnTiles.push([nx, ny]);
        }
      }
    }
  }

  let spawned = 0;
  let tileIdx = 0;
  for (let slot = PLAYER_SLOTS; slot < UNIT_SLOTS && spawned < rein.spawnCount; slot++) {
    if (ai.units[slot].status === Status.Field) continue;
    let chosen: [number, number] | null = null;
    while (tileIdx < spawnTiles.length) {
      const cand = spawnTiles[tileIdx++];
      const k = cand[1] * ai.width + cand[0];
      if (!occupied.has(k)) {
        occupied.add(k);
        chosen = cand;
        break;
      }
    }
    if (!chosen) break;
    const oid = ai.officers.length;
    const synOff = {
      name: `증원#${spawned + 1}`,
      lead: synLead,
      force: synForce,
      intel: synIntel,
      hp: 0,
      cls: avgCls,
      level: synLv,
      exp: 0,
      items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    };
    synOff.hp = maxHp(synOff);
    ai.officers.push(synOff);
    sim.cs.officers = ai.officers;
    if (sim.cs.officerIds) sim.cs.officerIds.push(0x400);
    ai.units[slot] = {
      officer: oid,
      slot,
      x: chosen[0],
      y: chosen[1],
      target: NONE,
      tx: chosen[0],
      ty: chosen[1],
      order: NONE,
      status: Status.Field,
      flags: 0,
      mode: AiMode.AttackNearest,
      morale: 85,
      mp: maxMp(synOff),
    };
    spawned++;
  }
  if (spawned > 0) rebuildUnitMap(ai);
}

/** Fast unbranched full-battle playout (up to 22 turns) including scheduled reinforcements! */
export function runSingleMacroPlayout(
  baseWork: WorkingState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  mode: 'COMBAT' | 'DEFENSE' | 'BOSS_RUSH' | 'ESCAPE' | 'FIGHT_ESCAPE',
  maxTurns: number,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): MacroPlayoutOutcome {
  let state = cloneWorkingState(baseWork, seed);
  const spawnedTurns = new Set<number>();
  let meta = {
    rootIndex: 0,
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
  };
  let lastNode: BeamNode | null = null;
  let maxEscapeProgress = 0;

  for (let step = 0; step < maxTurns; step++) {
    const simTurn1Based = ctx.currentTurn1Based + step;
    for (const rein of ctx.turnReinforcements) {
      if (rein.turn === simTurn1Based && !spawnedTurns.has(rein.turn)) {
        spawnedTurns.add(rein.turn);
        injectScheduledReinforcements(state, rein);
      }
    }

    const curOurs = getActableOurs(state.ai, state.controllable).length;
    const curEnemies = getAliveEnemies(state.ai).length;
    if (curOurs === 0 || curEnemies === 0) break;

    let pid: PolicyId;
    if (mode === 'ESCAPE') {
      pid = 'ESCAPE';
    } else if (mode === 'FIGHT_ESCAPE') {
      pid = step < 2 ? 'TERRAIN_PHALANX' : 'ESCAPE';
    } else if (mode === 'BOSS_RUSH') {
      pid = ctx.bossSlot !== NONE && state.ai.units[ctx.bossSlot]?.status === Status.Field ? 'BOSS_STRIKE' : 'ASSAULT';
    } else if (mode === 'DEFENSE') {
      const remLeft = Math.max(1, ctx.remTurns - step);
      const vipLow =
        ctx.leaderSlot !== NONE &&
        state.ai.units[ctx.leaderSlot]?.status === Status.Field &&
        state.ai.officers[state.ai.units[ctx.leaderSlot].officer].hp <
          maxHp(state.ai.officers[state.ai.units[ctx.leaderSlot].officer]) * 0.65;
      if (ctx.bossSlot !== NONE && !ctx.routVictoryOnly && (remLeft <= ctx.finishBuffer + 2 || curEnemies <= 2)) {
        pid = 'BOSS_STRIKE';
      } else if (vipLow) {
        pid = 'REGROUP_HEAL';
      } else if (curEnemies >= curOurs + 3) {
        pid = step % 2 === 0 ? 'BAIT_ONE' : 'TERRAIN_PHALANX';
      } else {
        pid = 'TERRAIN_PHALANX';
      }
    } else {
      // Standard COMBAT macro: phalanx while outnumbered, assault once ahead, finish boss late
      const remLeft = Math.max(1, ctx.remTurns - step);
      if (ctx.bossSlot !== NONE && !ctx.routVictoryOnly && (remLeft <= ctx.finishBuffer + 2 || curEnemies <= 2)) {
        pid = 'BOSS_STRIKE';
      } else if (curEnemies > curOurs + 2) {
        pid = 'TERRAIN_PHALANX';
      } else {
        pid = 'ASSAULT';
      }
    }

    const pol = makePolicyById(pid, ctx, curEnemies, curOurs);
    const plan = generatePolicyPlan(state, ctx, pol);
    if (plan.actions.length === 0) break;

    const next = stepFullTurn(
      state,
      meta,
      plan.actions,
      pid,
      ctx,
      snap,
      seed + (step + 1) * 733,
      progressMap,
      escapeMap,
    );
    if (next.escapeProgress > maxEscapeProgress) maxEscapeProgress = next.escapeProgress;
    lastNode = next;
    state = next.state;
    meta = next;
    if (next.wonTurn > 0 || next.vipDeadTurn > 0) break;
  }

  return {
    won: Boolean(lastNode && lastNode.wonTurn > 0 && lastNode.vipDeadTurn === 0),
    wonTurn: lastNode?.wonTurn ?? 0,
    wonByExit: Boolean(lastNode?.wonByEarlyExit),
    vipDead: Boolean(lastNode && lastNode.vipDeadTurn > 0),
    deadAllies: lastNode?.deadAllySlots.length ?? 0,
    enemiesKilled: lastNode?.enemiesKilled ?? 0,
    bossDmgRatio: lastNode?.bossDmgRatio ?? 0,
    expGained: lastNode?.weightedExpGained ?? 0,
    vipMinHpRatio: lastNode?.vipMinHpRatio ?? 1,
    escapeProgress: Math.max(maxEscapeProgress, lastNode?.escapeProgress ?? 0),
  };
}

/** Runs reinforcement-aware full-battle macro playouts to pick the big-picture directive (COMBAT / BOSS_RUSH / ESCAPE). */
export function decideMacroDirective(
  bs: BattleState,
  baseWork: WorkingState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  escapeReachable: boolean,
  escapeTurnsNeeded: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): MacroDecision {
  const ourCount = snap.trackedOurs.length;
  const enemyCount = snap.initEnemyCount;

  // Only invoke macro playout when long-horizon strategic choices exist (exit, reinforcements, or late boss siege)
  const hasReinforcements = ctx.turnReinforcements.length > 0;
  const hasBossSiegeRisk =
    ctx.bossSlot !== NONE &&
    !ctx.routVictoryOnly &&
    (ctx.remTurns <= ctx.finishBuffer + 5 || ctx.paceTight) &&
    (enemyCount <= 6 || ctx.paceRatio >= 0.85);
  if (!escapeReachable && !hasReinforcements && !hasBossSiegeRisk) {
    return { directive: 'COMBAT', combatWon: true, bossRushWon: false, escapeWon: false, tag: '' };
  }

  const upcomingReinTotal = ctx.turnReinforcements.reduce((s, r) => s + r.spawnCount, 0);
  const projectedEnemies = enemyCount + upcomingReinTotal;

  // Escape hysteresis: once committed to a breakout while outnumbered, stay committed until
  // the exit is reached or the enemy host is whittled down (prevents mid-corridor flip-flopping!).
  if (
    lastMacroCache &&
    lastMacroCache.map === bs.map &&
    bs.turn > lastMacroCache.turn &&
    lastMacroCache.decision.directive === 'ESCAPE' &&
    escapeReachable &&
    projectedEnemies >= Math.max(8, ourCount)
  ) {
    return lastMacroCache.decision;
  }

  // Reuse cached decision for up to 3 turns unless battlefield state shifted significantly or approaching finish window
  if (
    lastMacroCache &&
    lastMacroCache.map === bs.map &&
    bs.turn > lastMacroCache.turn &&
    bs.turn - lastMacroCache.turn <= 3 &&
    (lastMacroCache.decision.directive === 'BOSS_RUSH' || ctx.remTurns > ctx.finishBuffer + 3) &&
    enemyCount < lastMacroCache.enemyCount + 3 &&
    ourCount > lastMacroCache.ourCount - 2 &&
    !(lastMacroCache.decision.directive === 'ESCAPE' && !escapeReachable)
  ) {
    return lastMacroCache.decision;
  }

  const maxPlayoutTurns = ctx.remTurns < 6 ? Math.max(1, ctx.remTurns + 1) : Math.min(16, ctx.remTurns);
  const macroSeed = 54321 + bs.turn * 67;
  const combatRes = runSingleMacroPlayout(
    baseWork,
    ctx,
    snap,
    'COMBAT',
    maxPlayoutTurns,
    macroSeed,
    progressMap,
    escapeMap,
  );

  // Test cautious DEFENSE (bait-one + regroup) whenever COMBAT fails on an escape-capable map!
  const combatHopeless = combatRes.vipDead || (!combatRes.won && combatRes.deadAllies >= 3);
  let defenseRes: MacroPlayoutOutcome | null = null;
  if (combatHopeless && escapeReachable) {
    defenseRes = runSingleMacroPlayout(
      baseWork,
      ctx,
      snap,
      'DEFENSE',
      maxPlayoutTurns,
      macroSeed + 19,
      progressMap,
      escapeMap,
    );
  }
  const allCombatKillsVip = combatRes.vipDead && (!defenseRes || defenseRes.vipDead);
  const outnumbered = projectedEnemies >= Math.max(20, Math.ceil(ourCount * 2.4));
  const hasBeanReserve = ctx.totalTeamHpItems >= 4;
  const allCombatHopeless =
    (allCombatKillsVip && (!hasBeanReserve || outnumbered || (ourCount <= 2 && enemyCount >= 5))) ||
    (outnumbered &&
      combatHopeless &&
      (!defenseRes || defenseRes.vipDead || (!defenseRes.won && defenseRes.deadAllies >= 3)));

  let bossRushRes: MacroPlayoutOutcome | null = null;
  if (hasBossSiegeRisk && !combatRes.won) {
    bossRushRes = runSingleMacroPlayout(
      baseWork,
      ctx,
      snap,
      'BOSS_RUSH',
      maxPlayoutTurns,
      macroSeed,
      progressMap,
      escapeMap,
    );
  }

  let escapeRes: MacroPlayoutOutcome | null = null;
  let fightEscapeRes: MacroPlayoutOutcome | null = null;
  if (escapeReachable && allCombatHopeless) {
    const escMaxTurns = Math.min(22, Math.max(maxPlayoutTurns, escapeTurnsNeeded + 6));
    escapeRes = runSingleMacroPlayout(
      baseWork,
      ctx,
      snap,
      'ESCAPE',
      escMaxTurns,
      macroSeed,
      progressMap,
      escapeMap,
    );
    if (hasReinforcements && ctx.remTurns >= escapeTurnsNeeded + 5) {
      fightEscapeRes = runSingleMacroPlayout(
        baseWork,
        ctx,
        snap,
        'FIGHT_ESCAPE',
        escMaxTurns,
        macroSeed,
        progressMap,
        escapeMap,
      );
    }
  }

  const wipeThresh = Math.max(3, Math.floor(ourCount * 0.4));
  const allCombatMassacre =
    outnumbered &&
    allCombatHopeless &&
    combatRes.vipDead &&
    combatRes.deadAllies >= wipeThresh &&
    (!defenseRes || (defenseRes.vipDead && defenseRes.deadAllies >= wipeThresh));

  const escapeViable = Boolean(
    escapeRes &&
      (!hasBeanReserve || projectedEnemies >= Math.max(8, ourCount + 2) || enemyCount > ourCount + 1) &&
      (!escapeRes.vipDead
        ? escapeRes.wonByExit || (outnumbered && allCombatKillsVip && escapeRes.escapeProgress >= 5)
        : allCombatMassacre && escapeRes.escapeProgress >= 5),
  );

  const nextReinTurn = ctx.turnReinforcements.length > 0 ? ctx.turnReinforcements[0].turn : 999;
  const safeToDelayEscape = nextReinTurn - bs.turn >= 3 && ctx.remTurns >= escapeTurnsNeeded + 6;

  let directive: MacroDirectiveKind = 'COMBAT';
  let tag = '';
  if (ctx.preferredVictory === 'exit' && escapeReachable) {
    directive = 'ESCAPE';
    tag = '거시:탈출';
  } else if (allCombatHopeless && escapeViable && escapeRes) {
    if (
      safeToDelayEscape &&
      fightEscapeRes &&
      fightEscapeRes.won &&
      !fightEscapeRes.vipDead &&
      fightEscapeRes.deadAllies <= escapeRes.deadAllies &&
      fightEscapeRes.expGained >= escapeRes.expGained + 60
    ) {
      directive = 'COMBAT';
      tag = '거시:초반교전→탈출';
    } else {
      directive = 'ESCAPE';
      tag = escapeRes.won ? `거시:탈출(${escapeRes.wonTurn}턴)` : '거시:탈출돌파';
    }
  } else if (
    bossRushRes &&
    !bossRushRes.vipDead &&
    bossRushRes.won &&
    bossRushRes.deadAllies <= 1 &&
    !(
      (ctx.totalTeamHpItems >= 2 || ctx.hasBandUnit || ctx.hasAreaHealNow) &&
      enemyCount <= 8 &&
      ctx.allowFarmNow &&
      !ctx.paceTight &&
      !ctx.npcThreatensBoss &&
      ctx.sandbagSlot !== NONE &&
      ctx.remTurns > Math.max(ctx.finishBuffer + 1, bossRushRes.wonTurn + 1)
    )
  ) {
    directive = 'BOSS_RUSH';
    tag = `거시:보스돌파(${bossRushRes.wonTurn}턴)`;
  } else if (combatRes.won) {
    tag = `거시:소탕(${combatRes.wonTurn}턴)`;
  }

  const decision: MacroDecision = {
    directive,
    combatWon: combatRes.won || Boolean(defenseRes?.won),
    bossRushWon: Boolean(bossRushRes?.won),
    escapeWon: Boolean(escapeRes?.won),
    tag,
  };
  lastMacroCache = { map: bs.map, turn: bs.turn, ourCount, enemyCount, decision };
  return decision;
}
