// Direct-Action Tactical Battle Planner for Classic DOS Format v3 (aiblob.asm).
//
// 100% general (zero hardcoded stages, officers, or coordinates).
// Architecture:
//   - planner/types.ts   : shared interfaces & helpers
//   - planner/context.ts : working-state simulation, threat maps, pathfinding, BattleContext
//   - planner/policy.ts  : tactical policy portfolio & single-turn plan generation
//   - planner/search.ts  : 3-4 turn beam search, V(s) leaf evaluation, 5-9 seed MC, per-unit refinement
//   - planner/macro.ts   : reinforcement-aware full-battle fast macro playout

import { type DirectAction } from './direct';
import { evaluateValueModel, VALUE_MODEL } from './valuefunc';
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
import { decideMacroDirective } from './planner/macro';
import { actionSignature, buildPortfolioPolicies, generatePolicyPlan, makePolicyById } from './planner/policy';
import {
  createSearchSnapshot,
  evaluateBeamNode,
  extractNodeValueFeatures,
  rescueOrRefinePlan,
  runMultiTurnBeam,
  verifyPlanMultiSeed,
} from './planner/search';
import {
  DEFAULT_ITEM_LOOKUP,
  type BeamNode,
  type DirectPhase,
  type DirectPlanOptions,
  type DirectPlanResult,
  type MacroDirectiveKind,
  type MultiSeedEval,
  type TacticalPolicy,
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

export function planDirectTurn(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult {
  const items = options.items ?? DEFAULT_ITEM_LOOKUP;
  const verifySafety = options.verifySafety ?? true;
  const terrain = mapTerrain ?? new Uint8Array(bs.width * bs.height);

  const baseWork = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
  const { ai, controllable } = baseWork;
  const ourSlots = getActableOurs(ai, controllable);
  const enemySlots = getAliveEnemies(ai);

  if (ourSlots.length === 0) {
    return {
      actions: [],
      phase: 'COMBAT',
      expectedExp: 0,
      sandbagSlot: NONE,
      summary: '[직접지휘] 행동 가능 부대 없음',
    };
  }

  const ctx = buildBattleContext(bs, baseWork, options);

  // Compute exact exit reachability
  let escapeMap: Uint16Array | null = null;
  let leaderDistToEscape = 0xffff;
  let escapeTurnsNeeded = 999;
  if (ctx.escapeCoords.length > 0 && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field) {
    const lu = ai.units[ctx.leaderSlot];
    escapeMap = distanceMapTo(ai, ctx.escapeCoords, lu, false);
    leaderDistToEscape = escapeMap[lu.y * ai.width + lu.x];
    const lMove = Math.max(2, movePoints(ai.officers[lu.officer], ai.items));
    if (leaderDistToEscape < 0xffff) escapeTurnsNeeded = Math.ceil(leaderDistToEscape / lMove);
  }
  const escapeReachable = leaderDistToEscape < 0xffff && escapeTurnsNeeded <= Math.max(1, ctx.remTurns);

  const policies = buildPortfolioPolicies(ctx, enemySlots.length, ourSlots.length);
  const baseThreat = computeEnemyThreatMaps(ai, enemySlots);

  // Shared objective progress distance map
  let progressMap: Uint16Array | null = null;
  if (ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field) {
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
  } else if (enemySlots.length > 0) {
    const mt = CLASS_MOVE_TYPE[ai.officers[ai.units[ourSlots[0]].officer]?.cls ?? 0] ?? 0;
    const goals: [number, number][] = enemySlots.map((es) => [ai.units[es].x, ai.units[es].y]);
    progressMap = distanceMapTo(ai, goals, mt, false);
    if (progressMap[ai.units[ourSlots[0]].y * ai.width + ai.units[ourSlots[0]].x] === 0xffff) {
      progressMap = distanceMapTo(ai, goals, mt, true);
    }
  }

  interface RootEntry {
    policy: TacticalPolicy;
    actions: DirectAction[];
    expectedExp: number;
    sandbagSlot: number;
    beamLeaf?: BeamNode;
    rawMcEval?: MultiSeedEval;
    finalEval?: MultiSeedEval;
  }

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
      actions: [],
      phase: 'COMBAT',
      expectedExp: 0,
      sandbagSlot: NONE,
      summary: '[직접지휘] 계획 없음',
    };
  }

  if (!verifySafety || enemySlots.length === 0) {
    if (ctx.preferredVictory === 'exit' && escapeReachable) {
      const escPol = makePolicyById('ESCAPE', ctx, enemySlots.length, ourSlots.length);
      const escPlan = generatePolicyPlan(baseWork, ctx, escPol, baseThreat);
      if (escPlan.actions.length > 0) {
        return {
          actions: escPlan.actions,
          phase: escPol.phase,
          expectedExp: Math.round(escPlan.expectedExp),
          sandbagSlot: NONE,
          summary: `[직접지휘·${escPol.label}] ${escPlan.actions.length}부대 · 예상 +${Math.round(escPlan.expectedExp)} EXP`,
        };
      }
    }
    const chosen = entries[0];
    return {
      actions: chosen.actions,
      phase: chosen.policy.phase,
      expectedExp: Math.round(chosen.expectedExp),
      sandbagSlot: chosen.sandbagSlot,
      summary: `[직접지휘·${chosen.policy.label}] ${chosen.actions.length}부대 · 예상 +${Math.round(chosen.expectedExp)} EXP`,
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
  const totalUnits = ourSlots.length + enemySlots.length;
  const searchDepth = Math.min(totalUnits <= 22 ? 4 : 3, Math.max(2, ctx.remTurns));
  const beamWidth = 4;

  // Stage 1: True 3-4 Turn (6-8 Ply) Real-Engine Beam Search on all combat roots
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
      (n.enemiesKilled > 0 || n.enemyHpBarsRemoved > 0.05 || n.weightedExpGained >= 4 || n.combatProgress > 0),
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
        ourSlots.length <= 3 &&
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
  if (escapeCommitted && ctx.escapeCoords.length > 0) {
    const escPol = makePolicyById('ESCAPE', ctx, enemySlots.length, ourSlots.length);
    const escPlan = generatePolicyPlan(baseWork, ctx, escPol, baseThreat);
    if (escPlan.actions.length > 0) {
      const escEntry: RootEntry = {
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

  // Stage 2: 5-Seed Monte Carlo Verification on Top 3 Turn-1 finalists
  // (+4 adaptive extra seeds whenever VIP dips <45% HP to catch rare crit/variance Game Overs!)
  entries.sort((a, b) => (b.beamLeaf?.score ?? -1e12) - (a.beamLeaf?.score ?? -1e12));
  const finalists = entries.slice(0, Math.min(3, entries.length));
  const verifyTurns = Math.min(2, searchDepth);
  const cliffSeeds = [
    ...fullSeeds,
    161803 + bs.turn * 47,
    577215 + bs.turn * 107,
    867530 + bs.turn * 71,
    919191 + bs.turn * 193,
  ];

  for (const f of finalists) {
    const chain = f.beamLeaf?.policyChain ?? [f.policy.id];
    let mc = verifyPlanMultiSeed(
      baseWork,
      f.actions,
      chain,
      ctx,
      snap,
      fullSeeds,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
    );
    if (mc.vipDeadCount === 0 && mc.vipMinHpRatio < 0.45) {
      mc = verifyPlanMultiSeed(
        baseWork,
        f.actions,
        chain,
        ctx,
        snap,
        cliffSeeds,
        verifyTurns,
        progressMap,
        escapeMap,
        allowEarlyWin,
        escapeCommitted,
        bossRushDirective,
        escapeTurnsNeeded,
      );
    }
    // Blend 4-turn strategic beam score with Monte Carlo worst-case safety!
    const beamSc = f.beamLeaf?.score ?? mc.score;
    const blended =
      mc.vipDeadCount > 0
        ? mc.score
        : (f.beamLeaf?.vipDeadTurn ?? 0) > 0
          ? mc.score - 2_000_000
          : beamSc * 0.55 + mc.score * 0.45;
    f.rawMcEval = mc;
    f.finalEval = { ...mc, score: blended };
  }
  finalists.sort((a, b) => (b.finalEval?.score ?? -1e12) - (a.finalEval?.score ?? -1e12));
  let winner = finalists[0];

  // Stage 3: Per-Unit 5-9 Seed Emergency Rescue or Policy-Crossover Coordinate Descent
  const wEval = winner.finalEval!;
  const winChain = winner.beamLeaf?.policyChain ?? [winner.policy.id];
  const needsRescueOrRefine =
    wEval.vipDeadCount > 0 ||
    wEval.vipMinHpRatio < 0.35 ||
    (wEval.maxAllyDeaths > 0 && wEval.wonRate < 1 && !winner.policy.allowRiskyFinish) ||
    (wEval.wonRate < 1 && !winner.policy.escapeMode && !winner.policy.farmMode);
  if (needsRescueOrRefine) {
    const rescueSeeds = wEval.vipDeadCount > 0 || wEval.vipMinHpRatio < 0.45 ? cliffSeeds : fullSeeds;
    const portfolioPlans = entries.map((e) => e.actions);
    const refined = rescueOrRefinePlan(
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
        if (refined.evalRes.score > wEval.score) {
          winner = {
            ...winner,
            actions: refined.actions,
            finalEval: refined.evalRes,
          };
        }
      } else if (refined.evalRes.vipDeadCount === 0) {
        // Anti-myopia CRN gate: compare winner vs refined on the EXACT same 3-4 turn beam RNG!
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
