// Exact battle-engine multi-turn rollout simulator and risk-averse plan evaluator.

import {
  buildTacticalMap,
  classReach,
  classTerrainBonus,
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_FARMING_PARAMS,
  hasMpOverflowRisk,
  isSleepingEnemy,
  minEnemyDist,
  MODE_ATTACK,
  MODE_HOLD,
  MODE_MOVE,
  MODE_MOVE_ONLY,
  MODE_WAIT,
  reachableCells,
  RECOVERY,
  resolveStrategy,
  type BattleState,
  type BattleUnit,
  type ItemAction,
  type Order,
  type PreMove,
  type Strategy,
  type TacticAction,
} from '../commander';
import { actionOrder, aiTakeTurn, createAiState, rebuildUnitMap } from '../engine/battle/ai';
import {
  castTactic,
  healingItemSpec,
  unitLeaves,
  useHealingItem,
  useTacticBookItem,
  type CombatState,
} from '../engine/battle/combat';
import {
  castableTactics,
  gainExp,
  maxHp,
  maxMp,
  nextWeather,
  regenerate,
  Rng,
  setMorale,
  tryCure,
} from '../engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE,
  CLASS_SORCERER,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_POWER,
  terrainDefence,
  UNIT_SLOTS,
  UnitFlag,
  newUnit,
  type Officer,
  type Unit,
} from '../engine/battle/types';
import { tacticBookSpec } from '../level99';
import {
  isBattleEndingEvent,
  isEventDeferred,
  isInAmbushZone,
  isInExitZone,
  isSevereCombatCrisis,
  type StageIntel,
} from '../stageintel';
import {
  augmentPlannerActions,
  buildSnapshot,
  canCastHpHeal,
  computeDynamicFinishTurns,
  computeExitDistMap,
  dist,
  EXIT_UNREACHABLE,
  filterSafeItemActions,
  findLurableSandbag,
  findNearestSafeRecovery,
  findPriorityWoundedAlly,
  inPhysicalAttackRange,
  isCombatCrisis,
  makeRolloutSummary,
  needsExp,
  pickBossMarchOrder,
  pickChipFarmTarget,
  pickFarmTankSponge,
  pickMpOverflowSafeOrder,
  pickSafeSupportStep,
  ratio,
  selectSafeChippers,
  snapshotToBattleState,
  squadRearCentroid,
  unstickFloodOrder,
  type CandidatePlan,
  type PlannerOptions,
  type RolloutSummary,
  type SimSnapshot,
} from './snapshot';
import { evaluateHorizonState } from './value';

interface SingleRollout {
  score: number;
  won: boolean;
  desiredWin: boolean;
  prematureEnd: boolean;
  recklessAmbush: boolean;
  timedOut: boolean;
  leaderDied: boolean;
  leaderMinHpRatio: number;
  minAllyHpRatio: number;
  allyDeaths: number;
  enemyKills: number;
  allyDmg: number;
  enemyDmg: number;
  expGained: number;
  levelsGained: number;
  mpOverflows: number;
}

/**
 * Stage-intel-aware rollout policy for future plies (ply >= 1), fixing future-turn myopia so
 * multi-turn duel approaches, treasure pickups, exit avoidance/escort, and non-boss sweeps
 * remain coherent across 2..4 turns of lookahead.
 */
