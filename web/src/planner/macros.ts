// Squad-level tactical macro plan builders for Stage A lookahead screening.

import {
  classReach,
  classTerrainBonus,
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_FARMING_PARAMS,
  EVOLVED_STRATEGY,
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
  type BattleState,
  type BattleUnit,
  type ItemAction,
  type Order,
  type Strategy,
  type TacticAction,
  type TacticalMap,
} from "../commander";
import { healingItemSpec } from "../engine/battle/combat";
import { castableTactics, healKind, maxMp } from "../engine/battle/rules";
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE,
  CLASS_SORCERER,
  CLASS_SUPPLY,
  NONE,
  resistsTactics,
  TACTIC_POWER,
  terrainDefence,
  UnitFlag,
} from "../engine/battle/types";
import {
  hasImminentTurnAmbush,
  isBattleEndingEvent,
  isEventDeferred,
  isInExitZone,
  isSevereCombatCrisis,
  type StageIntel,
} from "../stageintel";
import { findRescueApproachCell, pickIsolatedVanguard } from "./candidates";
import {
  augmentPlannerActions,
  canCastHpHeal,
  computeBossDuelDist,
  computeDynamicFinishTurns,
  computeExitDistMap,
  computeFarmResources,
  dist,
  ENEMY_COMMANDER,
  EXIT_UNREACHABLE,
  filterSafeItemActions,
  findLurableSandbag,
  findNearestSafeRecovery,
  findPriorityWoundedAlly,
  inPhysicalAttackRange,
  isCombatCrisis,
  isThreatenedBySlot,
  needsExp,
  pickBossMarchOrder,
  pickChipFarmTarget,
  pickFarmTankSponge,
  pickSafeSupportStep,
  planSignature,
  ratio,
  safeOrders,
  selectSafeChippers,
  squadRearCentroid,
  type CandidatePlan,
} from "./snapshot";

