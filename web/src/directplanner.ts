// Direct-Action Tactical Battle Planner for Classic DOS Format v3 (aiblob.asm).
//
// 100% general (zero hardcoded stages, officers, or coordinates).
// Architecture:
//   - planner/types.ts   : shared interfaces & helpers
//   - planner/context.ts : working-state simulation, threat maps, pathfinding, BattleContext
//   - planner/policy.ts  : tactical policy portfolio & single-turn plan generation
//   - planner/search.ts  : 3-4 turn beam search, V(s) leaf evaluation, 5-9 seed MC verification
//   - planner/lns.ts     : Stage 3 Large Neighborhood Search (LNS) per-unit & 2-unit joint optimizer
//   - planner/macro.ts   : reinforcement-aware full-battle fast macro playout

import { type DirectAction } from './direct';
import { evaluateValueModel, VALUE_MODEL } from './valuefunc';
import { planDirectTurnWasm } from './wasmplanner';
import { onRecoveryTerrain } from './engine/battle/ai';
import { maxHp, movePoints } from './engine/battle/rules';
import { CLASS_MOVE_TYPE, NONE, Status } from './engine/battle/types';
import type { BattleState } from './commander';
import {
  buildBattleContext,
  buildWorkingState,
  computeEnemyThreatMaps,
  distanceMapTo,
  getActableOurs,
  getAliveEnemies,
} from './planner/context';
import { optimizeTurnWithLNS } from './planner/lns';
import { decideMacroDirective } from './planner/macro';
import { actionSignature, buildPortfolioPolicies, generatePolicyPlan, makePolicyById } from './planner/policy';
import {
  createSearchSnapshot,
  evaluateBeamNode,
  extractNodeValueFeatures,
  runMultiTurnBeam,
  verifyPlanMultiSeed,
} from './planner/search';
import {
  DEFAULT_ITEM_LOOKUP,
  type BattleContext,
  type BeamNode,
  type DirectPhase,
  type DirectPlanOptions,
  type DirectPlanResult,
  type MacroDecision,
  type MacroDirectiveKind,
  type MultiSeedEval,
  type PolicyId,
  type SearchSnapshot,
  type TacticalPolicy,
  type WorkingState,
} from './planner/types';

export type { DirectPhase, DirectPlanOptions, DirectPlanResult, MacroDirectiveKind };

/** Public helper for offline self-play training: extracts exact 32-dim pure-Markov V(s) feature vector from live BattleState. */
export function extractStateValueFeatures(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): Float32Array {
  const items = options.items ?? DEFAULT_ITEM_LOOKUP;
  const terrain = mapTerrain ?? new Uint8Array(bs.width * bs.height);
  const baseWork = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
  const { ai, cs } = baseWork;
  const ctx = buildBattleContext(bs, baseWork, options);

  let escapeTurnsNeeded = 999;
  if (ctx.escapeCoords.length > 0 && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field) {
    const lu = ai.units[ctx.leaderSlot];
    const emap = distanceMapTo(ai, ctx.escapeCoords, lu, false);
    const d = emap[lu.y * ai.width + lu.x];
    const lMove = Math.max(2, movePoints(ai.officers[lu.officer], ai.items));
    if (d < 0xffff) escapeTurnsNeeded = Math.ceil(d / lMove);
  }
  const snap = createSearchSnapshot(baseWork, ctx, null, null);
  let vipHpR = 1;
  for (const s of snap.trackedOurs) {
    if (ctx.isVipSlot(ai, cs, s)) {
      const o = ai.officers[ai.units[s].officer];
      vipHpR = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
      break;
    }
  }
  return extractNodeValueFeatures(ai, cs, ctx, snap, {
    vipMinHpRatio: vipHpR,
    itemsUsed: 0,
    depth: 0,
    escapeTurnsNeeded,
  });
}

// ============================================================================
// 8. Main Entry Point: Macro Playout + 3-4 Turn Beam Search + V(s) + 5-9 Seed MC
// ============================================================================