function rolloutStepOrders(
  bs: BattleState,
  terrain: Uint8Array,
  strategy: Strategy,
  intel: StageIntel | null,
  victorySlot: number,
  triggeredDuels: Set<number>,
  triggeredAdj: Set<number>,
  collectedTreasures: Set<number>,
  inFinish: boolean,
  escapeMode = false,
  vipSlot: number = NONE,
  safeFarmEligible = false,
  exitTarget: { x: number; y: number } | null = null,
  cmdDistMap: Int16Array | null = null,
  initCmdX: number = -1,
  initCmdY: number = -1,
  triggeredSwitches?: Set<number>,
): Order[] {
  const base = decide(bs, terrain, strategy);
  const mobile = bs.enemies.filter((e) => !isSleepingEnemy(e));
  const sleeping = bs.enemies.filter((e) => isSleepingEnemy(e));
  const hasMixed = mobile.length > 0 && sleeping.length > 0;
  const bySlot = new Map(base.map((o) => [o.slot, { ...o }]));
  for (const u of bs.ours) {
    if (hasMpOverflowRisk(u)) bySlot.set(u.slot, pickMpOverflowSafeOrder(u, bs, terrain));
  }
  const leader = bs.bySlot.get(bs.leader);
  const vip = vipSlot !== NONE && vipSlot !== bs.leader ? bs.bySlot.get(vipSlot) : undefined;
  const leaderHealthy = (!leader || ratio(leader) >= 0.65) && (!vip || ratio(vip) >= 0.65);

  // Helper: on escape-only stages, steer runner AND escorts together toward exit (fighting only direct corridor blockers!)
  const applyEscapeOrders = (ex: { officer: number; x1: number; y1: number; x2: number; y2: number }) => {
    const cx = exitTarget ? exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const cy = exitTarget ? exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const runner = bs.ours.find((u) => u.officer === ex.officer) ?? bs.ours.find((u) => u.slot === bs.leader);
    if (runner) {
      bySlot.set(runner.slot, {
        slot: runner.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: cx,
        ty: cy,
        text: `${runner.name}: 탈출 계속 이동`,
      });
    }
    if (intel?.preferredVictory === 'exit') {
      const rDist = runner ? dist(runner, { x: cx, y: cy }) : 0;
      const blocker = runner
        ? bs.enemies.find((e) => dist(e, { x: cx, y: cy }) < rDist && dist(e, runner) <= 4)
        : undefined;
      for (const u of bs.ours) {
        if (runner && u.slot === runner.slot) continue;
        if (hasMpOverflowRisk(u)) continue;
        if (blocker && dist(u, blocker) <= 3 && ratio(u) >= 0.55) {
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE,
            target: blocker.slot,
            tx: blocker.x,
            ty: blocker.y,
            text: `${u.name}: 탈출로 차단병 돌파`,
          });
        } else {
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: cx,
            ty: cy,
            text: `${u.name}: 탈출 동반 철수`,
          });
        }
      }
    }
  };

  // 0a0) Crisis escape continuity: when ply 0 initiated an emergency escape on a dual-victory stage
  //      during a severe squad crisis (e.g. 4 vs 23), sustain the escape sprint on plies 1..3 so
  //      유비/runner NEVER turns around 1 turn before the exit zone!
  if (!inFinish && escapeMode && intel && intel.exits.length > 0 && isCombatCrisis(bs.ours.length, bs.enemies.length)) {
    applyEscapeOrders(intel.exits[0]);
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }

  // 0a) Finish phase override: guarantee ply 1..3 actually sustain boss focus-fire (or emergency escape)
  //     instead of falling back to mid-battle boss-sparing or cross-map retreats on low morale!
  if (inFinish) {
    if (intel && intel.exits.length > 0 && (intel.preferredVictory === 'exit' || escapeMode)) {
      applyEscapeOrders(intel.exits[0]);
      if (intel.preferredVictory === 'exit' || victorySlot === NONE) return bs.ours.map((u) => bySlot.get(u.slot)!);
    }

    const cmd = victorySlot !== NONE ? (bs.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
    // Also detect active battle-ending / recruit-defect events on rout-only stages (where victorySlot === NONE)
    let eventFinishTarget: BattleUnit | null = cmd;
    let bossEventActorSlot = NONE;
    if (intel?.duels?.length) {
      for (let i = 0; i < intel.duels.length; i++) {
        if (triggeredDuels.has(i)) continue;
        const d = intel.duels[i];
        const rival = cmd ? (d.enemyOfficer === cmd.officer ? cmd : null) : d.endsBattle ? (bs.enemies.find((e) => e.officer === d.enemyOfficer) ?? null) : null;
        if (!rival) continue;
        const actor =
          d.actorOfficer === 0x400
            ? bs.ours.slice().sort((a, b) => dist(a, rival) - dist(b, rival))[0]
            : bs.ours.find((u) => u.officer === d.actorOfficer);
        if (actor && !hasMpOverflowRisk(actor) && ratio(actor) >= 0.45 && dist(actor, rival) <= 10) {
          bossEventActorSlot = actor.slot;
          eventFinishTarget = rival;
          break;
        }
      }
    }
    if (bossEventActorSlot === NONE && intel?.adjEvents?.length) {
      for (let i = 0; i < intel.adjEvents.length; i++) {
        if (triggeredAdj.has(i)) continue;
        const ev = intel.adjEvents[i];
        const rival = cmd
          ? (ev.enemyOfficer === cmd.officer ? cmd : null)
          : ev.endsBattle || ev.kind === 'defect'
            ? (bs.enemies.find((e) => e.officer === ev.enemyOfficer) ?? null)
            : null;
        if (!rival) continue;
        const actor =
          ev.actorOfficer === 0x400
            ? bs.ours.slice().sort((a, b) => dist(a, rival) - dist(b, rival))[0]
            : bs.ours.find((u) => u.officer === ev.actorOfficer);
        if (actor && !hasMpOverflowRisk(actor) && ratio(actor) >= 0.45 && dist(actor, rival) <= 10) {
          bossEventActorSlot = actor.slot;
          eventFinishTarget = rival;
          break;
        }
      }
    }
    if (eventFinishTarget && (intel?.hasCombatVictory ?? true)) {
      const cmd = eventFinishTarget;
      const exitRunnerSlot =
        escapeMode && intel && intel.exits.length > 0
          ? (bs.ours.find((u) => u.officer === intel.exits[0].officer) ?? bs.ours.find((u) => u.slot === bs.leader))?.slot ?? NONE
          : NONE;
      const eventActorUnit = bossEventActorSlot !== NONE ? bs.bySlot.get(bossEventActorSlot) : null;
      const preserveForEvent = Boolean(
        eventActorUnit &&
          ((dist(eventActorUnit, cmd) <= 4 && ratio(cmd) <= 0.45) ||
            (intel?.adjEvents?.some((ev) => ev.kind === 'defect' && ev.enemyOfficer === cmd.officer) && dist(eventActorUnit, cmd) <= 8)),
      );
      const otherFoes = bs.enemies.filter((e) => e.slot !== cmd.slot);
      const remainingRoll = bs.turnLimit > 0 ? bs.turnLimit - (bs.turn + 1) : Infinity;
      const finLeaderMinHp = remainingRoll <= 4 ? 0.45 : 0.55;
      const finOccupied = new Set([...bs.bySlot.values()].map((x) => x.y * bs.width + x.x));
      const finClaimed = new Set<number>();
      const finCentroid = squadRearCentroid(bs);
      const activeCmdMap =
        cmdDistMap && Math.abs(cmd.x - initCmdX) + Math.abs(cmd.y - initCmdY) <= 1 ? cmdDistMap : null;
      for (const u of bs.ours) {
        if (u.slot === exitRunnerSlot) continue;
        if (hasMpOverflowRisk(u)) continue;
        if (u.slot === bossEventActorSlot) {
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE,
            target: cmd.slot,
            tx: cmd.x,
            ty: cmd.y,
            text: `${u.name}: 특수 마무리 추격 → ${cmd.name}`,
          });
          continue;
        }
        // Keep 유비 & VIP safe when hurt instead of marching them into boss counterattacks
        if ((u.slot === bs.leader || u.slot === vipSlot) && ratio(u) < finLeaderMinHp) continue;
        const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        if (isSupport) {
          const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, bs.learnTable) ? findPriorityWoundedAlly(bs, vipSlot, u.slot) : null;
          if (hurt) {
            if (dist(u, hurt) > 2) {
              const step = pickSafeSupportStep(u, hurt, bs, terrain, finOccupied, finClaimed);
              if (step) {
                finClaimed.add(step.idx);
                bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` });
                continue;
              }
            } else {
              bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 치유 대기` });
              continue;
            }
          }
          if (finCentroid && dist(u, finCentroid) > 3) {
            const step = pickSafeSupportStep(u, finCentroid, bs, terrain, finOccupied, finClaimed);
            if (step) {
              finClaimed.add(step.idx);
              bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 본대 지원 합류 (${step.x},${step.y})` });
              continue;
            }
          }
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` });
          continue;
        }
        if (preserveForEvent) {
          if (otherFoes.length > 0) {
            const foe = otherFoes.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
            bySlot.set(u.slot, {
              slot: u.slot,
              mode: MODE_MOVE,
              target: foe.slot,
              tx: foe.x,
              ty: foe.y,
              text: `${u.name}: 특수 마무리 보조 → ${foe.name}`,
            });
          } else {
            bySlot.set(u.slot, { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 특수 마무리 대기` });
          }
          continue;
        }
        bySlot.set(u.slot, pickBossMarchOrder(u, cmd, bs, terrain, finOccupied, finClaimed, activeCmdMap, '마무리 보스 집중'));
      }
    } else if (bs.enemies.length > 0) {
      // Rout-only stage (victorySlot === NONE): march cohesively along walkable BFS distance across bridges/rivers!
      const exitRunnerSlot =
        escapeMode && intel && intel.exits.length > 0
          ? (bs.ours.find((u) => u.officer === intel.exits[0].officer) ?? bs.ours.find((u) => u.slot === bs.leader))?.slot ?? NONE
          : NONE;
      const remainingRoll = bs.turnLimit > 0 ? bs.turnLimit - (bs.turn + 1) : Infinity;
      const finLeaderMinHp = remainingRoll <= 4 ? 0.45 : 0.55;
      const finOccupied = new Set([...bs.bySlot.values()].map((x) => x.y * bs.width + x.x));
      const finClaimed = new Set<number>();
      const finCentroid = squadRearCentroid(bs);
      const routDistMap = computeExitDistMap(
        bs.width,
        bs.height,
        terrain,
        0,
        bs.enemies.map((e) => ({ x1: e.x, y1: e.y, x2: e.x, y2: e.y })),
      );
      for (const u of bs.ours) {
        if (u.slot === exitRunnerSlot) continue;
        if (hasMpOverflowRisk(u)) continue;
        if (u.slot === bossEventActorSlot && eventFinishTarget) {
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE,
            target: eventFinishTarget.slot,
            tx: eventFinishTarget.x,
            ty: eventFinishTarget.y,
            text: `${u.name}: 특수 마무리 추격 → ${eventFinishTarget.name}`,
          });
          continue;
        }
        if ((u.slot === bs.leader || u.slot === vipSlot) && ratio(u) < finLeaderMinHp) continue;
        const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        if (isSupport) {
          const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, bs.learnTable) ? findPriorityWoundedAlly(bs, vipSlot, u.slot) : null;
          if (hurt && dist(u, hurt) > 2) {
            const step = pickSafeSupportStep(u, hurt, bs, terrain, finOccupied, finClaimed);
            if (step) {
              finClaimed.add(step.idx);
              bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` });
              continue;
            }
          }
          if (finCentroid && dist(u, finCentroid) > 3) {
            const step = pickSafeSupportStep(u, finCentroid, bs, terrain, finOccupied, finClaimed);
            if (step) {
              finClaimed.add(step.idx);
              bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 본대 지원 합류 (${step.x},${step.y})` });
              continue;
            }
          }
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` });
          continue;
        }
        const routFoes =
          bossEventActorSlot !== NONE && eventFinishTarget && bs.enemies.length > 1
            ? bs.enemies.filter((e) => e.slot !== eventFinishTarget.slot)
            : bs.enemies;
        if (bossEventActorSlot !== NONE && eventFinishTarget && bs.enemies.length === 1 && bs.enemies[0].slot === eventFinishTarget.slot) {
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 특수 마무리 대기` });
          continue;
        }
        const nearFoe = routFoes.reduce((a, b) => (dist(u, b) < dist(u, a) ? b : a));
        bySlot.set(u.slot, pickBossMarchOrder(u, nearFoe, bs, terrain, finOccupied, finClaimed, routDistMap, '마무리 소탕'));
      }
    }
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }

  const nonBoss = bs.enemies.filter((e) => e.slot !== victorySlot);
  const fpRoll = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  // Safe end-of-battle EXP farming posture on ply >= 1: hold position around 군악대 / safe tiles
  // so multi-turn lookahead evaluates the full farming EXP stream without accidentally killing the last spared enemy!
  const chipInfoRoll = pickChipFarmTarget(bs, terrain, intel, victorySlot);
  const chipMultiRoll = Boolean(chipInfoRoll?.isNonBossSandbag || chipInfoRoll?.isIsolatedRecBoss);
  const loneStaticRoll = bs.enemies.length === 1 && isSleepingEnemy(bs.enemies[0]);
  const foeCandRoll = chipMultiRoll && chipInfoRoll ? chipInfoRoll.target : bs.enemies[0];
  const hasLiveFarmRoll = Boolean(
    chipInfoRoll ||
      bs.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0) ||
      bs.ours.some((u) => needsExp(u) && !hasMpOverflowRisk(u) && u.mp >= 4 && (u.flags & UnitFlag.Confused) === 0) ||
      (foeCandRoll && RECOVERY.has(terrain[foeCandRoll.y * bs.width + foeCandRoll.x])),
  );
  if (
    (safeFarmEligible || chipMultiRoll) &&
    hasLiveFarmRoll &&
    strategy.farming &&
    (bs.enemies.length <= Math.max(1, fpRoll.spareEnemies) || chipMultiRoll) &&
    (leaderHealthy || loneStaticRoll)
  ) {
    const bands = bs.ours.filter((u) => u.cls === CLASS_BAND);
    const bandSlotSet = new Set(bands.map((b) => b.slot));
    const occupiedRoll = new Set([...bs.bySlot.values()].map((u) => u.y * bs.width + u.x));
    const claimedRoll = new Set<number>();
    const foe = chipMultiRoll && chipInfoRoll ? chipInfoRoll.target : bs.enemies[0];
    const foeIdx = foe ? foe.y * bs.width + foe.x : -1;
    const foeOnRec = Boolean(foe && foe.mode === MODE_HOLD && foeIdx >= 0 && RECOVERY.has(terrain[foeIdx]));
    const hasBossEvent = Boolean(
      foe &&
        intel &&
        [...(intel.duels ?? []), ...(intel.adjEvents ?? [])].some(
          (ev) => ev.enemyOfficer === foe.officer && isBattleEndingEvent(ev, bs, victorySlot),
        ),
    );
    const chipper =
      foe && foeOnRec && !hasBossEvent && bands.length === 0
        ? selectSafeChippers(bs, terrain, foe, vipSlot, intel, victorySlot)[0]
        : undefined;
    const anyDebuffFarmerRoll = bs.ours.some(
      (u) =>
        u.cls !== CLASS_BAND &&
        needsExp(u) &&
        !hasMpOverflowRisk(u) &&
        castableTactics(
          { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
          bands.length > 0 ? Math.max(u.mp, 32) : u.mp,
          bs.learnTable,
        ).some((t) => t >= 15 && t <= 20),
    );
    const foeMeleeCounterRisk =
      Boolean(foe && (foe.flags & UnitFlag.Confused) === 0 && classReach(foe.cls) === 1);
    const spongeTankRoll = foe ? pickFarmTankSponge(bs, terrain, foe, vipSlot, intel, victorySlot) : null;
    let spongeSpotRoll: { slot: number; x: number; y: number; stepped: boolean } | null = null;
    if (spongeTankRoll && foe) {
      const alreadyAdj = dist(spongeTankRoll, foe) === 1;
      const onRecNow = RECOVERY.has(terrain[spongeTankRoll.y * bs.width + spongeTankRoll.x]);
      if (alreadyAdj && !onRecNow) {
        spongeSpotRoll = { slot: spongeTankRoll.slot, x: spongeTankRoll.x, y: spongeTankRoll.y, stepped: false };
        claimedRoll.add(spongeTankRoll.y * bs.width + spongeTankRoll.x);
      } else {
        const spCells = reachableCells(spongeTankRoll, bs, terrain, occupiedRoll, claimedRoll);
        const adjCells = spCells.filter((c) => dist(c, foe) === 1);
        const supRef = bands[0] ?? bs.ours.find((x) => x.cls === CLASS_SUPPLY) ?? spongeTankRoll;
        const pickSp = (adjCells.length ? adjCells : spCells).reduce((best, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const df = dist(x, foe);
            const nonRec = RECOVERY.has(terrain[x.idx]) ? -16 : 12;
            return (df === 1 ? 120 : -df * 22) + nonRec - dist(x, supRef) * 4;
          };
          return sc(c) > sc(best) ? c : best;
        });
        claimedRoll.add(pickSp.idx);
        spongeSpotRoll = {
          slot: spongeTankRoll.slot,
          x: pickSp.x,
          y: pickSp.y,
          stepped: pickSp.x !== spongeTankRoll.x || pickSp.y !== spongeTankRoll.y,
        };
      }
    }
    const bandsWantMutualBatteryRoll =
      bands.length >= 2 &&
      bands.some(
        (b) =>
          needsExp(b) &&
          castableTactics({ cls: b.cls, level: b.level } as Parameters<typeof castableTactics>[0], 32, bs.learnTable).some(
            (t) => t >= 30 && t <= 35,
          ),
      );
    const inDebuffRangeRoll = (ux: number, uy: number, tacs: number[]): boolean => {
      if (!foe) return false;
      const dx = Math.abs(ux - foe.x);
      const dy = Math.abs(uy - foe.y);
      const cheb = Math.max(dx, dy);
      const manh = dx + dy;
      if (manh === 0) return false;
      for (const t of tacs) {
        if (t < 15 || t > 20) continue;
        const p = TACTIC_POWER[t];
        if (p === 0 && cheb <= 1) return true;
        if (p === 1 && manh <= 2) return true;
        if (p === 2 && cheb <= 2 && manh <= 3) return true;
      }
      return false;
    };
    const bandAnchors: { slot: number; x: number; y: number; stepped: boolean }[] = [];
    for (let bi = 0; bi < bands.length; bi++) {
      const b = bands[bi];
      let ax = b.x;
      let ay = b.y;
      let stepped = false;
      const alreadyPaired = bandsWantMutualBatteryRoll && bandAnchors.some((prev) => Math.abs(prev.x - b.x) + Math.abs(prev.y - b.y) === 1);
      const wantPairStep = bandsWantMutualBatteryRoll && bandAnchors.length > 0 && !alreadyPaired;
      const tooCloseToOtherBand =
        !bandsWantMutualBatteryRoll && bandAnchors.some((prev) => Math.abs(prev.x - b.x) + Math.abs(prev.y - b.y) <= 2);
      const wantSpongeAlign =
        bi === 0 &&
        Boolean(
          spongeSpotRoll &&
            (Math.max(Math.abs(b.x - spongeSpotRoll.x), Math.abs(b.y - spongeSpotRoll.y)) > 1 || (foe && dist(b, foe) <= 1)),
        );
      const wantCloser = bi === 0 && Boolean(foe && anyDebuffFarmerRoll && dist(b, foe) > 2);
      if (wantSpongeAlign || wantCloser || wantPairStep || tooCloseToOtherBand) {
        const bCells = reachableCells(b, bs, terrain, occupiedRoll, claimedRoll);
        const safeB = bCells
          .filter((c) => !foe || dist(c, foe) >= 2)
          .reduce(
            (a, c) => {
              const sc = (x: { x: number; y: number; idx: number }) => {
                // Diagonal dist-2 (|dx|=1,|dy|=1) is 100% immune to melee while its '+' cross recharges
                // TWO cardinal 3x3 (#15/#18) tiles AND touches spongeSpotRoll for #21 (+12 EXP/turn)!
                const diag2 =
                  (wantCloser || wantSpongeAlign) && foe && Math.abs(x.x - foe.x) === 1 && Math.abs(x.y - foe.y) === 1 ? 38 : 0;
                const spongeAdj =
                  bi === 0 && spongeSpotRoll
                    ? dist(x, spongeSpotRoll) === 1
                      ? 72
                      : Math.max(Math.abs(x.x - spongeSpotRoll.x), Math.abs(x.y - spongeSpotRoll.y)) <= 1
                        ? 50
                        : -dist(x, spongeSpotRoll) * 14
                    : 0;
                const sepBonus = bandAnchors.reduce((acc, prev) => {
                  const pd = Math.abs(prev.x - x.x) + Math.abs(prev.y - x.y);
                  if (bandsWantMutualBatteryRoll) {
                    return acc + (pd === 1 ? 65 : pd === 2 ? -25 : -pd * 12);
                  }
                  return acc + (pd >= 3 && pd <= 5 ? 30 : pd <= 2 ? -55 : -Math.max(0, pd - 6) * 4);
                }, 0);
                return diag2 + spongeAdj + sepBonus - (wantCloser && foe ? Math.abs(dist(x, foe) - 2) * 14 : 0);
              };
              return sc(c) > sc(a) ? c : a;
            },
            { x: b.x, y: b.y, idx: b.y * bs.width + b.x },
          );
        if (safeB.x !== b.x || safeB.y !== b.y) {
          ax = safeB.x;
          ay = safeB.y;
          stepped = true;
          claimedRoll.add(safeB.idx);
        }
      }
      bandAnchors.push({ slot: b.slot, x: ax, y: ay, stepped });
    }
    const bandAnchorBySlot = new Map(bandAnchors.map((ba) => [ba.slot, ba]));
    const bandCenterSet = new Set(bandAnchors.map((ba) => ba.y * bs.width + ba.x));
    const crossSpotMap = new Map<number, [number, number]>();
    for (const ba of bandAnchors) {
      for (const [x, y] of [
        [ba.x, ba.y - 1],
        [ba.x + 1, ba.y],
        [ba.x, ba.y + 1],
        [ba.x - 1, ba.y],
      ] as [number, number][]) {
        if (x < 0 || y < 0 || x >= bs.width || y >= bs.height) continue;
        const idx = y * bs.width + x;
        if (bandCenterSet.has(idx)) continue;
        if (terrainDefence(terrain[idx]) === 0xff) continue;
        crossSpotMap.set(idx, [x, y]);
      }
    }
    const crossSpots = [...crossSpotMap.values()];
    for (const u of bs.ours) {
      if (hasMpOverflowRisk(u)) continue;
      if (spongeSpotRoll && u.slot === spongeSpotRoll.slot) {
        if (spongeSpotRoll.stepped) {
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: spongeSpotRoll.x,
            ty: spongeSpotRoll.y,
            text: `${u.name}: 탱커 스펀지 배치 (${spongeSpotRoll.x},${spongeSpotRoll.y})`,
          });
        } else {
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 탱커 스펀지 대기` });
        }
        continue;
      }
      if (bandSlotSet.has(u.slot)) {
        const ba = bandAnchorBySlot.get(u.slot)!;
        if (ba.stepped) {
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: ba.x,
            ty: ba.y,
            text: `${u.name}: 파밍 중심 이동 (${ba.x},${ba.y})`,
          });
        } else {
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 파밍 중심 대기` });
        }
        continue;
      }
      if (u.cls === CLASS_SUPPLY && spongeSpotRoll && foe && needsExp(u)) {
        const inBox = Math.max(Math.abs(u.x - spongeSpotRoll.x), Math.abs(u.y - spongeSpotRoll.y)) <= 1 && dist(u, foe) >= 2;
        if (!inBox) {
          const sCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
          const pickSup = sCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const df = dist(x, foe);
              const box = Math.max(Math.abs(x.x - spongeSpotRoll!.x), Math.abs(x.y - spongeSpotRoll!.y)) <= 1 && df >= 2 ? 96 : -dist(x, spongeSpotRoll!) * 20;
              const adjB = bandAnchors.some((ba) => dist(x, ba) === 1) ? 40 : 0;
              return box + adjB - (df <= 1 ? 95 : 0);
            };
            return sc(c) > sc(best) ? c : best;
          });
          if (pickSup.x !== u.x || pickSup.y !== u.y) {
            claimedRoll.add(pickSup.idx);
            bySlot.set(u.slot, {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: pickSup.x,
              ty: pickSup.y,
              text: `${u.name}: 스펀지 치유 합류 (${pickSup.x},${pickSup.y})`,
            });
            continue;
          }
        }
      }
      if (chipper && foe && u.slot === chipper.slot) {
        bySlot.set(u.slot, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: foe.slot,
          tx: foe.x,
          ty: foe.y,
          text: `${u.name}: 안전 요새 견제 파밍 → ${foe.name}`,
        });
        continue;
      }
      const alreadyOnCross = bandAnchors.some((ba) => dist(u, ba) === 1);
      const anyBandStepped = bandAnchors.some((ba) => ba.stepped);
      if (bands.length > 0 && needsExp(u) && (anyBandStepped || !alreadyOnCross) && crossSpots.length > 0) {
        const avoidDist1Roll = foeMeleeCounterRisk && classReach(u.cls) === 1;
        const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
        const spot = crossSpots
          .map(([x, y]) => uCells.find((c) => c.x === x && c.y === y))
          .filter((c): c is { x: number; y: number; idx: number } => Boolean(c && (!foe || !avoidDist1Roll || dist(c, foe) >= 2)))
          .sort((a, b) => {
            if (!foe) return dist(a, u) - dist(b, u);
            const aIn3x3 = Math.max(Math.abs(a.x - foe.x), Math.abs(a.y - foe.y)) <= 1 ? 0 : 1;
            const bIn3x3 = Math.max(Math.abs(b.x - foe.x), Math.abs(b.y - foe.y)) <= 1 ? 0 : 1;
            return aIn3x3 - bIn3x3 || Math.abs(dist(a, foe) - 2) - Math.abs(dist(b, foe) - 2);
          })[0];
        if (spot) {
          claimedRoll.add(spot.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: spot.x,
            ty: spot.y,
            text: `${u.name}: 파밍 십자 합류 (${spot.x},${spot.y})`,
          });
          continue;
        }
        if (bandAnchors.length > 0) {
          const nearestBand = bandAnchors.reduce((a, b) => (dist(u, b) < dist(u, a) ? b : a));
          if (nearestBand.stepped) {
            const follow = uCells
              .filter((c) => !foe || dist(c, foe) >= 2)
              .sort((a, b) => dist(a, nearestBand) - dist(b, nearestBand))[0];
            if (follow && (follow.x !== u.x || follow.y !== u.y)) {
              claimedRoll.add(follow.idx);
              bySlot.set(u.slot, {
                slot: u.slot,
                mode: MODE_MOVE_ONLY,
                target: NONE,
                tx: follow.x,
                ty: follow.y,
                text: `${u.name}: 파밍 진형 동반 이동 (${follow.x},${follow.y})`,
              });
              continue;
            }
          }
        }
      }
      if (foe && dist(u, foe) === 1 && (foeMeleeCounterRisk || !isSleepingEnemy(foe))) {
        const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
        const stepOut = uCells
          .filter((c) => dist(c, foe) >= 2)
          .sort((a, b) => {
            const aDiag = Math.abs(a.x - foe.x) === 1 && Math.abs(a.y - foe.y) === 1 ? 0 : 1;
            const bDiag = Math.abs(b.x - foe.x) === 1 && Math.abs(b.y - foe.y) === 1 ? 0 : 1;
            return aDiag - bDiag || dist(a, foe) - dist(b, foe);
          })[0];
        if (stepOut) {
          claimedRoll.add(stepOut.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stepOut.x,
            ty: stepOut.y,
            text: `${u.name}: 보스 보존 파밍 (${stepOut.x},${stepOut.y})`,
          });
          continue;
        }
      }
      // Debuff caster (#15..#20) not yet in debuff range of loneSpared: step into safe 3x3 diagonal/range!
      if (foe && needsExp(u) && u.mp >= 4) {
        const uTacs = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, bs.learnTable);
        const hasDebuff = uTacs.some((t) => t >= 15 && t <= 20);
        const hasArea = uTacs.some((t) => t >= 30 && t <= 35);
        if (hasDebuff && !hasArea && !inDebuffRangeRoll(u.x, u.y, uTacs)) {
          const avoidD1 = foeMeleeCounterRisk && classReach(u.cls) === 1 && !uTacs.some((t) => t >= 15 && t <= 17);
          const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
          const pick = uCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const df = dist(x, foe);
              const isDiag = Math.abs(x.x - foe.x) === 1 && Math.abs(x.y - foe.y) === 1;
              const inR = inDebuffRangeRoll(x.x, x.y, uTacs);
              const nearB = bandAnchors.some((ba) => dist(x, ba) === 1) ? 45 : 0;
              return (inR ? (isDiag ? 80 : df >= 2 ? 72 : 62) : -df * 18) + nearB - (avoidD1 && df === 1 ? 95 : 0);
            };
            return sc(c) > sc(best) ? c : best;
          });
          if (pick.x !== u.x || pick.y !== u.y) {
            claimedRoll.add(pick.idx);
            bySlot.set(u.slot, {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: pick.x,
              ty: pick.y,
              text: `${u.name}: 방해 책략 사정거리 접근 (${pick.x},${pick.y})`,
            });
            continue;
          }
        }
      }
      // Safe recovery-tile sandbag & pre-duel static boss chip-farming (exact physicalDamage overkill guard):
      // let 1..3 healthy non-duel fighters safely chip for +8..+16 combatExp without killing the target early!
      const chipEligibleRoll =
        foe && chipInfoRoll && chipInfoRoll.target.slot === foe.slot
          ? selectSafeChippers(
              bs,
              terrain,
              foe,
              vipSlot,
              intel,
              victorySlot,
              (x, avail) => inDebuffRangeRoll(x.x, x.y, avail),
            )
          : [];
      if (foe && chipEligibleRoll.some((c) => c.slot === u.slot)) {
        const canHoldStrike =
          inPhysicalAttackRange(u, foe) &&
          !bs.enemies.some((e) => e.slot !== foe.slot && inPhysicalAttackRange(u, e));
        bySlot.set(
          u.slot,
          canHoldStrike
            ? {
                slot: u.slot,
                mode: MODE_HOLD,
                target: NONE,
                tx: u.x,
                ty: u.y,
                text: `${u.name}: ${chipInfoRoll!.isPreDuelBoss ? '일기토 전 보스 제자리 견제' : '요새 제자리 안전 짤짤이'} → ${foe.name}`,
              }
            : {
                slot: u.slot,
                mode: MODE_MOVE,
                target: foe.slot,
                tx: foe.x,
                ty: foe.y,
                text: `${u.name}: ${chipInfoRoll!.isPreDuelBoss ? '일기토 전 보스 견제 파밍' : '요새 안전 짤짤이 파밍'} → ${foe.name}`,
              },
        );
        continue;
      }
      if (
        foe &&
        chipInfoRoll &&
        chipInfoRoll.target.slot === foe.slot &&
        chipEligibleRoll.length === 0 &&
        RECOVERY.has(terrain[foe.y * bs.width + foe.x]) &&
        foe.mode === MODE_WAIT &&
        foe.morale >= 40
      ) {
        const regenStep = Math.trunc(foe.maxTroops / 5);
        const weakThresh = regenStep * 2;
        if (foe.troops + regenStep > weakThresh) {
          const wakeReach = (CLASS_MOVE[foe.cls] ?? 4) + Math.max(1, classReach(foe.cls));
          if (dist(u, foe) <= wakeReach) {
            const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
            const otherCmd = victorySlot !== NONE && victorySlot !== foe.slot ? bs.enemies.find((e) => e.slot === victorySlot) : undefined;
            const outOfWake =
              uCells
                .filter((c) => dist(c, foe) > wakeReach && (!otherCmd || dist(c, otherCmd) >= 2))
                .sort((a, b) => dist(a, foe) - dist(b, foe))[0] ??
              uCells
                .filter((c) => dist(c, foe) > dist(u, foe) && (!otherCmd || dist(c, otherCmd) >= 2))
                .sort((a, b) => dist(b, foe) - dist(a, foe))[0];
            if (outOfWake) {
              claimedRoll.add(outOfWake.idx);
              bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: outOfWake.x, ty: outOfWake.y, text: `${u.name}: 회복 샌드백 보존 이격` });
              continue;
            }
          }
        }
      }
      if (ratio(u) < 0.72 && foe && (!RECOVERY.has(terrain[u.y * bs.width + u.x]) || dist(u, foe) <= 1)) {
        const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
        const recSpot = uCells
          .filter((c) => RECOVERY.has(terrain[c.idx]) && dist(c, foe) >= 2)
          .sort((a, b) => dist(a, foe) - dist(b, foe))[0];
        if (recSpot) {
          claimedRoll.add(recSpot.idx);
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: recSpot.x, ty: recSpot.y, text: `${u.name}: 착즙 회복 이동` });
          continue;
        }
        let bestRec: { x: number; y: number; d: number } | null = null;
        for (let ry0 = 0; ry0 < bs.height; ry0++) {
          for (let rx0 = 0; rx0 < bs.width; rx0++) {
            const ridx = ry0 * bs.width + rx0;
            if (!RECOVERY.has(terrain[ridx]) || occupiedRoll.has(ridx) || claimedRoll.has(ridx)) continue;
            if (Math.abs(rx0 - foe.x) + Math.abs(ry0 - foe.y) < 2) continue;
            const d = Math.abs(rx0 - u.x) + Math.abs(ry0 - u.y);
            if (!bestRec || d < bestRec.d) bestRec = { x: rx0, y: ry0, d };
          }
        }
        if (bestRec) {
          const towardRec = uCells
            .filter((c) => dist(c, foe) >= 2 && dist(c, bestRec!) < bestRec!.d)
            .sort((a, b) => dist(a, bestRec!) - dist(b, bestRec!))[0];
          if (towardRec) {
            claimedRoll.add(towardRec.idx);
            bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: towardRec.x, ty: towardRec.y, text: `${u.name}: 착즙 회복 접근` });
            continue;
          }
        }
        if (dist(u, foe) <= 1) {
          const safeStep = uCells
            .filter((c) => dist(c, foe) >= 2)
            .sort((a, b) => dist(b, foe) - dist(a, foe))[0];
          if (safeStep) {
            claimedRoll.add(safeStep.idx);
            bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: safeStep.x, ty: safeStep.y, text: `${u.name}: 착즙 안전 이격` });
            continue;
          }
        }
      }
      const reachHold = classReach(u.cls);
      if (foe && reachHold > 0 && dist(u, foe) <= reachHold && (Boolean(chipInfoRoll) || ratio(foe) < 0.65)) {
        const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
        const stepOut = uCells
          .filter((c) => dist(c, foe) > reachHold)
          .sort(
            (a, b) =>
              (RECOVERY.has(terrain[b.idx]) ? 1 : 0) - (RECOVERY.has(terrain[a.idx]) ? 1 : 0) ||
              dist(a, foe) - dist(b, foe),
          )[0];
        if (stepOut) {
          claimedRoll.add(stepOut.idx);
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepOut.x, ty: stepOut.y, text: `${u.name}: 착즙 과딜 방지 이격` });
          continue;
        }
      }
      // Standing units hold in place so augmentPlannerActions casts area heals / buffs / debuffs (+8/+12 EXP) without melee-killing the boss!
      bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 안전 파밍 대기` });
    }
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }
  const lurableRoll =
    strategy.farming && !inFinish && leaderHealthy && bs.enemies.length >= 1 && bs.enemies.length <= 3
      ? findLurableSandbag(bs, terrain, victorySlot)
      : null;
  if (lurableRoll) {
    const { enemy: sandbagFoe, rx, ry, distToRec } = lurableRoll;
    const cmdFoe = bs.enemies.find((e) => e.slot === victorySlot);
    const otherCmd = cmdFoe && cmdFoe.slot !== sandbagFoe.slot ? cmdFoe : undefined;
    const otherNonBoss = bs.enemies.find((e) => e.slot !== victorySlot && e.slot !== sandbagFoe.slot);
    const lureOcc = new Set([...bs.bySlot.values()].map((u) => u.y * bs.width + u.x));
    const lureClaim = new Set<number>([ry * bs.width + rx]);
    const foeMove = CLASS_MOVE[sandbagFoe.cls] ?? 4;
    const foePullReach = foeMove + Math.max(1, classReach(sandbagFoe.cls));
    const farFromRec = distToRec > Math.max(2, foeMove - 1);
    const foeIsWeak = Math.trunc(sandbagFoe.maxTroops / 5) * 2 >= sandbagFoe.troops;
    const softeners =
      !farFromRec && !foeIsWeak
        ? selectSafeChippers(bs, terrain, sandbagFoe, vipSlot, intel, victorySlot)
        : [];
    const softenerSlots = new Set(softeners.map((x) => x.slot));
    const baitUnit =
      softeners.length === 0
        ? bs.ours
            .filter((u) => u.slot !== bs.leader && u.slot !== vipSlot && !hasMpOverflowRisk(u) && ratio(u) >= 0.55)
            .sort((a, b) => dist(a, sandbagFoe) - dist(b, sandbagFoe))[0] ??
          bs.ours
            .filter((u) => !hasMpOverflowRisk(u) && ratio(u) >= 0.7)
            .sort((a, b) => dist(a, sandbagFoe) - dist(b, sandbagFoe))[0]
        : undefined;
    const inCorridor = (cx: number, cy: number): boolean => {
      if (cx === rx && cy === ry) return true;
      const minX = Math.min(sandbagFoe.x, rx) - 1;
      const maxX = Math.max(sandbagFoe.x, rx) + 1;
      const minY = Math.min(sandbagFoe.y, ry) - 1;
      const maxY = Math.max(sandbagFoe.y, ry) + 1;
      return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY && Math.abs(cx - sandbagFoe.x) + Math.abs(cy - sandbagFoe.y) <= distToRec;
    };
    const pullTarget = { x: rx, y: ry };
    const minRecDist = !farFromRec && foeIsWeak ? 2 : 1;
    for (const u of bs.ours) {
      if (hasMpOverflowRisk(u)) continue;
      if (otherNonBoss && dist(u, otherNonBoss) <= 5 && u.slot !== bs.leader) {
        bySlot.set(u.slot, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: otherNonBoss.slot,
          tx: otherNonBoss.x,
          ty: otherNonBoss.y,
          text: `${u.name}: 회복 샌드백 보존 소탕`,
        });
        continue;
      }
      if (softenerSlots.has(u.slot)) {
        bySlot.set(u.slot, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: sandbagFoe.slot,
          tx: sandbagFoe.x,
          ty: sandbagFoe.y,
          text: `${u.name}: 회복 지형 유인 약화`,
        });
        continue;
      }
      if (baitUnit && u.slot === baitUnit.slot) {
        const maxWakeDist = foeIsWeak ? foeMove : foePullReach;
        const uCells = reachableCells(u, bs, terrain, lureOcc, lureClaim);
        const baitSpot =
          uCells
            .filter(
              (c) =>
                dist(c, pullTarget) >= minRecDist &&
                dist(c, sandbagFoe) >= 2 &&
                dist(c, sandbagFoe) <= maxWakeDist &&
                (!otherCmd || dist(c, otherCmd) >= 2) &&
                (!foeIsWeak || !inCorridor(c.x, c.y)),
            )
            .sort((a, b) => dist(a, pullTarget) - dist(b, pullTarget))[0] ??
          uCells
            .filter(
              (c) =>
                dist(c, pullTarget) >= minRecDist &&
                dist(c, sandbagFoe) >= 2 &&
                dist(c, sandbagFoe) <= foePullReach &&
                (!otherCmd || dist(c, otherCmd) >= 2),
            )
            .sort((a, b) => dist(a, pullTarget) - dist(b, pullTarget))[0];
        if (baitSpot) {
          lureClaim.add(baitSpot.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: baitSpot.x,
            ty: baitSpot.y,
            text: `${u.name}: 회복 지형 유인 미끼`,
          });
          continue;
        }
      }
      const tooCloseToRec = dist(u, pullTarget) < minRecDist;
      const blockingPath = !farFromRec && foeIsWeak && inCorridor(u.x, u.y);
      if (farFromRec || tooCloseToRec || dist(u, sandbagFoe) <= 1 || (otherCmd && dist(u, otherCmd) <= 1) || blockingPath) {
        const uCells = reachableCells(u, bs, terrain, lureOcc, lureClaim);
        const stepOff = uCells
          .filter(
            (c) =>
              dist(c, pullTarget) >= minRecDist &&
              dist(c, sandbagFoe) >= 2 &&
              (!otherCmd || dist(c, otherCmd) >= 2) &&
              (!foeIsWeak || !inCorridor(c.x, c.y)),
          )
          .sort(
            (a, b) =>
              Math.abs(dist(a, pullTarget) - 2) - Math.abs(dist(b, pullTarget) - 2) ||
              dist(b, sandbagFoe) - dist(a, sandbagFoe),
          )[0] ??
          uCells
            .filter((c) => dist(c, pullTarget) >= minRecDist && dist(c, sandbagFoe) >= 2 && (!otherCmd || dist(c, otherCmd) >= 2))
            .sort((a, b) => dist(b, sandbagFoe) - dist(a, sandbagFoe))[0];
        if (stepOff) {
          lureClaim.add(stepOff.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stepOff.x,
            ty: stepOff.y,
            text: `${u.name}: 회복 지형 유인 이격`,
          });
          continue;
        }
      }
      bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 회복 지형 유인 대기` });
    }
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }
  if (
    strategy.farming &&
    !inFinish &&
    leaderHealthy &&
    bs.enemies.length >= 3 &&
    !bs.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0)
  ) {
    const cmdFoe = victorySlot !== NONE ? bs.enemies.find((e) => e.slot === victorySlot) : undefined;
    const recNonBoss =
      cmdFoe && cmdFoe.mode === MODE_HOLD && !RECOVERY.has(terrain[cmdFoe.y * bs.width + cmdFoe.x])
        ? bs.enemies.find((e) => e.slot !== cmdFoe.slot && RECOVERY.has(terrain[e.y * bs.width + e.x]))
        : undefined;
    const otherNonBosses = recNonBoss
      ? bs.enemies.filter((e) => e.slot !== victorySlot && e.slot !== recNonBoss.slot)
      : [];
    if (recNonBoss && otherNonBosses.length > 0) {
      const keepOcc = new Set([...bs.bySlot.values()].map((u) => u.y * bs.width + u.x));
      const keepClaim = new Set<number>();
      for (const u of bs.ours) {
        if (hasMpOverflowRisk(u)) continue;
        const foe = otherNonBosses.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
        const reachU = Math.max(1, classReach(u.cls));
        if (dist(u, recNonBoss) <= reachU) {
          const stepAway = reachableCells(u, bs, terrain, keepOcc, keepClaim)
            .filter((c) => dist(c, recNonBoss) > reachU && (!cmdFoe || dist(c, cmdFoe) >= 2))
            .sort((a, b) => dist(a, foe) - dist(b, foe))[0];
          if (stepAway) {
            keepClaim.add(stepAway.idx);
            bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepAway.x, ty: stepAway.y, text: `${u.name}: 회복 샌드백 보존 우회` });
            continue;
          }
        }
        bySlot.set(u.slot, { slot: u.slot, mode: MODE_MOVE, target: foe.slot, tx: foe.x, ty: foe.y, text: `${u.name}: 회복 샌드백 보존 소탕` });
      }
      return bs.ours.map((u) => bySlot.get(u.slot)!);
    }
  }
  // Steer frail non-combat supports (군악대/수송대) safely toward wounded allies, mutual-MP battery pairs, or squad rear!
  const hasSupport = bs.ours.some((u) => u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY);
  if (hasSupport) {
    const supOccupied = new Set([...bs.bySlot.values()].map((x) => x.y * bs.width + x.x));
    const supClaimed = new Set<number>();
    const supCentroid = squadRearCentroid(bs);
    const activeBands = bs.ours.filter((u) => u.cls === CLASS_BAND && !hasMpOverflowRisk(u));
    const pairActiveBands =
      strategy.farming &&
      !inFinish &&
      activeBands.length >= 2 &&
      activeBands.some(
        (b) =>
          needsExp(b) &&
          castableTactics({ cls: b.cls, level: b.level } as Parameters<typeof castableTactics>[0], 32, bs.learnTable).some(
            (t) => t >= 30 && t <= 35,
          ),
      );
    const anchorBand =
      supCentroid && activeBands.length > 1
        ? activeBands.slice().sort((a, b) => dist(a, supCentroid) - dist(b, supCentroid))[0]
        : activeBands[0];
    for (const u of bs.ours) {
      if (u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY) continue;
      if (hasMpOverflowRisk(u)) continue;
      const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, bs.learnTable) ? findPriorityWoundedAlly(bs, vipSlot, u.slot) : null;
      if (hurt) {
        if (dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, bs, terrain, supOccupied, supClaimed);
          if (step) {
            supClaimed.add(step.idx);
            bySlot.set(u.slot, {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: step.x,
              ty: step.y,
              text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})`,
            });
            continue;
          }
        } else {
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 치유 대기` });
          continue;
        }
      }
      const canAreaNow =
        strategy.farming &&
        !inFinish &&
        needsExp(u) &&
        castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, bs.learnTable).some(
          (t) => t >= 30 && t <= 35,
        );
      // Pair 2nd Lv.24+ 군악대 at dist===1 beside anchorBand for infinite mutual MP recharge across the entire battle!
      if (pairActiveBands && u.cls === CLASS_BAND && anchorBand && u.slot !== anchorBand.slot && dist(u, anchorBand) > 1) {
        const step = pickSafeSupportStep(u, anchorBand, bs, terrain, supOccupied, supClaimed);
        if (step) {
          supClaimed.add(step.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: step.x,
            ty: step.y,
            text: `${u.name}: 군악대 상호충전 합류 (${step.x},${step.y})`,
          });
          continue;
        }
      }
      // Low-MP #33 수송대 without urgent heal: step adjacent to 군악대 to recharge MP infinitely!
      if (
        strategy.farming &&
        !inFinish &&
        u.cls === CLASS_SUPPLY &&
        anchorBand &&
        !canAreaNow &&
        dist(u, anchorBand) > 1 &&
        castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], 32, bs.learnTable).some(
          (t) => t >= 30 && t <= 35,
        )
      ) {
        const step = pickSafeSupportStep(u, anchorBand, bs, terrain, supOccupied, supClaimed);
        if (step) {
          supClaimed.add(step.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: step.x,
            ty: step.y,
            text: `${u.name}: 군악대 MP 충전 합류 (${step.x},${step.y})`,
          });
          continue;
        }
      }
      const lockedAtBattery =
        (pairActiveBands && u.cls === CLASS_BAND && activeBands.some((b) => b.slot !== u.slot && dist(u, b) <= 2)) ||
        (strategy.farming &&
          !inFinish &&
          u.cls === CLASS_SUPPLY &&
          Boolean(anchorBand) &&
          dist(u, anchorBand!) === 1 &&
          castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], 32, bs.learnTable).some(
            (t) => t >= 30 && t <= 35,
          ));
      if (!lockedAtBattery && supCentroid && dist(u, supCentroid) > 3) {
        const step = pickSafeSupportStep(u, supCentroid, bs, terrain, supOccupied, supClaimed);
        if (step) {
          supClaimed.add(step.idx);
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: step.x,
            ty: step.y,
            text: `${u.name}: 본대 지원 합류 (${step.x},${step.y})`,
          });
          continue;
        }
      }
      const o = bySlot.get(u.slot);
      if (o && (o.mode === MODE_ATTACK || (o.mode === MODE_MOVE && o.target !== NONE))) {
        o.mode = MODE_HOLD;
        o.target = NONE;
        o.tx = u.x;
        o.ty = u.y;
      }
    }
  }
  // When only 1 enemy remains with no live farming resource (e.g. a MODE_WAIT fortress boss just stepped off its
  // recovery tile with 0 bands / 0 MP), engage with explicit MODE_MOVE for healthy non-support fighters so MAIN.EXE
  // MODE_ATTACK never freezes against higher-level bosses on ply >= 1 (skip if a battle-ending duel awaits).
  if (bs.enemies.length === 1 && !hasLiveFarmRoll) {
    const lone = bs.enemies[0];
    const hasEndingEvent = Boolean(
      intel &&
        [...(intel.duels ?? []), ...(intel.adjEvents ?? [])].some(
          (ev) => ev.enemyOfficer === lone.officer && isBattleEndingEvent(ev, bs, victorySlot),
        ),
    );
    if (!hasEndingEvent) {
      for (const u of bs.ours) {
        if (hasMpOverflowRisk(u) || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) continue;
        if ((u.flags & UnitFlag.Confused) !== 0 || classReach(u.cls) <= 0) continue;
        const isProt = u.slot === bs.leader || u.slot === vipSlot;
        if (isProt && classReach(u.cls) === 1 && lone.level > u.level + 2) continue;
        if (ratio(u) < (isProt ? 0.72 : 0.65)) continue;
        const o = bySlot.get(u.slot);
        if (o) {
          o.mode = MODE_MOVE;
          o.target = lone.slot;
          o.tx = lone.x;
          o.ty = lone.y;
        }
      }
    }
  }
  const finishOrders = () =>
    bs.ours.map((u) => {
      const o = bySlot.get(u.slot)!;
      if (o.mode === MODE_ATTACK || (o.mode === MODE_MOVE && o.target !== NONE)) {
        return unstickFloodOrder(u, o, bs, terrain);
      }
      return o;
    });
  if (!intel && !hasMixed && !(strategy.farming && nonBoss.length > 0)) return finishOrders();

  // 0) Mixed aggro discipline: while mobile vanguard enemies are alive, focus mobile enemies first
  //    instead of blindly rushing into sleeping WAIT/HOLD defenders!
  if (hasMixed && mobile.length > 0) {
    const wakesAt = (x: number, y: number) =>
      sleeping.some((e) => {
        const mv = e.mode === MODE_HOLD ? 0 : (CLASS_MOVE[e.cls] ?? 4);
        const r = Math.max(classReach(e.cls), e.cls === CLASS_SORCERER && e.mp >= 4 ? 3 : 0);
        return r > 0 && Math.abs(x - e.x) + Math.abs(y - e.y) <= mv + r;
      });
    const mobileNonBoss = mobile.filter((e) => e.slot !== victorySlot);
    const mobilePool = strategy.farming && mobileNonBoss.length > 0 ? mobileNonBoss : mobile;
    for (const u of bs.ours) {
      if (hasMpOverflowRisk(u)) continue;
      if ((u.slot === bs.leader || u.slot === vipSlot) && ratio(u) < 0.7) continue;
      const o = bySlot.get(u.slot);
      if (!o || o.mode === MODE_HOLD || o.mode === MODE_WAIT || o.mode === MODE_MOVE_ONLY) continue;
      const targetUnit = o.target !== NONE ? bs.bySlot.get(o.target) : null;
      const wakesSleeper = targetUnit ? isSleepingEnemy(targetUnit) : wakesAt(o.tx, o.ty);
      if (wakesSleeper) {
        const foe = mobilePool.reduce((a, e) => (dist(u, e) + ratio(e) * 4 < dist(u, a) + ratio(a) * 4 ? e : a));
        o.mode = MODE_MOVE;
        o.target = foe.slot;
        o.tx = foe.x;
        o.ty = foe.y;
      }
    }
  }
  // 0b) Sweep non-boss enemies first before attacking the commander while farming with turns remaining,
  //     and keep deferred battle-ending event actors (and allies near a low-HP spared boss!) from killing the boss prematurely!
  if (strategy.farming && nonBoss.length > 0) {
    const cmdRoll = victorySlot !== NONE ? bs.enemies.find((e) => e.slot === victorySlot) : undefined;
    const cmdLowHp = Boolean(cmdRoll && (ratio(cmdRoll) < 0.72 || cmdRoll.troops <= 450));
    const bypassOcc = cmdLowHp ? new Set([...bs.bySlot.values()].map((x) => x.y * bs.width + x.x)) : null;
    const bypassClaimed = cmdLowHp ? new Set<number>() : null;
    for (const u of bs.ours) {
      if (hasMpOverflowRisk(u)) continue;
      const o = bySlot.get(u.slot);
      if (!o || o.mode === MODE_HOLD || o.mode === MODE_WAIT || o.mode === MODE_MOVE_ONLY) continue;
      const deferredRival = intel
        ? [...(intel.duels ?? []), ...(intel.adjEvents ?? [])]
            .filter(
              (ev) =>
                (ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer) &&
                isEventDeferred(ev, bs, victorySlot, false, Boolean(strategy.farming), hasMixed),
            )
            .map((ev) => bs.enemies.find((e) => e.officer === ev.enemyOfficer))
            .find((r): r is BattleUnit => Boolean(r))
        : undefined;
      const safeNonBoss = deferredRival ? nonBoss.filter((e) => dist(e, deferredRival) >= 3) : nonBoss;
      const pool = safeNonBoss.length > 0 ? safeNonBoss : nonBoss;
      const foe = pool.reduce((a, e) => (dist(u, e) + ratio(e) * 4 < dist(u, a) + ratio(a) * 4 ? e : a));
      const reachU = Math.max(1, classReach(u.cls));
      const mpU = CLASS_MOVE[u.cls] ?? 4;
      if (cmdLowHp && cmdRoll && bypassOcc && bypassClaimed && dist(u, cmdRoll) <= mpU + reachU && dist(u, foe) > reachU) {
        const stepPast = reachableCells(u, bs, terrain, bypassOcc, bypassClaimed)
          .filter((c) => dist(c, cmdRoll) > reachU)
          .sort((a, b) => dist(a, foe) - dist(b, foe) || dist(b, cmdRoll) - dist(a, cmdRoll))[0];
        if (stepPast) {
          bypassClaimed.add(stepPast.idx);
          o.mode = MODE_MOVE_ONLY;
          o.target = NONE;
          o.tx = stepPast.x;
          o.ty = stepPast.y;
          continue;
        }
      }
      const isProt = u.slot === bs.leader || u.slot === vipSlot;
      if (o.target === victorySlot || (deferredRival && ((o.mode === MODE_ATTACK && (!isProt || dist(u, deferredRival) <= mpU + 2)) || o.target === deferredRival.slot))) {
        o.mode = MODE_MOVE;
        o.target = foe.slot;
        o.tx = foe.x;
        o.ty = foe.y;
      }
    }
  }
  if (!intel) return finishOrders();

  // 1) Escape-only stage: keep runner AND escorts retreating toward exit zone together
  if (intel.preferredVictory === 'exit' && intel.exits.length > 0) {
    applyEscapeOrders(intel.exits[0]);
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }

  // 2) Continue steering active READY duelists & special adjacency officers toward their targets
  //    (NEVER rush deferred battle-ending/commander/multi-rout duels while other enemies remain,
  //     and never dive a wounded duelist alone into a surrounded enemy pack!)
  const rollCrisis = isSevereCombatCrisis(bs.ours.length, bs.enemies.length);
  const leaderAliveSafe = (!leader || ratio(leader) >= 0.42) && (!vip || ratio(vip) >= 0.42);
  if (leaderAliveSafe || rollCrisis) {
    const safeDuelDive = (actor: BattleUnit, rival: BattleUnit, endsBattle: boolean): boolean => {
      if (rollCrisis && endsBattle) return true;
      const nearbyEnemies = bs.enemies.filter((e) => e.slot !== rival.slot && dist(e, rival) <= 3).length;
      const minHp = nearbyEnemies <= 1 ? 0.45 : nearbyEnemies >= 3 ? 0.78 : 0.55;
      if (ratio(actor) < minHp) return false;
      return true;
    };
    const readyEntries: { actor: BattleUnit; rival: BattleUnit; label: string; unlocksMap: boolean; endsBattle: boolean; d: number }[] = [];
    const protectedRivalSlots = new Set<number>();
    const collect = (
      ev: { actorOfficer: number; enemyOfficer: number; endsBattle?: boolean; removesCount?: number; routsOfficers?: number[]; unlocksMap?: boolean },
      label: string,
    ) => {
      const rival = bs.enemies.find((e) => e.officer === ev.enemyOfficer);
      if (!rival) return;
      protectedRivalSlots.add(rival.slot);
      if (isEventDeferred(ev, bs, victorySlot, false, Boolean(strategy.farming), hasMixed)) return;
      const endsBattle = isBattleEndingEvent(ev, bs, victorySlot);
      if (!leaderAliveSafe && !endsBattle) return;
      const actor =
        ev.actorOfficer === 0x400
          ? bs.ours.slice().sort((a, b) => dist(a, rival) - dist(b, rival))[0]
          : bs.ours.find((u) => u.officer === ev.actorOfficer);
      if (actor && !hasMpOverflowRisk(actor) && safeDuelDive(actor, rival, endsBattle)) {
        readyEntries.push({ actor, rival, label, unlocksMap: Boolean(ev.unlocksMap), endsBattle, d: dist(actor, rival) });
      }
    };
    const duels = intel.duels ?? [];
    for (let i = 0; i < duels.length; i++) {
      if (!triggeredDuels.has(i)) collect(duels[i], '일기토');
    }
    const adjs = intel.adjEvents ?? [];
    for (let i = 0; i < adjs.length; i++) {
      if (!triggeredAdj.has(i)) collect(adjs[i], '특수 인접');
    }
    readyEntries.sort((a, b) => (b.unlocksMap ? 1 : 0) - (a.unlocksMap ? 1 : 0) || a.d - b.d);
    const chosenActorSlots = new Set<number>();
    for (const e of readyEntries) {
      if (chosenActorSlots.has(e.actor.slot)) continue;
      chosenActorSlots.add(e.actor.slot);
      const crisisSprint = rollCrisis && e.endsBattle;
      bySlot.set(e.actor.slot, {
        slot: e.actor.slot,
        mode: crisisSprint ? MODE_MOVE_ONLY : MODE_MOVE,
        target: crisisSprint ? NONE : e.rival.slot,
        tx: e.rival.x,
        ty: e.rival.y,
        text: `${e.actor.name}: ${e.label} 추격`,
      });
    }
    // Keep non-actor teammates from accidentally focus-firing any active duel/adjEvent rival
    if (protectedRivalSlots.size > 0) {
      const safeFoes = bs.enemies.filter((e) => !protectedRivalSlots.has(e.slot));
      for (const u of bs.ours) {
        if (chosenActorSlots.has(u.slot)) continue;
        const cur = bySlot.get(u.slot);
        if (!cur || !protectedRivalSlots.has(cur.target)) continue;
        if (safeFoes.length > 0) {
          const alt = safeFoes.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
          bySlot.set(u.slot, {
            slot: u.slot,
            mode: MODE_MOVE,
            target: alt.slot,
            tx: alt.x,
            ty: alt.y,
            text: `${u.name}: 일기토 대상 보존 우회`,
          });
        } else {
          bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 일기토 대기` });
        }
      }
    }
  }

  // 2b) Active MAP_CHIP switch continuity on ply >= 1: evict blocking non-actor allies and walk switch actor onto switch!
  if (intel?.mapSwitches?.length) {
    const swOcc = new Set([...bs.bySlot.values()].map((x) => x.y * bs.width + x.x));
    const swClaim = new Set<number>();
    for (let si = 0; si < intel.mapSwitches.length; si++) {
      if (triggeredSwitches?.has(si)) continue;
      const sw = intel.mapSwitches[si];
      const cx = Math.floor((sw.x1 + sw.x2) / 2);
      const cy = Math.floor((sw.y1 + sw.y2) / 2);
      const inSw = (x: number, y: number) => x >= sw.x1 && x <= sw.x2 && y >= sw.y1 && y <= sw.y2;
      const actor = bs.ours
        .filter((u) => (sw.officer === 0x400 || u.officer === sw.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.45)
        .sort((a, b) => dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }))[0];
      if (!actor) continue;
      const actorOcc = new Set(swOcc);
      for (const b of bs.ours) {
        if (b.slot === actor.slot || !inSw(b.x, b.y) || hasMpOverflowRisk(b)) continue;
        const stepOff = reachableCells(b, bs, terrain, swOcc, swClaim)
          .filter((c) => !inSw(c.x, c.y))
          .sort((a, c2) => dist(a, b) - dist(c2, b))[0];
        if (stepOff) {
          swClaim.add(stepOff.idx);
          if (b.slot < actor.slot) actorOcc.delete(b.y * bs.width + b.x);
          bySlot.set(b.slot, {
            slot: b.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stepOff.x,
            ty: stepOff.y,
            text: `${b.name}: 적교·성문 개방 비켜주기`,
          });
        }
      }
      const bestSw = reachableCells(actor, bs, terrain, actorOcc, swClaim)
        .slice()
        .sort((a, b) => (inSw(b.x, b.y) ? 1 : 0) - (inSw(a.x, a.y) ? 1 : 0) || dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }))[0];
      if (bestSw) swClaim.add(bestSw.idx);
      bySlot.set(actor.slot, {
        slot: actor.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: bestSw ? bestSw.x : cx,
        ty: bestSw ? bestSw.y : cy,
        text: `${actor.name}: 적교·성문 개방 이동`,
      });
    }
  }

  // 3) Steer nearest healthy eligible ally toward an uncollected nearby treasure tile when unguarded
  if (leaderHealthy && intel.treasures?.length) {
    for (let i = 0; i < intel.treasures.length; i++) {
      if (collectedTreasures.has(i)) continue;
      const tr = intel.treasures[i];
      const tx = Math.floor((tr.x1 + tr.x2) / 2);
      const ty = Math.floor((tr.y1 + tr.y2) / 2);
      const guardsNear = bs.enemies.filter((e) => dist(e, { x: tx, y: ty }) <= 5).length;
      if (guardsNear >= 2 && bs.enemies.length >= 3) continue;
      const eligible = bs.ours
        .filter((u) => (tr.officer === 0x400 || u.officer === tr.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.6)
        .sort((a, b) => {
          const aProt = a.slot === bs.leader || a.slot === vipSlot ? 1 : 0;
          const bProt = b.slot === bs.leader || b.slot === vipSlot ? 1 : 0;
          return (tr.officer === 0x400 ? aProt - bProt : 0) || dist(a, { x: tx, y: ty }) - dist(b, { x: tx, y: ty });
        });
      if (eligible.length && dist(eligible[0], { x: tx, y: ty }) <= 7) {
        const u = eligible[0];
        bySlot.set(u.slot, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: NONE,
          tx,
          ty,
          text: `${u.name}: 보물 회수`,
        });
      }
    }
  }

  // 4) Avoid premature escape tiles & keep non-boss sweep when combat victory preferred (only outside inFinish)
  if (intel.preferredVictory === 'combat-team-exp' && intel.exits.length > 0 && bs.enemies.length > 0) {
    for (const u of bs.ours) {
      const o = bySlot.get(u.slot);
      if (o && o.target === NONE && isInExitZone(intel, u.officer, o.tx, o.ty)) {
        o.mode = MODE_HOLD;
        o.tx = u.x;
        o.ty = u.y;
      }
    }
  }

  if (strategy.farming && bs.enemies.length >= 2) {
    const nonBoss = bs.enemies.filter((e) => e.slot !== victorySlot);
    if (nonBoss.length >= 1) {
      for (const u of bs.ours) {
        const o = bySlot.get(u.slot);
        if (o && o.target === victorySlot && u.slot !== bs.leader) {
          const foe = nonBoss.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
          o.target = foe.slot;
          o.tx = foe.x;
          o.ty = foe.y;
        }
      }
    }
  }

  return finishOrders();
}