/** Generates a diverse set of macro team plans for Stage A screening. */
export function buildMacroPlans(
  s: BattleState,
  terrain: Uint8Array,
  tmap: TacticalMap,
  strategy: Strategy,
  staticDefenders: boolean,
  inFinish: boolean,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
  vipSlot: number = NONE,
  exitDistMap: Int16Array | null = null,
  exitTarget: { x: number; y: number } | null = null,
  cmdDistMap: Int16Array | null = null,
): CandidatePlan[] {
  const plans: CandidatePlan[] = [];
  const seen = new Set<string>();
  const push = (label: string, rawOrders: Order[], actions?: TacticAction[], itemActions?: ItemAction[]) => {
    const orders = safeOrders(s, rawOrders, terrain);
    const acts = (actions ?? decideActions(s, strategy, orders, vipSlot)).filter((a) => {
      const u = s.bySlot.get(a.slot);
      return !u || !hasMpOverflowRisk(u);
    });
    const items = itemActions ?? filterSafeItemActions(s, orders, decideItemActions(s, orders, acts, vipSlot), vipSlot, tmap);
    const sig = planSignature(orders, acts, items, []);
    if (!seen.has(sig)) {
      seen.add(sig);
      plans.push({ label, orders, actions: acts, itemActions: items, preMoves: [] });
    }
  };

  const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
  const leader = s.bySlot.get(s.leader);
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const mixedAggroEarly = tmap.hasMobileEnemies && tmap.hasSleepingEnemies;
  const immAmbEarly = hasImminentTurnAmbush(stageIntel, s.turn, 2);
  const imminentReinforceEarly = Boolean(immAmbEarly && (immAmbEarly.spawnCount ?? 2) >= 2);
  const isolateSleepingEarly = !inFinish && (mixedAggroEarly || imminentReinforceEarly);

  // Precompute deferred battle-ending event rivals per ally slot BEFORE Macro #1 so NO macro plan
  // (not even Turn-1 base/evolved/cautious/evade) accidentally walks a duel/persuasion actor adjacent to the boss!
  const deferredRivalsBySlot = new Map<number, BattleUnit[]>();
  if (stageIntel) {
    for (const ev of [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])]) {
      if (!isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
      if (!rival) continue;
      for (const u of s.ours) {
        if (ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer) {
          const list = deferredRivalsBySlot.get(u.slot) ?? [];
          list.push(rival);
          deferredRivalsBySlot.set(u.slot, list);
        }
      }
    }
  }
  const guardDeferredActor = (u: BattleUnit, proposed: Order): Order => {
    const rivals = deferredRivalsBySlot.get(u.slot);
    if (!rivals || !rivals.length) return proposed;
    const tgtUnit = proposed.target !== NONE ? s.bySlot.get(proposed.target) : undefined;
    const mpU = CLASS_MOVE[u.cls] ?? 4;
    const isProt = u.slot === s.leader || u.slot === vipSlot;
    const risky =
      (proposed.mode === MODE_ATTACK && (!isProt || rivals.some((r) => dist(u, r) <= mpU + 2))) ||
      (tgtUnit && rivals.some((r) => r.slot === tgtUnit.slot || dist(tgtUnit, r) <= 2)) ||
      (proposed.mode !== MODE_HOLD && proposed.mode !== MODE_WAIT && rivals.some((r) => dist({ x: proposed.tx, y: proposed.ty }, r) === 1));
    if (!risky) return proposed;
    const nonBossSafe = s.enemies.filter((e) => e.slot !== victorySlot && rivals.every((r) => e.slot !== r.slot && dist(e, r) >= 3));
    if (nonBossSafe.length > 0) {
      const foe = nonBossSafe.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
      return {
        slot: u.slot,
        mode: MODE_MOVE,
        target: foe.slot,
        tx: foe.x,
        ty: foe.y,
        text: `${u.name}: 보스 일기토 보존 · ${foe.name} 우회 소탕`,
      };
    }
    const uCells = reachableCells(u, s, terrain, occupied, new Set()).filter((c) => rivals.every((r) => dist(c, r) >= 2));
    if (uCells.length > 0) {
      const nonBossAny = s.enemies.filter((e) => e.slot !== victorySlot && rivals.every((r) => e.slot !== r.slot));
      const anchor = nonBossAny.length > 0 ? nonBossAny.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a)) : u;
      const best = uCells.reduce((a, c) =>
        dist(c, anchor) - Math.max(0, tmap.defAt(c.idx)) * 0.05 < dist(a, anchor) - Math.max(0, tmap.defAt(a.idx)) * 0.05 ? c : a,
      );
      if (best.x !== u.x || best.y !== u.y) {
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: best.x,
          ty: best.y,
          text: `${u.name}: 보스 일기토 보존 우회 (${best.x},${best.y})`,
        };
      }
    }
    return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 일기토 예약 대기` };
  };
  const guardAllDeferred = (orders: Order[]): Order[] => {
    if (!deferredRivalsBySlot.size) return orders;
    return orders.map((o) => {
      const u = s.bySlot.get(o.slot);
      return u ? guardDeferredActor(u, o) : o;
    });
  };
  const retreatWounded = (u: BattleUnit, claimed: Set<number>): Order => {
    const others = s.ours.filter((a) => a.slot !== u.slot);
    const allyCx = others.length ? others.reduce((acc, a) => acc + a.x, 0) / others.length : u.x;
    const allyCy = others.length ? others.reduce((acc, a) => acc + a.y, 0) / others.length : u.y;
    const nearRec = ratio(u) < 0.7 ? findNearestSafeRecovery(u, s, terrain, tmap, occupied, 10) : null;
    const nearHealer =
      ratio(u) < 0.55
        ? others
            .filter(
              (h) =>
                h.mp >= 6 &&
                (h.flags & UnitFlag.Confused) === 0 &&
                (h.cls === CLASS_SUPPLY || canCastHpHeal(h, s.learnTable)) &&
                dist(u, h) <= 8,
            )
            .sort((a, b) => dist(u, a) - dist(u, b))[0]
        : undefined;
    const dHealer0 = nearHealer ? dist(u, nearHealer) : 0;
    const isProtRet = u.slot === s.leader || u.slot === vipSlot;
    const uCells = reachableCells(u, s, terrain, occupied, claimed);
    const safe = uCells.reduce((a, c) => {
      const sc = (x: { x: number; y: number; idx: number }) => {
        const atk = tmap.attackersAt(x.x, x.y);
        const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
        const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
        const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
        const dSquad = atk === 0 ? Math.max(0, Math.abs(x.x - allyCx) + Math.abs(x.y - allyCy) - 4) : 0;
        const recPull = nearRec ? (nearRec.d - dist(x, nearRec)) * 11 : 0;
        const healerPull = nearHealer && atk === 0 ? (dHealer0 - dist(x, nearHealer)) * 14 : 0;
        const ed = minEnemyDist(s, x);
        let pocketPen = 0;
        if (isProtRet && ed <= 6) {
          let openDirs = 0;
          if (x.x > 0 && terrain[x.idx - 1] !== 5 && terrain[x.idx - 1] !== 9 && terrain[x.idx - 1] !== 10) openDirs++;
          if (x.x + 1 < s.width && terrain[x.idx + 1] !== 5 && terrain[x.idx + 1] !== 9 && terrain[x.idx + 1] !== 10) openDirs++;
          if (x.y > 0 && terrain[x.idx - s.width] !== 5 && terrain[x.idx - s.width] !== 9 && terrain[x.idx - s.width] !== 10) openDirs++;
          if (x.y + 1 < s.height && terrain[x.idx + s.width] !== 5 && terrain[x.idx + s.width] !== 9 && terrain[x.idx + s.width] !== 10) openDirs++;
          if (openDirs <= 1) pocketPen = 42;
          else if (openDirs === 2) pocketPen = 16;
        }
        return (
          (atk === 0 ? 55 : -atk * 24) -
          (inc >= u.troops ? 120 : (inc / Math.max(1, u.troops)) * 65) -
          haz * 1.8 +
          tmap.terrainAdvantageAt(x.x, x.y, x.idx) +
          (RECOVERY.has(terrain[x.idx]) ? 42 : 0) +
          recPull +
          healerPull +
          Math.min(ed, 7) * 4 -
          dSquad * 2.0 -
          sleepPen -
          pocketPen
        );
      };
      return sc(c) > sc(a) ? c : a;
    });
    claimed.add(safe.idx);
    if (safe.x === u.x && safe.y === u.y) {
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 부상 안전 대기` };
    }
    return {
      slot: u.slot,
      mode: MODE_MOVE_ONLY,
      target: NONE,
      tx: safe.x,
      ty: safe.y,
      text: `${u.name}: 부상 안전 철수 (${safe.x},${safe.y})`,
    };
  };
  const holdOrRetreatSupport = (u: BattleUnit, claimed: Set<number>, holdText = `${u.name}: 후방 지원 대기`): Order => {
    const idx = u.y * s.width + u.x;
    if (tmap.attackersAt(u.x, u.y) > 0 || tmap.elemHazardAt(u.x, u.y, idx, u.intel) > 0) {
      return retreatWounded(u, claimed);
    }
    const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable) ? findPriorityWoundedAlly(s, vipSlot, u.slot) : null;
    if (hurt && dist(u, hurt) <= 2) {
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: holdText };
    }
    const goal = hurt ?? squadRearCentroid(s, u.slot);
    if (goal && dist(u, goal) > (hurt ? 2 : 3)) {
      const step = pickSafeSupportStep(u, goal, s, terrain, occupied, claimed, tmap);
      if (step && tmap.elemHazardAt(step.x, step.y, step.idx, u.intel) === 0) {
        claimed.add(step.idx);
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: step.x,
          ty: step.y,
          text: `${u.name}: ${hurt ? '치유 합류 이동' : '본대 지원 합류'} (${step.x},${step.y})`,
        };
      }
    }
    return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: holdText };
  };

  const sanitizeBaselineOrders = (orders: Order[]): Order[] => {
    const mixedSleeping = !inFinish && tmap.hasSleepingEnemies && tmap.hasMobileEnemies;
    if (!mixedSleeping) return orders;
    const claimed = new Set<number>();
    return orders.map((o) => {
      const u = s.bySlot.get(o.slot);
      if (!u) return o;
      if ((u.slot === s.leader || u.slot === vipSlot) && o.mode === MODE_ATTACK) {
        const rear = squadRearCentroid(s, u.slot);
        if (rear && dist(u, rear) >= 5) {
          const nearSleep = s.enemies.filter((e) => isSleepingEnemy(e) && dist(u, e) <= 10);
          if (nearSleep.length >= 2) {
            return holdOrRetreatSupport(u, claimed, `${u.name}: 본대 합류 경계`);
          }
        }
      }
      return o;
    });
  };

  // 1) Current strategy baseline (+ deferred-duel-safe & conserve-items variants)
  const baseOrders = sanitizeBaselineOrders(decide(s, terrain, strategy));
  const baseActs = decideActions(s, strategy, baseOrders, vipSlot);
  const baseItems = decideItemActions(s, baseOrders, baseActs, vipSlot);
  if (deferredRivalsBySlot.size > 0) {
    push('기본 전략(일기토 보존)', guardAllDeferred(baseOrders));
  }
  push('기본 전략', baseOrders, baseActs, baseItems);
  if (baseItems.length > 0) {
    push('기본 전략(도구 절약)', baseOrders, baseActs, []);
  }

  // 2) Evolved champion baseline
  const evolvedOrders = guardAllDeferred(sanitizeBaselineOrders(decide(s, terrain, EVOLVED_STRATEGY)));
  push('진화 챔피언', evolvedOrders, decideActions(s, EVOLVED_STRATEGY, evolvedOrders, vipSlot));

  // 3) Terrain-cautious variant (skip during urgent finish push)
  if (!inFinish) {
    const cautiousSt: Strategy = {
      ...strategy,
      farming: true,
      farmingParams: { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}), terrainSense: 'cautious', leaderRole: 'safe-rear' },
    };
    const cautOrders = guardAllDeferred(sanitizeBaselineOrders(decide(s, terrain, cautiousSt)));
    push('신중 지형 선점', cautOrders, decideActions(s, cautiousSt, cautOrders));
  }

  // 4) All-Wait / Bait outside range (skip when enemies are static Hold/Wait defenders or in finish phase)
  if (!staticDefenders && !inFinish) {
    const baitClaimed = new Set<number>();
    const baitOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      const atk = tmap.attackersAt(u.x, u.y);
      const haz = tmap.elemHazardAt(u.x, u.y, u.y * s.width + u.x, u.intel);
      if (atk === 0 && haz === 0) {
        return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 사정거리 밖 유인 대기` };
      }
      const isProt = u.slot === s.leader || u.slot === vipSlot;
      if (atk > 0 && ((isProt && ratio(u) < 0.72) || (!isProt && ratio(u) < 0.55))) {
        return retreatWounded(u, baitClaimed);
      }
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 진형 사수 대기` };
    });
    push('전원 유인 대기', baitOrders);
  }

  const combatCrisisMacro = isCombatCrisis(s.ours.length, s.enemies.length);

  // 5) Leader safe retreat + bodyguard threat interception / frontline engagement
  if (leader && s.ours.some((u) => u.slot === leader.slot)) {
    const avoidLeaderExit =
      !inFinish && !combatCrisisMacro && stageIntel?.preferredVictory === 'combat-team-exp' && stageIntel.exits.length > 0
        ? (x: number, y: number) => isInExitZone(stageIntel, leader.officer, x, y)
        : () => false;
    const hasEnemyElem = tmap.threats.some((th) => th.elems.length > 0);
    const leaderUnderThreat = tmap.attackersAt(leader.x, leader.y) >= 1;
    const leaderThreatEnemy = leaderUnderThreat
      ? s.enemies
          .filter((e) => dist(e, leader) <= 6)
          .sort((a, b) => dist(a, leader) - dist(b, leader) || ratio(a) - ratio(b))[0]
      : undefined;
    const evadeClaimed = new Set<number>();
    const pickSafeRetreat = (u: BattleUnit) => {
      const uCells = reachableCells(u, s, terrain, occupied, evadeClaimed);
      const safePool = u.slot === leader.slot ? uCells.filter((c) => !avoidLeaderExit(c.x, c.y)) : uCells;
      const pool = safePool.length ? safePool : uCells;
      const ex0 = stageIntel?.exits.length ? stageIntel.exits[0] : null;
      const isExitRunner = Boolean(
        ex0 && (ex0.officer === u.officer || (ex0.officer === 0x400 && u.slot === s.leader)),
      );
      const curExitCost =
        isExitRunner && exitDistMap && exitDistMap[u.y * s.width + u.x] < EXIT_UNREACHABLE
          ? exitDistMap[u.y * s.width + u.x]
          : null;
      const alliesOther = s.ours.filter((a) => a.slot !== u.slot);
      const allyCx = alliesOther.length ? alliesOther.reduce((acc, a) => acc + a.x, 0) / alliesOther.length : u.x;
      const allyCy = alliesOther.length ? alliesOther.reduce((acc, a) => acc + a.y, 0) / alliesOther.length : u.y;
      const best = pool.reduce((b, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const ed = minEnemyDist(s, x);
          const isEdgeX = x.x === 0 || x.x === s.width - 1;
          const isEdgeY = x.y === 0 || x.y === s.height - 1;
          const cornerPen =
            isEdgeX && isEdgeY
              ? ed <= (tmap.hasMobileEnemies ? 12 : 6)
                ? tmap.hasMobileEnemies
                  ? 65
                  : 42
                : 0
              : (isEdgeX || isEdgeY) && ed <= 6
                ? 16
                : 0;
          const immuneBonus = hasEnemyElem && resistsTactics(terrain[x.idx]) ? 24 : 0;
          const exitBias =
            curExitCost !== null && exitDistMap && exitDistMap[x.idx] < EXIT_UNREACHABLE
              ? (curExitCost - exitDistMap[x.idx]) * 4.5
              : 0;
          const atk = tmap.attackersAt(x.x, x.y);
          const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
          const incPen = inc >= u.troops ? 110 : (inc / Math.max(1, u.troops)) * 55;
          const squadBias =
            atk === 0 && curExitCost === null && alliesOther.length >= 2
              ? -Math.max(0, Math.abs(x.x - allyCx) + Math.abs(x.y - allyCy) - 4) * 2.0
              : 0;
          return (
            (atk === 0 ? 48 : -atk * 24) -
            incPen -
            tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 2.2 +
            immuneBonus +
            Math.max(0, tmap.defAt(x.idx)) +
            (RECOVERY.has(terrain[x.idx]) ? 25 : 0) +
            exitBias +
            squadBias +
            Math.min(ed, 6) * 4.5 -
            cornerPen
          );
        };
        return sc(c) > sc(b) ? c : b;
      });
      evadeClaimed.add(best.idx);
      return best;
    };
    const evadeOrders: Order[] = s.ours.map((u) => {
      if (u.slot === leader.slot || u.slot === vipSlot) {
        const safest = pickSafeRetreat(u);
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: safest.x,
          ty: safest.y,
          text: `${u.name}: ${u.slot === leader.slot ? '유비' : 'VIP'} 안전 대피 (${safest.x},${safest.y})`,
        };
      }
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      const canHealWounded = canCastHpHeal(u, s.learnTable);
      if (canHealWounded) {
        const hurt = findPriorityWoundedAlly(s, vipSlot, u.slot);
        if (hurt && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, evadeClaimed, tmap);
          if (step) {
            evadeClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
      }
      if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
        if (u.cls === CLASS_BAND) {
          const centroid = squadRearCentroid(s, u.slot);
          if (centroid && dist(u, centroid) > 3) {
            const step = pickSafeSupportStep(u, centroid, s, terrain, occupied, evadeClaimed, tmap);
            if (step) {
              evadeClaimed.add(step.idx);
              return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 군악대 합류 이동 (${step.x},${step.y})` };
            }
          }
        }
        return holdOrRetreatSupport(u, evadeClaimed);
      }
      if (!inFinish && ratio(u) < 0.5) return retreatWounded(u, evadeClaimed);
      if (inFinish) {
        const finCmd = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
        if (finCmd && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY) {
          return guardDeferredActor(u, {
            slot: u.slot,
            mode: MODE_MOVE,
            target: finCmd.slot,
            tx: finCmd.x,
            ty: finCmd.y,
            text: `${u.name}: 유비 엄호·보스 집중 → ${finCmd.name}`,
          });
        }
      }
      if (leaderThreatEnemy && dist(u, leaderThreatEnemy) <= 7) {
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: leaderThreatEnemy.slot,
          tx: leaderThreatEnemy.x,
          ty: leaderThreatEnemy.y,
          text: `${u.name}: 유비 위협(${leaderThreatEnemy.name}) 차단`,
        });
      }
      return guardDeferredActor(u, { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 전선 교전 (유비 엄호)` });
    });
    push('유비 대피 + 전선 교전', evadeOrders);

    // 5a-bis) Optional Boss-Sparing Leader Evade: keeps pure Macro 5a intact for emergencies while giving
    // rollout search a clean candidate that avoids accidentally executing a low-HP or duel-protected boss
    // when non-boss enemies still remain during farming!
    const bossForEvade = victorySlot !== NONE ? s.enemies.find((e) => e.slot === victorySlot) : undefined;
    const bossHasDuelEvade = Boolean(
      bossForEvade &&
        stageIntel?.duels?.some(
          (d) =>
            d.enemyOfficer === bossForEvade.officer &&
            (d.actorOfficer === 0x400 || s.ours.some((u) => u.officer === d.actorOfficer)),
        ),
    );
    if (
      !inFinish &&
      strategy.farming &&
      !combatCrisisMacro &&
      s.ours.length >= 3 &&
      bossForEvade &&
      (ratio(bossForEvade) < 0.45 || bossHasDuelEvade) &&
      s.enemies.some((e) => e.slot !== victorySlot)
    ) {
      const nonBossPool = s.enemies.filter((e) => e.slot !== victorySlot && (!isolateSleepingEarly || !isSleepingEnemy(e)));
      const fallbackNonBoss = nonBossPool.length > 0 ? nonBossPool : s.enemies.filter((e) => e.slot !== victorySlot);
      const nonBossLeaderThreat = leaderUnderThreat
        ? fallbackNonBoss
            .filter((e) => dist(e, leader) <= 6)
            .sort((a, b) => dist(a, leader) - dist(b, leader) || ratio(a) - ratio(b))[0]
        : undefined;
      const spareBossEvadeOrders: Order[] = evadeOrders.map((o) => {
        if (o.slot === leader.slot || o.slot === vipSlot) return o;
        if (o.mode !== MODE_ATTACK && o.target !== victorySlot) return o;
        const u = s.bySlot.get(o.slot);
        if (!u || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) return o;
        const pick =
          (nonBossLeaderThreat && dist(u, nonBossLeaderThreat) <= 7 ? nonBossLeaderThreat : undefined) ??
          fallbackNonBoss.slice().sort((a, b) => dist(u, a) - dist(u, b))[0];
        if (!pick) return o;
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: pick.slot,
          tx: pick.x,
          ty: pick.y,
          text: `${u.name}: 보스 보존 · 비보스 교전 → ${pick.name}`,
        });
      });
      push('유비 대피 + 보스 보존 교전', spareBossEvadeOrders);
    }

    // 5a) VIP Immediate Hold-Heal + Bodyguard Interception (lets threatened wounded 유비/VIP drink 보리/콩 or take #24 heal cleanly!)
    const leaderHurtThreat =
      ratio(leader) < 0.78 &&
      (leaderUnderThreat || minEnemyDist(s, leader) <= 6) &&
      (Boolean(leader.items?.some((id) => id !== NONE && healingItemSpec(id) !== null)) ||
        s.ours.some((a) => a.slot !== leader.slot && dist(a, leader) <= 2 && (canCastHpHeal(a, s.learnTable) || Boolean(a.items?.some((id) => id !== NONE && healingItemSpec(id) !== null)))));
    if (leaderHurtThreat) {
      const holdHealOrders: Order[] = evadeOrders.map((o) =>
        o.slot === leader.slot
          ? { slot: leader.slot, mode: MODE_HOLD, target: NONE, tx: leader.x, ty: leader.y, text: `${leader.name}: 즉시 회복 대기` }
          : o,
      );
      push('유비 즉시 회복 + 위협 차단', holdHealOrders);
    }
  }

  const fpMacro = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  const farmResMacro = computeFarmResources(s, terrain, stageIntel, victorySlot);
  const hasAreaAmbushMacro = Boolean(stageIntel?.ambushes?.some((a) => a.kind === 'area'));
  const hasUncollectedTreasure = !inFinish && Boolean(stageIntel?.treasures?.length);
  const cmd = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  const bossNotSpawnedYet = Boolean(
    stageIntel && stageIntel.victoryOfficer !== null && !stageIntel.routVictoryOnly && victorySlot === NONE,
  );
  const hasFutureTurnAmbushMacro = Boolean(
    stageIntel?.ambushes?.some((a) => a.kind === 'turn' && (a.spawnCount ?? 2) >= 2 && (a.turn === 0 || a.turn > s.turn + 1)),
  );
  const fighterCountMacro = s.ours.filter(
    (u) => u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.55 && (u.flags & UnitFlag.Confused) === 0,
  ).length;
  const hasFarmResMacro =
    (farmResMacro.hasBand && farmResMacro.bandPotential > 0) ||
    (s.ours.length >= 2 && farmResMacro.farmableMp >= 4) ||
    farmResMacro.chipFarmReady;
  const bossDuelDistMacro = computeBossDuelDist(s, stageIntel, victorySlot);
  const dynFinishMacro = computeDynamicFinishTurns(
    cmd && s.ours.length ? s.ours.reduce((acc, u) => acc + dist(u, cmd), 0) / s.ours.length : 0,
    cmd && s.ours.length ? Math.min(...s.ours.map((u) => dist(u, cmd))) : 0,
    s.turnLimit,
    fpMacro.finishTurns,
    Boolean(cmd && RECOVERY.has(terrain[cmd.y * s.width + cmd.x])),
    hasAreaAmbushMacro,
    (s.enemies.length <= 1 || farmResMacro.isolatedRecBoss) && !hasFutureTurnAmbushMacro,
    cmd ? ratio(cmd) : 1,
    fighterCountMacro,
    hasFarmResMacro,
    bossDuelDistMacro,
    victorySlot === NONE && stageIntel?.routVictoryOnly ? s.enemies.length : 0,
    !tmap.hasMobileEnemies,
  );
  const vipUnitMacro = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const chipInfo5b = pickChipFarmTarget(s, terrain, stageIntel, victorySlot);
  const foe5b = chipInfo5b?.target ?? s.enemies[0];
  const foe5bOnRec = Boolean(foe5b && RECOVERY.has(terrain[foe5b.y * s.width + foe5b.x]));
  const squadHealthyForFarm =
    (!leader || (ratio(leader) >= (foe5bOnRec ? 0.65 : 0.72) && (leader.flags & UnitFlag.Confused) === 0)) &&
    (!vipUnitMacro || (ratio(vipUnitMacro) >= (foe5bOnRec ? 0.65 : 0.72) && (vipUnitMacro.flags & UnitFlag.Confused) === 0)) &&
    !s.ours.some((u) => (u.flags & UnitFlag.Confused) !== 0 || (!foe5bOnRec && ratio(u) < 0.55));
  const loneDefectLowHp = Boolean(
    s.enemies.length === 1 &&
      stageIntel?.adjEvents?.some(
        (ev) =>
          ev.kind === 'defect' &&
          ev.enemyOfficer === s.enemies[0].officer &&
          (ev.actorOfficer === 0x400 || s.ours.some((u) => u.officer === ev.actorOfficer)),
      ) &&
      (ratio(s.enemies[0]) < 0.55 || s.enemies[0].troops < 420),
  );
  const safeFarmAtTurn0 =
    strategy.farming &&
    !inFinish &&
    !bossNotSpawnedYet &&
    !loneDefectLowHp &&
    squadHealthyForFarm &&
    s.turnLimit > 0 &&
    remaining >= dynFinishMacro + 2 &&
    (!hasAreaAmbushMacro || Boolean(foe5b && foe5bOnRec && s.ours.some((u) => dist(u, foe5b) <= 4))) &&
    !hasFutureTurnAmbushMacro &&
    !hasUncollectedTreasure &&
    !imminentReinforceEarly &&
    hasFarmResMacro &&
    s.enemies.length <=
      (farmResMacro.isolatedRecBoss ? 5 : farmResMacro.twoEnemySandbag ? 2 : Math.max(1, fpMacro.spareEnemies));

  // 5b) Safe End-of-Battle EXP Farm Formation (supports 1..3 군악대 disjoint '+' crosses at safe dist-3
  //     so 4..12 allies fire #18/#15/#21/#24/#30 (+8/+12 EXP) simultaneously, plus safe fortress/village chippers!)
  if (safeFarmAtTurn0 && (farmResMacro.hasBand || foe5bOnRec)) {
    const bandUnits = s.ours.filter((u) => u.cls === CLASS_BAND);
    const bandSlotSet = new Set(bandUnits.map((b) => b.slot));
    const foe = foe5b;
    const farmClaimed = new Set<number>();
    const foeOnRec = foe5bOnRec;
    const hasBossEvent = Boolean(
      foe &&
        stageIntel &&
        [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])].some(
          (ev) => ev.enemyOfficer === foe.officer && isBattleEndingEvent(ev, s, victorySlot),
        ),
    );
    const anyDebuffFarmer = s.ours.some(
      (u) =>
        u.cls !== CLASS_BAND &&
        needsExp(u) &&
        !hasMpOverflowRisk(u) &&
        castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], Math.max(u.mp, 8), s.learnTable).some(
          (t) => t >= 15 && t <= 20,
        ),
    );
    const chipList5b =
      farmResMacro.chipFarmReady && foe && foeOnRec && !hasBossEvent
        ? selectSafeChippers(s, terrain, foe, vipSlot, stageIntel, victorySlot)
        : [];
    const chipSlots5b = new Set(chipList5b.map((c) => c.slot));
    // Place all 1..3 군악대 anchors first, spreading additional bands >=3 tiles apart so '+' crosses never collide!
    const bandAnchorBySlot = new Map<number, { x: number; y: number; moved: boolean }>();
    const placedBandAnchors: { x: number; y: number }[] = [];
    for (let bi = 0; bi < bandUnits.length; bi++) {
      const b = bandUnits[bi];
      const wantCloserForDebuff = bi === 0 && Boolean(foe && isSleepingEnemy(foe) && anyDebuffFarmer && dist(b, foe) > 4);
      const tooClose = placedBandAnchors.some((p) => Math.abs(p.x - b.x) + Math.abs(p.y - b.y) <= 2);
      if (tmap.attackersAt(b.x, b.y) === 0 && !wantCloserForDebuff && !tooClose) {
        bandAnchorBySlot.set(b.slot, { x: b.x, y: b.y, moved: false });
        placedBandAnchors.push({ x: b.x, y: b.y });
        farmClaimed.add(b.y * s.width + b.x);
      } else {
        const bCells = reachableCells(b, s, terrain, occupied, farmClaimed);
        const safeB = bCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const diagAlign =
              wantCloserForDebuff && foe && dist(x, foe) === 3 && Math.abs(x.x - foe.x) <= 2 && Math.abs(x.y - foe.y) <= 2 ? 22 : 0;
            const sepBonus = placedBandAnchors.reduce((acc, p) => {
              const pd = Math.abs(p.x - x.x) + Math.abs(p.y - x.y);
              return acc + (pd >= 3 && pd <= 5 ? 34 : pd <= 2 ? -65 : -Math.max(0, pd - 6) * 4);
            }, 0);
            return (
              (tmap.attackersAt(x.x, x.y) === 0 ? 40 : -tmap.attackersAt(x.x, x.y) * 20) +
              Math.max(0, tmap.defAt(x.idx)) +
              diagAlign +
              sepBonus -
              (wantCloserForDebuff && foe ? Math.abs(dist(x, foe) - 3) * 14 : 0)
            );
          };
          return sc(c) > sc(a) ? c : a;
        });
        farmClaimed.add(safeB.idx);
        bandAnchorBySlot.set(b.slot, { x: safeB.x, y: safeB.y, moved: safeB.x !== b.x || safeB.y !== b.y });
        placedBandAnchors.push({ x: safeB.x, y: safeB.y });
      }
    }
    const bandCenterSet = new Set(placedBandAnchors.map((p) => p.y * s.width + p.x));
    const crossMap = new Map<number, [number, number]>();
    for (const p of placedBandAnchors) {
      for (const [x, y] of [
        [p.x, p.y - 1],
        [p.x + 1, p.y],
        [p.x, p.y + 1],
        [p.x - 1, p.y],
      ] as [number, number][]) {
        if (x < 0 || y < 0 || x >= s.width || y >= s.height) continue;
        const idx = y * s.width + x;
        if (bandCenterSet.has(idx)) continue;
        if (terrainDefence(terrain[idx]) === 0xff) continue;
        if (foe && Math.abs(x - foe.x) + Math.abs(y - foe.y) < 2) continue;
        crossMap.set(idx, [x, y]);
      }
    }
    const crossSpots = [...crossMap.values()];
    const farmOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (bandSlotSet.has(u.slot)) {
        const anc = bandAnchorBySlot.get(u.slot)!;
        return anc.moved
          ? { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: anc.x, ty: anc.y, text: `${u.name}: 군악대 안전 이동 (${anc.x},${anc.y})` }
          : { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 안전 파밍 중심` };
      }
      if (foe && chipSlots5b.has(u.slot)) {
        return {
          slot: u.slot,
          mode: MODE_MOVE,
          target: foe.slot,
          tx: foe.x,
          ty: foe.y,
          text: `${u.name}: 안전 요새 견제 파밍 → ${foe.name}`,
        };
      }
      if (foeOnRec && ratio(u) < 0.55 && (!RECOVERY.has(terrain[u.y * s.width + u.x]) || (foe && dist(u, foe) <= 1))) {
        return retreatWounded(u, farmClaimed);
      }
      if (placedBandAnchors.length > 0 && needsExp(u) && crossSpots.length > 0) {
        if (placedBandAnchors.some((p) => dist(u, p) === 1) && (!foe || dist(u, foe) >= 2)) {
          farmClaimed.add(u.y * s.width + u.x);
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 십자 파밍` };
        }
        const uCells = reachableCells(u, s, terrain, occupied, farmClaimed);
        const spot = crossSpots
          .map(([x, y]) => uCells.find((c) => c.x === x && c.y === y))
          .filter((c): c is { x: number; y: number; idx: number } => Boolean(c))
          .sort((a, b) => {
            if (!foe) return dist(a, u) - dist(b, u);
            const aDiag = Math.abs(a.x - foe.x) === 1 && Math.abs(a.y - foe.y) === 1 ? 0 : 1;
            const bDiag = Math.abs(b.x - foe.x) === 1 && Math.abs(b.y - foe.y) === 1 ? 0 : 1;
            return aDiag - bDiag || Math.abs(dist(a, foe) - 2) - Math.abs(dist(b, foe) - 2);
          })[0];
        if (spot) {
          farmClaimed.add(spot.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: spot.x,
            ty: spot.y,
            text: `${u.name}: 군악대 십자 파밍 합류 (${spot.x},${spot.y})`,
          };
        }
      }
      // If standing orthogonally adjacent to the spared enemy, step back 1 tile so neither enemy strikes nor our counterattacks kill it early
      if (foe && dist(u, foe) === 1) {
        const uCells = reachableCells(u, s, terrain, occupied, farmClaimed);
        const stepOut = uCells
          .filter((c) => dist(c, foe) >= 2)
          .sort((a, b) => tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y) || Math.max(0, tmap.defAt(b.idx)) - Math.max(0, tmap.defAt(a.idx)))[0];
        if (stepOut) {
          farmClaimed.add(stepOut.idx);
          return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepOut.x, ty: stepOut.y, text: `${u.name}: 보스 보존 파밍 (${stepOut.x},${stepOut.y})` };
        }
      }
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 안전 경험치 파밍` };
    });
    push('안전 경험치 파밍 진형', farmOrders);
  }

  // 5c) Coordinated Frontline Withdrawal & Tank Swap (promoted early so tight budgets always screen it!)
  if (!inFinish && s.ours.length >= 2) {
    const endangered = new Set<number>();
    for (const u of s.ours) {
      if (hasMpOverflowRisk(u)) continue;
      const idx = u.y * s.width + u.x;
      const inc = tmap.incomingDamageAt(u, u.x, u.y, idx);
      const isProt = u.slot === s.leader || u.slot === vipSlot;
      if (
        (isProt && (ratio(u) < 0.72 || inc >= u.troops * 0.65)) ||
        (!isProt && (ratio(u) < 0.62 || inc >= u.troops * 0.75))
      ) {
        endangered.add(u.slot);
      }
    }
    // Never turn the entire army into a zero-screener full-squad rout into a corner against large enemy packs:
    // keep the healthiest 1-2 non-leader fighters (>=42% HP) actively screening when all fighters were flagged endangered.
    const largePack5c = s.enemies.length >= 6;
    const combatAllies5c = s.ours.filter(
      (u) => u.slot !== s.leader && u.slot !== vipSlot && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && !hasMpOverflowRisk(u),
    );
    if (largePack5c && combatAllies5c.length >= 2 && combatAllies5c.every((u) => endangered.has(u.slot))) {
      const keepScreens = combatAllies5c
        .filter((u) => ratio(u) >= 0.42)
        .sort((a, b) => ratio(b) - ratio(a))
        .slice(0, Math.min(2, combatAllies5c.length - 1));
      for (const ks of keepScreens) endangered.delete(ks.slot);
    }
    if (endangered.size > 0) {
      const swapClaimed = new Set<number>();
      const healers = s.ours.filter(
        (a) =>
          a.cls === CLASS_SUPPLY ||
          a.cls === CLASS_BAND ||
          a.cls === CLASS_SORCERER ||
          (a.items?.some((id) => id !== NONE && healingItemSpec(id) !== null) ?? false),
      );
      const retreatCenter = {
        x: leader ? leader.x : s.ours[0].x,
        y: leader ? leader.y : s.ours[0].y,
      };
      const swapOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const uCells = reachableCells(u, s, terrain, occupied, swapClaimed);
        const isProt = u.slot === s.leader || u.slot === vipSlot;
        if (endangered.has(u.slot) || isProt) {
          const safe = uCells.reduce((a, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const atk = tmap.attackersAt(x.x, x.y);
              const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
              const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
              const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
              const ed = minEnemyDist(s, x);
              const isEdgeX = x.x === 0 || x.x === s.width - 1;
              const isEdgeY = x.y === 0 || x.y === s.height - 1;
              const cornerPen =
                isProt || largePack5c
                  ? isEdgeX && isEdgeY
                    ? ed <= (tmap.hasMobileEnemies ? 12 : 6)
                      ? isProt
                        ? tmap.hasMobileEnemies
                          ? 65
                          : 30
                        : 24
                      : 0
                    : (isEdgeX || isEdgeY) && ed <= 6
                      ? isProt
                        ? 12
                        : 8
                      : 0
                  : 0;
              const healNear = healers.length
                ? Math.max(0, 18 - Math.min(...healers.filter((h) => h.slot !== u.slot).map((h) => dist(x, h)), 8) * 4)
                : 0;
              return (
                (atk === 0 ? 55 : -atk * 24) -
                (inc >= u.troops ? 120 : (inc / Math.max(1, u.troops)) * 65) -
                haz * 1.8 +
                tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 1.1 +
                (RECOVERY.has(terrain[x.idx]) ? 32 : 0) +
                healNear +
                Math.min(ed, 7) * 5 -
                cornerPen -
                sleepPen
              );
            };
            return sc(c) > sc(a) ? c : a;
          });
          swapClaimed.add(safe.idx);
          if (safe.x === u.x && safe.y === u.y) {
            return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 교대 방어 대기` };
          }
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: safe.x,
            ty: safe.y,
            text: `${u.name}: 선봉 교대 안전 철수 (${safe.x},${safe.y})`,
          };
        }
        const isSupp = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        if (isSupp) {
          return holdOrRetreatSupport(u, swapClaimed, `${u.name}: 후방 회복 지원 대기`);
        }
        const screen = uCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const atk = tmap.attackersAt(x.x, x.y);
            const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
            const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
            const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
            const lethalPen = inc >= u.troops ? 100 : (inc / Math.max(1, u.troops)) * 35;
            return (
              tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 1.4 +
              classTerrainBonus(u.cls, terrain[x.idx]) * 1.0 -
              haz * 1.5 -
              lethalPen -
              (atk >= 3 ? atk * 18 : atk * 4) -
              Math.abs(dist(x, retreatCenter) - 2) * 5 -
              sleepPen
            );
          };
          return sc(c) > sc(a) ? c : a;
        });
        swapClaimed.add(screen.idx);
        if (screen.x === u.x && screen.y === u.y) {
          return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 교대 엄호 사수` };
        }
        return {
          slot: u.slot,
          mode: tmap.attackersAt(screen.x, screen.y) === 0 ? MODE_MOVE_ONLY : MODE_MOVE,
          target: NONE,
          tx: screen.x,
          ty: screen.y,
          text: `${u.name}: 교대 길목 엄호 (${screen.x},${screen.y})`,
        };
      });
      push('선봉 교대·동시 철수', swapOrders);
    }
  }

  // 5d) Anti-Caster & Anti-Healer Blitz (promoted early so caster-heavy & boss-healer maps always screen it!)
  if (!inFinish) {
    const enemyCasters = s.enemies.filter(
      (e) =>
        (e.cls === CLASS_SUPPLY ||
          e.cls === CLASS_BAND ||
          (e.mp >= 4 &&
            (e.cls === CLASS_SORCERER ||
              castableTactics({ cls: e.cls, level: e.level } as Parameters<typeof castableTactics>[0], e.mp, s.learnTable).some(
                (t) => t <= 14,
              )))) &&
        (!isolateSleepingEarly || !isSleepingEnemy(e)),
    );
    const nonBossCasters = enemyCasters.filter((e) => e.slot !== victorySlot);
    const casterPool = strategy.farming && nonBossCasters.length > 0 ? nonBossCasters : enemyCasters;
    if (casterPool.length > 0) {
      const squadCenter = {
        x: s.ours.reduce((a, u) => a + u.x, 0) / Math.max(1, s.ours.length),
        y: s.ours.reduce((a, u) => a + u.y, 0) / Math.max(1, s.ours.length),
      };
      const primaryCaster = casterPool.reduce((a, e) => (dist(e, squadCenter) < dist(a, squadCenter) ? e : a));
      const blitzClaimed = new Set<number>();
      const blitzOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const isRear = u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        if (isRear) {
          const uCells = reachableCells(u, s, terrain, occupied, blitzClaimed);
          const safe = uCells.reduce((a, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const ed = minEnemyDist(s, x);
              const isEdge = x.x === 0 || x.x === s.width - 1 || x.y === 0 || x.y === s.height - 1;
              const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 90 : 0;
              return (
                (tmap.attackersAt(x.x, x.y) === 0 ? 48 : -tmap.attackersAt(x.x, x.y) * 28) -
                tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 2.2 +
                tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 1.1 +
                Math.min(ed, 6) * 4 -
                (isEdge ? 14 : 0) -
                sleepPen -
                dist(x, squadCenter) * 3.5
              );
            };
            return sc(c) > sc(a) ? c : a;
          });
          blitzClaimed.add(safe.idx);
          return safe.x === u.x && safe.y === u.y
            ? { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 안전 대기` }
            : { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: safe.x, ty: safe.y, text: `${u.name}: 책사 회피 안전 이동 (${safe.x},${safe.y})` };
        }
        if (ratio(u) < 0.48) return retreatWounded(u, blitzClaimed);
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: primaryCaster.slot,
          tx: primaryCaster.x,
          ty: primaryCaster.y,
          text: `${u.name}: 적 책사·치유사 ${primaryCaster.name} 우선 제압`,
        });
      });
      push(`책사·치유사 우선 제압(${primaryCaster.name})`, blitzOrders);
    }
  }

  // 5e) Fortify Terrain & Chokepoint Defensive Line (promoted early for tight-budget defensive staging!)
  if (!inFinish && (tmap.hasMobileEnemies || imminentReinforceEarly || s.enemies.length > s.ours.length)) {
    const fortClaimed = new Set<number>();
    const squadCenter = {
      x: s.ours.reduce((a, u) => a + u.x, 0) / Math.max(1, s.ours.length),
      y: s.ours.reduce((a, u) => a + u.y, 0) / Math.max(1, s.ours.length),
    };
    const fortOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable)) {
        const hurt = findPriorityWoundedAlly(s, vipSlot, u.slot);
        if (hurt && ratio(hurt) < 0.72 && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, fortClaimed, tmap);
          if (step) {
            fortClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
      }
      const isRear =
        u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || u.cls === CLASS_SORCERER;
      const uCells = reachableCells(u, s, terrain, occupied, fortClaimed);
      const best = uCells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const tAdv = tmap.terrainAdvantageAt(x.x, x.y, x.idx);
          const clsAff = classTerrainBonus(u.cls, terrain[x.idx]);
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
          const atk = tmap.attackersAt(x.x, x.y);
          const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 75 : 0;
          const cohesion = -dist(x, squadCenter) * 4.5;
          const isEdgeX = x.x === 0 || x.x === s.width - 1;
          const isEdgeY = x.y === 0 || x.y === s.height - 1;
          const cornerPen = isRear && minEnemyDist(s, x) <= 6 ? (isEdgeX && isEdgeY ? 30 : isEdgeX || isEdgeY ? 12 : 0) : 0;
          if (isRear) {
            return (atk === 0 ? 36 : -atk * 24) + tAdv * 1.1 + clsAff * 0.9 - haz * 2.0 - cornerPen - sleepPen + cohesion;
          }
          return tAdv * 1.45 + clsAff * 1.1 - haz * 1.5 - (atk >= 3 ? atk * 18 : atk * 5) - sleepPen + cohesion;
        };
        return sc(c) > sc(a) ? c : a;
      });
      fortClaimed.add(best.idx);
      if (best.x === u.x && best.y === u.y) {
        return {
          slot: u.slot,
          mode: isRear ? MODE_HOLD : MODE_WAIT,
          target: NONE,
          tx: u.x,
          ty: u.y,
          text: `${u.name}: 길목·고방어 지형 방어선 사수`,
        };
      }
      return {
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: best.x,
        ty: best.y,
        text: `${u.name}: 요새·길목 방어선 집결 (${best.x},${best.y})`,
      };
    });
    push('요새·길목 방어선 구축', fortOrders);
  }

  const shouldShieldVip = (u: BattleUnit): boolean => {
    if (u.slot !== s.leader && u.slot !== vipSlot) return false;
    if (ratio(u) < 0.72) return true;
    if (!inFinish && s.enemies.length >= 4 && s.ours.length >= 3) {
      const idx = u.y * s.width + u.x;
      const atk = tmap.attackersAt(u.x, u.y);
      if (
        ratio(u) < 0.85 ||
        atk >= 2 ||
        (s.enemies.length >= 6 && atk >= 1) ||
        tmap.incomingDamageAt(u, u.x, u.y, idx) >= u.troops * 0.45
      ) {
        return true;
      }
    }
    return false;
  };

  // 5f) Piecemeal Focus-Kill Isolated Vanguard (promoted early for multi-front isolation!)
  if (!inFinish && s.enemies.length >= 2) {
    const vanguard = pickIsolatedVanguard(s, victorySlot, Boolean(strategy.farming));
    if (vanguard) {
      const vgClaimed = new Set<number>();
      const vgOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (shouldShieldVip(u)) return retreatWounded(u, vgClaimed);
        if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
          return holdOrRetreatSupport(u, vgClaimed);
        }
        if (ratio(u) < 0.48) return retreatWounded(u, vgClaimed);
        if (mixedAggroEarly && tmap.sleepingAttackersAt(vanguard.x, vanguard.y) > 0) {
          const uCells = reachableCells(u, s, terrain, occupied, vgClaimed).filter((c) => tmap.sleepingAttackersAt(c.x, c.y) === 0);
          if (uCells.length) {
            const safeStep = uCells.reduce((a, c) => {
              const sc = (x: { x: number; y: number; idx: number }) =>
                tmap.terrainAdvantageAt(x.x, x.y, x.idx) - dist(x, vanguard) * 6 - tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 1.4;
              return sc(c) > sc(a) ? c : a;
            });
            vgClaimed.add(safeStep.idx);
            return guardDeferredActor(u, {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: safeStep.x,
              ty: safeStep.y,
              text: `${u.name}: 대기 적 회피 · ${vanguard.name} 포위 준비`,
            });
          }
        }
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: vanguard.slot,
          tx: vanguard.x,
          ty: vanguard.y,
          text: `${u.name}: 선봉 ${vanguard.name} 각개격파 집중`,
        });
      });
      push(`각개격파 집중(${vanguard.name})`, vgOrders);
    }
  }

  // 6) Focus most dangerous enemy caster/healer/archer (skip during late finish crunch; prefer mobile threats when isolating!)
  const dangerousPool = isolateSleepingEarly
    ? s.enemies.filter((e) => !isSleepingEnemy(e))
    : s.enemies;
  const dangerous =
    inFinish && remaining <= 8
      ? undefined
      : dangerousPool
          .filter(
            (e) =>
              e.cls === CLASS_SORCERER ||
              e.cls === CLASS_SUPPLY ||
              e.cls === CLASS_BAND ||
              e.cls === 3 ||
              e.cls === 4 ||
              e.cls === 5,
          )
          .sort(
            (a, b) =>
              (b.cls === CLASS_SORCERER || b.cls === CLASS_SUPPLY ? 1 : 0) -
                (a.cls === CLASS_SORCERER || a.cls === CLASS_SUPPLY ? 1 : 0) || b.mp - a.mp,
          )[0];
  if (dangerous) {
    const focusClaimed = new Set<number>();
    const focusCaster: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
        return holdOrRetreatSupport(u, focusClaimed);
      }
      if (shouldShieldVip(u)) return retreatWounded(u, focusClaimed);
      if (!inFinish && ratio(u) < 0.48) return retreatWounded(u, focusClaimed);
      return guardDeferredActor(u, {
        slot: u.slot,
        mode: MODE_MOVE,
        target: dangerous.slot,
        tx: dangerous.x,
        ty: dangerous.y,
        text: `${u.name}: 위험 적 ${dangerous.name} 점사`,
      });
    });
    push(`위험 적(${dangerous.name}) 점사`, focusCaster);
  }

  // 7) Focus stage boss / enemy commander (ONLY during inFinish, non-farming, or once ALL non-boss enemies are routed
  //    AND no healthy finishing-duel/persuasion actor is waiting to finish the boss!)
  const nonBossAllCount = s.enemies.filter((e) => e.slot !== victorySlot).length;
  const hasHealthyBossEventActor = Boolean(
    cmd &&
      remaining > 4 &&
      [...(stageIntel?.duels ?? []), ...(stageIntel?.adjEvents ?? [])].some((ev) => {
        if (ev.enemyOfficer !== cmd.officer) return false;
        const actor =
          ev.actorOfficer === 0x400
            ? s.ours.find((u) => !hasMpOverflowRisk(u) && ratio(u) >= 0.45)
            : s.ours.find((u) => u.officer === ev.actorOfficer && !hasMpOverflowRisk(u) && ratio(u) >= 0.45);
        return Boolean(actor);
      }),
  );
  const allowBossRushMacro =
    Boolean(cmd) &&
    !hasHealthyBossEventActor &&
    !safeFarmAtTurn0 &&
    (inFinish || !strategy.farming || (nonBossAllCount === 0 && !isolateSleepingEarly && !hasUncollectedTreasure));
  if (cmd && allowBossRushMacro) {
    const focusCmd: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < (inFinish ? 0.55 : 0.65)) return baseOrders.find((o) => o.slot === u.slot)!;
      return { slot: u.slot, mode: MODE_MOVE, target: cmd.slot, tx: cmd.x, ty: cmd.y, text: `${u.name}: 적 대장 ${cmd.name} 집중` };
    });
    push('적 대장 집중', focusCmd);

    if (staticDefenders || inFinish) {
      const breachOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.55) return baseOrders.find((o) => o.slot === u.slot)!;
        const blockers = s.enemies.filter((e) => e.slot !== cmd.slot && dist(u, e) <= 4);
        if (!inFinish && blockers.length) {
          const weakestBlocker = blockers.reduce((a, e) => (ratio(e) + dist(u, e) * 0.1 < ratio(a) + dist(u, a) * 0.1 ? e : a));
          return {
            slot: u.slot,
            mode: MODE_MOVE,
            target: weakestBlocker.slot,
            tx: weakestBlocker.x,
            ty: weakestBlocker.y,
            text: `${u.name}: 성문 수비(${weakestBlocker.name}) 돌파`,
          };
        }
        return { slot: u.slot, mode: MODE_MOVE, target: cmd.slot, tx: cmd.x, ty: cmd.y, text: `${u.name}: 보스 돌파 → ${cmd.name}` };
      });
      push('성문·보스 돌파', breachOrders);
    }
  }

  // 8) All attack nearest (keep frail support units & critically wounded allies out of melee suicide outside inFinish)
  const atkClaimed = new Set<number>();
  const attackAll: Order[] = s.ours.map((u) => {
    if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
    if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
      return holdOrRetreatSupport(u, atkClaimed);
    }
    if (!inFinish && shouldShieldVip(u)) return retreatWounded(u, atkClaimed);
    if (!inFinish && tmap.hasSleepingEnemies && tmap.hasMobileEnemies && (u.slot === s.leader || u.slot === vipSlot)) {
      const rear = squadRearCentroid(s, u.slot);
      if (rear && dist(u, rear) >= 5) {
        const nearSleep = s.enemies.filter((e) => isSleepingEnemy(e) && dist(u, e) <= 10);
        if (nearSleep.length >= 2) {
          return holdOrRetreatSupport(u, atkClaimed, `${u.name}: 본대 합류 경계`);
        }
      }
    }
    if (!inFinish && ratio(u) < 0.48) return retreatWounded(u, atkClaimed);
    return guardDeferredActor(u, { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 가까운 적 교전` });
  });
  push('전원 근접 교전', attackAll);

  // 8b) Spare-Boss / Spare-One Non-Boss Sweep (prevents premature battle end while 2+ enemies remain so battle enters FARM_DRAIN!)
  const sparedForFarm: BattleUnit | undefined =
    cmd && nonBossAllCount >= 1
      ? cmd
      : !cmd && s.enemies.length >= 2 && s.enemies.length <= 4
        ? s.enemies
            .slice()
            .sort(
              (a, b) =>
                (isSleepingEnemy(b) ? 1 : 0) - (isSleepingEnemy(a) ? 1 : 0) ||
                (RECOVERY.has(terrain[b.y * s.width + b.x]) ? 1 : 0) - (RECOVERY.has(terrain[a.y * s.width + a.x]) ? 1 : 0) ||
                (a.cls === CLASS_SORCERER ? 1 : 0) - (b.cls === CLASS_SORCERER ? 1 : 0) ||
                b.troops - a.troops,
            )[0]
        : undefined;
  if (strategy.farming && !inFinish && sparedForFarm && s.enemies.length >= 2 && remaining >= dynFinishMacro + 3) {
    const rawNonBossPool = s.enemies.filter((e) => e.slot !== sparedForFarm.slot);
    const hasBandNow = s.ours.some((u) => u.cls === CLASS_BAND);
    const recSandbag =
      !hasBandNow &&
      cmd &&
      cmd.mode === MODE_HOLD &&
      !RECOVERY.has(terrain[cmd.y * s.width + cmd.x]) &&
      rawNonBossPool.length >= 2
        ? rawNonBossPool.find((e) => RECOVERY.has(terrain[e.y * s.width + e.x]))
        : undefined;
    const nonBossPool = recSandbag ? rawNonBossPool.filter((e) => e.slot !== recSandbag.slot) : rawNonBossPool;
    const nbClaimed = new Set<number>();
    const spareBossOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
        return holdOrRetreatSupport(u, nbClaimed);
      }
      if (shouldShieldVip(u)) return retreatWounded(u, nbClaimed);
      if (ratio(u) < 0.48) return retreatWounded(u, nbClaimed);
      const tgt = nonBossPool.reduce((a, e) =>
        dist(u, e) + ratio(e) * 1.5 < dist(u, a) + ratio(a) * 1.5 ? e : a,
      );
      const reachU = Math.max(1, classReach(u.cls));
      const mpU = CLASS_MOVE[u.cls] ?? 4;
      if (
        (ratio(sparedForFarm) < 0.72 || sparedForFarm.troops <= 450) &&
        dist(u, sparedForFarm) <= mpU + reachU &&
        dist(u, tgt) > reachU
      ) {
        const stepPast =
          reachableCells(u, s, terrain, occupied, nbClaimed)
            .filter(
              (c) =>
                dist(c, sparedForFarm) > reachU &&
                tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
            )
            .sort((a, b) => dist(a, tgt) - dist(b, tgt) || dist(b, sparedForFarm) - dist(a, sparedForFarm))[0] ??
          reachableCells(u, s, terrain, occupied, nbClaimed)
            .filter((c) => dist(c, sparedForFarm) > reachU)
            .sort((a, b) => dist(a, tgt) - dist(b, tgt))[0];
        if (stepPast) {
          nbClaimed.add(stepPast.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stepPast.x,
            ty: stepPast.y,
            text: `${u.name}: 보스 보존 우회 → ${tgt.name} (${stepPast.x},${stepPast.y})`,
          };
        }
      }
      return guardDeferredActor(u, {
        slot: u.slot,
        mode: MODE_MOVE,
        target: tgt.slot,
        tx: tgt.x,
        ty: tgt.y,
        text: `${u.name}: 비보스 우선 소탕 → ${tgt.name}`,
      });
    });
    push('비보스 우선 소탕 (보스 보존)', spareBossOrders);
    if (s.enemies.length <= 5 && plans.length > 3) {
      const last = plans.pop()!;
      plans.splice(2, 0, last);
    }
  }

  // 9) High-DEF & class-affinity cover advance (skip during late finish crunch so units don't camp on forests;
  //    strictly uses MODE_MOVE_ONLY for rear/wounded/retreating tiles so MAIN.EXE never ignores the defensive tile!)
  if (!inFinish || remaining > 8) {
    const claimed = new Set<number>();
    const coverPool = isolateSleepingEarly && s.enemies.some((e) => !isSleepingEnemy(e))
      ? s.enemies.filter((e) => !isSleepingEnemy(e))
      : s.enemies;
    const leaderRef = s.bySlot.get(s.leader);
    const coverOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable)) {
        const hurt = findPriorityWoundedAlly(s, vipSlot, u.slot);
        if (hurt && ratio(hurt) < 0.72 && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, claimed, tmap);
          if (step) {
            claimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
      }
      const isRear =
        u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || ratio(u) < 0.65;
      const cells = reachableCells(u, s, terrain, occupied, claimed);
      const closest = coverPool.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
      const best = cells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const atk = tmap.attackersAt(x.x, x.y);
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
          const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 60 : 0;
          const inc = isRear ? tmap.incomingDamageAt(u, x.x, x.y, x.idx) : 0;
          const incPen = isRear ? (inc >= u.troops ? 95 : (inc / Math.max(1, u.troops)) * 50) : 0;
          return (
            Math.max(0, tmap.defAt(x.idx)) * 1.2 +
            classTerrainBonus(u.cls, terrain[x.idx]) * 0.9 +
            (RECOVERY.has(terrain[x.idx]) ? 20 : 0) -
            haz * (isRear ? 1.9 : 1.4) -
            (isRear ? (atk === 0 ? -36 : atk * 22) : atk * 8) -
            incPen -
            sleepPen -
            (leaderRef && u.slot !== leaderRef.slot ? Math.max(0, dist(x, leaderRef) - 3) * 4.5 : 0) +
            (isRear ? 0 : (dist(u, closest) - dist(x, closest)) * (staticDefenders || inFinish ? 6 : 3))
          );
        };
        return sc(c) > sc(a) ? c : a;
      });
      if (best.x === u.x && best.y === u.y) {
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 고방어 지형 사수` };
      }
      claimed.add(best.idx);
      const movingAwayFromAll =
        coverPool.every((e) => dist(best, e) >= dist(u, e)) && dist(best, closest) > dist(u, closest);
      const useMoveOnly = isRear || movingAwayFromAll;
      return {
        slot: u.slot,
        mode: useMoveOnly ? MODE_MOVE_ONLY : MODE_MOVE,
        target: NONE,
        tx: best.x,
        ty: best.y,
        text: `${u.name}: ${useMoveOnly ? '방어 지형 선점' : '방어 지형 교전'} (${best.x},${best.y})`,
      };
    });
    push('고방어 지형 전개', coverOrders);
  }

  // 10) Ready Duel & Special Adjacency Event steering macro plan
  //     Protects ALL active duel/adjEvent rivals (even when one actor has 2..3 simultaneous duels!) from teammate kills,
  //     steers each actor to their closest unlocksMap-prioritized rival, and defers battle-ending/boss duels until non-boss foes are cleared!
  const allAdjTriggers: {
    actorOfficer: number;
    enemyOfficer: number;
    kind?: string;
    endsBattle?: boolean;
    removesCount?: number;
    routsOfficers?: number[];
    unlocksMap?: boolean;
    label: string;
  }[] = [
    ...(stageIntel?.duels ?? []).map((d) => ({ ...d, label: '일기토' })),
    ...(stageIntel?.adjEvents ?? []).map((ev) => ({ ...ev, label: '특수 인접' })),
  ];
  const allProtectedRivalSlots = new Set<number>();
  if (allAdjTriggers.length) {
    const rivalSlots = new Set<number>();
    const readyList: { actor: BattleUnit; rival: BattleUnit; label: string; unlocksMap: boolean; endsBattle: boolean; d: number }[] = [];
    for (const ev of allAdjTriggers) {
      const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
      if (!rival) continue;
      // Protect EVERY active duel/adjEvent rival (not just the first per actor!) so teammates never kill the 2nd/3rd target!
      const evEnds = isBattleEndingEvent(ev, s, victorySlot);
      const evDefect = ev.kind === 'defect' && remaining >= 2;
      if (!inFinish || ev.unlocksMap || evEnds || evDefect) {
        allProtectedRivalSlots.add(rival.slot);
        rivalSlots.add(rival.slot);
      }
      if (isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      if (safeFarmAtTurn0 && evEnds) continue;
      // During inFinish, steer battle-ending / commander duels, map-unlock (drawbridge/gate) events, and permanent defect recruits
      if (inFinish && !ev.unlocksMap && !evEnds && !evDefect) continue;
      const actor =
        ev.actorOfficer === 0x400
          ? s.ours.slice().sort((a, b) => dist(a, rival) - dist(b, rival))[0]
          : s.ours.find((u) => u.officer === ev.actorOfficer);
      if (actor) {
        readyList.push({ actor, rival, label: ev.label, unlocksMap: Boolean(ev.unlocksMap), endsBattle: evEnds, d: dist(actor, rival) });
      }
    }
    readyList.sort((a, b) => (b.unlocksMap ? 1 : 0) - (a.unlocksMap ? 1 : 0) || a.d - b.d);
    const actorTarget = new Map<number, { rival: BattleUnit; label: string; unlocksMap: boolean; endsBattle: boolean }>();
    for (const item of readyList) {
      if (!actorTarget.has(item.actor.slot)) {
        actorTarget.set(item.actor.slot, { rival: item.rival, label: item.label, unlocksMap: item.unlocksMap, endsBattle: item.endsBattle });
      }
    }
    if (actorTarget.size > 0) {
      const nonRivals = s.enemies.filter((e) => !rivalSlots.has(e.slot));
      const duelClaimed = new Set<number>();
      const duelOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const entry = actorTarget.get(u.slot);
        if (entry) {
          const { rival, label, unlocksMap, endsBattle } = entry;
          if (!inFinish && !unlocksMap && !endsBattle && ratio(u) < 0.62) {
            return retreatWounded(u, duelClaimed);
          }
          const cells = reachableCells(u, s, terrain, occupied, duelClaimed);
          const safeAdj = cells
            .filter(
              (c) =>
                dist(c, rival) === 1 &&
                (inFinish || unlocksMap || endsBattle || tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.85),
            )
            .sort(
              (a, b) =>
                tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx) ||
                Math.max(0, tmap.defAt(b.idx)) - Math.max(0, tmap.defAt(a.idx)),
            )[0];
          if (safeAdj) {
            duelClaimed.add(safeAdj.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: safeAdj.x,
              ty: safeAdj.y,
              text: `${u.name}: ${label} 인접 돌입 (${safeAdj.x},${safeAdj.y})`,
            };
          }
          const rivalDistMap = computeExitDistMap(s.width, s.height, terrain, u.cls, [
            { x1: rival.x, y1: rival.y, x2: rival.x, y2: rival.y },
          ]);
          const rivalDist = (x: number, y: number): number => {
            const c = rivalDistMap[y * s.width + x];
            return c < EXIT_UNREACHABLE ? c : dist({ x, y }, rival) * 4;
          };
          const curDist = rivalDist(u.x, u.y);
          const closerCells = cells.filter((c) => rivalDist(c.x, c.y) < curDist);
          const crisisEnds = endsBattle && isSevereCombatCrisis(s.ours.length, s.enemies.length);
          const safeCloser =
            inFinish || unlocksMap || crisisEnds
              ? closerCells
              : closerCells.filter(
                  (c) =>
                    tmap.attackersAt(c.x, c.y) <= 2 &&
                    tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
                );
          const marchStep = (safeCloser.length ? safeCloser : inFinish || unlocksMap || crisisEnds ? closerCells : []).sort(
            (a, b) =>
              rivalDist(a.x, a.y) - rivalDist(b.x, b.y) ||
              tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx),
          )[0];
          if (marchStep) {
            duelClaimed.add(marchStep.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: marchStep.x,
              ty: marchStep.y,
              text: `${u.name}: ${label} 돌파 이동 (${marchStep.x},${marchStep.y})`,
            };
          }
          return {
            slot: u.slot,
            mode: MODE_MOVE,
            target: rival.slot,
            tx: rival.x,
            ty: rival.y,
            text: `${u.name}: ${label} 유도 → ${rival.name}`,
          };
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.65) return baseOrders.find((o) => o.slot === u.slot)!;
        if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if (nonRivals.length > 0) {
          const foe = nonRivals.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
          return {
            slot: u.slot,
            mode: MODE_MOVE,
            target: foe.slot,
            tx: foe.x,
            ty: foe.y,
            text: `${u.name}: 주변 적(${foe.name}) 견제 (이벤트 보존)`,
          };
        }
        const reachU = classReach(u.cls);
        const nearRival = [...rivalSlots]
          .map((rs) => s.bySlot.get(rs))
          .find((r): r is BattleUnit => Boolean(r && reachU > 0 && dist(u, r) <= reachU));
        if (nearRival) {
          const stepOff = reachableCells(u, s, terrain, occupied, duelClaimed)
            .filter((c) => dist(c, nearRival) > reachU)
            .sort((a, b) => dist(a, nearRival) - dist(b, nearRival))[0];
          if (stepOff) {
            duelClaimed.add(stepOff.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepOff.x, ty: stepOff.y, text: `${u.name}: 일기토 양보 이격 (${stepOff.x},${stepOff.y})` };
          }
        }
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 마무리 이벤트 대기` };
      });
      push(inFinish ? '마무리 일기토·인접 유도' : '일기토·인접 유도', duelOrders);
      if (inFinish && plans.length > 2) {
        const last = plans.pop()!;
        plans.splice(1, 0, last);
      }
    }
  }

  // 11) Non-boss enemy sweep for maximum team EXP before finishing the boss (or triggering a boss duel)
  if (strategy.farming && !inFinish && s.enemies.length >= 2) {
    const nonBossAllMacro = s.enemies.filter((e) => e.slot !== victorySlot);
    const nonBossUnprotected = nonBossAllMacro.filter((e) => !allProtectedRivalSlots.has(e.slot));
    const nonBoss = nonBossUnprotected.length > 0 ? nonBossUnprotected : nonBossAllMacro;
    if (nonBoss.length >= 1) {
      const sweepClaimed = new Set<number>();
      const sweepOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
          return holdOrRetreatSupport(u, sweepClaimed);
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, sweepClaimed);
        if (ratio(u) < 0.48) return retreatWounded(u, sweepClaimed);
        const target = nonBoss.reduce((a, e) => (ratio(e) + dist(u, e) * 0.08 < ratio(a) + dist(u, a) * 0.08 ? e : a));
        const reachU = Math.max(1, classReach(u.cls));
        const mpU = CLASS_MOVE[u.cls] ?? 4;
        if (cmd && (ratio(cmd) < 0.72 || cmd.troops <= 450) && dist(u, cmd) <= mpU + reachU && dist(u, target) > reachU) {
          const stepPast =
            reachableCells(u, s, terrain, occupied, sweepClaimed)
              .filter((c) => dist(c, cmd) > reachU && tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7)
              .sort((a, b) => dist(a, target) - dist(b, target) || tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y))[0] ??
            reachableCells(u, s, terrain, occupied, sweepClaimed)
              .filter((c) => dist(c, cmd) > reachU)
              .sort((a, b) => dist(a, target) - dist(b, target))[0];
          if (stepPast) {
            sweepClaimed.add(stepPast.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: stepPast.x,
              ty: stepPast.y,
              text: `${u.name}: 보스 보존 우회 · ${target.name} 이동 (${stepPast.x},${stepPast.y})`,
            };
          }
        }
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: target.slot,
          tx: target.x,
          ty: target.y,
          text: `${u.name}: 보스 보존 소탕 → ${target.name}`,
        });
      });
      push('적 소탕·팀경험치 (보스 보존)', sweepOrders);
    }
  }

  // 12) Escape-only stage escort plan OR emergency escape fallback during inFinish / squad crisis / tightening rout-only window
  const exitRunner =
    stageIntel && stageIntel.exits.length > 0
      ? s.ours.find((u) => u.officer === stageIntel.exits[0].officer) ??
        s.ours.find((u) => u.slot === s.leader) ??
        s.ours[0]
      : undefined;
  const exitRunnerDist =
    exitRunner && exitDistMap && exitDistMap[exitRunner.y * s.width + exitRunner.x] < EXIT_UNREACHABLE
      ? exitDistMap[exitRunner.y * s.width + exitRunner.x]
      : EXIT_UNREACHABLE;
  const exitRunnerTurns =
    exitRunner && exitRunnerDist < EXIT_UNREACHABLE
      ? Math.ceil(exitRunnerDist / Math.max(2, (CLASS_MOVE[exitRunner.cls] ?? 4) - 0.5)) + 1
      : 999;
  const exitFeasibleMacro = exitRunnerTurns <= remaining + (cmd ? 1 : 2);
  const routEscapeWindow =
    Boolean(stageIntel?.routVictoryOnly && stageIntel.exits.length > 0 && s.enemies.length >= 4) &&
    exitFeasibleMacro &&
    remaining <= exitRunnerTurns + 4;
  if (
    (stageIntel?.preferredVictory === 'exit' ||
      (inFinish && exitFeasibleMacro) ||
      (combatCrisisMacro && exitRunnerTurns <= remaining + 2) ||
      routEscapeWindow) &&
    stageIntel &&
    stageIntel.exits.length > 0
  ) {
    const ex = stageIntel.exits[0];
    const cx = exitTarget ? exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const cy = exitTarget ? exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const runner = exitRunner;
    if (runner && (!exitDistMap || exitDistMap[runner.y * s.width + runner.x] < EXIT_UNREACHABLE)) {
      const exitCostAt = (x: number, y: number, idx: number) => {
        if (exitDistMap && exitDistMap[idx] < EXIT_UNREACHABLE) return exitDistMap[idx];
        return dist({ x, y }, { x: cx, y: cy });
      };
      const rCells = reachableCells(runner, s, terrain, occupied, new Set());
      const bestCell = rCells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const inExit = isInExitZone(stageIntel, runner.officer, x.x, x.y);
          const inc = inExit ? 0 : tmap.incomingDamageAt(runner, x.x, x.y, x.idx);
          const incPen = inc >= runner.troops * 0.65 ? 110 : (inc / Math.max(1, runner.troops)) * 45;
          const sleepPen = inExit || remaining <= 5 ? 0 : tmap.sleepingAttackersAt(x.x, x.y) * 18;
          return (
            (inExit ? 500 : 0) -
            exitCostAt(x.x, x.y, x.idx) * 25 -
            tmap.attackersAt(x.x, x.y) * 14 -
            sleepPen -
            incPen +
            Math.max(0, tmap.defAt(x.idx))
          );
        };
        return sc(c) > sc(best) ? c : best;
      });
      const exitOnly = stageIntel.preferredVictory === 'exit';
      const runnerExitDist = exitCostAt(runner.x, runner.y, runner.y * s.width + runner.x);
      const enemiesAhead = s.enemies.filter((e) => exitCostAt(e.x, e.y, e.y * s.width + e.x) < runnerExitDist && dist(e, runner) <= 7);
      const screenExitPath = exitOnly || combatCrisisMacro || enemiesAhead.length > 0;
      const aheadBlocker = screenExitPath
        ? enemiesAhead.sort((a, b) => dist(a, runner) - dist(b, runner))[0] ?? null
        : null;
      const claimedEscort = new Set<number>([bestCell.idx]);
      const exitOrders: Order[] = s.ours.map((u) => {
        if (u.slot === runner.slot) {
          const stalled = bestCell.x === runner.x && bestCell.y === runner.y && !isInExitZone(stageIntel, runner.officer, runner.x, runner.y);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stalled ? cx : bestCell.x,
            ty: stalled ? cy : bestCell.y,
            text: `${u.name}: ${exitOnly ? '탈출 지점 돌파' : '비상 탈출 돌파'} (${stalled ? cx : bestCell.x},${stalled ? cy : bestCell.y})`,
          };
        }
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (screenExitPath) {
          // On escape-only, combat-crisis, or blocked-corridor emergency-exit stages, escorts clear blockers ahead
          // of the runner and withdraw/screen WITH the runner toward the exit instead of diving into pursuers!
          if (aheadBlocker && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.55) {
            return {
              slot: u.slot,
              mode: MODE_MOVE,
              target: aheadBlocker.slot,
              tx: aheadBlocker.x,
              ty: aheadBlocker.y,
              text: `${u.name}: 탈출로 차단병(${aheadBlocker.name}) 돌파`,
            };
          }
          const eCells = reachableCells(u, s, terrain, occupied, claimedEscort);
          const safeFallBack = eCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) =>
              -exitCostAt(x.x, x.y, x.idx) * 14 -
              tmap.attackersAt(x.x, x.y) * 20 +
              Math.max(0, tmap.defAt(x.idx)) * 1.4;
            return sc(c) > sc(best) ? c : best;
          });
          claimedEscort.add(safeFallBack.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: safeFallBack.x,
            ty: safeFallBack.y,
            text: `${u.name}: 탈출 동반 철수 (${safeFallBack.x},${safeFallBack.y})`,
          };
        }
        if (inFinish && cmd && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY) {
          return { slot: u.slot, mode: MODE_MOVE, target: cmd.slot, tx: cmd.x, ty: cmd.y, text: `${u.name}: 탈출 엄호·보스 압박 → ${cmd.name}` };
        }
        return { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 탈출 호위 교전` };
      });
      push(exitOnly ? '탈출 지점 호위' : '비상 탈출 돌파', exitOrders);
      if ((exitOnly || combatCrisisMacro || routEscapeWindow) && plans.length > 2) {
        const last = plans.pop()!;
        plans.splice(1, 0, last);
      }
    }
  }

  // 12b) All-out boss convergence during inFinish (clears supports, casters, archers, and dying blockers from boss melee slots!)
  const finTarget = cmd ?? s.enemies.find((e) => e.slot === ENEMY_COMMANDER) ?? s.enemies[0] ?? null;
  const hasHealthyFinEventActor = Boolean(
    hasHealthyBossEventActor ||
      (finTarget &&
        remaining >= 2 &&
        [...(stageIntel?.duels ?? []), ...(stageIntel?.adjEvents ?? [])].some((ev) => {
          if (ev.enemyOfficer !== finTarget.officer) return false;
          const isDef = 'kind' in ev && ev.kind === 'defect';
          if (!isDef && (remaining <= 3 || !isBattleEndingEvent(ev, s, victorySlot))) return false;
          const actor =
            ev.actorOfficer === 0x400
              ? s.ours.find((u) => !hasMpOverflowRisk(u) && ratio(u) >= 0.45)
              : s.ours.find((u) => u.officer === ev.actorOfficer && !hasMpOverflowRisk(u) && ratio(u) >= 0.45);
          return Boolean(actor);
        })),
  );
  if (inFinish && finTarget && !hasHealthyFinEventActor) {
    const remMacro = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
    const allOutLeaderMinHp = remMacro <= 4 ? 0.42 : 0.55;
    const allOutClaimed = new Set<number>();
    const allOutCentroid = squadRearCentroid(s);
    const hasHealthyWaitingFighter = s.ours.some(
      (f) =>
        f.cls !== CLASS_BAND &&
        f.cls !== CLASS_SUPPLY &&
        f.cls !== CLASS_SORCERER &&
        classReach(f.cls) === 1 &&
        dist(f, finTarget) >= 2 &&
        dist(f, finTarget) <= 6 &&
        ratio(f) >= 0.55 &&
        (f.flags & UnitFlag.Confused) === 0,
    );
    const allOutOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < allOutLeaderMinHp) return baseOrders.find((o) => o.slot === u.slot)!;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      const isRangedOrCasterBlocker =
        !isSupport &&
        dist(u, finTarget) === 1 &&
        hasHealthyWaitingFighter &&
        (u.cls === CLASS_SORCERER || classReach(u.cls) >= 2);
      const isDyingMeleeBlocker = !isSupport && !isRangedOrCasterBlocker && dist(u, finTarget) === 1 && ratio(u) < 0.25 && hasHealthyWaitingFighter;
      if (isSupport || isRangedOrCasterBlocker || isDyingMeleeBlocker) {
        if (dist(u, finTarget) === 1) {
          const aside = reachableCells(u, s, terrain, occupied, allOutClaimed)
            .filter((c) => dist(c, finTarget) >= 2 && dist(c, finTarget) <= 3)
            .sort((a, b) => tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y) || tmap.defAt(b.idx) - tmap.defAt(a.idx))[0];
          if (aside) {
            allOutClaimed.add(aside.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: aside.x, ty: aside.y, text: `${u.name}: 보스 근접칸 비우기 (${aside.x},${aside.y})` };
          }
        }
        if (isRangedOrCasterBlocker || isDyingMeleeBlocker) {
          const uFinTgt = cmd ?? s.enemies.reduce((a, b) => (dist(u, b) < dist(u, a) ? b : a));
          return pickBossMarchOrder(u, uFinTgt, s, terrain, occupied, allOutClaimed, cmdDistMap, '마무리 총돌격');
        }
        const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable) ? findPriorityWoundedAlly(s, vipSlot, u.slot) : null;
        if (hurt && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, allOutClaimed, tmap);
          if (step) {
            allOutClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
        if (allOutCentroid && dist(u, allOutCentroid) > 3) {
          const step = pickSafeSupportStep(u, allOutCentroid, s, terrain, occupied, allOutClaimed, tmap);
          if (step) {
            allOutClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 본대 지원 합류 (${step.x},${step.y})` };
          }
        }
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      const uFinTgt = cmd ?? s.enemies.reduce((a, b) => (dist(u, b) < dist(u, a) ? b : a));
      return pickBossMarchOrder(u, uFinTgt, s, terrain, occupied, allOutClaimed, cmdDistMap, '마무리 총돌격');
    });
    push('전원 보스 총돌격', allOutOrders);
    if (plans.length > 2) {
      const last = plans.pop()!;
      plans.splice(1, 0, last);
    }
  }

  // 12c) General Chokepoint Breakthrough & Frontline Rotation: during inFinish on multi-enemy stages, when a
  //      healthy melee striker is genuinely blocked by allies from reaching any melee tile beside the frontmost
  //      choke-blocking enemy (e.g. a 1-tile bridge/gate), evict support/ranged/wounded/weaker units clogging the
  //      approach corridor so healthy melee strikers smash straight through!
  if (inFinish && s.enemies.length > 0 && !(s.enemies.length === 1 && s.enemies[0].slot === victorySlot)) {
    const protectedDefects = new Set(
      (stageIntel?.adjEvents ?? [])
        .filter((ev) => ev.kind === 'defect' && remaining > 3)
        .map((ev) => ev.enemyOfficer),
    );
    const chokeTargets = s.enemies.filter((e) => !protectedDefects.has(e.officer));
    const healthyMeleeStrikers = s.ours
      .filter(
        (f) =>
          f.cls !== CLASS_BAND &&
          f.cls !== CLASS_SUPPLY &&
          f.cls !== CLASS_SORCERER &&
          classReach(f.cls) === 1 &&
          ratio(f) >= 0.55 &&
          (f.flags & UnitFlag.Confused) === 0 &&
          !hasMpOverflowRisk(f),
      )
      .sort((a, b) => b.level - a.level || b.troops - a.troops);
    if (chokeTargets.length > 0 && healthyMeleeStrikers.length > 0) {
      const frontEnemy = chokeTargets
        .slice()
        .sort((a, b) => {
          const da = Math.min(...healthyMeleeStrikers.map((f) => dist(f, a)));
          const db = Math.min(...healthyMeleeStrikers.map((f) => dist(f, b)));
          return da - db || a.troops - b.troops;
        })[0];
      const queuedStrikers = healthyMeleeStrikers.filter((f) => {
        const d = dist(f, frontEnemy);
        return d >= 2 && d <= 6;
      });
      const adjHealthyMelees = healthyMeleeStrikers.filter((f) => dist(f, frontEnemy) === 1);
      const bestStriker = queuedStrikers[0];
      const strikerBlocked = Boolean(
        bestStriker && !reachableCells(bestStriker, s, terrain, occupied, new Set()).some((c) => dist(c, frontEnemy) === 1),
      );
      if (bestStriker && strikerBlocked && adjHealthyMelees.length < 2) {
        const blockers = s.ours.filter((u) => {
          if (u.slot === bestStriker.slot || hasMpOverflowRisk(u)) return false;
          const de = dist(u, frontEnemy);
          if (de > 2) return false;
          const isSup = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
          const isRng = u.cls === CLASS_SORCERER || classReach(u.cls) >= 2;
          if (de === 1) {
            return isSup || isRng || ratio(u) < 0.50 || (u.level + 2 <= bestStriker.level && ratio(u) < 0.85);
          }
          // de === 2: clogging the 1-tile corridor directly between bestStriker and frontEnemy
          const ds = dist(u, bestStriker);
          const dsb = dist(bestStriker, frontEnemy);
          const onCorridor = ds < dsb && ds <= 3;
          return onCorridor && (isSup || isRng || ratio(u) < 0.50);
        });
        if (blockers.length > 0) {
          const chokeClaimed = new Set<number>();
          const blockerSlots = new Set(blockers.map((b) => b.slot));
          const remMacro12c = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
          const leaderMinHp12c = remMacro12c <= 4 ? 0.42 : 0.55;
          const chokeOrders: Order[] = s.ours.map((u) => {
            if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
            if (blockerSlots.has(u.slot)) {
              const bCells = reachableCells(u, s, terrain, occupied, chokeClaimed)
                .filter((c) => {
                  const ce = dist(c, frontEnemy);
                  if (ce < 2) return false;
                  const onSeg = ce === 2 && dist(c, bestStriker) < dist(bestStriker, frontEnemy);
                  return !onSeg;
                })
                .sort((a, b) => {
                  const sc = (c: { x: number; y: number; idx: number }) =>
                    Math.min(4, dist(c, frontEnemy)) * 12 +
                    Math.min(3, dist(c, bestStriker)) * 8 -
                    tmap.attackersAt(c.x, c.y) * 16 +
                    Math.max(0, tmap.defAt(c.idx)) * 0.5;
                  return sc(b) - sc(a);
                });
              const aside = bCells[0];
              if (aside) {
                chokeClaimed.add(aside.idx);
                return {
                  slot: u.slot,
                  mode: MODE_MOVE_ONLY,
                  target: NONE,
                  tx: aside.x,
                  ty: aside.y,
                  text: `${u.name}: 길목 교대 비켜주기 (${aside.x},${aside.y})`,
                };
              }
            }
            if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < leaderMinHp12c) {
              return baseOrders.find((o) => o.slot === u.slot)!;
            }
            if (u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.45) {
              return {
                slot: u.slot,
                mode: MODE_MOVE,
                target: frontEnemy.slot,
                tx: frontEnemy.x,
                ty: frontEnemy.y,
                text: `${u.name}: 길목 차단병 돌파 → ${frontEnemy.name}`,
              };
            }
            return baseOrders.find((o) => o.slot === u.slot)!;
          });
          push('길목 돌파·선봉 교대', chokeOrders);
          if (stageIntel?.routVictoryOnly && plans.length > 3) {
            const last = plans.pop()!;
            plans.splice(2, 0, last);
          }
        }
      }
    }
  }

  // 13) Native rescue-escort macro: move out-of-range healers/item-carriers next to wounded or confused 유비/VIP/allies
  //     using MAIN.EXE's native path-walk (NEVER silent RAM teleports, which desync VRAM sprite layers!)
  const vipUnit = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const anyWoundedOrConfused =
    (leader && (ratio(leader) < 0.72 || (leader.flags & UnitFlag.Confused) !== 0)) ||
    (vipUnit && (ratio(vipUnit) < 0.72 || (vipUnit.flags & UnitFlag.Confused) !== 0)) ||
    s.ours.some((u) => u.slot !== s.leader && ratio(u) < 0.55);
  if (anyWoundedOrConfused) {
    const escortOrders = baseOrders.map((o) => ({ ...o }));
    const claimedCells = new Set<number>(occupied);
    let changed = false;
    for (const u of s.ours) {
      const dest = findRescueApproachCell(s, u, terrain, tmap, claimedCells, vipSlot);
      if (!dest) continue;
      const idx = escortOrders.findIndex((o) => o.slot === u.slot);
      if (idx < 0) continue;
      claimedCells.add(dest.y * s.width + dest.x);
      escortOrders[idx] = {
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: dest.x,
        ty: dest.y,
        text: `${u.name}: 긴급 치유·도구 지원 접근 (${dest.x},${dest.y})`,
      };
      changed = true;
    }
    if (changed) {
      push('긴급 치유·도구 지원 접근', escortOrders, baseActs, baseItems);
    }
  }

  // 14) Treasure & Ready Special Adjacency Event pickup macro
  if (!inFinish && ((stageIntel?.treasures?.length ?? 0) > 0 || (stageIntel?.adjEvents?.length ?? 0) > 0)) {
    const evOrders = baseOrders.map((o) => ({ ...o }));
    let changed = false;
    for (const tr of stageIntel?.treasures ?? []) {
      const cx = Math.floor((tr.x1 + tr.x2) / 2);
      const cy = Math.floor((tr.y1 + tr.y2) / 2);
      const guardsNear = s.enemies.filter((e) => dist(e, { x: cx, y: cy }) <= 5).length;
      if (guardsNear >= 2 && s.enemies.length >= 3) continue;
      const eligible = s.ours
        .filter((u) => (tr.officer === 0x400 || u.officer === tr.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.6)
        .sort((a, b) => {
          const aProt = a.slot === s.leader || a.slot === vipSlot ? 1 : 0;
          const bProt = b.slot === s.leader || b.slot === vipSlot ? 1 : 0;
          return (tr.officer === 0x400 ? aProt - bProt : 0) || dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy });
        });
      const collector = eligible[0];
      if (collector) {
        const idx = evOrders.findIndex((o) => o.slot === collector.slot);
        if (idx >= 0) {
          const isProt = collector.slot === s.leader || collector.slot === vipSlot;
          const cCells = reachableCells(collector, s, terrain, occupied, new Set<number>()).filter(
            (c) =>
              (isProt ? tmap.attackersAt(c.x, c.y) === 0 : tmap.attackersAt(c.x, c.y) <= 1) &&
              tmap.incomingDamageAt(collector, c.x, c.y, c.idx) < collector.troops * 0.45,
          );
          const step = cCells
            .filter((c) => dist(c, { x: cx, y: cy }) < dist(collector, { x: cx, y: cy }))
            .sort((a, b) => dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }) || tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y))[0];
          if (step) {
            evOrders[idx] = {
              slot: collector.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: step.x,
              ty: step.y,
              text: `${collector.name}: 보물 회수 (${step.x},${step.y})`,
            };
            changed = true;
          }
        }
      }
    }
    for (const ev of stageIntel?.adjEvents ?? []) {
      if (isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
      const actor =
        ev.actorOfficer === 0x400
          ? s.ours.slice().sort((a, b) => (rival ? dist(a, rival) - dist(b, rival) : 0))[0]
          : s.ours.find((u) => u.officer === ev.actorOfficer);
      if (rival && actor) {
        const idx = evOrders.findIndex((o) => o.slot === actor.slot);
        if (idx >= 0) {
          evOrders[idx] = {
            slot: actor.slot,
            mode: MODE_MOVE,
            target: rival.slot,
            tx: rival.x,
            ty: rival.y,
            text: `${actor.name}: 특수 인접 → ${rival.name}`,
          };
          changed = true;
        }
      }
    }
    if (changed) push('보물·특수 이벤트 회수', evOrders);
  }

  // 14b) Active MAP_CHIP switch macro (lowering a drawbridge or opening a gate — runs in ALL phases!)
  if ((stageIntel?.mapSwitches?.length ?? 0) > 0) {
    const swOrders = baseOrders.map((o) => ({ ...o }));
    const swClaimed = new Set<number>();
    let swChanged = false;
    for (const sw of stageIntel!.mapSwitches!) {
      const cx = Math.floor((sw.x1 + sw.x2) / 2);
      const cy = Math.floor((sw.y1 + sw.y2) / 2);
      const inSw = (x: number, y: number) => x >= sw.x1 && x <= sw.x2 && y >= sw.y1 && y <= sw.y2;
      const actor = s.ours
        .filter((u) => (sw.officer === 0x400 || u.officer === sw.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.45)
        .sort((a, b) => dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }))[0];
      if (!actor) continue;
      // Evict any non-actor ally currently occupying a cell inside the switch zone so they never block the actor!
      const swOcc = new Set<number>(occupied);
      for (const b of s.ours) {
        if (b.slot === actor.slot || !inSw(b.x, b.y) || hasMpOverflowRisk(b)) continue;
        const bIdx = swOrders.findIndex((o) => o.slot === b.slot);
        if (bIdx < 0) continue;
        const stepOff = reachableCells(b, s, terrain, occupied, swClaimed)
          .filter((c) => !inSw(c.x, c.y))
          .sort((a, c2) => tmap.attackersAt(a.x, a.y) - tmap.attackersAt(c2.x, c2.y) || dist(a, b) - dist(c2, b))[0];
        if (stepOff) {
          swClaimed.add(stepOff.idx);
          // Only treat switch cell as vacated this turn if blocker acts BEFORE actor in MAIN.EXE slot order
          if (b.slot < actor.slot) swOcc.delete(b.y * s.width + b.x);
          swOrders[bIdx] = {
            slot: b.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stepOff.x,
            ty: stepOff.y,
            text: `${b.name}: 적교·성문 개방 비켜주기 (${stepOff.x},${stepOff.y})`,
          };
          swChanged = true;
        }
      }
      const idx = swOrders.findIndex((o) => o.slot === actor.slot);
      if (idx < 0) continue;
      const aCells = reachableCells(actor, s, terrain, swOcc, swClaimed);
      const bestCell = aCells
        .slice()
        .sort(
          (a, b) =>
            (inSw(b.x, b.y) ? 1 : 0) - (inSw(a.x, a.y) ? 1 : 0) ||
            dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }) ||
            tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y),
        )[0];
      if (bestCell) swClaimed.add(bestCell.idx);
      swOrders[idx] = {
        slot: actor.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: bestCell ? bestCell.x : cx,
        ty: bestCell ? bestCell.y : cy,
        text: `${actor.name}: 적교·성문 개방 (${bestCell ? bestCell.x : cx},${bestCell ? bestCell.y : cy})`,
      };
      swChanged = true;
    }
    if (swChanged) {
      push('적교·성문 개방 스위치 점령', swOrders);
      if (plans.length > 3) {
        const last = plans.pop()!;
        plans.splice(1, 0, last);
      }
    }
  }

  // 15) Multi-Band (1..3 군악대) Disjoint '+' Cross MP-battery formation during safe farming
  //     Never silence a full-MP squad with MODE_MOVE_ONLY when mobile enemies are actively charging!
  const allBands = s.ours.filter((u) => u.cls === CLASS_BAND);
  const mpNeedyCount = s.ours.filter(
    (u) => u.cls !== CLASS_BAND && (() => { const mm = maxMp({ cls: u.cls, level: u.level, intel: u.intel } as Parameters<typeof maxMp>[0]); return mm >= 12 && u.mp < mm * 0.78; })() && !hasMpOverflowRisk(u),
  ).length;
  const allowBandCrossMacro = !tmap.hasMobileEnemies || (mpNeedyCount >= 2 && s.enemies.length <= s.ours.length);
  if (strategy.farming && !inFinish && !bossNotSpawnedYet && allBands.length > 0 && s.ours.length >= 3 && allowBandCrossMacro) {
    const bandSlotSet = new Set(allBands.map((b) => b.slot));
    const bandClaimed = new Set<number>();
    const bandAnchors: { slot: number; x: number; y: number; moved: boolean }[] = [];
    for (const b of allBands) {
      const tooClose = bandAnchors.some((p) => Math.abs(p.x - b.x) + Math.abs(p.y - b.y) <= 2);
      if (!tooClose) {
        bandAnchors.push({ slot: b.slot, x: b.x, y: b.y, moved: false });
        bandClaimed.add(b.y * s.width + b.x);
      } else {
        const bCells = reachableCells(b, s, terrain, occupied, bandClaimed);
        const safeB = bCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) =>
            (tmap.attackersAt(x.x, x.y) === 0 ? 40 : -tmap.attackersAt(x.x, x.y) * 20) +
            bandAnchors.reduce((acc, p) => {
              const pd = Math.abs(p.x - x.x) + Math.abs(p.y - x.y);
              return acc + (pd >= 3 && pd <= 5 ? 36 : pd <= 2 ? -65 : -Math.max(0, pd - 6) * 4);
            }, 0);
          return sc(c) > sc(a) ? c : a;
        });
        bandClaimed.add(safeB.idx);
        bandAnchors.push({ slot: b.slot, x: safeB.x, y: safeB.y, moved: safeB.x !== b.x || safeB.y !== b.y });
      }
    }
    const bandAnchorBySlot = new Map(bandAnchors.map((ba) => [ba.slot, ba]));
    const centerSet = new Set(bandAnchors.map((ba) => ba.y * s.width + ba.x));
    const crossMap = new Map<number, [number, number]>();
    for (const ba of bandAnchors) {
      for (const [x, y] of [
        [ba.x, ba.y - 1],
        [ba.x + 1, ba.y],
        [ba.x, ba.y + 1],
        [ba.x - 1, ba.y],
      ] as [number, number][]) {
        if (x < 0 || y < 0 || x >= s.width || y >= s.height) continue;
        const idx = y * s.width + x;
        if (centerSet.has(idx)) continue;
        if (terrainDefence(terrain[idx]) === 0xff) continue;
        crossMap.set(idx, [x, y]);
      }
    }
    const crossSlots = [...crossMap.values()];
    if (crossSlots.length >= 2) {
      const crossOrders: Order[] = s.ours.map((u) => {
        if (bandSlotSet.has(u.slot)) {
          const anc = bandAnchorBySlot.get(u.slot)!;
          return anc.moved
            ? { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: anc.x, ty: anc.y, text: `${u.name}: 다중 군악대 분산 (${anc.x},${anc.y})` }
            : { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 십자 중심 대기` };
        }
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (bandAnchors.some((ba) => dist(u, ba) === 1) && crossSlots.some(([x, y]) => x === u.x && y === u.y)) {
          bandClaimed.add(u.y * s.width + u.x);
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 십자 파밍` };
        }
        const uCells = reachableCells(u, s, terrain, occupied, bandClaimed);
        const spot = crossSlots
          .map(([x, y]) => uCells.find((c) => c.x === x && c.y === y))
          .filter((c): c is { x: number; y: number; idx: number } => Boolean(c))
          .sort((a, b) => dist(a, u) - dist(b, u))[0];
        if (spot) {
          bandClaimed.add(spot.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: spot.x,
            ty: spot.y,
            text: `${u.name}: 군악대 십자 MP 충전 (${spot.x},${spot.y})`,
          };
        }
        return baseOrders.find((o) => o.slot === u.slot)!;
      });
      push(allBands.length >= 2 ? `다중 군악대(${allBands.length}기) 십자(+) 진형` : '군악대 십자(+) 파밍 진형', crossOrders);
    }
  }

  // 15b) 2099+ Full-Squad Lone-Enemy Tactic Drain Formation:
  //      When only 1 enemy remains with turns to spare (and the stage boss is already spawned!),
  //      park #15/#18 farmers at their EXACT tactic reach (dist 1 for #15/#18, dist 1..2 for #19, dist 1..3 for #20)
  //      and anchor 군악대 at dist 2 so its '+' cross recharges adjacent farmers' MP EVERY turn on MODE_HOLD!
  //      Guards against accidental counterattack suicide when the spared enemy is low-HP and not yet confused.
  const chipInfoMacro = pickChipFarmTarget(s, terrain, stageIntel, victorySlot);
  const loneSpared =
    s.enemies.length === 1
      ? s.enemies[0]
      : chipInfoMacro?.isNonBossSandbag || chipInfoMacro?.isIsolatedRecBoss
        ? chipInfoMacro.target
        : null;
  const loneStaticSafe = Boolean(loneSpared && s.enemies.length === 1 && isSleepingEnemy(loneSpared));
  const anyVipWoundedForDrain =
    !loneStaticSafe &&
    ((leader && (ratio(leader) < 0.35 || (ratio(leader) < 0.52 && tmap.attackersAt(leader.x, leader.y) >= 2))) ||
      (vipUnit && (ratio(vipUnit) < 0.35 || (ratio(vipUnit) < 0.52 && tmap.attackersAt(vipUnit.x, vipUnit.y) >= 2))));
  if (
    strategy.farming &&
    !inFinish &&
    loneSpared &&
    !bossNotSpawnedYet &&
    !anyVipWoundedForDrain &&
    s.ours.length >= 2 &&
    remaining >= 5
  ) {
    const farmResNow = computeFarmResources(s, terrain, stageIntel, victorySlot);
    if (farmResNow.hasBand || farmResNow.farmableMp >= 4 || farmResNow.chipFarmReady) {
      const foeMeleeCounterRisk =
        (loneSpared.flags & UnitFlag.Confused) === 0 &&
        classReach(loneSpared.cls) === 1;
      // Exact match to rangeCells(TACTIC_POWER[t] | 0x80, false):
      // p=0 (#15/#17/#18) => 3x3 box (cheb <= 1, INCLUDES DIAGONALS with ZERO melee risk!),
      // p=1 (#19) => manh <= 2, p=2 (#16/#20) => 5x5 minus corners (cheb <= 2 && manh <= 3).
      const inDebuffRange = (ux: number, uy: number, tacs: number[]): boolean => {
        const dx = Math.abs(ux - loneSpared.x);
        const dy = Math.abs(uy - loneSpared.y);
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
      const hasAnyDebuff = (tacs: number[]): boolean => tacs.some((t) => t >= 15 && t <= 20);
      const drainClaimed = new Set<number>();
      // Tank-Sponge #21/#24 Perpetual Loop: park 1 healthy non-countering tank (CLASS_ATTACK_TYPE !== 0, archers first
      // for 0-damage blind spot at dist===1!) beside an unconfused melee loneSpared so 군악대 (#21, 4 MP, +12 EXP)
      // and 수송대 (#24, 6 MP, +12 EXP) fire EVERY turn (6x more EXP/MP than #30/#33)!
      const spongeTank = pickFarmTankSponge(s, terrain, loneSpared, vipSlot, stageIntel, victorySlot);
      let spongeSpot: { slot: number; x: number; y: number; holdNow: boolean } | null = null;
      if (spongeTank) {
        const alreadyAdj = dist(spongeTank, loneSpared) === 1;
        const onRecNow = RECOVERY.has(terrain[spongeTank.y * s.width + spongeTank.x]);
        if (alreadyAdj && !onRecNow) {
          spongeSpot = { slot: spongeTank.slot, x: spongeTank.x, y: spongeTank.y, holdNow: true };
          drainClaimed.add(spongeTank.y * s.width + spongeTank.x);
        } else {
          const spCells = reachableCells(spongeTank, s, terrain, occupied, drainClaimed);
          const adjCells = spCells.filter((c) => dist(c, loneSpared) === 1);
          const supRef = allBands[0] ?? s.ours.find((x) => x.cls === CLASS_SUPPLY) ?? spongeTank;
          const pickSp = (adjCells.length ? adjCells : spCells).reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const df = dist(x, loneSpared);
              const nonRec = RECOVERY.has(terrain[x.idx]) ? -16 : 12;
              return (df === 1 ? 120 : -df * 22) + nonRec + Math.max(0, tmap.defAt(x.idx)) * 0.5 - dist(x, supRef) * 4;
            };
            return sc(c) > sc(best) ? c : best;
          });
          drainClaimed.add(pickSp.idx);
          spongeSpot = {
            slot: spongeTank.slot,
            x: pickSp.x,
            y: pickSp.y,
            holdNow: pickSp.x === spongeTank.x && pickSp.y === spongeTank.y,
          };
        }
      }
      const bandsWantMutualBattery =
        allBands.length >= 2 &&
        allBands.some(
          (b) =>
            needsExp(b) &&
            castableTactics({ cls: b.cls, level: b.level } as Parameters<typeof castableTactics>[0], 32, s.learnTable).some(
              (t) => t >= 30 && t <= 35,
            ),
        );
      // Anchor band[0] on DIAGONAL dist-2 (|dx|=1, |dy|=1) from loneSpared (0 melee risk, touches 2 cardinal 3x3 tiles
      // and stands dist===1 from spongeSpot so #21 격려 (+12 EXP, 4 MP) fires EVERY turn!).
      // When any 군악대 knows area #30+ (Lv.24+) and needs EXP, pair band[1] at dist===1 for infinite mutual MP recharge;
      // otherwise spread bands >= 3 tiles apart so disjoint '+' crosses recharge up to 8 MP-hungry teammates!
      const bandSpots: { slot: number; x: number; y: number; holdNow: boolean }[] = [];
      for (const b of allBands) {
        const adjNow = s.ours.filter((a) => a.slot !== b.slot && dist(a, b) === 1).length;
        const adjBandNow = bandSpots.some((p) => dist(p, b) === 1);
        const isDiagNow = Math.abs(b.x - loneSpared.x) === 1 && Math.abs(b.y - loneSpared.y) === 1;
        const dNow = dist(b, loneSpared);
        const nearSpongeNow = !spongeSpot || Math.max(Math.abs(b.x - spongeSpot.x), Math.abs(b.y - spongeSpot.y)) <= 1;
        if (
          (bandSpots.length === 0 && isDiagNow && nearSpongeNow && tmap.attackersAt(b.x, b.y) === 0) ||
          (bandSpots.length > 0 && bandsWantMutualBattery && adjBandNow && dNow >= 2 && tmap.attackersAt(b.x, b.y) === 0) ||
          (bandSpots.length === 0 && !spongeSpot && adjNow >= 2 && dNow >= 2 && dNow <= 3 && tmap.attackersAt(b.x, b.y) === 0)
        ) {
          bandSpots.push({ slot: b.slot, x: b.x, y: b.y, holdNow: true });
          drainClaimed.add(b.y * s.width + b.x);
        } else {
          const bCells = reachableCells(b, s, terrain, occupied, drainClaimed);
          const pick = bCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const df = dist(x, loneSpared);
              const atk = tmap.attackersAt(x.x, x.y);
              const diag2 = Math.abs(x.x - loneSpared.x) === 1 && Math.abs(x.y - loneSpared.y) === 1 ? 48 : 0;
              const knight = df === 3 && Math.abs(x.x - loneSpared.x) <= 2 && Math.abs(x.y - loneSpared.y) <= 2 ? 22 : 0;
              const spongeAdj =
                bandSpots.length === 0 && spongeSpot && df >= 2
                  ? dist(x, spongeSpot) === 1
                    ? 74
                    : Math.max(Math.abs(x.x - spongeSpot.x), Math.abs(x.y - spongeSpot.y)) <= 1
                      ? 52
                      : -dist(x, spongeSpot) * 14
                  : 0;
              const bandRel =
                bandSpots.length > 0
                  ? bandsWantMutualBattery
                    ? bandSpots.some((p) => dist(p, x) === 1) && df >= 2
                      ? 72
                      : -Math.min(...bandSpots.map((p) => dist(p, x))) * 14
                    : bandSpots.some((p) => dist(p, x) <= 2)
                      ? -140
                      : 28
                  : 0;
              return (df === 2 ? 44 : df === 3 ? 32 : -Math.abs(df - 2) * 12) + diag2 + knight + spongeAdj + bandRel - atk * 26 + tmap.defAt(x.idx) * 0.4;
            };
            return sc(c) > sc(best) ? c : best;
          });
          drainClaimed.add(pick.idx);
          bandSpots.push({ slot: b.slot, x: pick.x, y: pick.y, holdNow: pick.x === b.x && pick.y === b.y });
        }
      }
      const drainOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (spongeSpot && u.slot === spongeSpot.slot) {
          return spongeSpot.holdNow
            ? { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 착즙 탱커 스펀지 대기` }
            : { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: spongeSpot.x, ty: spongeSpot.y, text: `${u.name}: 착즙 탱커 스펀지 배치 (${spongeSpot.x},${spongeSpot.y})` };
        }
        const bSpot = bandSpots.find((bs) => bs.slot === u.slot);
        if (bSpot) {
          return bSpot.holdNow
            ? { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 착즙 군악대 중심 대기` }
            : { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: bSpot.x, ty: bSpot.y, text: `${u.name}: 착즙 군악대 배치 (${bSpot.x},${bSpot.y})` };
        }
        const availNow = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
        const availPot = castableTactics(
          { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
          allBands.length > 0 ? Math.max(u.mp, 32) : u.mp,
          s.learnTable,
        );
        const hasAreaNow = availNow.some((t) => t >= 30 && t <= 35);
        const hasConfuseNow = availNow.some((t) => t >= 15 && t <= 17);
        const canDebuffNow = inDebuffRange(u.x, u.y, availNow);
        const singleHealTacsNow = availNow.filter((t) => t >= 21 && t <= 29);
        const hasAreaPot = availPot.some((t) => t >= 30 && t <= 35);
        const hasDebuffPot = hasAnyDebuff(availPot);
        const isSup = u.cls === CLASS_SUPPLY;
        const dFoe = dist(u, loneSpared);
        const adjBand = bandSpots.some((bs) => dist(u, bs) === 1);
        // Exact MAIN.EXE physics (rules.ts:209): ONLY CLASS_ATTACK_TYPE === 0 (산적 9..11, 무도가 14) can counterattack!
        const wouldCounterKill =
          foeMeleeCounterRisk &&
          CLASS_ATTACK_TYPE[u.cls] === 0 &&
          !hasConfuseNow &&
          (ratio(loneSpared) < 0.45 || loneSpared.troops < 350);
        const needyInRange =
          singleHealTacsNow.length > 0 &&
          singleHealTacsNow.some((t) => {
            const k = healKind(t);
            const p = TACTIC_POWER[t];
            return s.ours.some((a) => {
              const dx = Math.abs(u.x - a.x);
              const dy = Math.abs(u.y - a.y);
              const cheb = Math.max(dx, dy);
              const manh = dx + dy;
              const inR = p === 0 ? cheb <= 1 : p === 1 ? manh <= 2 : cheb <= 2 && manh <= 3;
              if (!inR) return false;
              if ((k & 1) && a.troops < a.maxTroops) return true;
              if ((k & 2) && (a.morale < 100 || (a.flags & UnitFlag.Confused) !== 0)) return true;
              return false;
            });
          });
        const isEndingEventActorOnFoe = Boolean(
          stageIntel &&
            [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])].some(
              (ev) =>
                ev.enemyOfficer === loneSpared.officer &&
                (ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer) &&
                isBattleEndingEvent(ev, s, victorySlot),
            ),
        );
        const supNeedsSpongeAlign = Boolean(
          isSup &&
            spongeSpot &&
            (Math.max(Math.abs(u.x - spongeSpot.x), Math.abs(u.y - spongeSpot.y)) > 1 || dFoe <= 1),
        );
        // If unit can ALREADY cast a +8/+12 farm tactic this turn (and won't counterattack-kill or trigger a duel!), HOLD to cast!
        if (
          needsExp(u) &&
          !(wouldCounterKill && dFoe === 1) &&
          !(isEndingEventActorOnFoe && dFoe <= 1) &&
          !supNeedsSpongeAlign &&
          (hasAreaNow || canDebuffNow || needyInRange) &&
          (!bandSpots.length || adjBand || u.mp >= 4)
        ) {
          drainClaimed.add(u.y * s.width + u.x);
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 착즙 책략 대기` };
        }
        // Otherwise move into band '+' cross, exact 3x3 debuff reach (diagonal dist=2 for duel actors!), or 수송대 3x3 sponge-heal box!
        if (needsExp(u) && (hasDebuffPot || hasAreaPot || isSup)) {
          const avoidDist1 = wouldCounterKill || isSup || isEndingEventActorOnFoe;
          const needyForSup =
            isSup && u.mp >= 6
              ? spongeSpot
                ? { x: spongeSpot.x, y: spongeSpot.y }
                : s.ours
                    .filter((a) => a.troops < a.maxTroops || a.morale < 100 || (a.flags & UnitFlag.Confused) !== 0)
                    .sort((a, b) => ratio(a) - ratio(b) || dist(u, a) - dist(u, b))[0]
              : undefined;
          const uCells = reachableCells(u, s, terrain, occupied, drainClaimed);
          const pick = uCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const df = dist(x, loneSpared);
              const isDiag = Math.abs(x.x - loneSpared.x) === 1 && Math.abs(x.y - loneSpared.y) === 1;
              const nearB = bandSpots.some((bs) => dist(x, bs) === 1) ? 78 : 0;
              const counterPen = avoidDist1 && df === 1 ? -140 : 0;
              const inDebuff =
                hasDebuffPot
                  ? inDebuffRange(x.x, x.y, availPot)
                    ? (isDiag ? 82 : df >= 2 ? 72 : 64)
                    : -df * 18
                  : 0;
              const supHealPull = needyForSup
                ? Math.max(Math.abs(x.x - needyForSup.x), Math.abs(x.y - needyForSup.y)) <= 1 && df >= 2
                  ? 96
                  : -dist(x, needyForSup) * 20
                : 0;
              const safeLeader = (u.slot === s.leader || u.slot === vipSlot) && df <= 1 && ratio(u) < 0.85 ? -70 : 0;
              return nearB + inDebuff + supHealPull + counterPen + safeLeader + tmap.defAt(x.idx) * 0.35 - tmap.attackersAt(x.x, x.y) * (ratio(u) < 0.7 ? 24 : 2);
            };
            return sc(c) > sc(best) ? c : best;
          });
          drainClaimed.add(pick.idx);
          if (pick.x === u.x && pick.y === u.y) {
            return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 착즙 책략 대기` };
          }
          return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: pick.x, ty: pick.y, text: `${u.name}: 착즙 책략 배치 (${pick.x},${pick.y})` };
        }
        // Counter-capable melee unit (산적/무도가) near an unconfused low-HP enemy: step out of counterattack-kill range
        const mobileUnconfused = !isSleepingEnemy(loneSpared) && (loneSpared.flags & UnitFlag.Confused) === 0;
        const safeKeepDist = mobileUnconfused ? Math.min((CLASS_MOVE[loneSpared.cls] ?? 4) + 2, 6) : 2;
        if (wouldCounterKill && (dFoe === 1 || (mobileUnconfused && dFoe < safeKeepDist))) {
          const uCells = reachableCells(u, s, terrain, occupied, drainClaimed);
          const stepBack = uCells
            .filter((c) => dist(c, loneSpared) >= (mobileUnconfused ? Math.min(safeKeepDist, dFoe + 2) : 2))
            .sort((a, b) => Math.abs(dist(a, loneSpared) - safeKeepDist) - Math.abs(dist(b, loneSpared) - safeKeepDist))[0];
          if (stepBack) {
            drainClaimed.add(stepBack.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepBack.x, ty: stepBack.y, text: `${u.name}: 반격 킬 방지 이격 (${stepBack.x},${stepBack.y})` };
          }
        }
        // Never let a battle-ending duel/event actor stay adjacent to loneSpared during FARM_DRAIN!
        if (isEndingEventActorOnFoe && dFoe <= 1) {
          const uCells = reachableCells(u, s, terrain, occupied, drainClaimed);
          const stepOut = uCells
            .filter((c) => dist(c, loneSpared) >= 2)
            .sort(
              (a, b) =>
                (RECOVERY.has(terrain[b.idx]) ? 1 : 0) - (RECOVERY.has(terrain[a.idx]) ? 1 : 0) ||
                dist(a, loneSpared) - dist(b, loneSpared),
            )[0];
          if (stepOut) {
            drainClaimed.add(stepOut.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepOut.x, ty: stepOut.y, text: `${u.name}: 일기토 착즙 보존 이격 (${stepOut.x},${stepOut.y})` };
          }
        }
        const chipEligible15b =
          chipInfoMacro && chipInfoMacro.target.slot === loneSpared.slot
            ? selectSafeChippers(
                s,
                terrain,
                loneSpared,
                vipSlot,
                stageIntel,
                victorySlot,
                (x, avail) => inDebuffRange(x.x, x.y, avail),
              )
            : [];
        if (chipInfoMacro && chipInfoMacro.target.slot === loneSpared.slot && !isEndingEventActorOnFoe) {
          if (chipEligible15b.some((c) => c.slot === u.slot)) {
            const label = chipInfoMacro.isPreDuelBoss ? '일기토 전 보스 견제 파밍' : '요새 안전 짤짤이 파밍';
            const canHoldStrike =
              inPhysicalAttackRange(u, loneSpared) &&
              !s.enemies.some((e) => e.slot !== loneSpared.slot && inPhysicalAttackRange(u, e));
            if (canHoldStrike) {
              return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 제자리 ${label} → ${loneSpared.name}` };
            }
            return { slot: u.slot, mode: MODE_MOVE, target: loneSpared.slot, tx: loneSpared.x, ty: loneSpared.y, text: `${u.name}: ${label} → ${loneSpared.name}` };
          }
        }
        if (
          chipInfoMacro &&
          chipInfoMacro.target.slot === loneSpared.slot &&
          chipEligible15b.length === 0 &&
          RECOVERY.has(terrain[loneSpared.y * s.width + loneSpared.x]) &&
          loneSpared.mode === MODE_WAIT &&
          loneSpared.morale >= 40
        ) {
          const regenStep = Math.trunc(loneSpared.maxTroops / 5);
          const weakThresh = regenStep * 2;
          if (loneSpared.troops + regenStep > weakThresh) {
            const wakeReach = (CLASS_MOVE[loneSpared.cls] ?? 4) + Math.max(1, classReach(loneSpared.cls));
            if (dFoe <= wakeReach) {
              const uCells = reachableCells(u, s, terrain, occupied, drainClaimed);
              const otherCmd = victorySlot !== NONE && victorySlot !== loneSpared.slot ? s.enemies.find((e) => e.slot === victorySlot) : undefined;
              const outOfWake =
                uCells
                  .filter((c) => dist(c, loneSpared) > wakeReach && (!otherCmd || dist(c, otherCmd) >= 2))
                  .sort((a, b) => dist(a, loneSpared) - dist(b, loneSpared))[0] ??
                uCells
                  .filter((c) => dist(c, loneSpared) > dFoe && (!otherCmd || dist(c, otherCmd) >= 2))
                  .sort((a, b) => dist(b, loneSpared) - dist(a, loneSpared))[0];
              if (outOfWake) {
                drainClaimed.add(outOfWake.idx);
                return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: outOfWake.x, ty: outOfWake.y, text: `${u.name}: 회복 샌드백 보존 이격 (${outOfWake.x},${outOfWake.y})` };
              }
            }
          }
        }
        // Wounded fighter during FARM_DRAIN: step onto a reachable safe recovery tile (or march toward nearest empty RECOVERY tile) to heal and rotate back in!
        if (ratio(u) < 0.72 && (!RECOVERY.has(terrain[u.y * s.width + u.x]) || dFoe <= 1)) {
          const uCells = reachableCells(u, s, terrain, occupied, drainClaimed);
          const recSpot = uCells
            .filter((c) => RECOVERY.has(terrain[c.idx]) && dist(c, loneSpared) >= 2)
            .sort((a, b) => dist(a, loneSpared) - dist(b, loneSpared))[0];
          if (recSpot) {
            drainClaimed.add(recSpot.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: recSpot.x, ty: recSpot.y, text: `${u.name}: 착즙 회복 지형 교대 (${recSpot.x},${recSpot.y})` };
          }
          let bestRec: { x: number; y: number; d: number } | null = null;
          for (let ry0 = 0; ry0 < s.height; ry0++) {
            for (let rx0 = 0; rx0 < s.width; rx0++) {
              const ridx = ry0 * s.width + rx0;
              if (!RECOVERY.has(terrain[ridx]) || occupied.has(ridx) || drainClaimed.has(ridx)) continue;
              if (Math.abs(rx0 - loneSpared.x) + Math.abs(ry0 - loneSpared.y) < 2) continue;
              const d = Math.abs(rx0 - u.x) + Math.abs(ry0 - u.y);
              if (!bestRec || d < bestRec.d) bestRec = { x: rx0, y: ry0, d };
            }
          }
          if (bestRec) {
            const towardRec = uCells
              .filter((c) => dist(c, loneSpared) >= 2 && dist(c, bestRec!) < bestRec!.d)
              .sort((a, b) => dist(a, bestRec!) - dist(b, bestRec!))[0];
            if (towardRec) {
              drainClaimed.add(towardRec.idx);
              return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: towardRec.x, ty: towardRec.y, text: `${u.name}: 착즙 회복 지형 이동 (${towardRec.x},${towardRec.y})` };
            }
          }
          if (dFoe <= 1) {
            const safeStep = uCells
              .filter((c) => dist(c, loneSpared) >= 2)
              .sort((a, b) => dist(b, loneSpared) - dist(a, loneSpared))[0];
            if (safeStep) {
              drainClaimed.add(safeStep.idx);
              return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: safeStep.x, ty: safeStep.y, text: `${u.name}: 착즙 안전 회복 이격 (${safeStep.x},${safeStep.y})` };
            }
          }
        }
        // MAIN.EXE MODE_HOLD still executes physical attacks on adjacent enemies (`ai.ts:408`):
        // step any non-chipper out of attack reach so ONLY overkill-safe `selectSafeChippers` touch `loneSpared`!
        const reachHold = classReach(u.cls);
        if (reachHold > 0 && dFoe <= reachHold) {
          const uCells = reachableCells(u, s, terrain, occupied, drainClaimed);
          const stepOut = uCells
            .filter((c) => dist(c, loneSpared) > reachHold)
            .sort(
              (a, b) =>
                (RECOVERY.has(terrain[b.idx]) ? 1 : 0) - (RECOVERY.has(terrain[a.idx]) ? 1 : 0) ||
                dist(a, loneSpared) - dist(b, loneSpared),
            )[0];
          if (stepOut) {
            drainClaimed.add(stepOut.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepOut.x, ty: stepOut.y, text: `${u.name}: 착즙 과딜 방지 이격 (${stepOut.x},${stepOut.y})` };
          }
        }
        // Pure +4 unit or Lv.99 unit: stay on HOLD (do NOT prematurely kill the spared enemy!)
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 착즙 보존 대기` };
      });
      const drainActs = augmentPlannerActions(s, strategy, drainOrders, vipSlot, false);
      push('2099+ 전원 착즙 파밍 진형', drainOrders, drainActs);
      if (plans.length > 2) {
        const last = plans.pop()!;
        plans.splice(1, 0, last);
      }
    }
  }

  // 15b-lure) General Recovery-Tile Sandbag Lure (no 군악대, static non-recovery boss + mobile non-boss near RECOVERY):
  //           If sandbagFoe is >1 move from (rx,ry), pull allies to dist 1..2 around (rx,ry) (leaving (rx,ry) empty)
  //           so MAIN.EXE chases us right beside (rx,ry); once within 1 move, vacate (rx,ry) and weaken to <=40% HP
  //           so MAIN.EXE `isWeak` (+50 recovery influence) walks it onto (rx,ry) for +20% HP/turn farming!
  const lurableMacro =
    strategy.farming && !inFinish && !bossNotSpawnedYet && !anyVipWoundedForDrain && remaining >= 7
      ? findLurableSandbag(s, terrain, victorySlot)
      : null;
  if (lurableMacro) {
    const { enemy: sandbagFoe, rx, ry, distToRec } = lurableMacro;
    const cmdFoe = s.enemies.find((e) => e.slot === victorySlot);
    const otherCmd = cmdFoe && cmdFoe.slot !== sandbagFoe.slot ? cmdFoe : undefined;
    const otherNonBoss = s.enemies.find((e) => e.slot !== victorySlot && e.slot !== sandbagFoe.slot);
    const lureClaimed = new Set<number>([ry * s.width + rx]);
    const foeMove = CLASS_MOVE[sandbagFoe.cls] ?? 4;
    const foePullReach = foeMove + Math.max(1, classReach(sandbagFoe.cls));
    const farFromRec = distToRec > Math.max(2, foeMove - 1);
    const foeIsWeak = Math.trunc(sandbagFoe.maxTroops / 5) * 2 >= sandbagFoe.troops;
    const needSoften = !farFromRec && !foeIsWeak;
    const softeners = needSoften
      ? selectSafeChippers(s, terrain, sandbagFoe, vipSlot, stageIntel, victorySlot)
      : [];
    const softenerSlots = new Set(softeners.map((x) => x.slot));
    // MAIN.EXE AiMode.Wait ONLY runs evaluateReachable (and its isWeak +50 recovery seek) if findFoe(mp) !== NONE!
    // Always keep 1 healthy ally inside foeMove..foePullReach (off (rx,ry), dist>=2 from (rx,ry) when weak so NO counterattack kill!)
    const baitUnit =
      softeners.length === 0
        ? s.ours
            .filter((u) => u.slot !== s.leader && u.slot !== vipSlot && !hasMpOverflowRisk(u) && ratio(u) >= 0.55)
            .sort((a, b) => dist(a, sandbagFoe) - dist(b, sandbagFoe))[0] ??
          s.ours
            .filter((u) => !hasMpOverflowRisk(u) && ratio(u) >= 0.7)
            .sort((a, b) => dist(a, sandbagFoe) - dist(b, sandbagFoe))[0]
        : undefined;
    // Check if cell (cx,cy) blocks the shortest corridor (or its ZOC) between sandbagFoe and (rx,ry)
    const inCorridor = (cx: number, cy: number): boolean => {
      if (cx === rx && cy === ry) return true;
      const minX = Math.min(sandbagFoe.x, rx) - 1;
      const maxX = Math.max(sandbagFoe.x, rx) + 1;
      const minY = Math.min(sandbagFoe.y, ry) - 1;
      const maxY = Math.max(sandbagFoe.y, ry) + 1;
      return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY && Math.abs(cx - sandbagFoe.x) + Math.abs(cy - sandbagFoe.y) <= distToRec;
    };
    const lureOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (otherNonBoss && dist(u, otherNonBoss) <= 5 && u.slot !== s.leader) {
        return {
          slot: u.slot,
          mode: MODE_MOVE,
          target: otherNonBoss.slot,
          tx: otherNonBoss.x,
          ty: otherNonBoss.y,
          text: `${u.name}: 회복 샌드백 보존 · ${otherNonBoss.name} 소탕`,
        };
      }
      if (softenerSlots.has(u.slot)) {
        return {
          slot: u.slot,
          mode: MODE_MOVE,
          target: sandbagFoe.slot,
          tx: sandbagFoe.x,
          ty: sandbagFoe.y,
          text: `${u.name}: 회복 지형 유인 약화 → ${sandbagFoe.name}`,
        };
      }
      const pullTarget = { x: rx, y: ry };
      const minRecDist = !farFromRec && foeIsWeak ? 2 : 1;
      if (baitUnit && u.slot === baitUnit.slot) {
        const uCells = reachableCells(u, s, terrain, occupied, lureClaimed);
        const maxWakeDist = foeIsWeak ? foeMove : foePullReach;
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
          lureClaimed.add(baitSpot.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: baitSpot.x,
            ty: baitSpot.y,
            text: `${u.name}: 회복 지형 유인 미끼 (${baitSpot.x},${baitSpot.y})`,
          };
        }
      }
      const tooCloseToRec = dist(u, pullTarget) < minRecDist;
      const tooCloseToFoe = dist(u, sandbagFoe) <= 1;
      const tooCloseToCmd = Boolean(otherCmd && dist(u, otherCmd) <= 1);
      const blockingPath = !farFromRec && foeIsWeak && inCorridor(u.x, u.y);
      if (farFromRec || tooCloseToRec || tooCloseToFoe || tooCloseToCmd || blockingPath) {
        const uCells = reachableCells(u, s, terrain, occupied, lureClaimed);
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
            .filter(
              (c) =>
                dist(c, pullTarget) >= minRecDist &&
                dist(c, sandbagFoe) >= 2 &&
                (!otherCmd || dist(c, otherCmd) >= 2),
            )
            .sort((a, b) => dist(b, sandbagFoe) - dist(a, sandbagFoe))[0];
        if (stepOff) {
          lureClaimed.add(stepOff.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stepOff.x,
            ty: stepOff.y,
            text: `${u.name}: 회복 지형 유인 포진 (${stepOff.x},${stepOff.y})`,
          };
        }
      }
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 회복 지형 유인 대기` };
    });
    const lureActs = augmentPlannerActions(s, strategy, lureOrders, vipSlot, false);
    push('회복 지형 유인 착즙', lureOrders, lureActs);
    if (plans.length > 2) {
      const last = plans.pop()!;
      plans.splice(1, 0, last);
    }
  }

  // 15b-keep) Spare an existing RECOVERY-tile non-boss sandbag while routing remaining non-bosses (no 군악대):
  if (
    strategy.farming &&
    !inFinish &&
    !bossNotSpawnedYet &&
    !anyVipWoundedForDrain &&
    remaining >= 7 &&
    s.enemies.length >= 3 &&
    !s.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0)
  ) {
    const cmdFoe = victorySlot !== NONE ? s.enemies.find((e) => e.slot === victorySlot) : undefined;
    const recNonBoss =
      cmdFoe && cmdFoe.mode === MODE_HOLD && !RECOVERY.has(terrain[cmdFoe.y * s.width + cmdFoe.x])
        ? s.enemies.find((e) => e.slot !== cmdFoe.slot && RECOVERY.has(terrain[e.y * s.width + e.x]))
        : undefined;
    const otherNonBosses = recNonBoss
      ? s.enemies.filter((e) => e.slot !== victorySlot && e.slot !== recNonBoss.slot)
      : [];
    if (recNonBoss && otherNonBosses.length > 0) {
      const keepClaimed = new Set<number>();
      const keepOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const foe = otherNonBosses.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
        const reachU = Math.max(1, classReach(u.cls));
        if (dist(u, recNonBoss) <= reachU) {
          const stepAway = reachableCells(u, s, terrain, occupied, keepClaimed)
            .filter((c) => dist(c, recNonBoss) > reachU && (!cmdFoe || dist(c, cmdFoe) >= 2))
            .sort((a, b) => dist(a, foe) - dist(b, foe))[0];
          if (stepAway) {
            keepClaimed.add(stepAway.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: stepAway.x,
              ty: stepAway.y,
              text: `${u.name}: 회복 샌드백 보존 우회 (${stepAway.x},${stepAway.y})`,
            };
          }
        }
        return {
          slot: u.slot,
          mode: MODE_MOVE,
          target: foe.slot,
          tx: foe.x,
          ty: foe.y,
          text: `${u.name}: 회복 샌드백 보존 · ${foe.name} 소탕`,
        };
      });
      push('회복 샌드백 보존 소탕', keepOrders);
      if (plans.length > 2) {
        const last = plans.pop()!;
        plans.splice(1, 0, last);
      }
    }
  }

  // 15c) Full-Squad Active-Battle Tactic Leveling Overlay:
  //      During active combat (!inFinish && strategy.farming), hold supports (군악대/수송대) and out-of-melee-reach
  //      casters/backliners who ALREADY have a castable +8/+12 EXP tactic so they cast EVERY SINGLE TURN, while
  //      snapping 2+ Lv.24+ 군악대 into dist===1 mutual-battery pairs for infinite MP!
  if (strategy.farming && !inFinish && s.ours.length >= 2) {
    const farmCentroid = squadRearCentroid(s);
    const urgentLeaderRescue = Boolean(
      (leader && ratio(leader) < 0.8) || (vipUnit && ratio(vipUnit) < 0.8),
    );
    const pairCombatBands =
      allBands.length >= 2 &&
      allBands.some(
        (b) =>
          needsExp(b) &&
          castableTactics({ cls: b.cls, level: b.level } as Parameters<typeof castableTactics>[0], 32, s.learnTable).some(
            (t) => t >= 30 && t <= 35,
          ),
      );
    const combatAnchorBand =
      farmCentroid && allBands.length > 1
        ? allBands.slice().sort((a, b) => dist(a, farmCentroid) - dist(b, farmCentroid))[0]
        : allBands[0];
    const overlayClaimed = new Set<number>();
    const baseHoldOrders: Order[] = baseOrders.map((o) => {
      const u = s.bySlot.get(o.slot);
      if (!u || !needsExp(u) || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) return o;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      const isCaster = u.cls === CLASS_SORCERER;
      const reach = classReach(u.cls);
      const foeInAtkReach = reach > 0 && s.enemies.some((e) => dist(u, e) <= reach);
      if (isSupport) {
        if (urgentLeaderRescue && leader && dist(u, leader) > 2) return o;
        if (pairCombatBands && u.cls === CLASS_BAND && combatAnchorBand && u.slot !== combatAnchorBand.slot && dist(u, combatAnchorBand) > 1) {
          const bCells = reachableCells(u, s, terrain, occupied, overlayClaimed);
          const pairStep = bCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) =>
              (dist(x, combatAnchorBand) === 1 ? 90 : -dist(x, combatAnchorBand) * 18) -
              tmap.attackersAt(x.x, x.y) * 28 +
              tmap.defAt(x.idx) * 0.4;
            return sc(c) > sc(best) ? c : best;
          });
          if (pairStep.x !== u.x || pairStep.y !== u.y) {
            overlayClaimed.add(pairStep.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: pairStep.x,
              ty: pairStep.y,
              text: `${u.name}: 군악대 상호충전 합류 (${pairStep.x},${pairStep.y})`,
            };
          }
        }
        if (
          !urgentLeaderRescue &&
          u.cls === CLASS_SUPPLY &&
          combatAnchorBand &&
          u.mp < 24 &&
          dist(u, combatAnchorBand) > 1 &&
          !s.ours.some((a) => ratio(a) < 0.65) &&
          castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], 32, s.learnTable).some(
            (t) => t >= 30 && t <= 35,
          )
        ) {
          const sCells = reachableCells(u, s, terrain, occupied, overlayClaimed);
          const pairStep = sCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) =>
              (dist(x, combatAnchorBand) === 1 ? 90 : -dist(x, combatAnchorBand) * 18) -
              tmap.attackersAt(x.x, x.y) * 28 +
              tmap.defAt(x.idx) * 0.4;
            return sc(c) > sc(best) ? c : best;
          });
          if (pairStep.x !== u.x || pairStep.y !== u.y) {
            overlayClaimed.add(pairStep.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: pairStep.x,
              ty: pairStep.y,
              text: `${u.name}: 군악대 MP 충전 합류 (${pairStep.x},${pairStep.y})`,
            };
          }
        }
        if (u.mp < 4) return o;
        const pairedAtBattery =
          (pairCombatBands && u.cls === CLASS_BAND && allBands.some((b) => b.slot !== u.slot && dist(u, b) === 1)) ||
          (u.cls === CLASS_SUPPLY &&
            allBands.some((b) => dist(u, b) === 1) &&
            castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).some(
              (t) => t >= 30 && t <= 35,
            ));
        if (!pairedAtBattery && farmCentroid && dist(u, farmCentroid) > 4) return o;
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 지원 책략 육성 대기` };
      }
      if (u.mp < 4) return o;
      if (!foeInAtkReach) {
        if (isCaster || u.slot === s.leader || o.mode === MODE_HOLD) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 책략 육성 대기` };
        }
        const uTacs = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
        const canSafeDebuffNow = uTacs.some((t) => {
          if (t < 15 || t > 20) return false;
          const p = TACTIC_POWER[t];
          return s.enemies.some((e) => {
            const dx = Math.abs(u.x - e.x);
            const dy = Math.abs(u.y - e.y);
            const cheb = Math.max(dx, dy);
            const manh = dx + dy;
            return p === 0 ? cheb <= 1 : p === 1 ? manh <= 2 : cheb <= 2 && manh <= 3;
          });
        });
        if (canSafeDebuffNow) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 대각 책략 육성 대기` };
        }
      }
      return o;
    });
    const farmActs = augmentPlannerActions(s, strategy, baseHoldOrders, vipSlot, false);
    const castingSlots = new Set(farmActs.map((a) => a.slot));
    // Keep explicit battery-pairing moves AND casting holds; revert non-casting holds back to original combat orders!
    const isBatteryJoin = (o: Order) => o.text.includes('상호충전 합류') || o.text.includes('MP 충전 합류');
    const finalOverlayOrders = baseHoldOrders.map((o, idx) =>
      castingSlots.has(o.slot) || isBatteryJoin(o) ? o : baseOrders[idx],
    );
    if (farmActs.length > 0 || finalOverlayOrders.some(isBatteryJoin)) {
      push('전원 책략 육성 + 교전', finalOverlayOrders, farmActs);
      if (plans.length > 3 && (s.enemies.length <= s.ours.length + 2 || finalOverlayOrders.some(isBatteryJoin))) {
        const last = plans.pop()!;
        plans.splice(2, 0, last);
      }
    }
  }

  // 16) Single-Tank Controlled Pull / Bait (lure 1..2 sleeping NON-BOSS enemies out of a group while squad stages behind!)
  if (!inFinish && !safeFarmAtTurn0 && s.enemies.length >= 2 && tmap.hasSleepingEnemies && s.ours.length >= 2) {
    const tank = s.ours
      .filter(
        (u) =>
          u.slot !== s.leader &&
          u.slot !== vipSlot &&
          !hasMpOverflowRisk(u) &&
          u.cls !== CLASS_BAND &&
          u.cls !== CLASS_SUPPLY &&
          u.cls !== CLASS_SORCERER &&
          ratio(u) >= 0.72,
      )
      .sort((a, b) => b.troops * ((b.lead ?? 65) + 50) - a.troops * ((a.lead ?? 65) + 50))[0];
    if (tank) {
      const avoidBossPull = Boolean(strategy.farming && nonBossAllCount >= 1);
      const tankCells = reachableCells(tank, s, terrain, occupied, new Set());
      const baitOk = (c: { x: number; y: number; idx: number }, maxAtk: number) =>
        tmap.attackersAt(c.x, c.y) === maxAtk &&
        tmap.elemHazardAt(c.x, c.y, c.idx, tank.intel) === 0 &&
        (!avoidBossPull || !isThreatenedBySlot(tmap, victorySlot, c.x, c.y, s.width));
      const baitPool = tankCells.filter((c) => baitOk(c, 1));
      const fallbackPool = baitPool.length ? baitPool : tankCells.filter((c) => baitOk(c, 2));
      const baitCell = fallbackPool.sort(
        (a, b) => tmap.terrainAdvantageAt(b.x, b.y, b.idx) - tmap.terrainAdvantageAt(a.x, a.y, a.idx),
      )[0];
      if (baitCell) {
        const pullClaimed = new Set<number>([baitCell.idx]);
        const pullOrders: Order[] = s.ours.map((u) => {
          if (u.slot === tank.slot) {
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: baitCell.x,
              ty: baitCell.y,
              text: `${u.name}: 탱커 1기 유인 풀링 (${baitCell.x},${baitCell.y})`,
            };
          }
          if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
          const uCells = reachableCells(u, s, terrain, occupied, pullClaimed);
          const safeBehind = uCells.reduce((a, c) => {
            const sc = (x: { x: number; y: number; idx: number }) =>
              (tmap.attackersAt(x.x, x.y) === 0 ? 50 : -tmap.attackersAt(x.x, x.y) * 25) -
              tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 1.8 +
              tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 0.9 -
              Math.abs(dist(x, baitCell) - 2) * 8;
            return sc(c) > sc(a) ? c : a;
          });
          pullClaimed.add(safeBehind.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: safeBehind.x,
            ty: safeBehind.y,
            text: `${u.name}: 풀링 후속 점사 대기 (${safeBehind.x},${safeBehind.y})`,
          };
        });
        push(`탱커 유인·각개격파(${tank.name})`, pullOrders);
      }
    }
  }

  // 17) Area Ambush Stage -> Designated-Officer / 1-Tank Trigger -> Counter-Surround:
  //     When amb.officer !== 0x400 (e.g. a leader-triggered phase spawn when bossNotSpawnedYet), escort that exact
  //     designated officer along Dijkstra walkable distance; otherwise send the single tankiest healthy frontliner
  //     onto high-DEF ground while teammates stage 1-2 tiles outside ready to counter-surround!
  const areaAmbushes = (stageIntel?.ambushes ?? []).filter((a) => a.kind === 'area');
  if (((!inFinish && (staticDefenders || !tmap.hasMobileEnemies)) || bossNotSpawnedYet) && areaAmbushes.length > 0 && s.ours.length >= 1) {
    const amb = areaAmbushes[0];
    const ax = Math.floor((amb.x1 + amb.x2) / 2);
    const ay = Math.floor((amb.y1 + amb.y2) / 2);
    const ambTarget = { x: ax, y: ay };
    const inAmbZone = (x: number, y: number) => x >= amb.x1 && x <= amb.x2 && y >= amb.y1 && y <= amb.y2;
    const designatedTrigger = amb.officer !== 0x400 ? s.ours.find((u) => u.officer === amb.officer) : undefined;
    const scoutTank =
      designatedTrigger ??
      s.ours
        .filter(
          (u) =>
            u.slot !== s.leader &&
            u.slot !== vipSlot &&
            !hasMpOverflowRisk(u) &&
            u.cls !== CLASS_BAND &&
            u.cls !== CLASS_SUPPLY &&
            u.cls !== CLASS_SORCERER &&
            ratio(u) >= 0.72,
        )
        .sort(
          (a, b) =>
            b.troops * ((b.lead ?? 65) + 50) - dist(b, ambTarget) * 4000 -
            (a.troops * ((a.lead ?? 65) + 50) - dist(a, ambTarget) * 4000),
        )[0];
    if (scoutTank) {
      const ambDistMap = computeExitDistMap(s.width, s.height, terrain, scoutTank.cls, [amb]);
      const ambClaimed = new Set<number>();
      const scoutCells = reachableCells(scoutTank, s, terrain, occupied, ambClaimed);
      const scoutBest = scoutCells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const inZ = inAmbZone(x.x, x.y);
          const dCost = ambDistMap[x.idx] < EXIT_UNREACHABLE ? ambDistMap[x.idx] : dist(x, ambTarget);
          const def = Math.max(0, tmap.defAt(x.idx));
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, scoutTank.intel);
          const atk = tmap.attackersAt(x.x, x.y);
          return (inZ ? 70 : 0) - dCost * 11 + def * 1.2 + classTerrainBonus(scoutTank.cls, terrain[x.idx]) * 0.7 - haz * 1.6 - atk * (designatedTrigger ? 22 : 14);
        };
        return sc(c) > sc(a) ? c : a;
      });
      ambClaimed.add(scoutBest.idx);
      const ambOrders: Order[] = s.ours.map((u) => {
        if (u.slot === scoutTank.slot) {
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: scoutBest.x,
            ty: scoutBest.y,
            text: `${u.name}: ${designatedTrigger ? '후속 전장 진입' : '매복 1기 선봉 유인'} (${scoutBest.x},${scoutBest.y})`,
          };
        }
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const isRear =
          u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || u.cls === CLASS_SORCERER;
        const uCells = reachableCells(u, s, terrain, occupied, ambClaimed);
        const best = uCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const inZ = inAmbZone(x.x, x.y);
            const dScout = dist(x, scoutBest);
            const def = Math.max(0, tmap.defAt(x.idx));
            const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
            const atk = tmap.attackersAt(x.x, x.y);
            if (isRear) {
              return (inZ ? -160 : 30) - Math.abs(dScout - 4) * 9 + def * 0.9 - haz * 1.8 - atk * 26;
            }
            return (inZ ? -95 : 28) - Math.abs(dScout - 2) * 10 + def * 1.1 + classTerrainBonus(u.cls, terrain[x.idx]) * 0.8 - haz * 1.4 - atk * 14;
          };
          return sc(c) > sc(a) ? c : a;
        });
        ambClaimed.add(best.idx);
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: best.x,
          ty: best.y,
          text: isRear
            ? `${u.name}: 매복 후방 안전 대기 (${best.x},${best.y})`
            : `${u.name}: 매복 역포위 대기 (${best.x},${best.y})`,
        };
      });
      push(`${designatedTrigger ? '전장 페이즈 진입' : '매복 1기 유인·역포위'}(${scoutTank.name})`, ambOrders);
      if ((bossNotSpawnedYet || !tmap.hasMobileEnemies) && plans.length > 3) {
        const last = plans.pop()!;
        plans.splice(bossNotSpawnedYet ? 1 : 2, 0, last);
      }
    }
  }

  return plans;
}