interface RootEntry {
  policy: TacticalPolicy;
  actions: DirectAction[];
  expectedExp: number;
  sandbagSlot: number;
  beamLeaf?: BeamNode;
  rawMcEval?: MultiSeedEval;
  finalEval?: MultiSeedEval;
}

export interface FinalistVerifyTask {
  finalistIndex: number;
  actions: DirectAction[];
  policyChain: PolicyId[];
  fullSeeds: number[];
  cliffSeeds: number[];
  verifyTurns: number;
  allowEarlyWin: boolean;
  escapeCommitted: boolean;
  bossRushDirective: boolean;
  escapeTurnsNeeded: number;
  beamScore: number | null;
  beamVipDeadTurn: number;
}

export interface FinalistVerifyResult {
  finalistIndex: number;
  rawMcEval: MultiSeedEval;
  finalEval: MultiSeedEval;
}

export interface DirectTurnSession {
  baseWork: WorkingState;
  ctx: BattleContext;
  snap: SearchSnapshot;
  progressMap: Uint16Array | null;
  escapeMap: Uint16Array | null;
  entries: RootEntry[];
  finalists: RootEntry[];
  searchDepth: number;
  verifyTurns: number;
  fullSeeds: number[];
  cliffSeeds: number[];
  allowEarlyWin: boolean;
  escapeCommitted: boolean;
  bossRushDirective: boolean;
  escapeTurnsNeeded: number;
  macro: MacroDecision;
}

export type Stage1Outcome =
  | { done: true; result: DirectPlanResult }
  | { done: false; session: DirectTurnSession; tasks: FinalistVerifyTask[] };

function computeTurnDistanceMaps(
  baseWork: WorkingState,
  ctx: BattleContext,
  ourSlots: number[],
  enemySlots: number[],
): {
  escapeMap: Uint16Array | null;
  leaderDistToEscape: number;
  escapeTurnsNeeded: number;
  escapeReachable: boolean;
  progressMap: Uint16Array | null;
} {
  const { ai } = baseWork;
  let escapeMap: Uint16Array | null = null;
  let leaderDistToEscape = 0xffff;
  let escapeTurnsNeeded = 999;
  if (ctx.escapeCoords.length > 0 && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field) {
    const lu = ai.units[ctx.leaderSlot];
    escapeMap = distanceMapTo(ai, ctx.escapeCoords, lu, false);
    leaderDistToEscape = escapeMap[lu.y * ai.width + lu.x];
    const lMove = Math.max(2, movePoints(ai.officers[lu.officer], ai.items));
    if (leaderDistToEscape < 0xffff) escapeTurnsNeeded = Math.ceil(leaderDistToEscape / lMove);
    if (ctx.anyAllyExit) {
      for (const s of ourSlots) {
        const u = ai.units[s];
        if (u.status !== Status.Field) continue;
        const d = escapeMap[u.y * ai.width + u.x];
        if (d >= 0xffff) continue;
        const mv = Math.max(2, movePoints(ai.officers[u.officer], ai.items));
        const t = Math.ceil(d / mv);
        if (t < escapeTurnsNeeded) escapeTurnsNeeded = t;
      }
    }
  }
  const escapeReachable = leaderDistToEscape < 0xffff && escapeTurnsNeeded <= Math.max(1, ctx.remTurns);

  let progressMap: Uint16Array | null = null;
  if (ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field && ourSlots.length > 0) {
    const bu = ai.units[ctx.bossSlot];
    const mt = CLASS_MOVE_TYPE[ai.officers[ai.units[ourSlots[0]].officer]?.cls ?? 0] ?? 0;
    const goals: [number, number][] =
      ctx.remTurns <= ctx.finishBuffer + 3 || ctx.bossActivelyCharging
        ? [[bu.x, bu.y]]
        : enemySlots.map((es) => [ai.units[es].x, ai.units[es].y]);
    progressMap = distanceMapTo(ai, goals, mt, false);
    if (progressMap[ai.units[ourSlots[0]].y * ai.width + ai.units[ourSlots[0]].x] === 0xffff) {
      progressMap = distanceMapTo(ai, goals, mt, true);
    }
  } else if (enemySlots.length > 0 && ourSlots.length > 0) {
    const mt = CLASS_MOVE_TYPE[ai.officers[ai.units[ourSlots[0]].officer]?.cls ?? 0] ?? 0;
    const goals: [number, number][] = enemySlots.map((es) => [ai.units[es].x, ai.units[es].y]);
    progressMap = distanceMapTo(ai, goals, mt, false);
    if (progressMap[ai.units[ourSlots[0]].y * ai.width + ai.units[ourSlots[0]].x] === 0xffff) {
      progressMap = distanceMapTo(ai, goals, mt, true);
    }
  }
  return { escapeMap, leaderDistToEscape, escapeTurnsNeeded, escapeReachable, progressMap };
}