// Reusable synchronous rollout workspace (avoids allocating 45 Unit + 20 Officer + unitAt buffers per rollout!)
const SCRATCH_UNITS: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, i) => newUnit(i));
const SCRATCH_OFFICERS: Officer[] = [];
let SCRATCH_UNIT_AT = new Uint8Array(0);
const SCRATCH_ALLY_MIN_HP = new Float64Array(PLAYER_SLOTS);

/**
 * Executes a direct standing TacticAction matching Classic DOS `aiblob.asm` + `commander.ts:2281`
 * semantics: direct morale-drop tactics (18..20) clamp enemy morale >= 1 and never inflict direct
 * morale-0 confusion/rout inside DGROUP.
 */
export function applyDirectTactic(
  state: CombatState,
  slot: number,
  tactic: number,
  target: number,
): boolean {
  const u = state.units[slot];
  if (!u || u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) return false;
  const isDirectMoraleDrop = tactic >= 18 && tactic <= 20;
  const targetBefore =
    isDirectMoraleDrop && target >= PLAYER_SLOTS && target < UNIT_SLOTS ? state.units[target] : null;
  const wasConfusedBefore = targetBefore ? (targetBefore.flags & UnitFlag.Confused) !== 0 : false;
  const res = castTactic(state, slot, tactic, target);
  if (targetBefore && targetBefore.status === Status.Field) {
    if (targetBefore.morale < 1) targetBefore.morale = 1;
    if (!wasConfusedBefore) targetBefore.flags &= ~UnitFlag.Confused;
  }
  for (const leftSlot of res.left) unitLeaves(state, leftSlot);
  return true;
}

