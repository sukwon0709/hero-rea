// Iterative-deepening multi-turn lookahead search (Stage A macros -> Stage B ascent -> Depth 2/3/4 -> LNS -> 17-seed shootout).

import {
  buildTacticalMap,
  classReach,
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_FARMING_PARAMS,
  DEFAULT_STRATEGY,
  hasMpOverflowRisk,
  minEnemyDist,
  MODE_ATTACK,
  MODE_HOLD,
  MODE_MOVE,
  MODE_MOVE_ONLY,
  reachableCells,
  resolveStrategy,
  type BattleState,
  type BattleUnit,
  type ItemAction,
  type Order,
  type Strategy,
  type TacticAction,
} from '../commander';
import { castableTactics, Rng } from '../engine/battle/rules';
import { CLASS_BAND, CLASS_SORCERER, CLASS_SUPPLY, NONE, UnitFlag } from '../engine/battle/types';
import { isEventDeferred } from '../stageintel';
import { sequentialBeamSearch } from './beam';
import { unitItemChoices, unitOrderChoices, unitTacticChoices } from './candidates';
import { buildMacroPlans } from './macros';
import { evaluateCandidate } from './rollout';
import {
  augmentPlannerActions,
  BATTLE_PHASE_LABEL,
  buildSnapshot,
  classifyBattlePhase,
  clonePlan,
  compareRollout,
  compareRolloutTiers,
  computeDynamicFinishTurns,
  computeExitDistMap,
  DEFAULT_DEEP_SEEDS,
  DEFAULT_FAST_SEEDS,
  DEFAULT_ULTRA_SEEDS,
  DEFAULT_VERIFY_SEEDS,
  dist,
  findPriorityWoundedAlly,
  isBetterRollout,
  makeRolloutSummary,
  needsExp,
  nowMs,
  planKey,
  ratio,
  safeOrders,
  squadRearCentroid,
  type BattlePhase,
  type CandidatePlan,
  type PlannerOptions,
  type PlanResult,
  type RolloutSummary,
} from './snapshot';

/**
 * Real-time multi-turn lookahead planner.
 * Runs iterative deepening (1 -> 2 -> 3 -> 4 full turns = 2 -> 4 -> 6 -> 8 ply) within `budgetMs`
 * (or deterministic `maxEvaluations`) using the exact battle engine, 5-tier lexicographic evaluation,
 * sequential actionOrder beam search, 2-unit joint pair coordination, Anytime multi-unit LNS, and
 * up to 17-seed risk-averse verification.
 */