function runFinalistVerification(
  baseWork: WorkingState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
  task: FinalistVerifyTask,
): FinalistVerifyResult {
  let mc = verifyPlanMultiSeed(
    baseWork,
    task.actions,
    task.policyChain,
    ctx,
    snap,
    task.fullSeeds,
    task.verifyTurns,
    progressMap,
    escapeMap,
    task.allowEarlyWin,
    task.escapeCommitted,
    task.bossRushDirective,
    task.escapeTurnsNeeded,
  );
  if (mc.vipDeadCount === 0 && mc.vipMinHpRatio < 0.45) {
    mc = verifyPlanMultiSeed(
      baseWork,
      task.actions,
      task.policyChain,
      ctx,
      snap,
      task.cliffSeeds,
      task.verifyTurns,
      progressMap,
      escapeMap,
      task.allowEarlyWin,
      task.escapeCommitted,
      task.bossRushDirective,
      task.escapeTurnsNeeded,
    );
  }
  // Blend 4-turn strategic beam horizon (55%) with 5-9 seed Closed-Loop CVaR verification (45%)
  const beamSc = task.beamScore ?? mc.score;
  const blended =
    mc.vipDeadCount > 0
      ? mc.score
      : task.beamVipDeadTurn > 0
        ? mc.score - 2_000_000
        : beamSc * 0.55 + mc.score * 0.45;
  return {
    finalistIndex: task.finalistIndex,
    rawMcEval: mc,
    finalEval: { ...mc, score: blended },
  };
}