/**
 * Executes a direct standing ItemAction (healing item or hardware-clamped non-lethal tactic book)
 * matching Classic DOS `aiblob.asm` execution.
 */
export function applyDirectItem(
  state: CombatState,
  slot: number,
  itemIdx: number,
  itemId: number,
  target: number,
): boolean {
  const res = tacticBookSpec(itemId)
    ? useTacticBookItem(state, slot, itemIdx, target, true)
    : useHealingItem(state, slot, itemIdx, target);
  return res.ok;
}

function prepareRolloutWorkspace(snap: SimSnapshot): { units: Unit[]; officers: Officer[]; unitAt: Uint8Array } {
  for (let i = 0; i < UNIT_SLOTS; i++) {
    SCRATCH_UNITS[i].status = Status.Empty;
  }
  for (let k = 0; k < snap.activeSlots.length; k++) {
    const slot = snap.activeSlots[k];
    const src = snap.units[slot];
    const dst = SCRATCH_UNITS[slot];
    dst.officer = src.officer;
    dst.slot = src.slot;
    dst.x = src.x;
    dst.y = src.y;
    dst.target = src.target;
    dst.tx = src.tx;
    dst.ty = src.ty;
    dst.order = src.order;
    dst.status = src.status;
    dst.flags = src.flags;
    dst.mode = src.mode;
    dst.morale = src.morale;
    dst.mp = src.mp;
  }
  const nOff = snap.officers.length;
  while (SCRATCH_OFFICERS.length < nOff) {
    SCRATCH_OFFICERS.push({
      lead: 0,
      force: 0,
      intel: 0,
      hp: 0,
      cls: 0,
      level: 1,
      exp: 0,
      items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    });
  }
  for (let i = 0; i < nOff; i++) {
    const src = snap.officers[i];
    const dst = SCRATCH_OFFICERS[i];
    dst.lead = src.lead;
    dst.force = src.force;
    dst.intel = src.intel;
    dst.hp = src.hp;
    dst.cls = src.cls;
    dst.level = src.level;
    dst.exp = src.exp;
    const si = src.items;
    const di = dst.items;
    for (let j = 0; j < 8; j++) di[j] = si[j];
  }
  const cells = snap.width * snap.height;
  if (SCRATCH_UNIT_AT.length !== cells) SCRATCH_UNIT_AT = new Uint8Array(cells);
  SCRATCH_UNIT_AT.fill(NONE);
  return { units: SCRATCH_UNITS, officers: SCRATCH_OFFICERS, unitAt: SCRATCH_UNIT_AT };
}