export function planTurn(
  s: BattleState,
  terrain: Uint8Array | null,
  baseStrategy: Strategy = DEFAULT_STRATEGY,
  opts: PlannerOptions = {},
): PlanResult {
  const t0 = nowMs();
  const maxEvals =
    opts.maxEvaluations !== undefined && Number.isFinite(opts.maxEvaluations) && opts.maxEvaluations > 0
      ? Math.max(10, Math.floor(opts.maxEvaluations))
      : undefined;
  const budgetMs = Math.max(20, Math.min(opts.budgetMs ?? 4500, 30000));
  const deadline = maxEvals !== undefined ? Infinity : t0 + budgetMs;
  const maxDepth = Math.max(1, Math.min(4, opts.maxDepth ?? (budgetMs >= 8000 ? 4 : 3)));
  const fastSeeds = opts.fastSeeds ?? DEFAULT_FAST_SEEDS;
  const deepSeeds = opts.deepSeeds ?? DEFAULT_DEEP_SEEDS;
  const ultraSeeds = opts.deepSeeds ?? (budgetMs >= 8000 ? DEFAULT_ULTRA_SEEDS : deepSeeds);
  const beamWidth = Math.max(1, Math.min(4, opts.beamWidth ?? (budgetMs >= 12000 ? 4 : budgetMs >= 4000 ? 3 : 2)));
  const variant = Math.max(0, Math.floor(opts.portfolioVariant ?? 0));

  const st = resolveStrategy(s, baseStrategy).strategy;
  const baseOrders = decide(s, terrain, baseStrategy);
  const baseActions = decideActions(s, baseStrategy, baseOrders).filter((a) => {
    const u = s.bySlot.get(a.slot);
    return !u || !hasMpOverflowRisk(u);
  });
  const baseItemActions = decideItemActions(s, baseOrders, baseActions);

  if (!s.ours.length || !s.enemies.length) {
    let orders = baseOrders;
    if (s.ours.length && !s.enemies.length && opts.stageIntel) {
      const sw = opts.stageIntel.mapSwitches?.[0];
      const ex = opts.stageIntel.exits?.[0];
      const amb = opts.stageIntel.ambushes?.find((a) => a.kind === 'area');
      const goal = sw
        ? { officer: sw.officer, x1: sw.x1, y1: sw.y1, x2: sw.x2, y2: sw.y2, label: '적교·성문 개방 이동' }
        : ex
          ? { officer: ex.officer, x1: ex.x1, y1: ex.y1, x2: ex.x2, y2: ex.y2, label: '탈출 지점 이동' }
          : amb
            ? { officer: amb.officer, x1: amb.x1, y1: amb.y1, x2: amb.x2, y2: amb.y2, label: '후속 전장 진입' }
            : null;
      if (goal) {
        const terr0 = terrain && terrain.length >= s.width * s.height ? terrain : new Uint8Array(s.width * s.height);
        const occ0 = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
        const claimed0 = new Set<number>();
        const gx = Math.floor((goal.x1 + goal.x2) / 2);
        const gy = Math.floor((goal.y1 + goal.y2) / 2);
        orders = s.ours.map((u) => {
          if (goal.officer !== 0x400 && goal.officer !== u.officer) {
            return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 대기` };
          }
          const dMap = computeExitDistMap(s.width, s.height, terr0, u.cls, [goal]);
          const cells = reachableCells(u, s, terr0, occ0, claimed0);
          const pick = cells.reduce((best, c) => {
            const cCost = dMap[c.idx];
            const bCost = dMap[best.idx];
            if (cCost !== bCost) return cCost < bCost ? c : best;
            return dist(c, { x: gx, y: gy }) < dist(best, { x: gx, y: gy }) ? c : best;
          });
          claimed0.add(pick.idx);
          const stalled = pick.x === u.x && pick.y === u.y && dMap[pick.idx] > 0;
          const tx = stalled ? gx : pick.x;
          const ty = stalled ? gy : pick.y;
          return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx, ty, text: `${u.name}: ${goal.label} (${tx},${ty})` };
        });
      }
    }
    const empty = makeRolloutSummary();
    return {
      orders,
      actions: baseActions,
      itemActions: baseItemActions,
      preMoves: [],
      depthReached: 0,
      evaluated: 0,
      elapsedMs: 0,
      best: empty,
      baseline: empty,
      reason: '전투 종료 또는 후속 구역 진입',
      phase: 'FINISH',
    };
  }

  const snap = buildSnapshot(s, terrain, opts.items, opts.stageIntel ?? null, opts.priorityOfficers);
  const tmap = buildTacticalMap(s, snap.terrain, { exactReach: true, items: snap.items });
  const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
  const fp = { ...DEFAULT_FARMING_PARAMS, ...(st.farmingParams ?? {}) };
  const remaining = snap.turnLimit > 0 ? snap.turnLimit - (s.turn + 1) : Infinity;
  const hasFarmResPlan =
    (snap.initHasBand && snap.initFarmableBandPotential > 0) ||
    (snap.initPlayerCount >= 2 && snap.initFarmableMp >= 4) ||
    snap.initChipFarmReady;
  const dynFinish = computeDynamicFinishTurns(
    snap.initCmdDist,
    snap.initMinCmdDist,
    snap.turnLimit,
    fp.finishTurns,
    snap.bossOnRecovery,
    snap.hasAreaAmbush,
    (snap.initEnemyCount <= 1 || snap.initIsolatedRecBoss) && !snap.hasFutureTurnAmbush,
    snap.initCmdHpRatio,
    snap.initFighterCount,
    hasFarmResPlan,
    snap.bossDuelDist,
    snap.victorySlot === NONE && opts.stageIntel?.routVictoryOnly ? snap.initEnemyCount : 0,
    snap.staticDefenders,
  );
  const inFinish = !st.farming || remaining <= dynFinish || !s.ours.some(needsExp);
  const bossNotSpawnedYet = Boolean(
    opts.stageIntel && opts.stageIntel.victoryOfficer !== null && !opts.stageIntel.routVictoryOnly && snap.victorySlot === NONE,
  );
  const safeFarmWindow =
    Boolean(st.farming) &&
    !inFinish &&
    !bossNotSpawnedYet &&
    hasFarmResPlan &&
    !snap.hasFutureTurnAmbush &&
    !snap.imminentReinforcement &&
    !(snap.stageIntel?.mapSwitches?.length) &&
    snap.initEnemyCount <= (snap.initIsolatedRecBoss ? 5 : snap.initTwoEnemySandbag ? 2 : fp.spareEnemies) &&
    (snap.staticDefenders || snap.initPlayerCount >= 3);
  const phase: BattlePhase = classifyBattlePhase(snap, st, inFinish, safeFarmWindow);

  const cacheByKey = new Map<number, Map<string, RolloutSummary>>();
  const lethalByKey = new Map<number, Set<string>>();
  let evaluated = 0;

  const stageCap = (frac: number) => (maxEvals !== undefined ? Math.max(1, Math.floor(maxEvals * frac)) : Infinity);
  const overBudget = (untilMs: number, evalCap = maxEvals ?? Infinity): boolean =>
    maxEvals !== undefined ? evaluated >= Math.min(maxEvals, evalCap) : nowMs() >= untilMs;

  const LETHAL_ABORT_SUMMARY = makeRolloutSummary({
    score: -1_500_000,
    avgScore: -1_500_000,
    worstScore: -1_500_000,
    leaderDeathRate: 1,
    worstLeaderMinHpRatio: 0,
    avgLeaderMinHpRatio: 0,
  });

  const evalMemo = (
    plan: CandidatePlan,
    depth: number,
    seeds: number[],
    abortOnLeaderDeath = false,
  ): RolloutSummary => {
    const key = depth * 100 + seeds.length;
    let m = cacheByKey.get(key);
    if (!m) {
      m = new Map();
      cacheByKey.set(key, m);
    }
    const sig = planKey(plan);
    const hit = m.get(sig);
    if (hit) return hit;
    if (abortOnLeaderDeath && lethalByKey.get(key)?.has(sig)) return LETHAL_ABORT_SUMMARY;
    const res = evaluateCandidate(snap, plan, st, depth, seeds, abortOnLeaderDeath);
    if (abortOnLeaderDeath && res.leaderDeathRate === 1 && seeds.length > 1) {
      let ls = lethalByKey.get(key);
      if (!ls) {
        ls = new Set();
        lethalByKey.set(key, ls);
      }
      ls.add(sig);
    } else {
      m.set(sig, res);
    }
    evaluated++;
    return res;
  };

  const basePlan: CandidatePlan = {
    label: '기본 전략',
    orders: safeOrders(s, baseOrders, snap.terrain),
    actions: baseActions,
    itemActions: baseItemActions,
    preMoves: [],
  };
  const baseEval1 = evalMemo(basePlan, 1, fastSeeds);

  // Stage A: Screen diverse macro plans at Depth 1 (2 ply), reserving budget for Stage B coordinate ascent
  const macros = buildMacroPlans(
    s,
    snap.terrain,
    tmap,
    st,
    snap.staticDefenders,
    inFinish,
    snap.stageIntel,
    snap.victorySlot,
    snap.vipSlot,
    snap.exitDistMap,
    snap.exitTarget,
    inFinish ? (snap.cmdDistMap ?? snap.routDistMap) : snap.cmdDistMap,
  );
  const scored: { plan: CandidatePlan; eval: RolloutSummary; sig: string }[] = [];
  const seenSig = new Set<string>();

  const record = (plan: CandidatePlan, ev: RolloutSummary) => {
    const sig = planKey(plan);
    if (!seenSig.has(sig)) {
      seenSig.add(sig);
      scored.push({ plan: clonePlan(plan), eval: ev, sig });
    }
  };
  record(basePlan, baseEval1);

  const stageADeadline = t0 + Math.max(45, budgetMs * 0.55);
  const stageAEvalCap = stageCap(0.45);
  const seenMacroSig = new Set<string>([planKey(basePlan)]);
  let evaluatedMacros = 0;
  for (let mi = 0; mi < macros.length; mi++) {
    const p = macros[mi];
    const mSig = planKey(p);
    if (seenMacroSig.has(mSig)) continue;
    seenMacroSig.add(mSig);
    if (overBudget(deadline) || (evaluatedMacros >= 8 && overBudget(stageADeadline, stageAEvalCap))) break;
    const ev = evalMemo(p, 1, fastSeeds);
    record(p, ev);
    evaluatedMacros++;
  }
  scored.sort((a, b) => compareRollout(b.eval, a.eval));

  // Prioritize units by impact: 유비/VIP first, lethally-exposed/wounded frontliners, active duelists/persuaders, then closest fighters.
  const duelistOfficers = new Set([
    ...(snap.stageIntel?.duels ?? []).map((d) => d.actorOfficer),
    ...(snap.stageIntel?.adjEvents ?? []).map((e) => e.actorOfficer),
  ]);
  const unitDanger = new Map<number, number>();
  for (const u of s.ours) {
    const inc = tmap.incomingDamageAt(u, u.x, u.y, u.y * s.width + u.x);
    unitDanger.set(u.slot, inc / Math.max(1, u.troops) + Math.max(0, 0.75 - ratio(u)) * 1.4);
  }
  const unitPriority = s.ours.slice().sort((a, b) => {
    if (a.slot === s.leader) return -1;
    if (b.slot === s.leader) return 1;
    if (a.slot === snap.vipSlot) return -1;
    if (b.slot === snap.vipSlot) return 1;
    const aDang = unitDanger.get(a.slot) ?? 0;
    const bDang = unitDanger.get(b.slot) ?? 0;
    const aCrit = aDang >= 0.75 ? 1 : 0;
    const bCrit = bDang >= 0.75 ? 1 : 0;
    if (aCrit !== bCrit) return bCrit - aCrit;
    if (aCrit && bCrit && Math.abs(aDang - bDang) > 0.15) return bDang - aDang;
    const aDuel = duelistOfficers.has(a.officer) ? 1 : 0;
    const bDuel = duelistOfficers.has(b.officer) ? 1 : 0;
    if (aDuel !== bDuel) return bDuel - aDuel;
    const aPin = snap.prioritySet.has(a.officer) ? 1 : 0;
    const bPin = snap.prioritySet.has(b.officer) ? 1 : 0;
    if (aPin !== bPin) return bPin - aPin;
    const ar = ratio(a);
    const br = ratio(b);
    if (Math.abs(ar - br) > 0.2) return ar - br;
    return minEnemyDist(s, a) - minEnemyDist(s, b);
  });

  // Precompute per-unit order & item candidates ONCE per planTurn (eliminates 80%+ redundant reachableCells/tmap scans across sweeps, pairs & LNS!)
  const cachedOrderChoices = new Map<number, Order[]>();
  const cachedItemChoices = new Map<number, (ItemAction | null)[]>();
  const orderKey = (o: Order) => `${o.mode}:${o.target}:${o.tx},${o.ty}`;
  const getOrderChoices = (u: BattleUnit, curOrder: Order): Order[] => {
    let baseList = cachedOrderChoices.get(u.slot);
    if (!baseList) {
      baseList = unitOrderChoices(
        s,
        u,
        snap.terrain,
        tmap,
        curOrder,
        occupied,
        snap.stageIntel,
        snap.victorySlot,
        inFinish,
        Boolean(st.farming),
        snap.vipSlot,
        snap.exitDistMap,
        snap.exitTarget,
        inFinish ? (snap.cmdDistMap ?? snap.routDistMap) : snap.cmdDistMap,
      );
      cachedOrderChoices.set(u.slot, baseList);
      return baseList;
    }
    const curKey = orderKey(curOrder);
    if (baseList.length > 0 && orderKey(baseList[0]) === curKey) return baseList;
    const out: Order[] = [curOrder];
    for (const o of baseList) {
      if (orderKey(o) !== curKey) out.push(o);
    }
    return out;
  };
  const getItemChoices = (u: BattleUnit): (ItemAction | null)[] => {
    let list = cachedItemChoices.get(u.slot);
    if (!list) {
      list = unitItemChoices(s, u, snap.vipSlot, tmap, snap.terrain, Boolean(st.farming), inFinish);
      cachedItemChoices.set(u.slot, list);
    }
    return list;
  };

  // Stage A2: Sequential actionOrder Beam Search (synthesizes coordinated multi-unit tile handoffs & kill chains
  // in exact MAIN.EXE 1cb6:3e12 execution order before Stage B coordinate ascent)
  const stageA2Allowed =
    s.ours.length >= 2 &&
    (maxEvals !== undefined || (budgetMs >= 210 && nowMs() < t0 + budgetMs * 0.45)) &&
    !overBudget(deadline - 30, stageCap(0.45));
  if (stageA2Allowed) {
    const seqWidth = maxEvals !== undefined ? 3 : budgetMs >= 4000 ? 6 : budgetMs >= 1000 ? 4 : 2;
    const seqBranch = maxEvals !== undefined ? 3 : budgetMs >= 4000 ? 4 : 3;
    const seqSliceMs = budgetMs >= 4000 ? 45 : budgetMs >= 1000 ? 22 : 10;
    const seqUntilMs = maxEvals !== undefined ? Infinity : Math.min(deadline - 30, nowMs() + seqSliceMs);
    const seqSeed = fastSeeds[variant % fastSeeds.length] ?? 11;
    const beamPlans = sequentialBeamSearch(
      s,
      snap,
      tmap,
      st,
      phase,
      basePlan.orders,
      getOrderChoices,
      (u, standOrder) => unitTacticChoices(s, u, standOrder, st, snap.terrain, snap.items, snap.vipSlot, inFinish),
      getItemChoices,
      {
        beamWidth: seqWidth,
        maxBranchPerUnit: seqBranch,
        seed: seqSeed,
        untilMs: seqUntilMs,
        variant,
      },
    );
    const maxEvalBeam = Math.min(beamPlans.length, maxEvals !== undefined ? 3 : budgetMs >= 4000 ? 5 : 2);
    for (let bi = 0; bi < maxEvalBeam; bi++) {
      if (overBudget(deadline - 20, stageCap(0.48))) break;
      const bp = beamPlans[bi];
      const bSig = planKey(bp);
      if (seenSig.has(bSig)) continue;
      const ev = evalMemo(bp, 1, fastSeeds);
      record(bp, ev);
    }
    scored.sort((a, b) => compareRollout(b.eval, a.eval));
  }

  // Guaranteed-diversity promotion for Depth 2/3/4: keeps top-score candidates AND reserves 1 slot for the
  // safest zero-death leader/VIP plan whenever the top plan shows any leader/VIP risk, so Depth-1 myopic
  // plans never crowd out safe retreats before Depth 2/3 can spot multi-turn lethal traps!
  const selectDiverseTopK = <T extends { plan: CandidatePlan; eval: RolloutSummary }>(
    pool: T[],
    k: number,
  ): T[] => {
    const out: T[] = [];
    const used = new Set<string>();
    const addItem = (item: T | undefined) => {
      if (!item) return;
      const sig = planKey(item.plan);
      if (used.has(sig)) return;
      used.add(sig);
      out.push(item);
    };
    const top = pool[0];
    const topLeaderAtRisk = Boolean(top && (top.eval.leaderDeathRate > 0 || top.eval.worstLeaderMinHpRatio < 0.55));
    const needsSafetyReserve = k >= 4 && topLeaderAtRisk;
    const coreCount = needsSafetyReserve ? k - 1 : k;
    for (const item of pool) {
      if (out.length >= coreCount) break;
      addItem(item);
    }
    if (needsSafetyReserve) {
      let safest: T | undefined;
      let safestKey = -Infinity;
      for (const item of pool) {
        if (item.eval.leaderDeathRate > 0) continue;
        const sig = planKey(item.plan);
        if (used.has(sig)) continue;
        const key = topLeaderAtRisk
          ? item.eval.worstLeaderMinHpRatio * 100_000 - item.eval.avgAllyDeaths * 120_000 - item.eval.avgAllyDmg * 4 + item.eval.score * 0.1
          : item.eval.worstLeaderMinHpRatio * 40_000 - item.eval.avgAllyDeaths * 80_000 - item.eval.avgAllyDmg * 12 + item.eval.score * 0.4;
        if (key > safestKey) {
          safestKey = key;
          safest = item;
        }
      }
      addItem(safest);
    }
    for (const item of pool) {
      if (out.length >= k) break;
      addItem(item);
    }
    return out;
  };

  // Coordinate ascent helper at a given depth/seeds (orders + tactics + items)
  const refinePlan = (
    start: { plan: CandidatePlan; eval: RolloutSummary },
    depth: number,
    seeds: number[],
    units: BattleUnit[],
    untilMs: number,
    maxSweeps: number,
    evalCap = maxEvals ?? Infinity,
  ): { plan: CandidatePlan; eval: RolloutSummary } => {
    let curPlan = clonePlan(start.plan);
    let curEval = start.eval;

    for (let sweep = 0; sweep < maxSweeps; sweep++) {
      let improved = false;
      for (const u of units) {
        if (overBudget(untilMs, evalCap)) return { plan: curPlan, eval: curEval };
        const idx = curPlan.orders.findIndex((o) => o.slot === u.slot);
        if (idx < 0) continue;

        const choices = getOrderChoices(u, curPlan.orders[idx]);
        for (const ch of choices) {
          if (overBudget(untilMs, evalCap)) return { plan: curPlan, eval: curEval };
          const trial = clonePlan(curPlan);
          trial.orders[idx] = ch;
          if (ch.mode === MODE_MOVE_ONLY) {
            trial.actions = trial.actions.filter((a) => a.slot !== u.slot);
          }
          const ev = evalMemo(trial, depth, seeds, curEval.leaderDeathRate === 0);
          const passiveToActiveTie =
            (curPlan.orders[idx].mode === MODE_HOLD || curPlan.orders[idx].mode === MODE_MOVE_ONLY) &&
            (ch.mode === MODE_MOVE || ch.mode === MODE_ATTACK) &&
            u.slot !== s.leader &&
            u.slot !== snap.vipSlot &&
            u.cls !== CLASS_BAND &&
            u.cls !== CLASS_SUPPLY &&
            ratio(u) >= 0.45 &&
            compareRolloutTiers(ev, curEval) === 0 &&
            ev.score >= curEval.score;
          if (isBetterRollout(ev, curEval, 5) || passiveToActiveTie) {
            curPlan = trial;
            curEval = ev;
            improved = true;
          }
        }

        // Standing direct tactic action choices (also compare staying put to cast heal/cure against MODE_MOVE_ONLY!)
        const standOrder =
          curPlan.orders[idx].mode === MODE_MOVE_ONLY
            ? { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 현위치 책략 시전` }
            : curPlan.orders[idx];
        const tacChoices = unitTacticChoices(s, u, standOrder, st, snap.terrain, snap.items, snap.vipSlot, inFinish);
        if (tacChoices.length > 1) {
          for (const tac of tacChoices) {
            if (overBudget(untilMs, evalCap)) return { plan: curPlan, eval: curEval };
            const trial = clonePlan(curPlan);
            trial.actions = trial.actions.filter((a) => a.slot !== u.slot);
            if (tac) {
              if (trial.orders[idx].mode === MODE_MOVE_ONLY) trial.orders[idx] = standOrder;
              trial.actions.push(tac);
              trial.itemActions = trial.itemActions.filter((ia) => ia.slot !== u.slot);
            }
            const ev = evalMemo(trial, depth, seeds, curEval.leaderDeathRate === 0);
            if (isBetterRollout(ev, curEval, 5)) {
              curPlan = trial;
              curEval = ev;
              improved = true;
            }
          }
        }

        // Standing healing & non-lethal tactic-book item choices (strictly Classic DOS pure-DGROUP, preMoves=[])
        const itemChoices = getItemChoices(u);
        if (itemChoices.length > 1) {
          for (const ia of itemChoices) {
            if (overBudget(untilMs, evalCap)) return { plan: curPlan, eval: curEval };
            const trial = clonePlan(curPlan);
            trial.itemActions = trial.itemActions.filter((x) => x.slot !== u.slot);
            if (ia) {
              trial.itemActions.push(ia);
              trial.actions = trial.actions.filter((a) => a.slot !== u.slot);
            }
            const ev = evalMemo(trial, depth, seeds, curEval.leaderDeathRate === 0);
            if (isBetterRollout(ev, curEval, 5)) {
              curPlan = trial;
              curEval = ev;
              improved = true;
            }
          }
        }
      }
      if (!improved) break;
    }
    return { plan: curPlan, eval: curEval };
  };

  // 2-unit joint pair coordination
  type UnitMove = { order: Order; tactic: TacticAction | null; item: ItemAction | null };
  const topUnitMoves = (plan: CandidatePlan, u: BattleUnit, maxMoves: number): UnitMove[] => {
    const idx = plan.orders.findIndex((o) => o.slot === u.slot);
    if (idx < 0) return [];
    const curOrder = plan.orders[idx];
    const curTac = plan.actions.find((a) => a.slot === u.slot) ?? null;
    const curItem = plan.itemActions.find((ia) => ia.slot === u.slot) ?? null;
    const moves: UnitMove[] = [{ order: curOrder, tactic: curTac, item: curItem }];
    const orderChoices = getOrderChoices(u, curOrder);
    for (const o of orderChoices.slice(1, maxMoves)) {
      moves.push({ order: o, tactic: o.mode === MODE_MOVE_ONLY ? null : curTac, item: curItem });
    }
    const tacChoices = unitTacticChoices(s, u, curOrder, st, snap.terrain, snap.items, snap.vipSlot, inFinish);
    for (const t of tacChoices.slice(1, 3)) {
      if (t) moves.push({ order: curOrder, tactic: t, item: null });
    }
    const itemChoices = getItemChoices(u);
    for (const ia of itemChoices.slice(1, 2)) {
      if (ia) moves.push({ order: curOrder, tactic: null, item: ia });
    }
    return moves.slice(0, maxMoves);
  };

  const applyUnitMove = (trial: CandidatePlan, u: BattleUnit, m: UnitMove): boolean => {
    const idx = trial.orders.findIndex((o) => o.slot === u.slot);
    if (idx < 0) return false;
    trial.orders[idx] = m.order;
    trial.actions = trial.actions.filter((x) => x.slot !== u.slot);
    if (m.tactic) trial.actions.push(m.tactic);
    trial.itemActions = trial.itemActions.filter((x) => x.slot !== u.slot);
    if (m.item) trial.itemActions.push(m.item);
    return true;
  };

  const refinePairs = (
    start: { plan: CandidatePlan; eval: RolloutSummary },
    depth: number,
    screenSeeds: number[],
    verifySeeds: number[],
    units: BattleUnit[],
    untilMs: number,
    evalCap = maxEvals ?? Infinity,
  ): { plan: CandidatePlan; eval: RolloutSummary } => {
    let curPlan = clonePlan(start.plan);
    let curEval = start.eval;
    const pairCap = budgetMs >= 4000 ? 5 : 3;
    const picked = units.slice(0, Math.min(pairCap, units.length));
    const moveCap = picked.length >= 4 ? 4 : 5;
    for (let i = 0; i < picked.length; i++) {
      for (let j = i + 1; j < picked.length; j++) {
        if (overBudget(untilMs, evalCap)) return { plan: curPlan, eval: curEval };
        const u1 = picked[i];
        const u2 = picked[j];
        const m1s = topUnitMoves(curPlan, u1, moveCap);
        const m2s = topUnitMoves(curPlan, u2, moveCap);
        const baseScreen = evalMemo(curPlan, depth, screenSeeds);
        let bestPairPlan: CandidatePlan | null = null;
        let bestPairScreen = baseScreen;

        for (let a = 1; a < m1s.length; a++) {
          for (let b = 1; b < m2s.length; b++) {
            if (overBudget(untilMs, evalCap)) break;
            const trial = clonePlan(curPlan);
            if (!applyUnitMove(trial, u1, m1s[a])) continue;
            if (!applyUnitMove(trial, u2, m2s[b])) continue;
            const sc = evalMemo(trial, depth, screenSeeds, curEval.leaderDeathRate === 0);
            if (isBetterRollout(sc, bestPairScreen, 20)) {
              bestPairScreen = sc;
              bestPairPlan = trial;
            }
          }
        }

        if (bestPairPlan && !overBudget(untilMs, evalCap)) {
          const verified = evalMemo(bestPairPlan, depth, verifySeeds, curEval.leaderDeathRate === 0);
          if (isBetterRollout(verified, curEval, 5)) {
            curPlan = bestPairPlan;
            curEval = verified;
          }
        }
      }
    }
    return { plan: curPlan, eval: curEval };
  };

  // Anytime Multi-Unit Large Neighborhood Search (LNS): escapes local optima by jointly perturbing 2..4 units!
  const refineLns = (
    start: { plan: CandidatePlan; eval: RolloutSummary },
    depth: number,
    verifySeeds: number[],
    untilMs: number,
    seedBase: number,
    evalCap = maxEvals ?? Infinity,
  ): { plan: CandidatePlan; eval: RolloutSummary } => {
    let curPlan = clonePlan(start.plan);
    let curEval = start.eval;
    if (unitPriority.length < 2) return { plan: curPlan, eval: curEval };

    const lnsRng = new Rng((seedBase * 1103 + s.turn * 97 + s.ours.length * 31 + 17) & 0x7fffffff);
    const movePool = new Map<number, UnitMove[]>();
    const rebuildPool = (p: CandidatePlan) => {
      movePool.clear();
      for (const u of unitPriority) {
        movePool.set(u.slot, topUnitMoves(p, u, 8));
      }
    };
    rebuildPool(curPlan);

    const screenDepth = Math.min(2, depth);
    let curScreen = evalMemo(curPlan, screenDepth, fastSeeds);
    const maxIters = 180;
    const maxStaleIters = 45;
    let staleIters = 0;

    for (let iter = 0; iter < maxIters && staleIters < maxStaleIters && !overBudget(untilMs, evalCap); iter++) {
      staleIters++;
      // Pick 2..3 (or 4 on larger teams) distinct units to jointly perturb
      const k = Math.min(unitPriority.length, 2 + (iter % 3 === 2 && unitPriority.length >= 4 ? 2 : iter % 2));
      const chosen: BattleUnit[] = [];
      const usedIdx = new Set<number>();
      for (let t = 0; t < k; t++) {
        // Bias slightly toward higher-priority units while still covering the full squad
        const idx = t === 0 && iter % 2 === 0 ? lnsRng.rand(Math.min(3, unitPriority.length)) : lnsRng.rand(unitPriority.length);
        if (!usedIdx.has(idx)) {
          usedIdx.add(idx);
          chosen.push(unitPriority[idx]);
        }
      }
      if (chosen.length < 2) continue;

      const trial = clonePlan(curPlan);
      let ok = true;
      for (const u of chosen) {
        const ms = movePool.get(u.slot) ?? [];
        if (ms.length <= 1) continue;
        const pick = ms[1 + lnsRng.rand(ms.length - 1)];
        if (!applyUnitMove(trial, u, pick)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      const sc = evalMemo(trial, screenDepth, fastSeeds, curEval.leaderDeathRate === 0);
      const tierCmp = compareRolloutTiers(sc, curScreen);
      // Only promote to full-depth verification if it beats Tiers 1-3 or challenges current screen score within margin
      if ((tierCmp > 0 || (tierCmp === 0 && sc.score > curScreen.score - 1500)) && !overBudget(untilMs, evalCap)) {
        const verified = evalMemo(trial, depth, verifySeeds, curEval.leaderDeathRate === 0);
        if (isBetterRollout(verified, curEval, 5)) {
          curPlan = trial;
          curEval = verified;
          if (compareRollout(sc, curScreen) > 0) curScreen = sc;
          staleIters = 0;
          rebuildPool(curPlan);
        }
      }
    }
    return { plan: curPlan, eval: curEval };
  };

  // Stage B: Cooperative per-unit coordinate ascent on diversified top-beam plans
  const stageBShare = maxDepth >= 4 ? 0.25 : 0.42;
  const stageBDeadline = t0 + budgetMs * stageBShare;
  const stageBEvalCap = stageCap(maxDepth >= 4 ? 0.55 : 0.65);
  // Diversify initial beam ordering across portfolio workers (0 = best tier/score, 1 = EXP/event bias, 2 = safety bias, 3+ = rotated)
  const orderedForBeam = scored.slice();
  if (variant === 1) {
    orderedForBeam.sort((a, b) => {
      const t = compareRolloutTiers(b.eval, a.eval);
      if (t !== 0) return t;
      return b.eval.avgExp * 120 + b.eval.score - (a.eval.avgExp * 120 + a.eval.score);
    });
  } else if (variant === 2) {
    orderedForBeam.sort((a, b) => {
      const t = compareRolloutTiers(b.eval, a.eval);
      if (t !== 0) return t;
      return (
        b.eval.worstLeaderMinHpRatio * 40_000 -
        b.eval.avgAllyDeaths * 60_000 +
        b.eval.score -
        (a.eval.worstLeaderMinHpRatio * 40_000 - a.eval.avgAllyDeaths * 60_000 + a.eval.score)
      );
    });
  } else if (variant >= 3 && orderedForBeam.length > 2) {
    const shift = variant % Math.min(orderedForBeam.length, 6);
    const rotated = orderedForBeam.splice(0, shift);
    orderedForBeam.push(...rotated);
  }
  const beam = orderedForBeam.slice(0, beamWidth);
  for (const entry of beam) {
    if (overBudget(stageBDeadline, stageBEvalCap)) break;
    const refined = refinePlan(entry, 1, fastSeeds, unitPriority, stageBDeadline, 2, stageBEvalCap);
    record(refined.plan, refined.eval);
  }
  scored.sort((a, b) => compareRollout(b.eval, a.eval));

  let depthReached = 1;
  let bestPlan = scored[0].plan;
  let bestEval = scored[0].eval;
  let baselineEval = baseEval1;
  const finalists: { plan: CandidatePlan; eval: RolloutSummary }[] = [{ plan: clonePlan(bestPlan), eval: bestEval }];

  const pushFinalist = (plan: CandidatePlan, ev: RolloutSummary) => {
    const sig = planKey(plan);
    const existing = finalists.find((f) => planKey(f.plan) === sig);
    if (existing) {
      existing.eval = ev;
    } else {
      finalists.push({ plan: clonePlan(plan), eval: ev });
    }
  };

  interface DepthStageSpec {
    depth: number;
    seeds: number[];
    topCount: number;
    requireAll: boolean;
    includeBase: boolean;
    minMarginMs: number;
    evalReserveMs: number;
    ascentUntilMs: number;
    ascentUnits: BattleUnit[];
    ascentSweeps: number;
    evalCap: number;
    acceptEqualDiff: boolean;
    pairMinBudgetMs?: number;
    pairUntilMs?: number;
    baseReserveMs: number;
  }

  const runDepthStage = (
    pool: { plan: CandidatePlan; eval: RolloutSummary }[],
    spec: DepthStageSpec,
  ): { plan: CandidatePlan; eval: RolloutSummary }[] | null => {
    if (maxDepth < spec.depth || overBudget(deadline - spec.minMarginMs)) return null;
    const picked = selectDiverseTopK(pool, spec.topCount);
    if (spec.includeBase) {
      const baseSig = planKey(basePlan);
      if (!picked.some((e) => planKey(e.plan) === baseSig)) {
        picked.push({ plan: basePlan, eval: baseEval1 });
      }
      // Never let myopic Depth-1 scores prune multi-turn FARM_DRAIN, sandbag lure/keep, or crisis escape macros before Depth 2!
      const pinLabels = safeFarmWindow
        ? ['2099+ 전원 착즙 파밍 진형']
        : snap.initHasRecNonBoss
          ? ['회복 샌드백 보존 소탕', '2099+ 전원 착즙 파밍 진형']
          : snap.initLurableSandbag
            ? ['회복 지형 유인 착즙']
            : snap.stageIntel?.exits.length
              ? ['비상 탈출', '유비 긴급 탈출', '유비 안전 탈출']
              : [];
      for (const lbl of pinLabels) {
        const hit = scored.find((e) => e.plan.label.includes(lbl));
        if (hit && !picked.some((p) => planKey(p.plan) === hit.sig)) {
          picked.push({ plan: hit.plan, eval: hit.eval });
        }
      }
    }
    const results: { plan: CandidatePlan; eval: RolloutSummary }[] = [];
    for (const item of picked) {
      if (overBudget(deadline - spec.evalReserveMs)) break;
      results.push({ plan: item.plan, eval: evalMemo(item.plan, spec.depth, spec.seeds) });
    }
    if (!results.length || (spec.requireAll && results.length !== picked.length)) return null;

    results.sort((a, b) => compareRollout(b.eval, a.eval));
    depthReached = spec.depth;
    bestPlan = results[0].plan;
    bestEval = results[0].eval;
    finalists.length = 0;
    for (const r of selectDiverseTopK(results, 4)) pushFinalist(r.plan, r.eval);

    if (spec.includeBase) {
      baselineEval = evalMemo(basePlan, spec.depth, spec.seeds);
    }

    if (!overBudget(spec.ascentUntilMs, spec.evalCap)) {
      const refined = refinePlan(
        { plan: bestPlan, eval: bestEval },
        spec.depth,
        spec.seeds,
        spec.ascentUnits,
        spec.ascentUntilMs,
        spec.ascentSweeps,
        spec.evalCap,
      );
      const cmp = compareRollout(refined.eval, bestEval);
      if (cmp > 0 || (spec.acceptEqualDiff && cmp === 0 && planKey(refined.plan) !== planKey(bestPlan))) {
        bestPlan = refined.plan;
        bestEval = refined.eval;
        results.unshift(refined);
        pushFinalist(refined.plan, refined.eval);
      }
    }
    if (
      spec.pairMinBudgetMs !== undefined &&
      spec.pairUntilMs !== undefined &&
      budgetMs >= spec.pairMinBudgetMs &&
      unitPriority.length >= 2 &&
      !overBudget(spec.pairUntilMs, spec.evalCap)
    ) {
      const paired = refinePairs(
        { plan: bestPlan, eval: bestEval },
        spec.depth,
        fastSeeds,
        spec.seeds,
        unitPriority,
        spec.pairUntilMs,
        spec.evalCap,
      );
      if (compareRollout(paired.eval, bestEval) > 0) {
        bestPlan = paired.plan;
        bestEval = paired.eval;
        results.unshift(paired);
        pushFinalist(paired.plan, paired.eval);
      }
    }
    if (!spec.includeBase && !overBudget(deadline - spec.baseReserveMs)) {
      baselineEval = evalMemo(basePlan, spec.depth, spec.seeds);
    }
    return results;
  };

  // Stages C -> D -> E: Iterative Deepening Depth 2 -> Depth 3 -> Depth 4
  const stageD2Share = maxDepth >= 4 ? 0.48 : 0.72;
  const stageD2Deadline = t0 + budgetMs * stageD2Share;
  const d2Results = runDepthStage(scored, {
    depth: 2,
    seeds: deepSeeds,
    topCount: budgetMs >= 8000 ? 8 : 6,
    requireAll: false,
    includeBase: true,
    minMarginMs: 25,
    evalReserveMs: 0,
    ascentUntilMs: budgetMs >= 5000 ? t0 + budgetMs * (stageD2Share - 0.08) : stageD2Deadline,
    ascentUnits: unitPriority.slice(0, Math.min(budgetMs >= 8000 ? 6 : 5, unitPriority.length)),
    ascentSweeps: 1,
    evalCap: stageCap(maxDepth >= 4 ? 0.75 : 0.85),
    acceptEqualDiff: true,
    pairMinBudgetMs: 5000,
    pairUntilMs: stageD2Deadline,
    baseReserveMs: 0,
  });

  const d3Results = d2Results
    ? runDepthStage(d2Results, {
        depth: 3,
        seeds: deepSeeds,
        topCount: budgetMs >= 8000 ? 5 : 4,
        requireAll: true,
        includeBase: false,
        minMarginMs: 40,
        evalReserveMs: 0,
        ascentUntilMs: maxDepth >= 4 ? t0 + budgetMs * 0.68 : deadline - 35,
        ascentUnits: budgetMs >= 8000 ? unitPriority : unitPriority.slice(0, Math.min(4, unitPriority.length)),
        ascentSweeps: budgetMs >= 8000 ? 2 : 1,
        evalCap: stageCap(maxDepth >= 4 ? 0.88 : 0.96),
        acceptEqualDiff: false,
        baseReserveMs: 20,
      })
    : null;

  if (d3Results) {
    runDepthStage(d3Results, {
      depth: 4,
      seeds: ultraSeeds,
      topCount: budgetMs >= 12000 ? 5 : 4,
      requireAll: true,
      includeBase: false,
      minMarginMs: 80,
      evalReserveMs: 25,
      ascentUntilMs: budgetMs >= 8000 ? t0 + budgetMs * 0.8 : deadline - 45,
      ascentUnits: budgetMs >= 8000 ? unitPriority : unitPriority.slice(0, Math.min(4, unitPriority.length)),
      ascentSweeps: budgetMs >= 8000 ? 2 : 1,
      evalCap: stageCap(0.95),
      acceptEqualDiff: false,
      pairMinBudgetMs: 10000,
      pairUntilMs: t0 + budgetMs * 0.86,
      baseReserveMs: 25,
    });
  }

  // Stage F: Anytime Multi-Unit LNS (uses remaining budget to escape local optima via 2..4 unit joint moves!)
  if (budgetMs >= 4000 && depthReached >= 2 && !overBudget(deadline - 220)) {
    const lnsUntil = opts.skipFinalShootout
      ? deadline - 40
      : budgetMs >= 8000
        ? t0 + budgetMs * 0.93
        : deadline - 120;
    const lnsSeeds = depthReached >= 4 ? ultraSeeds : deepSeeds;
    const lnsRes = refineLns(
      { plan: bestPlan, eval: bestEval },
      depthReached,
      lnsSeeds,
      lnsUntil,
      101 + variant * 113,
      stageCap(0.98),
    );
    if (compareRollout(lnsRes.eval, bestEval) > 0) {
      bestPlan = lnsRes.plan;
      bestEval = lnsRes.eval;
      pushFinalist(lnsRes.plan, lnsRes.eval);
    }
  }

  // Stage G: Post-Search Safe Tactic-Leveling Overlay (1-2 evals max):
  // Layers guaranteed +8/+12 EXP standing casts (#30/#33/#21..#29/#15..#20) for non-attacking supports, casters,
  // and safe backliners directly onto the ALREADY-VERIFIED winning combat plan, accepting ONLY when strictly better
  // across all 5 lexicographic tiers (zero leader death, zero timeout, zero extra ally deaths, strictly higher score).
  if (
    st.farming &&
    bestEval.leaderDeathRate === 0 &&
    bestEval.timeoutRate === 0 &&
    snap.stageIntel?.preferredVictory !== 'exit'
  ) {
    const overlaySeeds = depthReached >= 4 ? ultraSeeds : depthReached >= 2 ? deepSeeds : fastSeeds;
    const overlayCentroid = squadRearCentroid(s);
    const switchOfficers = new Set((snap.stageIntel?.mapSwitches ?? []).map((sw) => sw.officer));
    const tryOverlay = (supportsAndCastersOnly: boolean): boolean => {
      const existingActSlots = new Set(bestPlan.actions.map((a) => a.slot));
      const existingItemSlots = new Set(bestPlan.itemActions.map((ia) => ia.slot));
      const tryOrders = bestPlan.orders.map((o) => {
        if (existingActSlots.has(o.slot) || existingItemSlots.has(o.slot)) return o;
        const u = s.bySlot.get(o.slot);
        if (!u || !needsExp(u) || u.mp < 4 || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) return o;
        if (switchOfficers.has(u.officer)) return o;
        const isSup = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        const isCas = u.cls === CLASS_SORCERER;
        if (inFinish && (!isSup || o.mode !== MODE_HOLD)) return o;
        if (supportsAndCastersOnly && !isSup && !isCas) return o;
        if (isSup) {
          const hurtPrio = findPriorityWoundedAlly(s, snap.vipSlot, u.slot);
          if (hurtPrio && dist(u, hurtPrio) > 4) return o;
          const canAreaNow = castableTactics(
            { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
            u.mp,
            s.learnTable,
          ).some((t) => t >= 30 && t <= 35);
          if (!canAreaNow && overlayCentroid && dist(u, overlayCentroid) > 5) return o;
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 지원 책략 육성` };
        }
        const reach = classReach(u.cls);
        const foeInReach = reach > 0 && s.enemies.some((e) => dist(u, e) <= reach);
        if (foeInReach || ratio(u) < 0.7) return o;
        if (isCas || u.slot === s.leader || o.mode === MODE_HOLD || s.enemies.length <= 2) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 책략 육성` };
        }
        return o;
      });
      const aug = augmentPlannerActions(s, st, tryOrders, snap.vipSlot, false);
      const mergedActs = bestPlan.actions.slice();
      const mergedSlots = new Set(mergedActs.map((a) => a.slot));
      let added = 0;
      for (const a of aug) {
        if (mergedSlots.has(a.slot) || existingItemSlots.has(a.slot)) continue;
        mergedActs.push(a);
        mergedSlots.add(a.slot);
        added++;
      }
      if (added === 0) return false;
      const finalOrders = tryOrders.map((o, idx) =>
        mergedSlots.has(o.slot) && !existingActSlots.has(o.slot) ? o : bestPlan.orders[idx],
      );
      const overlayPlan: CandidatePlan = {
        label: `${bestPlan.label}+책략육성`,
        orders: finalOrders,
        actions: mergedActs,
        itemActions: bestPlan.itemActions,
        preMoves: bestPlan.preMoves,
      };
      const overlayEval = evalMemo(overlayPlan, depthReached, overlaySeeds);
      if (isBetterRollout(overlayEval, bestEval)) {
        bestPlan = overlayPlan;
        bestEval = overlayEval;
        pushFinalist(overlayPlan, overlayEval);
        return true;
      }
      return false;
    };
    if (!tryOverlay(false)) {
      tryOverlay(true);
    }
  }

  // Final 17-Seed Ultra Verification Shootout on top 3 finalists (skipped when aibridge runs a unified cross-worker shootout!)
  let verified17 = false;
  if (!opts.skipFinalShootout && budgetMs >= 6000 && finalists.length >= 2 && !overBudget(deadline - 140)) {
    finalists.sort((a, b) => compareRollout(b.eval, a.eval));
    const shoot = finalists.slice(0, 3);
    const shootRes: { plan: CandidatePlan; eval: RolloutSummary }[] = [];
    for (const f of shoot) {
      if (overBudget(deadline - 25)) break;
      shootRes.push({ plan: f.plan, eval: evalMemo(f.plan, depthReached, DEFAULT_VERIFY_SEEDS) });
    }
    if (shootRes.length === shoot.length && shootRes.length > 0) {
      shootRes.sort((a, b) => compareRollout(b.eval, a.eval));
      bestPlan = shootRes[0].plan;
      bestEval = shootRes[0].eval;
      verified17 = true;
    }
  }

  finalists.sort((a, b) => compareRollout(b.eval, a.eval));
  const topCandidates = finalists.slice(0, 3).map((f) => clonePlan(f.plan));

  const elapsedMs = Math.round(nowMs() - t0);
  const deltaHp = Math.round((bestEval.worstLeaderMinHpRatio - baselineEval.worstLeaderMinHpRatio) * 100);
  const tags: string[] = [`[${BATTLE_PHASE_LABEL[phase]}]`];
  if (snap.stageIntel?.duels.length) {
    const hasReadyDuel = snap.stageIntel.duels.some(
      (d) => !isEventDeferred(d, s, snap.victorySlot, inFinish, Boolean(st.farming), snap.mixedAggro || snap.imminentReinforcement),
    );
    if (hasReadyDuel) tags.push('[일기토]');
    else if (!inFinish) tags.push('[일기토 예약]');
  }
  if ((snap.stageIntel?.treasures?.length ?? 0) > 0 && !inFinish) tags.push('[보물]');
  if (snap.stageIntel?.preferredVictory === 'exit') tags.push('[탈출]');
  const modeTag = tags.length ? `${tags.join('')} ` : '';
  const verifyTag = verified17 ? ' · 17시드검증' : '';
  const deltaNote =
    baselineEval.leaderDeathRate > 0 && bestEval.leaderDeathRate === 0
      ? ` · 기본안 유비사망(${Math.round(baselineEval.leaderDeathRate * 100)}%) 회피!`
      : baselineEval.timeoutRate > 0 && bestEval.timeoutRate === 0
        ? ` · 기본안 타임아웃(${Math.round(baselineEval.timeoutRate * 100)}%) 회피!`
        : deltaHp >= 5
          ? ` · 기본안 대비 유비HP +${deltaHp}%p`
          : bestEval.score > baselineEval.score + 500
            ? ` · 기본안 대비 점수 +${bestEval.score - baselineEval.score}`
            : '';
  const reason = `${modeTag}수읽기 ${depthReached}턴(${depthReached * 2}수) · ${elapsedMs}ms · ${evaluated}개안${verifyTag} · 유비 최소HP ${Math.round(bestEval.worstLeaderMinHpRatio * 100)}% · 피해 -${bestEval.avgAllyDmg}/적 -${bestEval.avgEnemyDmg} · +${bestEval.avgExp} EXP${deltaNote}`;

  return {
    orders: bestPlan.orders,
    actions: bestPlan.actions,
    itemActions: bestPlan.itemActions,
    preMoves: bestPlan.preMoves,
    depthReached,
    evaluated,
    elapsedMs,
    best: bestEval,
    baseline: baselineEval,
    reason,
    phase,
    topCandidates,
  };
}