/** Stage 0 + Stage 1: macro playout, Turn-1 policy portfolio, and 4-turn real-engine beam search. */
export function planDirectTurnStage1(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): Stage1Outcome {
  if (options.useWasm !== false && options.verifySafety !== false) {
    const wasmRes = planDirectTurnWasm(bs, mapTerrain, options);
    if (wasmRes) {
      return { done: true, result: wasmRes };
    }
  }
  const items = options.items ?? DEFAULT_ITEM_LOOKUP;
  const verifySafety = options.verifySafety ?? true;
  const terrain = mapTerrain ?? new Uint8Array(bs.width * bs.height);

  const baseWork = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
  const { ai, controllable } = baseWork;
  const ourSlots = getActableOurs(ai, controllable);
  const enemySlots = getAliveEnemies(ai);

  if (ourSlots.length === 0) {
    return {
      done: true,
      result: {
        actions: [],
        phase: 'COMBAT',
        expectedExp: 0,
        sandbagSlot: NONE,
        summary: '[직접지휘] 행동 가능 부대 없음',
      },
    };
  }

  const ctx = buildBattleContext(bs, baseWork, options);
  const { escapeMap, escapeTurnsNeeded, escapeReachable, progressMap } = computeTurnDistanceMaps(
    baseWork,
    ctx,
    ourSlots,
    enemySlots,
  );

  const policies = buildPortfolioPolicies(ctx, enemySlots.length, ourSlots.length);
  const baseThreat = computeEnemyThreatMaps(ai, enemySlots);

  const seenSigs = new Set<string>();
  const entries: RootEntry[] = [];
  for (const pol of policies) {
    const plan = generatePolicyPlan(baseWork, ctx, pol, baseThreat);
    if (plan.actions.length === 0) continue;
    const sig = actionSignature(plan.actions);
    if (seenSigs.has(sig)) continue;
    seenSigs.add(sig);
    entries.push({
      policy: pol,
      actions: plan.actions,
      expectedExp: plan.expectedExp,
      sandbagSlot: plan.sandbagSlot,
    });
  }

  if (entries.length === 0) {
    return {
      done: true,
      result: {
        actions: [],
        phase: 'COMBAT',
        expectedExp: 0,
        sandbagSlot: NONE,
        summary: '[직접지휘] 계획 없음',
      },
    };
  }

  if (!verifySafety || enemySlots.length === 0) {
    if (ctx.preferredVictory === 'exit' && escapeReachable) {
      const escPol = makePolicyById('ESCAPE', ctx, enemySlots.length, ourSlots.length);
      const escPlan = generatePolicyPlan(baseWork, ctx, escPol, baseThreat);
      if (escPlan.actions.length > 0) {
        return {
          done: true,
          result: {
            actions: escPlan.actions,
            phase: escPol.phase,
            expectedExp: Math.round(escPlan.expectedExp),
            sandbagSlot: NONE,
            summary: `[직접지휘·${escPol.label}] ${escPlan.actions.length}부대 · 예상 +${Math.round(escPlan.expectedExp)} EXP`,
          },
        };
      }
    }
    const chosen = entries[0];
    return {
      done: true,
      result: {
        actions: chosen.actions,
        phase: chosen.policy.phase,
        expectedExp: Math.round(chosen.expectedExp),
        sandbagSlot: chosen.sandbagSlot,
        summary: `[직접지휘·${chosen.policy.label}] ${chosen.actions.length}부대 · 예상 +${Math.round(chosen.expectedExp)} EXP`,
      },
    };
  }

  const snap = createSearchSnapshot(baseWork, ctx, progressMap, escapeMap);

  // Stage 0 (Big-Picture Strategic Horizon): Full-Battle Fast Macro Playout (reinforcement-aware)
  const macro = decideMacroDirective(
    bs,
    baseWork,
    ctx,
    snap,
    escapeReachable,
    escapeTurnsNeeded,
    progressMap,
    escapeMap,
  );
  const bossRushDirective = macro.directive === 'BOSS_RUSH';
  if (bossRushDirective && ctx.bossSlot !== NONE && !entries.some((e) => e.policy.id === 'BOSS_STRIKE')) {
    const bPol = makePolicyById('BOSS_STRIKE', ctx, enemySlots.length, ourSlots.length);
    const bPlan = generatePolicyPlan(baseWork, ctx, bPol, baseThreat);
    if (bPlan.actions.length > 0) {
      const sig = actionSignature(bPlan.actions);
      if (!seenSigs.has(sig)) {
        seenSigs.add(sig);
        entries.push({
          policy: bPol,
          actions: bPlan.actions,
          expectedExp: bPlan.expectedExp,
          sandbagSlot: bPlan.sandbagSlot,
        });
      }
    }
  }

  const fullSeeds = [
    98765 + bs.turn * 31,
    424242 + bs.turn * 131,
    77777 + bs.turn * 59,
    314159 + bs.turn * 89,
    271828 + bs.turn * 173,
  ];
  const searchDepth = ctx.remTurns === 0 ? 1 : Math.min(4, Math.max(2, ctx.remTurns));
  const beamWidth = 4;

  // Stage 1: True 4-Turn (8-Ply) Real-Engine Beam Search on all combat roots
  const combatBeam = runMultiTurnBeam(
    baseWork,
    entries,
    ctx,
    snap,
    searchDepth,
    beamWidth,
    fullSeeds[0],
    progressMap,
    escapeMap,
    false,
    false,
    bossRushDirective,
    escapeTurnsNeeded,
  );

  const combatLeaves = [...combatBeam.values()];
  const allCombatKillsVip = combatLeaves.length > 0 && combatLeaves.every((n) => n.vipDeadTurn > 0);
  const anyCombatWins = combatLeaves.some((n) => n.wonTurn > 0 && n.vipDeadTurn === 0);
  const anySafeProductiveNonWin = combatLeaves.some(
    (n) =>
      n.wonTurn === 0 &&
      n.vipDeadTurn === 0 &&
      n.deadAllySlots.length === 0 &&
      (n.enemiesKilled > 0 ||
        n.enemyHpBarsRemoved > 0.05 ||
        n.weightedExpGained >= 4 ||
        n.combatProgress > 0 ||
        ((ctx.totalTeamHpItems > 0 || ctx.hasBandUnit || ctx.hasAreaHealNow) &&
          ctx.allowFarmNow &&
          ctx.sandbagSlot !== NONE &&
          ctx.remTurns >
            ctx.finishBuffer +
              (ai.units[ctx.sandbagSlot]?.status === Status.Field &&
              onRecoveryTerrain(ai, ai.units[ctx.sandbagSlot].x, ai.units[ctx.sandbagSlot].y)
                ? 1
                : 2) &&
          n.policyChain[0] === 'FARM')),
  );

  const bossHpLeft =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  const bossHardToKill = ctx.bossSlot === NONE || bossHpLeft > 420;
  const minCombatAllyDeaths = combatLeaves.reduce(
    (m, n) => Math.min(m, n.vipDeadTurn > 0 ? 99 : n.deadAllySlots.length),
    99,
  );
  const overwhelmingSlaughter =
    !anyCombatWins &&
    enemySlots.length >= Math.max(12, ourSlots.length * 2) &&
    minCombatAllyDeaths >= 2;
  const escapeCommitted =
    escapeReachable &&
    (ctx.preferredVictory === 'exit' ||
      (macro.directive === 'ESCAPE' && !anyCombatWins) ||
      allCombatKillsVip ||
      overwhelmingSlaughter ||
      (ourSlots.length === 1 && enemySlots.length >= 1 && !anyCombatWins) ||
      (ourSlots.length <= 2 && enemySlots.length >= 3 && !anyCombatWins && bossHardToKill) ||
      (!anyCombatWins &&
        (ourSlots.length <= 3 || ctx.anyAllyExit) &&
        ctx.remTurns <= escapeTurnsNeeded + 2 &&
        bossHardToKill));

  const allowEarlyWin =
    !anySafeProductiveNonWin || ctx.remTurns <= ctx.finishBuffer + 1 || ctx.preferredVictory === 'exit' || escapeCommitted;

  for (let i = 0; i < entries.length; i++) {
    const leaf = combatBeam.get(i);
    if (leaf) {
      leaf.score = evaluateBeamNode(
        leaf,
        ctx,
        snap,
        allowEarlyWin,
        escapeCommitted,
        bossRushDirective,
        escapeTurnsNeeded,
      );
      entries[i].beamLeaf = leaf;
    }
  }

  // Only add & search ESCAPE branch when genuinely committed to escaping!
  let escEntry: RootEntry | null = null;
  if (escapeCommitted && ctx.escapeCoords.length > 0) {
    const escPol = makePolicyById('ESCAPE', ctx, enemySlots.length, ourSlots.length);
    const escPlan = generatePolicyPlan(baseWork, ctx, escPol, baseThreat);
    if (escPlan.actions.length > 0) {
      escEntry = {
        policy: escPol,
        actions: escPlan.actions,
        expectedExp: escPlan.expectedExp,
        sandbagSlot: NONE,
      };
      const escBeam = runMultiTurnBeam(
        baseWork,
        [escEntry],
        ctx,
        snap,
        searchDepth,
        2,
        fullSeeds[0],
        progressMap,
        escapeMap,
        allowEarlyWin,
        true,
        false,
        escapeTurnsNeeded,
      );
      escEntry.beamLeaf = escBeam.get(0);
      entries.push(escEntry);
    }
  }

  entries.sort((a, b) => (b.beamLeaf?.score ?? -1e12) - (a.beamLeaf?.score ?? -1e12));
  const finalists = entries.slice(0, Math.min(3, entries.length));
  if (escEntry && !finalists.includes(escEntry)) {
    finalists[finalists.length - 1] = escEntry;
  }
  const verifyTurns = Math.min(2, searchDepth);
  const cliffSeeds = [
    ...fullSeeds,
    161803 + bs.turn * 47,
    577215 + bs.turn * 107,
    867530 + bs.turn * 71,
    919191 + bs.turn * 193,
  ];

  const tasks: FinalistVerifyTask[] = finalists.map((f, idx) => ({
    finalistIndex: idx,
    actions: f.actions,
    policyChain: f.beamLeaf?.policyChain ?? [f.policy.id],
    fullSeeds,
    cliffSeeds,
    verifyTurns,
    allowEarlyWin,
    escapeCommitted,
    bossRushDirective,
    escapeTurnsNeeded,
    beamScore: f.beamLeaf?.score ?? null,
    beamVipDeadTurn: f.beamLeaf?.vipDeadTurn ?? 0,
  }));

  return {
    done: false,
    session: {
      baseWork,
      ctx,
      snap,
      progressMap,
      escapeMap,
      entries,
      finalists,
      searchDepth,
      verifyTurns,
      fullSeeds,
      cliffSeeds,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
      macro,
    },
    tasks,
  };
}