function runSingleRollout(
  snap: SimSnapshot,
  candidate: CandidatePlan,
  strategy: Strategy,
  depth: number,
  seed: number,
): SingleRollout {
  const rng = new Rng(seed);
  const { units, officers, unitAt } = prepareRolloutWorkspace(snap);

  const field = {
    width: snap.width,
    height: snap.height,
    terrain: snap.terrain,
    unitAt,
    units,
    officers,
  };
  rebuildUnitMap(field);

  const aiState = createAiState(field, rng, snap.items, snap.learn, snap.weather);
  const state = Object.assign(aiState, { closeup: snap.closeup, officerIds: snap.officerIds });

  const fp = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  const snapRemaining = snap.turnLimit > 0 ? snap.turnLimit - (snap.turn + 1) : Infinity;
  const snapHasFarmRes =
    (snap.initHasBand && snap.initFarmableBandPotential > 0) ||
    (snap.initPlayerCount >= 2 && snap.initFarmableMp >= 4) ||
    snap.initChipFarmReady;
  const snapDynamicFinish = computeDynamicFinishTurns(
    snap.initCmdDist,
    snap.initMinCmdDist,
    snap.turnLimit,
    fp.finishTurns,
    snap.bossOnRecovery,
    snap.hasAreaAmbush,
    (snap.initEnemyCount <= 1 || snap.initIsolatedRecBoss) && !snap.hasFutureTurnAmbush,
    snap.initCmdHpRatio,
    snap.initFighterCount,
    snapHasFarmRes,
    snap.bossDuelDist,
    snap.victorySlot === NONE && snap.stageIntel?.routVictoryOnly ? snap.initEnemyCount : 0,
    snap.staticDefenders,
  );
  const snapInFinish = !strategy.farming || snapRemaining <= snapDynamicFinish;

  const hasLeader = snap.leader !== NONE && snap.leader < PLAYER_SLOTS && units[snap.leader].status === Status.Field;
  const hasVip = snap.vipSlot !== NONE && snap.vipSlot < PLAYER_SLOTS && units[snap.vipSlot].status === Status.Field;
  const intel = snap.stageIntel;
  const activeDuels = intel?.duels ?? [];
  const activeAdjEvents = intel?.adjEvents ?? [];
  const activeTreasures = intel?.treasures ?? [];
  const activeSwitches = intel?.mapSwitches ?? [];
  const hasFutureTurnAmbushSnap = snap.hasFutureTurnAmbush;
  const initLeaderHpRatio = hasLeader
    ? officers[units[snap.leader].officer].hp / Math.max(1, snap.initLeaderHp)
    : 1;
  const initVipHpRatio = hasVip
    ? officers[units[snap.vipSlot].officer].hp / Math.max(1, maxHp(officers[units[snap.vipSlot].officer]))
    : 1;
  const bossNotSpawnedYet = Boolean(
    intel && intel.victoryOfficer !== null && !intel.routVictoryOnly && snap.victorySlot === NONE,
  );
  const snapSafeFarmEligible =
    strategy.farming &&
    !snapInFinish &&
    !bossNotSpawnedYet &&
    snap.turnLimit > 0 &&
    snapRemaining >= snapDynamicFinish + 2 &&
    !hasFutureTurnAmbushSnap &&
    (activeTreasures.length === 0 || snap.initEnemyCount <= 1 || snap.initTwoEnemySandbag || snap.initIsolatedRecBoss) &&
    activeSwitches.length === 0 &&
    !snap.imminentReinforcement &&
    snap.initEnemyCount <= (snap.initIsolatedRecBoss ? 5 : Math.max(3, fp.spareEnemies)) &&
    snap.initCmdDist < 12 &&
    initLeaderHpRatio >= 0.72 &&
    initVipHpRatio >= 0.72 &&
    snapHasFarmRes;
  const triggeredDuels = new Set<number>();
  const triggeredAdj = new Set<number>();
  const collectedTreasures = new Set<number>();
  const triggeredSwitches = new Set<number>();
  let switchEarlinessBonus = 0;
  let prematureDuelCount = 0;
  let prematureDuelMissedEnemies = 0;
  let readyFinishDuels = 0;
  let deferredFarmDuels = 0;
  let prematureAdjCount = 0;
  let prematureAdjMissedEnemies = 0;
  let readyFinishAdj = 0;
  let deferredFarmAdj = 0;
  let unlockEventsTriggered = 0;
  let ambushTriggered = false;
  let trippedWoundedAmbush = false;
  let leaderMinHpRatio = 1;
  let vipMinHpRatio = 1;
  let won = false;
  let wonViaExit = false;
  let prematureExit = false;
  let leaderDied = false;
  let vipDied = false;
  let turnsSimulated = 0;
  let hitTurnLimit = false;
  const initHasVictoryUnit = snap.victorySlot < UNIT_SLOTS && snap.units[snap.victorySlot]?.status === Status.Field;

  const checkFlags = () => {
    if (hasLeader && units[snap.leader].status !== Status.Field) {
      leaderDied = true;
      leaderMinHpRatio = 0;
    }
    if (hasVip && units[snap.vipSlot].status !== Status.Field) {
      vipDied = true;
      vipMinHpRatio = 0;
    }
    const cmdDead = initHasVictoryUnit && units[snap.victorySlot].status !== Status.Field;
    let aliveEnemies = 0;
    for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
      if (units[i].status === Status.Field) aliveEnemies++;
    }
    if ((intel?.hasCombatVictory ?? true) && (cmdDead || aliveEnemies === 0)) won = true;
  };

  /** Checks adjacency duels/persuasion (trigger 4), treasures, ambushes, and exits right after a player unit acts. */
  const checkPlayerUnitEvents = (actorSlot: number) => {
    if (!intel) return;
    const u = units[actorSlot];
    if (u.status !== Status.Field) return;
    const actorOffId = snap.officerIds[u.officer];

    const countOtherEnemies = (excludeSlot: number): number => {
      let n = 0;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        if (i !== excludeSlot && units[i].status === Status.Field) n++;
      }
      return n;
    };
    const countAliveRouted = (routs?: number[]): number => {
      if (!routs || !routs.length) return 0;
      let n = 0;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        const eu = units[i];
        if (eu.status === Status.Field && routs.includes(snap.officerIds[eu.officer])) n++;
      }
      return n;
    };
    const removeRouted = (routs?: number[]) => {
      if (!routs || !routs.length) return;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        const eu = units[i];
        if (eu.status === Status.Field && routs.includes(snap.officerIds[eu.officer])) {
          unitLeaves(state, i);
        }
      }
    };

    // 1) Active duel check (orthogonally adjacent N/E/S/W, dist === 1)
    for (let di = 0; di < activeDuels.length; di++) {
      if (triggeredDuels.has(di)) continue;
      const d = activeDuels[di];
      if (d.actorOfficer !== 0x400 && d.actorOfficer !== actorOffId) continue;
      for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
        const eu = units[es];
        if (eu.status !== Status.Field) continue;
        if (snap.officerIds[eu.officer] !== d.enemyOfficer) continue;
        if (Math.abs(u.x - eu.x) + Math.abs(u.y - eu.y) === 1) {
          triggeredDuels.add(di);
          const otherAlive = countOtherEnemies(es);
          const aliveRouted = countAliveRouted(d.routsOfficers);
          const isBattleEnd = Boolean(d.endsBattle || es === snap.victorySlot);
          const isMapUnlock = Boolean(d.unlocksMap && !isBattleEnd);
          const hasGenericMulti = !isMapUnlock && !d.routsOfficers?.length && (d.removesCount ?? 0) >= 2;
          if (isMapUnlock) {
            unlockEventsTriggered++;
          } else if (isBattleEnd || hasGenericMulti) {
            if (strategy.farming && !snapInFinish && otherAlive > 0) {
              prematureDuelCount++;
              prematureDuelMissedEnemies = Math.max(prematureDuelMissedEnemies, otherAlive);
            } else if (snapSafeFarmEligible) {
              deferredFarmDuels++;
            } else {
              readyFinishDuels++;
            }
          } else if (aliveRouted > 0 && strategy.farming && !snapInFinish) {
            prematureDuelCount++;
            prematureDuelMissedEnemies = Math.max(prematureDuelMissedEnemies, aliveRouted);
          }
          const ao = officers[u.officer];
          gainExp(ao, actorOffId, ao.exp + 100);
          if (d.defeatsEnemy || es === snap.victorySlot) {
            unitLeaves(state, es);
          }
          if (d.routsOfficers?.length) {
            removeRouted(d.routsOfficers);
          }
          checkFlags();
          if (d.endsBattle) {
            won = true;
          }
          break;
        }
      }
    }

    // 1b) Active non-duel beneficial adjacency events (persuasion / defection / enemy halve / item / MAP_CHIP unlock)
    for (let ai = 0; ai < activeAdjEvents.length; ai++) {
      if (triggeredAdj.has(ai)) continue;
      const ev = activeAdjEvents[ai];
      if (ev.actorOfficer !== 0x400 && ev.actorOfficer !== actorOffId) continue;
      for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
        const eu = units[es];
        if (eu.status !== Status.Field) continue;
        if (snap.officerIds[eu.officer] !== ev.enemyOfficer) continue;
        if (Math.abs(u.x - eu.x) + Math.abs(u.y - eu.y) === 1) {
          triggeredAdj.add(ai);
          const otherAlive = countOtherEnemies(es);
          const aliveRouted = countAliveRouted(ev.routsOfficers);
          const isBattleEnd = Boolean(ev.endsBattle || es === snap.victorySlot);
          const isMapUnlock = Boolean(ev.unlocksMap && !isBattleEnd);
          const hasGenericMulti = !isMapUnlock && !ev.routsOfficers?.length && (ev.removesCount ?? 0) >= 2;
          if (isMapUnlock) {
            unlockEventsTriggered++;
          } else if (isBattleEnd || hasGenericMulti) {
            if (strategy.farming && !snapInFinish && otherAlive > 0) {
              prematureAdjCount++;
              prematureAdjMissedEnemies = Math.max(prematureAdjMissedEnemies, otherAlive);
            } else if (snapSafeFarmEligible) {
              deferredFarmAdj++;
            } else {
              readyFinishAdj++;
            }
          } else if (aliveRouted > 0 && strategy.farming && !snapInFinish) {
            prematureAdjCount++;
            prematureAdjMissedEnemies = Math.max(prematureAdjMissedEnemies, aliveRouted);
          }
          if (ev.kind === 'defect' || ev.kind === 'remove') {
            unitLeaves(state, es);
          } else if (ev.kind === 'halve') {
            officers[eu.officer].hp = Math.max(1, Math.floor(officers[eu.officer].hp / 2));
          }
          if (ev.routsOfficers?.length) {
            removeRouted(ev.routsOfficers);
          }
          checkFlags();
          if (ev.endsBattle) {
            won = true;
          }
          break;
        }
      }
    }

    // 2) Collectible treasure / hidden item cells (unitAt / unitInArea -> ADD_ITEM)
    if (!snapInFinish) {
      for (let ti = 0; ti < activeTreasures.length; ti++) {
        if (collectedTreasures.has(ti)) continue;
        const tr = activeTreasures[ti];
        if ((tr.officer === 0x400 || tr.officer === actorOffId) && u.x >= tr.x1 && u.x <= tr.x2 && u.y >= tr.y1 && u.y <= tr.y2) {
          collectedTreasures.add(ti);
        }
      }
    }

    // 2b) Active MAP_CHIP switch cells (lowering a drawbridge or opening a gate — tracked in ALL phases!)
    for (let si = 0; si < activeSwitches.length; si++) {
      if (triggeredSwitches.has(si)) continue;
      const sw = activeSwitches[si];
      if ((sw.officer === 0x400 || sw.officer === actorOffId) && u.x >= sw.x1 && u.x <= sw.x2 && u.y >= sw.y1 && u.y <= sw.y2) {
        triggeredSwitches.add(si);
        switchEarlinessBonus += Math.max(0, depth - turnsSimulated) * 8_000;
      }
    }

    // 3) Area ambush / garrison wake-up warning: evaluate ONLY the first unit to cross an untriggered ambush line
    //    (once a healthy frontline tank springs the trap on ply 1, follow-up allies on ply 2-3 must NOT be penalized
    //    into stalling outside the zone!). Penalize heavily if tripped while engaged, wounded, or by leader/frail support.
    const onActiveSwitch = activeSwitches.some(
      (sw) => (sw.officer === 0x400 || sw.officer === actorOffId) && u.x >= sw.x1 && u.x <= sw.x2 && u.y >= sw.y1 && u.y <= sw.y2,
    );
    if (!ambushTriggered && !onActiveSwitch && isInAmbushZone(intel, actorOffId, u.x, u.y)) {
      ambushTriggered = true;
      const lu = hasLeader ? units[snap.leader] : null;
      const leaderLow = lu && lu.status === Status.Field && officers[lu.officer].hp / Math.max(1, maxHp(officers[lu.officer])) < 0.72;
      const anyAllyLow = snap.playerSlots.some((ps) => {
        const pu = units[ps];
        return pu.status === Status.Field && officers[pu.officer].hp / Math.max(1, maxHp(officers[pu.officer])) < 0.52;
      });
      const hasHealthyTank = snap.playerSlots.some((ps) => {
        if (ps === snap.leader || ps === snap.vipSlot) return false;
        const pu = units[ps];
        if (pu.status !== Status.Field) return false;
        const pCls = officers[pu.officer].cls;
        if (pCls === CLASS_SORCERER || pCls === CLASS_BAND || pCls === CLASS_SUPPLY) return false;
        return officers[pu.officer].hp / Math.max(1, maxHp(officers[pu.officer])) >= 0.65;
      });
      const actorCls = officers[u.officer].cls;
      const fragileScout =
        hasHealthyTank &&
        (actorSlot === snap.leader ||
          actorSlot === snap.vipSlot ||
          actorCls === CLASS_SORCERER ||
          actorCls === CLASS_BAND ||
          actorCls === CLASS_SUPPLY);
      let engagedMobile = false;
      for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
        const eu = units[es];
        if (eu.status === Status.Field && !isSleepingEnemy(eu)) {
          engagedMobile = true;
          break;
        }
      }
      if (!snapInFinish && (leaderLow || anyAllyLow || engagedMobile || fragileScout)) trippedWoundedAmbush = true;
    }

    // 4) Exit victory zone check (unitAt / unitInArea -> BATTLE_END):
    //    Always wins on escape-only stages; on dual-victory stages, avoid premature exit while healthy & farming,
    //    but allow emergency escape victory during snapInFinish or severe squad crisis so we NEVER lose by timeout!
    const snapCombatCrisis =
      isCombatCrisis(snap.initPlayerCount, snap.initEnemyCount);
    if (intel.exits.length > 0 && isInExitZone(intel, actorOffId, u.x, u.y)) {
      if (intel.preferredVictory === 'exit' || snapInFinish || snapCombatCrisis) {
        won = true;
        wonViaExit = true;
      } else {
        let aliveEnemies = 0;
        for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
          if (units[i].status === Status.Field) aliveEnemies++;
        }
        if (aliveEnemies > 0) prematureExit = true;
      }
    }
  };

  SCRATCH_ALLY_MIN_HP.fill(1);
  for (let k = 0; k < snap.playerSlots.length; k++) {
    const slot = snap.playerSlots[k];
    if (slot === snap.leader) continue;
    const u = units[slot];
    if (u.status === Status.Field) {
      const o = officers[u.officer];
      SCRATCH_ALLY_MIN_HP[slot] = Math.max(0, o.hp / Math.max(1, maxHp(o)));
    }
  }

  const recordLeaderMinHp = () => {
    if (hasLeader) {
      const lu = units[snap.leader];
      if (lu.status !== Status.Field) {
        leaderDied = true;
        leaderMinHpRatio = 0;
      } else {
        const lo = officers[lu.officer];
        const r = Math.max(0, lo.hp / Math.max(1, maxHp(lo)));
        if (r < leaderMinHpRatio) leaderMinHpRatio = r;
      }
    }
    if (hasVip) {
      const vu = units[snap.vipSlot];
      if (vu.status !== Status.Field) {
        vipDied = true;
        vipMinHpRatio = 0;
      } else {
        const vo = officers[vu.officer];
        const r = Math.max(0, vo.hp / Math.max(1, maxHp(vo)));
        if (r < vipMinHpRatio) vipMinHpRatio = r;
      }
    }
    for (let k = 0; k < snap.playerSlots.length; k++) {
      const slot = snap.playerSlots[k];
      if (slot === snap.leader) continue;
      const au = units[slot];
      if (au.status !== Status.Field) {
        SCRATCH_ALLY_MIN_HP[slot] = 0;
      } else {
        const ao = officers[au.officer];
        const r = Math.max(0, ao.hp / Math.max(1, maxHp(ao)));
        if (r < SCRATCH_ALLY_MIN_HP[slot]) SCRATCH_ALLY_MIN_HP[slot] = r;
      }
    }
  };

  const checkStatus = () => {
    checkFlags();
    recordLeaderMinHp();
  };

  const runRegen = (isPlayer: boolean) => {
    const lo = isPlayer ? 0 : PLAYER_SLOTS;
    const hi = isPlayer ? PLAYER_SLOTS : UNIT_SLOTS;
    for (let i = lo; i < hi; i++) {
      const u = units[i];
      const onField = u.status === Status.Field;
      const o = onField ? officers[u.officer] : { lead: 50, hp: 0, cls: 0, level: 1, exp: 0, force: 0, intel: 0, items: [] };
      const terr = onField ? state.terrain[u.y * state.width + u.x] : 0;
      const bandLvl = onField && o.cls === CLASS_BAND ? o.level : undefined;
      const r = regenerate(rng, o, u.morale, onField, terr, bandLvl);
      if (!onField) continue;
      o.hp = r.hp;
      if (r.morale !== null) setMorale(rng, u, o.lead, r.morale);
      if (r.bandMp > 0) {
        for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
          const nx = u.x + dx;
          const ny = u.y + dy;
          if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height) continue;
          const adjSlot = state.unitAt[ny * state.width + nx];
          if (adjSlot !== NONE && adjSlot < PLAYER_SLOTS) {
            const adjU = units[adjSlot];
            const adjMax = maxMp(officers[adjU.officer]) & 0xff;
            adjU.mp = Math.min(adjMax, adjU.mp + r.bandMp);
          }
        }
      }
      tryCure(rng, u, o.lead);
    }
  };

  let itemsCost = 0;
  let ply0WeightedExp = 0;
  let ply0WeightedLevels = 0;

  const itemScoreCost = (id: number): number => {
    const bSpec = tacticBookSpec(id);
    if (bSpec) return 220 + bSpec.power * 200;
    const spec = healingItemSpec(id);
    if (!spec) return 2_500;
    if (spec.area) return 4_500 + spec.power * 1_000;
    if (spec.kind === 3) return 4_200 + spec.power * 1_100;
    if (spec.kind === 1) return 1_400 + spec.power * 1_650;
    return 1_800 + spec.power * 600;
  };

  const allowEmergencyEscapeRoll =
    snapInFinish ||
    isCombatCrisis(snap.initPlayerCount, snap.initEnemyCount);
  let ply0EscapeIntent = false;
  if (allowEmergencyEscapeRoll && intel && intel.exits.length > 0 && (!snap.exitDistMap || snap.exitTarget !== null)) {
    const ex = intel.exits[0];
    const ecx = snap.exitTarget ? snap.exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const ecy = snap.exitTarget ? snap.exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const runnerSlot =
      snap.playerSlots.find((ps) => units[ps].status === Status.Field && snap.officerIds[units[ps].officer] === ex.officer) ??
      (hasLeader ? snap.leader : NONE);
    if (runnerSlot !== NONE) {
      const ru = units[runnerSlot];
      const ro = candidate.orders.find((o) => o.slot === runnerSlot);
      if (ro && ro.target === NONE && (ro.mode === MODE_MOVE_ONLY || ro.mode === MODE_MOVE)) {
        const ruCost = snap.exitDistMap ? snap.exitDistMap[ru.y * snap.width + ru.x] : EXIT_UNREACHABLE;
        const roCost = snap.exitDistMap ? snap.exitDistMap[ro.ty * snap.width + ro.tx] : EXIT_UNREACHABLE;
        const closerByPath =
          ruCost < EXIT_UNREACHABLE && roCost < EXIT_UNREACHABLE
            ? roCost < ruCost
            : dist({ x: ro.tx, y: ro.ty }, { x: ecx, y: ecy }) < dist(ru, { x: ecx, y: ecy });
        if (isInExitZone(intel, snap.officerIds[ru.officer], ro.tx, ro.ty) || (ro.tx === ecx && ro.ty === ecy) || closerByPath) {
          ply0EscapeIntent = true;
        }
      }
    }
  }

  for (let ply = 0; ply < depth && !won && !leaderDied && !vipDied; ply++) {
    const curTurn = snap.turn + ply;
    if (snap.turnLimit > 0 && curTurn >= snap.turnLimit) {
      hitTurnLimit = true;
      break;
    }
    turnsSimulated++;

    if (ply > 0) {
      state.weather = nextWeather(rng, state.weather);
      const active = snap.activeSlots;
      for (let k = 0; k < active.length; k++) units[active[k]].flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
      runRegen(true);
    }

    let orders: Order[];
    let actions: TacticAction[];
    let itemActions: ItemAction[];
    let preMoves: PreMove[];
    if (ply === 0) {
      orders = candidate.orders;
      actions = candidate.actions;
      itemActions = candidate.itemActions;
      preMoves = candidate.preMoves;
    } else {
      const bs = snapshotToBattleState(units, officers, snap, curTurn, state.weather);
      orders = rolloutStepOrders(
        bs,
        state.terrain,
        strategy,
        intel,
        snap.victorySlot,
        triggeredDuels,
        triggeredAdj,
        collectedTreasures,
        snapInFinish,
        ply0EscapeIntent,
        snap.vipSlot,
        snapSafeFarmEligible,
        snap.exitTarget,
        snap.cmdDistMap,
        snap.initCmdX,
        snap.initCmdY,
        triggeredSwitches,
      );
      actions = (
        snapSafeFarmEligible || (strategy.farming && !snapInFinish)
          ? augmentPlannerActions(bs, strategy, orders, snap.vipSlot, snapInFinish)
          : decideActions(bs, strategy, orders, snap.vipSlot)
      ).filter((a) => {
        const u = bs.bySlot.get(a.slot);
        return !u || !hasMpOverflowRisk(u);
      });
      itemActions = filterSafeItemActions(bs, orders, decideItemActions(bs, orders, actions, snap.vipSlot), snap.vipSlot);
      preMoves = [];
    }

    for (const o of orders) {
      const u = units[o.slot];
      if (u.status !== Status.Field) continue;
      u.target = o.target;
      u.tx = o.tx;
      u.ty = o.ty;
      u.mode = o.mode;
    }

    // Execute direct pre-moves BEFORE tactics & healing items (if any)
    for (const pm of preMoves) {
      const u = units[pm.slot];
      if (!u || pm.slot < 0 || pm.slot >= PLAYER_SLOTS) continue;
      if (u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
      if (pm.x < 0 || pm.y < 0 || pm.x >= state.width || pm.y >= state.height) continue;
      if (u.x === pm.x && u.y === pm.y) continue;
      const destIdx = pm.y * state.width + pm.x;
      if (state.unitAt[destIdx] !== NONE) continue;
      const oldIdx = u.y * state.width + u.x;
      if (state.unitAt[oldIdx] === u.slot) state.unitAt[oldIdx] = NONE;
      u.x = pm.x;
      u.y = pm.y;
      state.unitAt[destIdx] = u.slot;
      u.flags |= UnitFlag.Moved;
    }

    for (const a of actions) {
      if (!applyDirectTactic(state, a.slot, a.tactic, a.target)) continue;
      checkFlags();
      if (!won && !leaderDied && !vipDied) checkPlayerUnitEvents(a.slot);
      if (won || leaderDied || vipDied) break;
    }

    if (!won && !leaderDied && !vipDied) {
      for (const ia of itemActions) {
        if (applyDirectItem(state, ia.slot, ia.itemIdx, ia.itemId, ia.target)) {
          itemsCost += itemScoreCost(ia.itemId);
          checkPlayerUnitEvents(ia.slot);
        }
      }
    }
    recordLeaderMinHp();

    if (!won && !leaderDied && !vipDied) {
      for (const slot of actionOrder(state, true)) {
        const u = units[slot];
        if (u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
        const out = aiTakeTurn(state, u);
        if (out?.hit) for (const leftSlot of out.hit.left) unitLeaves(state, leftSlot);
        if (out?.cast) for (const leftSlot of out.cast.left) unitLeaves(state, leftSlot);
        checkStatus();
        if (!won && !leaderDied && !vipDied) checkPlayerUnitEvents(slot);
        if (won || leaderDied || vipDied) break;
      }
    }

    if (!won && !leaderDied && !vipDied) {
      runRegen(false);
      for (const slot of actionOrder(state, false)) {
        const u = units[slot];
        if (u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
        const out = aiTakeTurn(state, u);
        if (out?.hit) for (const leftSlot of out.hit.left) unitLeaves(state, leftSlot);
        if (out?.cast) for (const leftSlot of out.cast.left) unitLeaves(state, leftSlot);
        checkStatus();
        if (won || leaderDied || vipDied) break;
      }
    }
    if (ply === 0) {
      for (const slot of snap.playerSlots) {
        const o = officers[units[slot].officer];
        const startVal = snap.initExpTotal.get(slot) ?? 0;
        const startLevel = Math.floor(startVal / 100);
        const curVal = o.level * 100 + o.exp;
        const dExp = Math.max(0, curVal - startVal);
        const urgW = snap.initUrgencyWeight.get(slot) ?? 1.0;
        ply0WeightedExp += dExp * urgW;
        ply0WeightedLevels += Math.max(0, o.level - startLevel) * urgW;
      }
    }
  }
  recordLeaderMinHp();

  const endTurn = snap.turn + turnsSimulated;
  const timedOut = !won && !leaderDied && !vipDied && snap.turnLimit > 0 && (hitTurnLimit || endTurn >= snap.turnLimit);

  // Team victory EXP bonus (DATA kind=4): awarded to EVERY surviving teammate,
  // EXCEPT on premature wins (remaining non-boss enemies / uncollected treasures / imminent reinforcements)
  // so the 3-turn horizon never treats early battle termination as free bonus EXP!
  if (won) {
    let earlyNonBoss = 0;
    for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
      if (units[i].status === Status.Field && i !== snap.victorySlot) earlyNonBoss++;
    }
    let alivePlayersEnd = 0;
    for (const slot of snap.playerSlots) if (units[slot].status === Status.Field) alivePlayersEnd++;
    const earlyHealthy = leaderMinHpRatio >= 0.35 && alivePlayersEnd >= snap.initPlayerCount;
    const earlyUncollected = activeTreasures.length > collectedTreasures.size;
    const isPrematureWinBonus =
      strategy.farming &&
      !snapInFinish &&
      earlyHealthy &&
      (earlyNonBoss >= 1 ||
        ((snapSafeFarmEligible || snap.initHasRecNonBoss || snap.initLurableSandbag || snap.initIsolatedRecBoss) &&
          leaderMinHpRatio >= 0.65 &&
          vipMinHpRatio >= 0.65) ||
        (!wonViaExit && earlyUncollected && snapRemaining >= snapDynamicFinish + 2) ||
        (!wonViaExit && snap.imminentReinforcement && snapRemaining >= snapDynamicFinish + 5));
    if (!isPrematureWinBonus) {
      const bonus = wonViaExit
        ? Math.max(0, ...(intel?.exits.map((e) => e.teamBonusExp) ?? [0]))
        : intel && intel.combatVictoryBonusExp > 0
          ? intel.combatVictoryBonusExp
          : 35;
      if (bonus > 0) {
        for (const slot of snap.playerSlots) {
          const u = units[slot];
          if (u.status !== Status.Field) continue;
          const o = officers[u.officer];
          gainExp(o, snap.officerIds[u.officer], o.exp + bonus);
        }
      }
    }
  }

  let endPlayerHp = 0;
  let endPlayerMp = 0;
  let endPlayerCount = 0;
  let endEnemyHp = 0;
  let endEnemyCount = 0;
  let nonBossEnemiesLeft = 0;
  let expGained = 0;
  let weightedExpGained = 0;
  let levelsGained = 0;
  let weightedLevelsGained = 0;
  let mpOverflows = 0;
  let allyConfused = 0;
  let enemyConfused = 0;
  let woundedAllyPenalty = 0;
  let minAllyHpRatio = 1;

  for (const slot of snap.playerSlots) {
    const u = units[slot];
    const o = officers[u.officer];
    if (u.status === Status.Field) {
      endPlayerCount++;
      endPlayerHp += o.hp;
      endPlayerMp += u.mp;
      if (u.flags & UnitFlag.Confused) allyConfused++;
      if (slot !== snap.leader && slot !== snap.vipSlot) {
        const endR = Math.max(0, o.hp / Math.max(1, maxHp(o)));
        const minR = Math.min(endR, SCRATCH_ALLY_MIN_HP[slot]);
        if (minR < minAllyHpRatio) minAllyHpRatio = minR;
        if (minR < 0.42) woundedAllyPenalty += (0.42 - minR) * 24_000;
        if (minR < 0.22) woundedAllyPenalty += (0.22 - minR) * 52_000;
        if (minR < 0.1) woundedAllyPenalty += (0.1 - minR) * 80_000;
      }
    } else if (slot !== snap.leader && slot !== snap.vipSlot) {
      minAllyHpRatio = 0;
    }
    const startVal = snap.initExpTotal.get(slot) ?? 0;
    const startLevel = Math.floor(startVal / 100);
    const endVal = o.level * 100 + o.exp;
    const deltaExp = Math.max(0, endVal - startVal);
    expGained += deltaExp;
    const urgW = snap.initUrgencyWeight.get(slot) ?? 1.0;
    weightedExpGained += deltaExp * urgW;
    const dLv = Math.max(0, o.level - startLevel);
    levelsGained += dLv;
    weightedLevelsGained += dLv * urgW;
    if (o.intel === 94 && o.level >= 99) mpOverflows++;
  }

  let endCmdHp = 0;
  let hasMobileEnd = false;
  let hasSleepEnd = false;
  for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
    const u = units[i];
    if (u.status !== Status.Field) continue;
    endEnemyCount++;
    if (i !== snap.victorySlot) nonBossEnemiesLeft++;
    const ehp = officers[u.officer].hp;
    endEnemyHp += ehp;
    if (i === snap.victorySlot) endCmdHp = ehp;
    if (u.flags & UnitFlag.Confused) enemyConfused++;
    if (isSleepingEnemy(u)) hasSleepEnd = true;
    else hasMobileEnd = true;
  }

  const allyDeaths = Math.max(0, snap.initPlayerCount - endPlayerCount);
  const enemyKills = Math.max(0, snap.initEnemyCount - endEnemyCount);
  const allyDmg = Math.max(0, snap.initPlayerHp - endPlayerHp);
  const allyHealNet = Math.max(0, endPlayerHp - snap.initPlayerHp);
  const mpSpent = Math.max(0, snap.initPlayerMp - endPlayerMp);
  const enemyDmg = Math.max(0, snap.initEnemyHp - endEnemyHp);
  const bossDmg = Math.max(0, snap.initCmdHp - endCmdHp);
  const nonBossDmg = Math.max(0, enemyDmg - bossDmg);

  const remaining = snap.turnLimit > 0 ? snap.turnLimit - (snap.turn + 1) : Infinity;
  const anyNeedExp = snap.playerSlots.some((slot) => {
    const u = units[slot];
    if (u.status !== Status.Field) return false;
    const o = officers[u.officer];
    return needsExp({ level: o.level, intel: o.intel });
  });
  const hasAliveBand = snap.playerSlots.some(
    (slot) => units[slot].status === Status.Field && officers[units[slot].officer].cls === CLASS_BAND,
  );
  const hasFarmResource =
    (hasAliveBand && snap.initFarmableBandPotential > 0) ||
    (snap.initPlayerCount >= 2 && snap.initFarmableMp >= 4) ||
    snap.initChipFarmReady;
  const dynamicFinishTurns = computeDynamicFinishTurns(
    snap.initCmdDist,
    snap.initMinCmdDist,
    snap.turnLimit,
    fp.finishTurns,
    snap.bossOnRecovery,
    snap.hasAreaAmbush,
    (snap.initEnemyCount <= 1 || snap.initIsolatedRecBoss) && !snap.hasFutureTurnAmbush,
    snap.initCmdHpRatio,
    snap.initFighterCount,
    hasFarmResource,
    snap.bossDuelDist,
    snap.victorySlot === NONE && snap.stageIntel?.routVictoryOnly ? snap.initEnemyCount : 0,
    snap.staticDefenders,
  );
  const inFinish = !strategy.farming || remaining <= dynamicFinishTurns || !anyNeedExp;
  const finalCrunch = inFinish && snap.turnLimit > 0 && remaining <= 5;
  const urgentPush = inFinish || (snap.turnLimit > 0 && remaining <= dynamicFinishTurns + 3);
  const hasFutureTurnAmbush = snap.hasFutureTurnAmbush;
  const hasAreaFarmer = snap.playerSlots.some((slot) => {
    const u = units[slot];
    if (u.status !== Status.Field) return false;
    const o = officers[u.officer];
    if (!needsExp({ level: o.level, intel: o.intel })) return false;
    return castableTactics(o, Math.max(u.mp, hasAliveBand ? 16 : u.mp), snap.learn).some((t) => t >= 30 && t <= 35);
  });
  const endLeaderHp =
    snap.leader < UNIT_SLOTS && units[snap.leader]?.status === Status.Field
      ? officers[units[snap.leader].officer].hp
      : 0;
  const initLeaderMax =
    snap.leader < UNIT_SLOTS && snap.units[snap.leader]?.status === Status.Field
      ? Math.max(1, maxHp(snap.officers[snap.units[snap.leader].officer]))
      : 1;
  const initLeaderRatio = snap.initLeaderHp / initLeaderMax;
  const leaderSafeStaticFarm =
    snap.bossStatic && snap.initEnemyCount === 1 && endLeaderHp >= snap.initLeaderHp && endLeaderHp > 0;
  let endHasRecNonBoss = false;
  for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
    const eu = units[i];
    if (eu.status !== Status.Field || i === snap.victorySlot) continue;
    if (RECOVERY.has(state.terrain[eu.y * snap.width + eu.x])) {
      endHasRecNonBoss = true;
      break;
    }
  }
  const endCmdOnRec = Boolean(
    snap.victorySlot < UNIT_SLOTS &&
      units[snap.victorySlot]?.status === Status.Field &&
      RECOVERY.has(state.terrain[units[snap.victorySlot].y * snap.width + units[snap.victorySlot].x]),
  );
  let initLoneDefectLowHp = false;
  if (snap.initEnemyCount === 1 && intel?.adjEvents?.length) {
    for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
      const su = snap.units[i];
      if (su.status !== Status.Field) continue;
      const eOff = snap.officerIds[su.officer];
      const so = snap.officers[su.officer];
      const isDefectTarget = intel.adjEvents.some(
        (ev) =>
          ev.kind === 'defect' &&
          ev.enemyOfficer === eOff &&
          (ev.actorOfficer === 0x400 || snap.playerSlots.some((ps) => snap.units[ps].status === Status.Field && snap.officerIds[snap.units[ps].officer] === ev.actorOfficer)),
      );
      if (isDefectTarget && (so.hp < 420 || so.hp / Math.max(1, maxHp(so)) < 0.55)) {
        initLoneDefectLowHp = true;
      }
      break;
    }
  }
  const safeFarmingWindow =
    strategy.farming &&
    !inFinish &&
    !bossNotSpawnedYet &&
    !initLoneDefectLowHp &&
    snap.turnLimit > 0 &&
    remaining >= dynamicFinishTurns + 2 &&
    !hasFutureTurnAmbush &&
    activeSwitches.length === 0 &&
    !snap.imminentReinforcement &&
    hasFarmResource &&
    snap.initEnemyCount <= (snap.initIsolatedRecBoss ? 5 : snap.initTwoEnemySandbag ? 2 : Math.max(1, fp.spareEnemies)) &&
    (!snap.initTwoEnemySandbag || endHasRecNonBoss) &&
    (!snap.initIsolatedRecBoss || endCmdOnRec) &&
    (snap.initCmdDist < 12 || hasAreaFarmer || snap.initTwoEnemySandbag || snap.initIsolatedRecBoss) &&
    (leaderMinHpRatio >= 0.65 || leaderSafeStaticFarm) &&
    vipMinHpRatio >= 0.65 &&
    allyDeaths === 0 &&
    allyConfused === 0;

  let missedDuels = 0;
  let missedAdj = 0;
  let missedDefects = 0;
  let missedUnlockEvents = 0;
  let untriggeredRivalDmg = 0;
  let eventApproachScore = 0;
  if (activeDuels.length > 0 || activeAdjEvents.length > 0 || activeTreasures.length > 0) {
    const endMixedNow = hasMobileEnd && hasSleepEnd;
    const hasAliveRoutedEnd = (routs?: number[]): boolean => {
      if (!routs || !routs.length) return false;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        const eu = units[i];
        if (eu.status === Status.Field && routs.includes(snap.officerIds[eu.officer])) return true;
      }
      return false;
    };
    const damagedRivalSlots = new Set<number>();
    // Per-actor best (closest, unlocksMap-preferred) approach target so an actor with 2..3 simultaneous duels
    // (e.g. 유비 <-> 송헌/위속/후성 on opposite sides of the map) sprints cleanly to the nearest one instead of
    // suffering a geometric-median tug-of-war cancellation!
    const actorBestApproach = new Map<number, { priority: number; dist: number; weight: number }>();
    const recordApproach = (actorSlot: number, priority: number, d: number, weight: number) => {
      const cur = actorBestApproach.get(actorSlot);
      if (!cur || priority > cur.priority || (priority === cur.priority && d < cur.dist)) {
        actorBestApproach.set(actorSlot, { priority, dist: d, weight });
      }
    };
    const evalEvent = (
      ev: {
        actorOfficer: number;
        enemyOfficer: number;
        kind?: string;
        endsBattle?: boolean;
        removesCount?: number;
        routsOfficers?: number[];
        unlocksMap?: boolean;
      },
      isDuel: boolean,
    ) => {
      let actorUnit: Unit | undefined;
      for (let i = 0; i < PLAYER_SLOTS; i++) {
        const u = units[i];
        if (u.status === Status.Field && (ev.actorOfficer === 0x400 || snap.officerIds[u.officer] === ev.actorOfficer)) {
          actorUnit = u;
          break;
        }
      }
      let rivalUnit: Unit | undefined;
      for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
        const u = units[i];
        if (u.status === Status.Field && snap.officerIds[u.officer] === ev.enemyOfficer) {
          rivalUnit = u;
          break;
        }
      }
      const isBattleEnd = Boolean(ev.endsBattle || (rivalUnit && rivalUnit.slot === snap.victorySlot));
      const isMapUnlock = Boolean(ev.unlocksMap && !isBattleEnd);
      const isEnding = Boolean(
        isBattleEnd || (!isMapUnlock && !ev.routsOfficers?.length && (ev.removesCount ?? 0) >= 2),
      );
      const waitingOnRouted = !isMapUnlock && hasAliveRoutedEnd(ev.routsOfficers);
      const isDefect = 'kind' in ev && ev.kind === 'defect';
      if (actorUnit && !rivalUnit) {
        if (isMapUnlock) {
          missedUnlockEvents++;
          if (isDuel) missedDuels++;
          else missedAdj++;
        } else if (isDefect && initLeaderRatio >= 0.45 && allyDeaths === 0) {
          missedDefects++;
          missedAdj++;
        } else if (initLeaderRatio >= 0.45 && allyDeaths === 0 && (!inFinish || isEnding)) {
          if (isDuel) missedDuels++;
          else missedAdj++;
        }
      } else if (actorUnit && rivalUnit && !won) {
        // Penalize softening a protected duel/adjEvent rival so teammates don't chip them into counterattack death,
        // except safe chip hits on a recovery-tile rival (>=45% HP) or static boss-duel rival (>=28% HP) before the duel!
        // NEVER permit chipping permanent kind==='defect' recruits — a single crit counterattack forfeits the ally forever.
        const rivalHpRatio = officers[rivalUnit.officer].hp / Math.max(1, maxHp(officers[rivalUnit.officer]));
        const rivalOnSafeRec =
          !isDefect &&
          ((RECOVERY.has(state.terrain[rivalUnit.y * snap.width + rivalUnit.x]) && rivalHpRatio >= 0.45) ||
            (isBattleEnd && rivalUnit.slot === snap.victorySlot && isSleepingEnemy(rivalUnit) && rivalHpRatio >= 0.48));
        if (!rivalOnSafeRec && !damagedRivalSlots.has(rivalUnit.slot) && (!inFinish || isMapUnlock || isDefect || rivalUnit.slot !== snap.victorySlot)) {
          const initRival = snap.units[rivalUnit.slot];
          if (initRival?.status === Status.Field) {
            const hpLost = Math.max(0, snap.officers[initRival.officer].hp - officers[rivalUnit.officer].hp);
            if (hpLost > 0) {
              damagedRivalSlots.add(rivalUnit.slot);
              untriggeredRivalDmg += isDefect ? hpLost * 4 : hpLost;
            }
          }
        }
        if (isMapUnlock) {
          recordApproach(actorUnit.slot, 2, dist(actorUnit, rivalUnit), 1_400);
        } else if (isEnding) {
          // Defer commander/battle-ending duels until ALL other enemies are routed & safe farming completes (or inFinish/crisis)!
          const crisisNow =
            isSevereCombatCrisis(endPlayerCount, endEnemyCount) || isSevereCombatCrisis(snap.initPlayerCount, snap.initEnemyCount);
          if (isBattleEnd && crisisNow) {
            recordApproach(actorUnit.slot, 2, dist(actorUnit, rivalUnit), 4_500);
          } else if (!safeFarmingWindow && (inFinish || !strategy.farming || nonBossEnemiesLeft === 0)) {
            recordApproach(actorUnit.slot, 1, dist(actorUnit, rivalUnit), isDefect ? 2_400 : isDuel ? 1_200 : 1_100);
          } else if (isDefect && safeFarmingWindow && nonBossEnemiesLeft === 0) {
            // Stage the persuader at dist>=2 during farming so recruitment happens cleanly without risking a combat kill
            recordApproach(actorUnit.slot, 1, Math.max(2, dist(actorUnit, rivalUnit)), 650);
          }
        } else if (isDefect && !safeFarmingWindow) {
          recordApproach(actorUnit.slot, 2, dist(actorUnit, rivalUnit), 2_400);
        } else if (!inFinish && !waitingOnRouted) {
          const sleepingPack =
            endMixedNow &&
            isSleepingEnemy(rivalUnit) &&
            units
              .slice(PLAYER_SLOTS)
              .filter((e) => e.status === Status.Field && e.slot !== rivalUnit.slot && dist(e, rivalUnit) <= 3).length >= 2;
          if (!sleepingPack) {
            recordApproach(actorUnit.slot, 1, dist(actorUnit, rivalUnit), 800);
          }
        }
      }
    };
    for (let di = 0; di < activeDuels.length; di++) {
      if (!triggeredDuels.has(di)) evalEvent(activeDuels[di], true);
    }
    for (let ai = 0; ai < activeAdjEvents.length; ai++) {
      if (!triggeredAdj.has(ai)) evalEvent(activeAdjEvents[ai], false);
    }
    for (const ap of actorBestApproach.values()) {
      eventApproachScore -= ap.dist * ap.weight;
    }
    if (!inFinish) {
      for (let ti = 0; ti < activeTreasures.length; ti++) {
        if (collectedTreasures.has(ti)) continue;
        const tr = activeTreasures[ti];
        const cx = Math.floor((tr.x1 + tr.x2) / 2);
        const cy = Math.floor((tr.y1 + tr.y2) / 2);
        let guardsNear = 0;
        for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
          const eu = units[es];
          if (eu.status === Status.Field && Math.abs(eu.x - cx) + Math.abs(eu.y - cy) <= 5) guardsNear++;
        }
        if (guardsNear >= 2 && endEnemyCount >= 3) continue;
        let bestD = Infinity;
        for (const slot of snap.playerSlots) {
          const pu = units[slot];
          if (pu.status !== Status.Field) continue;
          if (tr.officer !== 0x400 && snap.officerIds[pu.officer] !== tr.officer) continue;
          const d = dist(pu, { x: cx, y: cy });
          if (d < bestD) bestD = d;
        }
        if (bestD < 16 && !won) eventApproachScore -= bestD * 520;
      }
    }
  }

  // Positional, chokepoint/relative-terrain, class-terrain affinity, aggro discipline, cohesion & anti-stall score
  let posScore = 0;
  let progressScore = 0;
  let stallPenalty = 0;
  if (!won && !leaderDied && !vipDied) {
    const endBs = snapshotToBattleState(units, officers, snap, endTurn, state.weather);
    const tmap = buildTacticalMap(endBs, state.terrain, { items: snap.items });
    const endMixedAggro = tmap.hasMobileEnemies && tmap.hasSleepingEnemies;
    const endOnlyStatic = !tmap.hasMobileEnemies && endBs.enemies.length > 0;
    const endCmd = snap.victorySlot !== NONE ? (endBs.enemies.find((e) => e.slot === snap.victorySlot) ?? null) : null;
    const bands = endBs.ours.filter((u) => u.cls === CLASS_BAND);
    const endCentroid = squadRearCentroid(endBs);
    let bandNeighbors = 0;
    for (const u of endBs.ours) {
      const idx = u.y * snap.width + u.x;
      const t = state.terrain[idx];
      const def = Math.max(0, tmap.defAt(idx));
      const tAdv = tmap.terrainAdvantageAt(u.x, u.y, idx);
      const clsAff = classTerrainBonus(u.cls, t);
      const haz = tmap.elemHazardAt(u.x, u.y, idx, u.intel);
      const atk = tmap.attackersAt(u.x, u.y);
      const sleepAtk = tmap.sleepingAttackersAt(u.x, u.y);
      const ed = minEnemyDist(endBs, u);
      const cmdDist = endCmd ? dist(u, endCmd) : ed;
      const isLeader = u.slot === snap.leader;
      const isVip = u.slot === snap.vipSlot;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      const wMul = isLeader ? 2.2 : isVip ? 2.0 : 1.0;

      // Relative terrain + chokepoint narrowness + class terrain affinity (e.g. 동량 on mountains, casters in forest).
      // NEVER reward units for camping far away on forests/forts during inFinish or against distant static defenders!
      const nearFight = ed <= 6;
      const farStaticCamp = (endOnlyStatic || inFinish) && !safeFarmingWindow && !nearFight && ratio(u) >= 0.8;
      const finishFarCamp = inFinish && cmdDist > 2 && (!isLeader || ratio(u) >= 0.45);
      if (!farStaticCamp && !finishFarCamp) {
        posScore += ((nearFight ? tAdv * 28 : def * 24) + clsAff * (nearFight ? 28 : 16)) * wMul;
      }
      if (
        (!finishFarCamp || (ratio(u) < 0.6 && remaining >= 7)) &&
        !finalCrunch &&
        RECOVERY.has(t) &&
        (ratio(u) < 0.85 || (nearFight && !inFinish) || (!endOnlyStatic && !snap.staticDefenders && !inFinish))
      ) {
        const safeWoundedLeaderRecover = (isLeader || isVip) && ratio(u) < 0.85 && ed >= 4;
        posScore += (safeWoundedLeaderRecover ? 2_200 : ratio(u) < 0.65 ? 1_550 : ratio(u) < 0.85 ? 900 : 350) * wMul;
      } else if (!finalCrunch && ratio(u) < 0.58 && remaining >= 7 && !endBs.ours.some((a) => a.cls === CLASS_SUPPLY && a.mp >= 6 && dist(a, u) <= 4)) {
        const nearRec = findNearestSafeRecovery(u, endBs, state.terrain, tmap, undefined, 10);
        if (nearRec && nearRec.d > 0) {
          posScore += (11 - nearRec.d) * 115 * wMul;
        }
      }
      posScore -= haz * (finalCrunch ? 20 : 55) * wMul;

      // Active support escort & healer-to-wounded proximity:
      // Prevents 수송대/군악대 from stranding 12 tiles away while 유비 or fighters stay wounded for 20+ turns!
      const nearConfusedPriority =
        endBs.ours.some(
          (a) =>
            (a.slot === snap.leader || a.slot === snap.vipSlot) &&
            (a.flags & UnitFlag.Confused) !== 0 &&
            dist(u, a) <= 2,
        );
      if ((u.cls === CLASS_SUPPLY || (u.cls !== CLASS_BAND && canCastHpHeal(u, snap.learn))) && u.mp >= 4 && !nearConfusedPriority) {
        const hurtTgt = findPriorityWoundedAlly(endBs, snap.vipSlot, u.slot);
        if (hurtTgt) {
          const isPrio = hurtTgt.slot === snap.leader || hurtTgt.slot === snap.vipSlot;
          const excess = Math.max(0, dist(u, hurtTgt) - 2);
          posScore -= excess * (isPrio ? 2_600 : 900);
        }
      }
      if (u.cls === CLASS_BAND && !safeFarmingWindow && endCentroid && !nearConfusedPriority) {
        const excess = Math.max(0, dist(u, endCentroid) - (strategy.farming && !inFinish ? 4 : 3));
        posScore -= excess * 650;
      }

      // Gang-up / focus-fire prevention (beyond-horizon Turn 5 wipeout protection).
      // Keep active during inFinish on rout-only stages (victorySlot === NONE) or large 6+ enemy packs
      // with >= 6 turns left, without blocking decisive boss-pocket rushes on 4-5 enemy single-boss stages.
      const keepFocusGuard =
        !inFinish || (!finalCrunch && (snap.victorySlot === NONE || (endEnemyCount >= 6 && remaining >= 6)));
      if (!finalCrunch && atk >= 2 && ratio(u) < 0.85) posScore -= atk * (keepFocusGuard ? 1_100 : 350) * wMul;
      if (atk >= 3 && keepFocusGuard) posScore -= (atk - 2) * 2_400 * wMul;
      if (!finalCrunch && keepFocusGuard && atk >= 3 && ratio(u) < 0.62) posScore -= (atk - 1) * 2_800 * wMul;
      if ((isLeader || isVip) && atk >= 1 && ratio(u) < 0.72) posScore -= atk * 2_400;
      // Leader/VIP 1-turn burst immunity: use exact incomingDamageAt physics so 2+ strong cavalry or
      // rain-boosted casters that can 1-turn-kill or cripple 유비/VIP beyond the horizon are penalized cleanly!
      if ((isLeader || isVip) && !finalCrunch) {
        if (atk >= 3) posScore -= (atk - 2) * 8_500;
        if (atk >= 2 && haz >= 20) posScore -= atk * 4_000;
        if (atk >= 1) {
          const inc = tmap.incomingDamageAt(u, u.x, u.y, idx);
          if (inc >= u.troops * 0.95 && (atk >= 2 || ratio(u) < 0.85)) posScore -= 32_000;
          else if (atk >= 2 && inc >= u.troops * 0.65) posScore -= 18_000;
        }
        if ((atk >= 1 || sleepAtk >= 1) && endBs.ours.length >= 2) {
          const fighters = endBs.ours.filter(
            (a) => a.slot !== snap.leader && a.slot !== snap.vipSlot && a.cls !== CLASS_BAND && a.cls !== CLASS_SUPPLY,
          );
          if (fighters.length > 0 && !fighters.some((a) => minEnemyDist(endBs, a) <= ed)) {
            posScore -= atk >= 2 ? 12_000 : 7_500;
          }
        }
        // Never let 유비/VIP voluntarily trap themselves in a dead-end map corner (e.g. (0,0)) while mobile foes close in!
        if (tmap.hasMobileEnemies && ed <= 8 && !inFinish) {
          const onEdgeX = u.x === 0 || u.x === snap.width - 1;
          const onEdgeY = u.y === 0 || u.y === snap.height - 1;
          if (onEdgeX && onEdgeY) posScore -= 12_000;
        }
      }
      if (isSupport && atk >= 1 && !finalCrunch) posScore -= atk * 2_200;

      // Strict two-phase front separation: NEVER wake sleeping garrison (e.g. 원술군/기영)
      // while mobile vanguard / reinforcements (e.g. 여포 원군) are still alive!
      if (endMixedAggro && !inFinish) {
        if (sleepAtk > 0) posScore -= sleepAtk * 7_500 * wMul;
        if (endCmd && isSleepingEnemy(endCmd) && cmdDist <= 3) posScore -= 6_500;
      }
      // Before imminent turn-based reinforcements arrive, hold high ground instead of waking sleeping garrison!
      if (snap.imminentReinforcement && !inFinish && sleepAtk > 0) {
        posScore -= sleepAtk * 5_500 * wMul;
      }

      // Squad cohesion & anti-overextension (prevents lone fast cavalry like 관우/장비 from diving into pincers)
      if (endBs.ours.length >= 2) {
        let nearestAlly = Infinity;
        for (const a of endBs.ours) {
          if (a.slot === u.slot) continue;
          const ad = dist(u, a);
          if (ad < nearestAlly) nearestAlly = ad;
        }
        if (atk >= 2 && nearestAlly >= 3 && !inFinish) {
          posScore -= atk * (nearestAlly - 1) * 1_400 * wMul;
        } else if (nearestAlly <= 2 && nearFight && def >= 10 && !inFinish) {
          posScore += 360;
        }
      }

      if (
        strategy.farming &&
        !inFinish &&
        !snap.hasAreaAmbush &&
        bands.length > 0 &&
        u.cls !== CLASS_BAND &&
        needsExp(u)
      ) {
        const adjBand = bands.find((b) => dist(u, b) === 1);
        if (adjBand) {
          bandNeighbors++;
          const bandFarFromStaticBoss = Boolean(
            safeFarmingWindow && endCmd && isSleepingEnemy(endCmd) && dist(adjBand, endCmd) > 4,
          );
          const unitHasAreaHeal = castableTactics(
            { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
            32,
            snap.learn,
          ).some((t) => t >= 30 && t <= 35);
          posScore += safeFarmingWindow ? (bandFarFromStaticBoss && !unitHasAreaHeal ? 400 : 2_200) : 450;
        }
      }
    }
    if (strategy.farming && !inFinish && bands.length >= 2) {
      // Lv.24+ 군악대 (knowing #30..#35) at dist===1 mutually recharge MP infinitely (+Lv/10+1/turn)
      // across both active combat and safe farming windows; <Lv.24 pairs spread >=3 tiles apart for disjoint '+' crosses.
      for (let i = 0; i < bands.length; i++) {
        for (let j = i + 1; j < bands.length; j++) {
          const bDist = dist(bands[i], bands[j]);
          const anyAreaBand =
            (needsExp(bands[i]) &&
              castableTactics({ cls: bands[i].cls, level: bands[i].level } as Parameters<typeof castableTactics>[0], 32, snap.learn).some(
                (t) => t >= 30 && t <= 35,
              )) ||
            (needsExp(bands[j]) &&
              castableTactics({ cls: bands[j].cls, level: bands[j].level } as Parameters<typeof castableTactics>[0], 32, snap.learn).some(
                (t) => t >= 30 && t <= 35,
              ));
          if (anyAreaBand) {
            if (bDist === 1) posScore += safeFarmingWindow ? 2_200 : 1_500;
            else if (safeFarmingWindow) {
              if (bDist === 2) posScore -= 1_200;
              else if (bDist <= 5) posScore += 900;
              else posScore -= (bDist - 5) * 180;
            } else {
              posScore -= bDist * 95;
            }
          } else if (safeFarmingWindow) {
            if (bDist <= 2) posScore -= (3 - bDist) * 1_600;
            else if (bDist <= 5) posScore += 900;
          }
        }
      }
    }
    if (strategy.farming && !inFinish && !safeFarmingWindow && bands.length > 0 && !findPriorityWoundedAlly(endBs, snap.vipSlot)) {
      for (const u of endBs.ours) {
        if (u.cls !== CLASS_SUPPLY) continue;
        if (!needsExp(u) || u.mp >= 28) continue;
        const knowsArea = castableTactics(
          { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
          32,
          snap.learn,
        ).some((t) => t >= 30 && t <= 35);
        if (!knowsArea) continue;
        const dBand = Math.min(...bands.map((b) => dist(u, b)));
        if (dBand === 1) posScore += 900;
        else posScore -= (dBand - 1) * 90;
      }
    }
    const leadBand = bands[0];
    if (safeFarmingWindow && leadBand && endCmd && isSleepingEnemy(endCmd)) {
      const hasDebuffOnlyFarmer = endBs.ours.some((u) => {
        if (u.cls === CLASS_BAND || !needsExp(u)) return false;
        const maxLearn = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], 32, snap.learn);
        return maxLearn.some((t) => t >= 15 && t <= 20) && !maxLearn.some((t) => t >= 30 && t <= 35);
      });
      if (hasDebuffOnlyFarmer) {
        const bd = Math.min(...bands.map((b) => dist(b, endCmd)));
        if (bd > 3) posScore -= (bd - 3) * 1_600;
        else if (bd === 3 && bands.some((b) => Math.abs(b.x - endCmd.x) <= 2 && Math.abs(b.y - endCmd.y) <= 2)) posScore += 1_400;
      }
      if (bandNeighbors >= 2 && (!hasDebuffOnlyFarmer || bands.some((b) => dist(b, endCmd) <= 4))) {
        posScore += bandNeighbors * 750;
      }
    } else if (safeFarmingWindow && bandNeighbors >= 2) {
      posScore += bandNeighbors * 750;
    }
    if (safeFarmingWindow && endBs.enemies.length === 1) {
      const lone = endBs.enemies[0];
      const foeMeleeRisk = (lone.flags & UnitFlag.Confused) === 0 && classReach(lone.cls) === 1;
      const woundedAlly = endBs.ours
        .filter((a) => a.troops < a.maxTroops || a.morale < 100 || (a.flags & UnitFlag.Confused) !== 0)
        .sort((a, b) => ratio(a) - ratio(b))[0];
      const spongeEnd = pickFarmTankSponge(endBs, state.terrain, lone, snap.vipSlot, intel, snap.victorySlot);
      if (spongeEnd && foeMeleeRisk) {
        const sd = dist(spongeEnd, lone);
        if (sd === 1) {
          posScore += 1_800;
          const hasSupInBox = endBs.ours.some(
            (x) =>
              (x.cls === CLASS_BAND || x.cls === CLASS_SUPPLY) &&
              needsExp(x) &&
              dist(x, lone) >= 2 &&
              Math.max(Math.abs(x.x - spongeEnd.x), Math.abs(x.y - spongeEnd.y)) <= 1,
          );
          if (hasSupInBox) posScore += 1_600;
        } else {
          posScore -= Math.min(sd, 10) * 260;
        }
      }
      for (const u of endBs.ours) {
        if (!needsExp(u) || u.cls === CLASS_BAND || u.mp < 4) continue;
        const uTacs = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, snap.learn);
        const hasArea = uTacs.some((t) => t >= 30 && t <= 35);
        if (hasArea && !(u.cls === CLASS_SUPPLY && spongeEnd)) continue;
        const hasDebuff = uTacs.some((t) => t >= 15 && t <= 20);
        if (hasDebuff) {
          const dx = Math.abs(u.x - lone.x);
          const dy = Math.abs(u.y - lone.y);
          const cheb = Math.max(dx, dy);
          const manh = dx + dy;
          const inR = uTacs.some((t) => {
            if (t < 15 || t > 20) return false;
            const p = TACTIC_POWER[t];
            return (p === 0 && cheb <= 1) || (p === 1 && manh <= 2) || (p === 2 && cheb <= 2 && manh <= 3);
          });
          const riskyD1 = foeMeleeRisk && CLASS_ATTACK_TYPE[u.cls] === 0 && manh === 1 && !uTacs.some((t) => t >= 15 && t <= 17);
          if (inR && !riskyD1) posScore += 1_400;
          else if (manh > 1) posScore -= Math.min(manh, 10) * 220;
        } else if (u.cls === CLASS_SUPPLY && u.mp >= 6) {
          const healAnchor = spongeEnd ?? woundedAlly;
          if (healAnchor) {
            const inBox = Math.max(Math.abs(u.x - healAnchor.x), Math.abs(u.y - healAnchor.y)) <= 1 && dist(u, lone) >= 2;
            if (inBox) posScore += 1_400;
            else posScore -= Math.min(dist(u, healAnchor), 12) * 240;
          }
        }
      }
    }

    if (intel?.preferredVictory === 'exit' && intel.exits.length > 0) {
      const ex = intel.exits[0];
      const cx = Math.floor((ex.x1 + ex.x2) / 2);
      const cy = Math.floor((ex.y1 + ex.y2) / 2);
      const runner =
        endBs.ours.find((u) => u.officer === ex.officer) ??
        endBs.ours.find((u) => u.slot === snap.leader) ??
        endBs.ours[0];
      if (runner) {
        const rawRunnerCost = snap.exitDistMap ? snap.exitDistMap[runner.y * snap.width + runner.x] : EXIT_UNREACHABLE;
        const runnerExitDist = rawRunnerCost < EXIT_UNREACHABLE ? rawRunnerCost : dist(runner, { x: cx, y: cy });
        const escorts = endBs.ours.filter((u) => u.slot !== runner.slot);
        const escortExitDist = escorts.reduce((acc, u) => {
          const c = snap.exitDistMap ? snap.exitDistMap[u.y * snap.width + u.x] : EXIT_UNREACHABLE;
          return acc + (c < EXIT_UNREACHABLE ? c : dist(u, { x: cx, y: cy }));
        }, 0);
        progressScore = -runnerExitDist * 2_400 - escortExitDist * 900;
      }
    } else {
      const shouldAdvance =
        !safeFarmingWindow &&
        (!strategy.farming || inFinish || endEnemyCount > fp.spareEnemies || snap.initCmdDist >= 8 || snap.hasAreaAmbush);
      if (shouldAdvance && endBs.ours.length && endBs.enemies.length) {
        const movers = endBs.ours.filter(
          (u) =>
            !hasMpOverflowRisk(u) &&
            u.cls !== CLASS_BAND &&
            u.cls !== CLASS_SUPPLY &&
            !((u.slot === snap.leader || u.slot === snap.vipSlot) && ratio(u) < (finalCrunch ? 0.4 : inFinish ? 0.55 : 0.65)),
        );
        const nonProtMovers = movers.filter((u) => u.slot !== snap.leader && u.slot !== snap.vipSlot);
        const ref = movers.length ? movers : endBs.ours;
        const spearRef = !finalCrunch && nonProtMovers.length >= 2 ? nonProtMovers : ref;
        const nearDists = ref.map((u) => minEnemyDist(endBs, u));
        const cmdDists = endCmd ? ref.map((u) => dist(u, endCmd)) : nearDists;
        const useWalkableCmd = Boolean(
          endCmd && snap.cmdDistMap && Math.abs(endCmd.x - snap.initCmdX) + Math.abs(endCmd.y - snap.initCmdY) <= 1,
        );
        const cmdDistOf = (u: { x: number; y: number }): number => {
          if (!endCmd) return 0;
          if (useWalkableCmd && snap.cmdDistMap) {
            const c = snap.cmdDistMap[u.y * snap.width + u.x];
            if (c < EXIT_UNREACHABLE) return c;
          }
          return dist(u, endCmd);
        };
        const walkNearOf = (u: { x: number; y: number }): number => {
          if (inFinish && !endCmd && snap.routDistMap) {
            const c = snap.routDistMap[u.y * snap.width + u.x];
            if (c < EXIT_UNREACHABLE) return c;
          }
          return minEnemyDist(endBs, u);
        };
        const walkCmdDists = endCmd ? ref.map(cmdDistOf) : ref.map(walkNearOf);
        const spearCmdDists = endCmd ? spearRef.map((u) => dist(u, endCmd)) : spearRef.map((u) => minEnemyDist(endBs, u));
        const spearWalkCmdDists = endCmd ? spearRef.map(cmdDistOf) : spearRef.map(walkNearOf);
        const endSumNearDist = nearDists.reduce((a, b) => a + b, 0);
        const endSumCmdDist = cmdDists.reduce((a, b) => a + b, 0);
        const endSumWalkCmdDist = walkCmdDists.reduce((a, b) => a + b, 0);
        const endAvgNearDist = endSumNearDist / ref.length;
        const endAvgCmdDist = endSumCmdDist / ref.length;
        const endMinCmdDist = Math.min(...spearCmdDists);
        const endMinWalkCmdDist = Math.min(...spearWalkCmdDists);
        const distShrank = Math.max(snap.initNearDist - endAvgNearDist, snap.initCmdDist - endAvgCmdDist);

        // Use PER-UNIT SUM distance (not average!) in finish & static-breach phases so large 8..15-unit armies
        // never let half the squad camp on forests while only 2 units march!
        if (inFinish && endCmd) {
          const smallSquadScale = Math.max(1, 3 / ref.length);
          progressScore =
            -endSumWalkCmdDist * (finalCrunch ? 1_600 : 1_250) * smallSquadScale -
            endMinWalkCmdDist * 2_200 +
            (1 - ratio(endCmd)) * (finalCrunch ? 190_000 : snap.bossOnRecovery ? 145_000 : 110_000) +
            bossDmg * (finalCrunch ? 55 : snap.bossOnRecovery ? 32 : 24);
        } else if (inFinish && !endCmd) {
          // Rout-only stage (no single commander target): press along walkable BFS terrain distance (bridges/passes)!
          progressScore =
            -endSumWalkCmdDist * (finalCrunch ? 1_100 : 750) -
            endMinWalkCmdDist * 1_400 +
            enemyDmg * (finalCrunch ? 24 : 16);
        } else if (bossNotSpawnedYet && endEnemyCount > 0 && !snap.imminentReinforcement) {
          // Multi-phase battle where the real victory commander hasn't spawned yet: decisively clear Phase-1 blockers!
          progressScore = -(endSumNearDist * 550 + endMinCmdDist * 1_100) + enemyDmg * 18;
        } else if (snap.hasAreaAmbush && endOnlyStatic && !snap.imminentReinforcement) {
          // Clear untriggered area ambushes early with the full healthy squad rather than stalling by the band!
          progressScore = -(endSumNearDist * 320 + endSumCmdDist * 320 + endMinCmdDist * 650);
        } else if ((endOnlyStatic || snap.staticDefenders) && !snap.imminentReinforcement) {
          progressScore = -(endSumNearDist * 200 + endSumCmdDist * 140 + endMinCmdDist * 400);
        } else if (urgentPush) {
          progressScore = -(endSumNearDist * 110 + endSumCmdDist * 110);
        } else {
          progressScore = 0;
        }

        // Unified Dual-Victory Emergency Escape: applies to BOTH boss-kill and rout-only dual-victory stages!
        // Triggers when combat victory is unfeasible before the escape window closes OR the squad collapses,
        // steering the exit runner cleanly along `exitDistMap` without ever freezing in place.
        if (intel?.exits.length && remaining >= 0) {
          const ex = intel.exits[0];
          const ecx = Math.floor((ex.x1 + ex.x2) / 2);
          const ecy = Math.floor((ex.y1 + ex.y2) / 2);
          const runner =
            endBs.ours.find((u) => u.officer === ex.officer) ??
            endBs.ours.find((u) => u.slot === snap.leader) ??
            endBs.ours[0];
          if (runner) {
            const initRunner = snap.units[runner.slot];
            const initRawExitCost =
              snap.exitDistMap && initRunner?.status === Status.Field
                ? snap.exitDistMap[initRunner.y * snap.width + initRunner.x]
                : EXIT_UNREACHABLE;
            const rawExitCost = snap.exitDistMap ? snap.exitDistMap[runner.y * snap.width + runner.x] : EXIT_UNREACHABLE;
            const reachableExit = !snap.exitDistMap || rawExitCost < EXIT_UNREACHABLE;
            if (reachableExit) {
              const exitDist = rawExitCost < EXIT_UNREACHABLE ? rawExitCost : dist(runner, { x: ecx, y: ecy });
              const initExitDist =
                initRawExitCost < EXIT_UNREACHABLE
                  ? initRawExitCost
                  : initRunner?.status === Status.Field
                    ? dist(initRunner, { x: ecx, y: ecy })
                    : exitDist;
              const effSpeed = Math.max(2, (snap.exitRunnerMove || 4) - 0.5);
              // Evaluate feasibility from turn-start position so every candidate plan uses the same gate
              // (prevents a cliff where stepping AWAY from the exit flips exitFeasible=false and drops -exitDist*4500!).
              const initEscapeTurns = Math.ceil(initExitDist / effSpeed) + 1;
              const exitFeasible = initEscapeTurns <= remaining + (endCmd ? 1 : 2);
              const squadCollapsed = isCombatCrisis(endPlayerCount, endEnemyCount);
              let exitBlockers = 0;
              for (const e of endBs.enemies) {
                const eCost = snap.exitDistMap ? snap.exitDistMap[e.y * snap.width + e.x] : dist(e, { x: ecx, y: ecy });
                if (eCost < exitDist && dist(e, runner) <= 14) exitBlockers++;
              }
              const routEscapeNow =
                !endCmd &&
                Boolean(intel.routVictoryOnly) &&
                endEnemyCount >= 4 &&
                remaining <= Math.max(initEscapeTurns + 3, Math.ceil(endEnemyCount * 1.7));
              const combatTooSlow = endCmd
                ? endMinWalkCmdDist > remaining * 2.5 + 1 ||
                  (remaining <= Math.min(6, Math.max(4, initEscapeTurns + 1)) &&
                    ratio(endCmd) > 0.45 &&
                    (endMinWalkCmdDist > remaining * 1.8 || exitBlockers === 0)) ||
                  (remaining <= 3 && ratio(endCmd) > 0.25) ||
                  (squadCollapsed && ratio(endCmd) > 0.35)
                : squadCollapsed ||
                  routEscapeNow ||
                  (endEnemyCount >= 2 && remaining <= initEscapeTurns + 2);
              const soloExitBlocked = Boolean(endCmd && !squadCollapsed && exitBlockers >= 2 && endMinWalkCmdDist <= remaining * 2.2 + 1);
              if (exitFeasible && (squadCollapsed || (!soloExitBlocked && (routEscapeNow || (inFinish && combatTooSlow))))) {
                const runnerPullCancel = inFinish
                  ? endCmd
                    ? cmdDistOf(runner) * (ref.some((u) => u.slot === runner.slot) ? (finalCrunch ? 1_600 : 1_250) : 0)
                    : walkNearOf(runner) * (ref.some((u) => u.slot === runner.slot) ? (finalCrunch ? 1_100 : 750) : 0)
                  : 0;
                progressScore += runnerPullCancel + (initExitDist - exitDist) * 4_500;
              } else if (ratio(runner) < 0.65) {
                // Gentle retreat bias: wounded exit runner retreats toward the exit side instead of opposite map corner!
                progressScore -= exitDist * 140;
              }
            }
          }
        }

        if (
          !safeFarmingWindow &&
          (!snap.imminentReinforcement || !endOnlyStatic) &&
          enemyDmg === 0 &&
          enemyKills === 0 &&
          distShrank < 1.0 &&
          triggeredDuels.size === 0 &&
          triggeredAdj.size === 0 &&
          (inFinish || collectedTreasures.size === 0)
        ) {
          if (inFinish) stallPenalty = 18_000;
          else if (snap.hasAreaAmbush && endOnlyStatic) stallPenalty = 16_000;
          else if (endOnlyStatic || snap.staticDefenders || urgentPush) stallPenalty = 8_500;
        }
      }
    }
  }

  let score = 0;
  let endFighterCount = 0;
  for (const ps of snap.playerSlots) {
    const pu = units[ps];
    if (pu.status !== Status.Field) continue;
    const cls = officers[pu.officer].cls;
    if (cls !== CLASS_BAND && cls !== CLASS_SUPPLY) endFighterCount++;
  }
  const loneFinish = inFinish && endFighterCount <= 1;
  const hpRiskMul = loneFinish ? 0.35 : 1.0;
  if (leaderDied) {
    score -= 1_000_000;
  } else {
    score += leaderMinHpRatio * 12_000;
    if (leaderMinHpRatio < 0.7) score -= (0.7 - leaderMinHpRatio) * 24_000 * hpRiskMul;
    if (leaderMinHpRatio < 0.45) score -= (0.45 - leaderMinHpRatio) * 140_000 * hpRiskMul;
    if (leaderMinHpRatio < 0.3) score -= (0.3 - leaderMinHpRatio) * 340_000 * hpRiskMul;
    if (leaderMinHpRatio < 0.15) score -= (0.15 - leaderMinHpRatio) * 520_000 * hpRiskMul;
  }

  if (vipDied) {
    score -= 900_000;
  } else if (hasVip) {
    score += vipMinHpRatio * 10_000;
    if (vipMinHpRatio < 0.7) score -= (0.7 - vipMinHpRatio) * 22_000;
    if (vipMinHpRatio < 0.45) score -= (0.45 - vipMinHpRatio) * 120_000;
    if (vipMinHpRatio < 0.3) score -= (0.3 - vipMinHpRatio) * 300_000;
    if (vipMinHpRatio < 0.15) score -= (0.15 - vipMinHpRatio) * 460_000;
  }
  if (!won && !leaderDied && !vipDied) {
    for (const slot of snap.playerSlots) {
      const pu = units[slot];
      if (pu.status !== Status.Field) continue;
      if ((pu.flags & UnitFlag.Confused) !== 0) {
        score -= slot === snap.leader || slot === snap.vipSlot ? 24_000 : 2_600;
      }
    }
  }
  if (timedOut) score -= 600_000;
  if (prematureExit && !inFinish) score -= 140_000;
  if (trippedWoundedAmbush && !inFinish) score -= 180_000;

  score -= mpOverflows * 250_000;

  let lostEventActors = 0;
  for (let di = 0; di < activeDuels.length; di++) {
    if (triggeredDuels.has(di)) continue;
    const d = activeDuels[di];
    if (d.actorOfficer === 0x400) continue;
    const actorSlot = snap.playerSlots.find((ps) => snap.officerIds[snap.units[ps].officer] === d.actorOfficer);
    if (actorSlot !== undefined && units[actorSlot].status !== Status.Field) lostEventActors++;
  }
  for (let ai = 0; ai < activeAdjEvents.length; ai++) {
    if (triggeredAdj.has(ai)) continue;
    const ev = activeAdjEvents[ai];
    if (ev.actorOfficer === 0x400) continue;
    const actorSlot = snap.playerSlots.find((ps) => snap.officerIds[snap.units[ps].officer] === ev.actorOfficer);
    if (actorSlot !== undefined && units[actorSlot].status !== Status.Field) lostEventActors++;
  }

  const normalDuels = Math.max(0, triggeredDuels.size - prematureDuelCount - readyFinishDuels - deferredFarmDuels);
  const normalAdj = Math.max(0, triggeredAdj.size - prematureAdjCount - readyFinishAdj - deferredFarmAdj);
  const initCrisis = isSevereCombatCrisis(snap.initPlayerCount, snap.initEnemyCount);
  const healthyTeam = !initCrisis && leaderMinHpRatio >= 0.35 && allyDeaths === 0;
  const uncollectedTreasures = Math.max(0, activeTreasures.length - collectedTreasures.size);
  let switchApproachScore = 0;
  for (let si = 0; si < activeSwitches.length; si++) {
    if (triggeredSwitches.has(si)) continue;
    const sw = activeSwitches[si];
    const sx = Math.floor((sw.x1 + sw.x2) / 2);
    const sy = Math.floor((sw.y1 + sw.y2) / 2);
    let bestStart = 999;
    let bestEnd = 999;
    for (const ps of snap.playerSlots) {
      const pu = units[ps];
      const su = snap.units[ps];
      if (pu.status !== Status.Field) continue;
      const offId = snap.officerIds[su.officer];
      if (sw.officer !== 0x400 && sw.officer !== offId) continue;
      const sd = Math.abs(su.x - sx) + Math.abs(su.y - sy);
      const ed = Math.abs(pu.x - sx) + Math.abs(pu.y - sy);
      if (sd < bestStart) bestStart = sd;
      if (ed < bestEnd) bestEnd = ed;
    }
    if (bestStart < 999 && bestEnd < 999) {
      switchApproachScore += (bestStart - bestEnd) * 4_500;
    }
  }
  const phaseAmbushes = bossNotSpawnedYet && !won ? (intel?.ambushes ?? []).filter((a) => a.kind === 'area') : [];
  if (phaseAmbushes.length > 0) {
    for (const amb of phaseAmbushes) {
      const ax = Math.floor((amb.x1 + amb.x2) / 2);
      const ay = Math.floor((amb.y1 + amb.y2) / 2);
      let bestStart = EXIT_UNREACHABLE;
      let bestEnd = EXIT_UNREACHABLE;
      for (const ps of snap.playerSlots) {
        const pu = units[ps];
        const su = snap.units[ps];
        if (pu.status !== Status.Field) continue;
        const offId = snap.officerIds[su.officer];
        if (amb.officer !== 0x400 && amb.officer !== offId) continue;
        const dMap = computeExitDistMap(snap.width, snap.height, state.terrain, officers[su.officer].cls, [amb]);
        const sd = dMap[su.y * snap.width + su.x] < EXIT_UNREACHABLE ? dMap[su.y * snap.width + su.x] : Math.abs(su.x - ax) + Math.abs(su.y - ay);
        const ed = dMap[pu.y * snap.width + pu.x] < EXIT_UNREACHABLE ? dMap[pu.y * snap.width + pu.x] : Math.abs(pu.x - ax) + Math.abs(pu.y - ay);
        if (sd < bestStart) bestStart = sd;
        if (ed < bestEnd) bestEnd = ed;
      }
      if (bestStart < EXIT_UNREACHABLE && bestEnd < EXIT_UNREACHABLE) {
        switchApproachScore += (bestStart - bestEnd) * 4_500;
      }
    }
  }
  score +=
    normalDuels * 55_000 +
    readyFinishDuels * 65_000 +
    normalAdj * 45_000 +
    readyFinishAdj * 55_000 +
    unlockEventsTriggered * 35_000 +
    triggeredSwitches.size * 90_000 +
    switchEarlinessBonus +
    switchApproachScore +
    (!inFinish ? collectedTreasures.size * 38_000 : 0) -
    missedDuels * 45_000 -
    missedAdj * 38_000 -
    missedDefects * 120_000 -
    missedUnlockEvents * 40_000 -
    untriggeredRivalDmg * 25 -
    lostEventActors * 65_000 +
    eventApproachScore;
  if (prematureDuelCount > 0) {
    // Triggering a battle-ending/commander/multi-rout duel while other enemy generals are still alive
    // forfeits all remaining enemies' EXP — heavily penalize when the team is healthy and turns remain!
    score += healthyTeam ? -95_000 - prematureDuelMissedEnemies * 50_000 : 25_000;
  }
  if (prematureAdjCount > 0) {
    score += healthyTeam ? -85_000 - prematureAdjMissedEnemies * 45_000 : 20_000;
  }

  let desiredWin = false;
  let prematureEnd = false;
  const recklessAmbush = Boolean(trippedWoundedAmbush && !inFinish);
  if (prematureExit && !inFinish) prematureEnd = true;
  if ((prematureDuelCount > 0 || prematureAdjCount > 0) && healthyTeam) prematureEnd = true;

  if (won) {
    const initSquadHealthy =
      !isCombatCrisis(snap.initPlayerCount, snap.initEnemyCount) &&
      initLeaderRatio >= 0.5 &&
      initVipHpRatio >= 0.5;
    const prematureBossKill =
      strategy.farming &&
      !inFinish &&
      nonBossEnemiesLeft >= 1 &&
      (healthyTeam || (initSquadHealthy && allyDeaths < 2 && endPlayerCount >= 3));
    const skippedTreasures =
      strategy.farming &&
      !inFinish &&
      !wonViaExit &&
      uncollectedTreasures > 0 &&
      remaining >= dynamicFinishTurns + 2 &&
      healthyTeam;
    const skippedImminentWave =
      strategy.farming &&
      !inFinish &&
      !wonViaExit &&
      snap.imminentReinforcement &&
      remaining >= dynamicFinishTurns + 5 &&
      healthyTeam;
    const canChipBossLater =
      ((snap.bossOnRecovery && snap.bossStatic && snap.initCmdHpRatio >= 0.05) ||
        snap.initChipFarmReady ||
        (snap.bossStatic && snap.bossDuelDist >= 0 && snap.initCmdHpRatio >= 0.5)) &&
      endPlayerCount >= 2 &&
      snap.initNeedsExpCount >= 1;
    const prematureFarmEnd =
      strategy.farming &&
      !inFinish &&
      !bossNotSpawnedYet &&
      !initLoneDefectLowHp &&
      !wonViaExit &&
      snap.turnLimit > 0 &&
      remaining >= dynamicFinishTurns + 3 &&
      !hasFutureTurnAmbush &&
      activeSwitches.length === 0 &&
      !snap.imminentReinforcement &&
      (hasFarmResource || canChipBossLater || snap.initHasRecNonBoss || snap.initLurableSandbag) &&
      !isCombatCrisis(snap.initPlayerCount, snap.initEnemyCount) &&
      (initLeaderRatio >= 0.5 || leaderSafeStaticFarm) &&
      vipMinHpRatio >= 0.5 &&
      allyConfused === 0;
    if (wonViaExit && intel?.preferredVictory === 'combat-team-exp') {
      // Emergency escape during finish phase or combat crisis: beats timeout/wipeout decisively while preferring combat win (+240k)!
      score += 175_000;
      if (inFinish || !healthyTeam || isCombatCrisis(snap.initPlayerCount, snap.initEnemyCount)) desiredWin = true;
    } else if (missedDefects > 0 && !wonViaExit && remaining >= 2) {
      // Never trade a permanent recruitable ally (kind === 'defect') for an early kill when their persuader is alive with turns left!
      score -= 120_000;
      prematureEnd = true;
    } else if (safeFarmingWindow || prematureFarmEnd) {
      // Discourage ending 10+ turns early while safe band/caster/chip EXP farming is active (victory bonus waits cleanly for inFinish!)
      score -= 220_000;
      prematureEnd = true;
    } else if (prematureBossKill) {
      // Do NOT reward early boss kills while non-boss enemies remain to be routed for team EXP!
      score -= 45_000 + nonBossEnemiesLeft * 35_000;
      prematureEnd = true;
    } else if (skippedTreasures || skippedImminentWave) {
      // Hold off 1-2 turns to collect reachable treasures or meet an imminent reinforcement wave before ending!
      score -= 45_000 + uncollectedTreasures * 30_000 + (skippedImminentWave ? 35_000 : 0);
      prematureEnd = true;
    } else if (inFinish || nonBossEnemiesLeft === 0 || initCrisis || (initLeaderRatio < 0.5 && leaderMinHpRatio < 0.35)) {
      score += 240_000;
      desiredWin = true;
    } else {
      score += 105_000;
      desiredWin = !strategy.farming;
    }
  } else if (safeFarmingWindow) {
    score += 45_000;
  }

  // On early/no-band stages where the target is NOT yet on a recovery tile, lure & preserve a sandbag enemy
  // (either a non-boss beside a static boss, OR a lone mobile boss near a recovery tile!) onto a RECOVERY tile
  // (+150..+250 HP/turn) so the entire squad can chip-farm it until inFinish!
  const loneBossLureActive = snap.initEnemyCount === 1 && !snap.bossOnRecovery && !snap.bossStatic && snap.initLurableSandbag;
  if (
    !won &&
    strategy.farming &&
    !inFinish &&
    !snap.initHasBand &&
    !snap.bossOnRecovery &&
    ((snap.bossStatic && (snap.initHasRecNonBoss || snap.initLurableSandbag)) || loneBossLureActive) &&
    remaining >= dynamicFinishTurns + 4 &&
    allyDeaths === 0 &&
    leaderMinHpRatio >= 0.55
  ) {
    const endLurableOnRec = Boolean(
      snap.initLurable &&
        units[snap.initLurable.slot]?.status === Status.Field &&
        RECOVERY.has(state.terrain[units[snap.initLurable.slot].y * snap.width + units[snap.initLurable.slot].x]),
    );
    if (snap.initHasRecNonBoss && !endHasRecNonBoss) {
      score -= 160_000;
    } else if ((!snap.initHasRecNonBoss && endHasRecNonBoss) || (loneBossLureActive && endLurableOnRec)) {
      score += 55_000;
    } else if (snap.initLurable) {
      const lu = units[snap.initLurable.slot];
      if (lu && lu.status === Status.Field) {
        const curD = Math.abs(lu.x - snap.initLurable.rx) + Math.abs(lu.y - snap.initLurable.ry);
        score += (snap.initLurable.dist - curD) * 6_000;
        const lo = officers[lu.officer];
        const recEmpty = state.unitAt[snap.initLurable.ry * snap.width + snap.initLurable.rx] === NONE;
        if (recEmpty && curD <= 4 && lo && lo.hp <= maxHp(lo) * 0.42) score += 12_000;
      } else if (nonBossEnemiesLeft === 0) {
        score -= 32_000;
      }
    }
  }

  const initHasBoss = snap.victorySlot < UNIT_SLOTS && snap.units[snap.victorySlot]?.status === Status.Field;
  // Whole-team survival priority: never trade hero lives (e.g. 관우) for an early boss kill or extra damage!
  // Only relax slightly in finalCrunch (<=5 turns left with boss alive) so allies finish fortress bosses instead of timing out (-600k).
  score -= allyDeaths * (finalCrunch ? (initHasBoss ? 45_000 : 110_000) : 360_000);
  // Keep wounded heroes protected outside finalCrunch so fighters heal/retreat instead of dying to counterattacks.
  const safeChipTrade =
    safeFarmingWindow &&
    !hasAliveBand &&
    snap.initChipFarmReady &&
    allyDeaths === 0 &&
    minAllyHpRatio >= 0.18 &&
    leaderMinHpRatio >= 0.45;
  score -=
    woundedAllyPenalty *
    (finalCrunch
      ? initHasBoss
        ? 0
        : 0.25
      : inFinish
        ? initHasBoss
          ? 0.35
          : 0.85
        : safeChipTrade
          ? 0.25
          : 1.0);
  const calmFarmCombat =
    strategy.farming &&
    !inFinish &&
    !safeFarmingWindow &&
    !hasAliveBand &&
    leaderMinHpRatio >= 0.65 &&
    !snap.outnumbered &&
    !snap.hasAreaAmbush &&
    snap.initEnemyCount <= 6 &&
    !isCombatCrisis(snap.initPlayerCount, snap.initEnemyCount) &&
    remaining >= dynamicFinishTurns + 4;
  score +=
    enemyKills *
    (safeFarmingWindow ? 0 : inFinish ? (initHasBoss ? (finalCrunch ? 200 : 800) : 6_500) : calmFarmCombat ? 6_200 : 7_500);
  const initNonBossCount = Math.max(0, snap.initEnemyCount - (initHasBoss ? 1 : 0));
  if (inFinish) {
    // Boss damage is already rewarded heavily in progressScore (+24..+36/HP); keep non-boss damage minimal so
    // the squad never gets distracted killing side grunts instead of marching through to finish the enemy commander!
    score += nonBossDmg * (finalCrunch ? 0.15 : 0.6) + bossDmg * 8.0 - allyDmg * (finalCrunch ? 1.5 : 3.5);
  } else if (safeFarmingWindow) {
    score -= allyDmg * (safeChipTrade ? 3.5 : !hasAliveBand && snap.initChipFarmReady ? 5.5 : 10.5);
  } else if (strategy.farming && initNonBossCount >= 1) {
    const cmdOffId = initHasBoss ? snap.officerIds[snap.units[snap.victorySlot].officer] : -1;
    const hasBossDuel = activeDuels.some((d) => d.endsBattle || d.enemyOfficer === cmdOffId);
    const nonBossW = snap.staticDefenders ? 6.0 : calmFarmCombat && !snap.outnumbered ? 4.4 : 5.5;
    const bossW = hasBossDuel ? 0 : 0.4;
    score += nonBossDmg * nonBossW + bossDmg * bossW - allyDmg * (snap.staticDefenders ? 8.5 : 10.5);
  } else if (snap.staticDefenders) {
    score += enemyDmg * 6.5 - allyDmg * 8.5;
  } else {
    score += enemyDmg * 5.5 - allyDmg * 10.5;
  }
  score += allyHealNet * (finalCrunch ? 2.5 : 6.0);
  score -= allyConfused * 2_800;
  score += enemyConfused * 2_400;
  // MP conservation: keep negligible during farming so #30/#33/#15/#18 EXP casts are never penalized vs walking!
  score -= mpSpent * (safeFarmingWindow ? 2 : strategy.farming && !inFinish ? 6 : 35);

  const expWeight = safeFarmingWindow ? 620 : calmFarmCombat ? 310 : strategy.farming && !inFinish ? 185 : finalCrunch ? 2 : 6;
  const lvWeight = safeFarmingWindow ? 14_000 : calmFarmCombat ? 9_500 : strategy.farming && !inFinish ? 6_000 : finalCrunch ? 80 : 250;
  // Standard MDP temporal discount when no 군악대 battery is active (ply 0 = 1.0x, ply >= 1 = 0.72x in
  // safeFarmingWindow / 0.88x in active combat) prevents horizon procrastination while keeping 1.0x for
  // 군악대/수송대 multi-turn formation marches!
  const expGamma = hasAliveBand ? 1.0 : safeFarmingWindow ? 0.72 : 0.88;
  const discountedExp = ply0WeightedExp + Math.max(0, weightedExpGained - ply0WeightedExp) * expGamma;
  const discountedLv = ply0WeightedLevels + Math.max(0, weightedLevelsGained - ply0WeightedLevels) * expGamma;
  score += discountedExp * expWeight + discountedLv * lvWeight;
  score += posScore + progressScore - stallPenalty - itemsCost;

  // Lightweight learned end-of-horizon value model (active on non-terminal leaf states only)
  if (!won && !leaderDied && !vipDied && !timedOut) {
    score += evaluateHorizonState({
      snap,
      units,
      officers,
      endPlayerHp,
      endPlayerMp,
      endPlayerCount,
      endEnemyHp,
      endEnemyCount,
      leaderMinHpRatio: Math.min(leaderMinHpRatio, vipMinHpRatio),
      minAllyHpRatio,
      weightedExpGained,
      inFinish,
      farming: Boolean(strategy.farming),
      remainingTurns: remaining,
      triggeredEvents: triggeredDuels.size + triggeredAdj.size + collectedTreasures.size,
      missedEvents: missedDuels + missedAdj,
      totalEvents: activeDuels.length + activeAdjEvents.length + activeTreasures.length,
    });
  }

  return {
    score: Math.round(score),
    won,
    desiredWin,
    prematureEnd,
    recklessAmbush,
    timedOut,
    leaderDied: leaderDied || vipDied,
    leaderMinHpRatio: Math.min(leaderMinHpRatio, vipMinHpRatio),
    minAllyHpRatio,
    allyDeaths,
    enemyKills,
    allyDmg,
    enemyDmg,
    expGained,
    levelsGained,
    mpOverflows,
  };
}