/** Evaluates one Stage 2 finalist using an already-built Stage 1 session (sync & Worker 0). */
export function evaluateFinalistInSession(
  session: DirectTurnSession,
  task: FinalistVerifyTask,
): FinalistVerifyResult {
  return runFinalistVerification(
    session.baseWork,
    session.ctx,
    session.snap,
    session.progressMap,
    session.escapeMap,
    task,
  );
}

/** Evaluates one Stage 2 finalist in an isolated Web Worker with 100% bit-exact parity. */
export function evaluateFinalistStandalone(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions,
  task: FinalistVerifyTask,
): FinalistVerifyResult {
  const items = options.items ?? DEFAULT_ITEM_LOOKUP;
  const terrain = mapTerrain ?? new Uint8Array(bs.width * bs.height);
  const baseWork = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
  const { ai, controllable } = baseWork;
  const ourSlots = getActableOurs(ai, controllable);
  const enemySlots = getAliveEnemies(ai);
  const ctx = buildBattleContext(bs, baseWork, options);
  const { escapeMap, progressMap } = computeTurnDistanceMaps(baseWork, ctx, ourSlots, enemySlots);
  const snap = createSearchSnapshot(baseWork, ctx, progressMap, escapeMap);
  return runFinalistVerification(baseWork, ctx, snap, progressMap, escapeMap, task);
}