export function evaluateCandidate(
  snap: SimSnapshot,
  candidate: CandidatePlan,
  strategy: Strategy,
  depth: number,
  seeds: number[],
  abortOnLeaderDeath = false,
): RolloutSummary {
  let sumScore = 0;
  let worstScore = Infinity;
  let wins = 0;
  let desiredWins = 0;
  let prematureEnds = 0;
  let recklessAmbushes = 0;
  let timeouts = 0;
  let leaderDeaths = 0;
  let worstLeaderMinHp = 1;
  let sumLeaderMinHp = 0;
  let worstAllyMinHp = 1;
  let sumAllyDeaths = 0;
  let worstAllyDeaths = 0;
  let sumEnemyKills = 0;
  let sumAllyDmg = 0;
  let sumEnemyDmg = 0;
  let sumExp = 0;
  let sumLevels = 0;
  let totalOverflows = 0;

  for (const seed of seeds) {
    const r = runSingleRollout(snap, candidate, strategy, depth, seed);
    if (abortOnLeaderDeath && r.leaderDied) {
      return makeRolloutSummary({
        score: -1_500_000,
        avgScore: -1_500_000,
        worstScore: -1_500_000,
        leaderDeathRate: 1,
        worstLeaderMinHpRatio: 0,
        avgLeaderMinHpRatio: 0,
        avgAllyDeaths: r.allyDeaths,
        avgEnemyKills: r.enemyKills,
        avgAllyDmg: r.allyDmg,
        avgEnemyDmg: r.enemyDmg,
        avgExp: r.expGained,
        avgLevels: r.levelsGained,
        totalOverflows: r.mpOverflows,
      });
    }
    sumScore += r.score;
    if (r.score < worstScore) worstScore = r.score;
    if (r.won) wins++;
    if (r.desiredWin) desiredWins++;
    if (r.prematureEnd) prematureEnds++;
    if (r.recklessAmbush) recklessAmbushes++;
    if (r.timedOut) timeouts++;
    if (r.leaderDied) leaderDeaths++;
    if (r.leaderMinHpRatio < worstLeaderMinHp) worstLeaderMinHp = r.leaderMinHpRatio;
    sumLeaderMinHp += r.leaderMinHpRatio;
    if (r.minAllyHpRatio < worstAllyMinHp) worstAllyMinHp = r.minAllyHpRatio;
    sumAllyDeaths += r.allyDeaths;
    if (r.allyDeaths > worstAllyDeaths) worstAllyDeaths = r.allyDeaths;
    sumEnemyKills += r.enemyKills;
    sumAllyDmg += r.allyDmg;
    sumEnemyDmg += r.enemyDmg;
    sumExp += r.expGained;
    sumLevels += r.levelsGained;
    totalOverflows += r.mpOverflows;
  }

  const n = Math.max(1, seeds.length);
  const avgScore = sumScore / n;
  const remaining = snap.turnLimit > 0 ? snap.turnLimit - (snap.turn + 1) : Infinity;
  const finalCrunch = snap.turnLimit > 0 && remaining <= 5;
  let blended = 0.45 * avgScore + 0.55 * worstScore;
  if (leaderDeaths > 0) blended -= leaderDeaths * 450_000;
  if (timeouts > 0) blended -= timeouts * 200_000;
  if (worstAllyDeaths > 0) blended -= worstAllyDeaths * (finalCrunch ? 55_000 : 75_000);
  if (!finalCrunch && worstLeaderMinHp < 0.62 && leaderDeaths === 0) blended -= (0.62 - worstLeaderMinHp) * 55_000;
  if (worstLeaderMinHp < 0.45 && leaderDeaths === 0) blended -= (0.45 - worstLeaderMinHp) * 160_000;
  if (worstLeaderMinHp < 0.3 && leaderDeaths === 0) blended -= (0.3 - worstLeaderMinHp) * 320_000;
  if (!finalCrunch && worstAllyMinHp < 0.24 && worstAllyDeaths === 0) {
    blended -= (0.24 - worstAllyMinHp) * 38_000;
  }
  if (!finalCrunch && worstAllyMinHp < 0.12 && worstAllyDeaths === 0) {
    blended -= (0.12 - worstAllyMinHp) * 75_000;
  }

  return {
    score: Math.round(blended),
    avgScore: Math.round(avgScore),
    worstScore: Math.round(worstScore),
    winRate: wins / n,
    desiredWinRate: desiredWins / n,
    prematureEndRate: prematureEnds / n,
    recklessAmbushRate: recklessAmbushes / n,
    timeoutRate: timeouts / n,
    leaderDeathRate: leaderDeaths / n,
    worstLeaderMinHpRatio: Number(worstLeaderMinHp.toFixed(2)),
    avgLeaderMinHpRatio: Number((sumLeaderMinHp / n).toFixed(2)),
    avgAllyDeaths: Number((sumAllyDeaths / n).toFixed(2)),
    avgEnemyKills: Number((sumEnemyKills / n).toFixed(2)),
    avgAllyDmg: Math.round(sumAllyDmg / n),
    avgEnemyDmg: Math.round(sumEnemyDmg / n),
    avgExp: Math.round(sumExp / n),
    avgLevels: Number((sumLevels / n).toFixed(2)),
    totalOverflows,
  };
}

/** Evaluates a batch of candidate plans on a given depth & seed list (used by multi-core worker shootout). */
export function evaluatePlanCandidates(
  s: BattleState,
  terrain: Uint8Array | null,
  baseStrategy: Strategy,
  candidates: CandidatePlan[],
  depth: number,
  seeds: number[],
  opts: Pick<PlannerOptions, 'items' | 'stageIntel' | 'priorityOfficers'> = {},
): RolloutSummary[] {
  const st = resolveStrategy(s, baseStrategy).strategy;
  const snap = buildSnapshot(s, terrain, opts.items, opts.stageIntel ?? null, opts.priorityOfficers);
  return candidates.map((c) => evaluateCandidate(snap, c, st, depth, seeds));
}