/** Stage 3: combines Stage 2 finalist scores, runs per-unit rescue/refinement + CRN gate, returns final plan. */
export function finalizeDirectTurn(
  session: DirectTurnSession,
  results: readonly FinalistVerifyResult[],
): DirectPlanResult {
  const {
    baseWork,
    ctx,
    snap,
    progressMap,
    escapeMap,
    entries,
    finalists,
    searchDepth,
    verifyTurns,
    fullSeeds,
    cliffSeeds,
    allowEarlyWin,
    escapeCommitted,
    bossRushDirective,
    escapeTurnsNeeded,
    macro,
  } = session;

  for (const r of results) {
    const f = finalists[r.finalistIndex];
    if (f) {
      f.rawMcEval = r.rawMcEval;
      f.finalEval = r.finalEval;
    }
  }
  finalists.sort((a, b) => (b.finalEval?.score ?? -1e12) - (a.finalEval?.score ?? -1e12));
  let winner = finalists[0];

  // Stage 3: Large Neighborhood Search (LNS) Per-Unit & 2-Unit Joint Optimizer (5-9 Seed MC + 4-Turn CRN Gate)
  const wEval = winner.finalEval!;
  const winChain = winner.beamLeaf?.policyChain ?? [winner.policy.id];
  const needsRescueOrRefine =
    wEval.vipDeadCount > 0 ||
    wEval.vipMinHpRatio < 0.35 ||
    (wEval.maxAllyDeaths > 0 && wEval.wonRate < 1 && !winner.policy.allowRiskyFinish && !winner.policy.escapeMode) ||
    (wEval.wonRate < 1 && !winner.policy.escapeMode && !winner.policy.farmMode);
  if (needsRescueOrRefine) {
    const rescueSeeds = wEval.vipDeadCount > 0 || wEval.vipMinHpRatio < 0.45 ? cliffSeeds : fullSeeds;
    const portfolioPlans = entries.map((e) => e.actions);
    const refined = optimizeTurnWithLNS(
      baseWork,
      winner.actions,
      wEval,
      winner.policy,
      winChain,
      ctx,
      snap,
      rescueSeeds,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
      portfolioPlans,
      winner.rawMcEval,
    );
    if (refined.changed) {
      if (refined.isEmergency) {
        if (refined.evalRes.vipDeadCount < wEval.vipDeadCount || refined.evalRes.score > wEval.score) {
          winner = {
            ...winner,
            actions: refined.actions,
            rawMcEval: refined.evalRes,
            finalEval: refined.evalRes,
          };
        }
      } else if (refined.evalRes.vipDeadCount === 0) {
        // Anti-myopia CRN gate: compare winner vs refined on the EXACT same 4-turn beam RNG!
        const refBeam = runMultiTurnBeam(
          baseWork,
          [{ policy: winner.policy, actions: refined.actions }],
          ctx,
          snap,
          searchDepth,
          2,
          fullSeeds[0],
          progressMap,
          escapeMap,
          allowEarlyWin,
          escapeCommitted,
          bossRushDirective,
          escapeTurnsNeeded,
        );
        const refLeaf = refBeam.get(0);
        if (refLeaf && refLeaf.vipDeadTurn === 0) {
          const refBlended = refLeaf.score * 0.55 + refined.evalRes.score * 0.45;
          if (refBlended > wEval.score) {
            winner = {
              ...winner,
              actions: refined.actions,
              beamLeaf: refLeaf,
              rawMcEval: refined.evalRes,
              finalEval: { ...refined.evalRes, score: refBlended },
            };
          }
        }
      }
    }
  }

  const finalExp = Math.round(Math.max(winner.expectedExp, winner.finalEval?.avgWeightedExp ?? 0));
  const macroSuffix = macro.tag ? ` · ${macro.tag}` : '';
  let valueSuffix = '';
  if (VALUE_MODEL.trained && winner.beamLeaf) {
    const leaf = winner.beamLeaf;
    const feats = extractNodeValueFeatures(leaf.state.ai, leaf.state.cs, ctx, snap, {
      vipMinHpRatio: leaf.vipMinHpRatio,
      itemsUsed: leaf.itemsUsed,
      depth: leaf.depth,
      escapeTurnsNeeded,
    });
    valueSuffix = ` · 승률 ${Math.round(evaluateValueModel(feats) * 100)}%`;
  }
  return {
    actions: winner.actions,
    phase: winner.policy.phase,
    expectedExp: finalExp,
    sandbagSlot: winner.sandbagSlot,
    summary: `[직접지휘·${winner.policy.label}] ${winner.actions.length}부대 · ${searchDepth}턴빔탐색(${entries.length}안·${fullSeeds.length}시드)${macroSuffix}${valueSuffix} · 예상 +${finalExp} EXP`,
  };
}

export function planDirectTurn(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult {
  const st1 = planDirectTurnStage1(bs, mapTerrain, options);
  if (st1.done) return st1.result;
  const results = st1.tasks.map((task) => evaluateFinalistInSession(st1.session, task));
  return finalizeDirectTurn(st1.session, results);
}
