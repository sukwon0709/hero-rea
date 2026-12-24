// Sequential actionOrder Beam Search: steps player units one-by-one in exact MAIN.EXE
// execution order (1cb6:3e12) to synthesize coordinated multi-unit plans (tile handoffs,
// focus-fire kill chains, heal+engage combos) natively compatible with Classic DOS AIORDER.BIN.

import {
  MODE_HOLD,
  MODE_MOVE_ONLY,
  RECOVERY,
  type BattleState,
  type BattleUnit,
  type ItemAction,
  type Order,
  type Strategy,
  type TacticAction,
  type TacticalMap,
} from '../commander';
import { actionOrder, aiTakeTurn, createAiState, rebuildUnitMap } from '../engine/battle/ai';
import { castTactic, unitLeaves, useHealingItem, useTacticBookItem } from '../engine/battle/combat';
import { maxHp, Rng } from '../engine/battle/rules';
import {
  CLASS_BAND,
  NONE,
  PLAYER_SLOTS,
  Status,
  terrainDefence,
  UNIT_SLOTS,
  UnitFlag,
  newUnit,
  type Officer,
  type Unit,
} from '../engine/battle/types';
import { tacticBookSpec } from '../level99';
import { isBattleEndingEvent, isEventDeferred, isInAmbushZone, isInExitZone, isInTreasureZone } from '../stageintel';
import {
  dist,
  EXIT_UNREACHABLE,
  nowMs,
  type BattlePhase,
  type CandidatePlan,
  type SimSnapshot,
} from './snapshot';

interface BeamUnitChoice {
  order: Order;
  tactic: TacticAction | null;
  item: ItemAction | null;
}

interface BeamNode {
  units: Unit[];
  officers: Officer[];
  unitAt: Uint8Array;
  orders: Order[];
  actions: TacticAction[];
  itemActions: ItemAction[];
  score: number;
  triggeredDuels: Set<number>;
  collectedTreasures: Set<number>;
  ambushTriggered: boolean;
}

export interface SequentialBeamOptions {
  beamWidth: number;
  maxBranchPerUnit: number;
  seed: number;
  untilMs: number;
  variant?: number;
}

function cloneUnitsAndOfficers(
  snap: SimSnapshot,
  srcUnits: Unit[],
  srcOfficers: Officer[],
  srcUnitAt: Uint8Array,
): { units: Unit[]; officers: Officer[]; unitAt: Uint8Array } {
  const units = srcUnits.slice();
  const active = snap.activeSlots;
  for (let k = 0; k < active.length; k++) {
    const slot = active[k];
    units[slot] = { ...srcUnits[slot] };
  }
  const nOff = srcOfficers.length;
  const officers: Officer[] = new Array(nOff);
  for (let i = 0; i < nOff; i++) {
    const o = srcOfficers[i];
    officers[i] = { ...o, items: o.items.slice() };
  }
  const unitAt = srcUnitAt.slice();
  return { units, officers, unitAt };
}

function makeAiStateForNode(
  snap: SimSnapshot,
  units: Unit[],
  officers: Officer[],
  unitAt: Uint8Array,
  rng: Rng,
) {
  const field = {
    width: snap.width,
    height: snap.height,
    terrain: snap.terrain,
    unitAt,
    units,
    officers,
  };
  const aiState = createAiState(field, rng, snap.items, snap.learn, snap.weather);
  return Object.assign(aiState, { closeup: snap.closeup, officerIds: snap.officerIds });
}

function stateSignature(snap: SimSnapshot, units: Unit[], officers: Officer[]): string {
  const parts: string[] = [];
  for (let k = 0; k < snap.activeSlots.length; k++) {
    const slot = snap.activeSlots[k];
    const u = units[slot];
    const hp = u.status === Status.Field ? officers[u.officer].hp : 0;
    const fl = u.flags & (UnitFlag.Acted | UnitFlag.Confused);
    parts.push(`${slot}:${u.status === Status.Field ? 1 : 0}:${u.x},${u.y}:${hp}:${u.mp}:${fl}`);
  }
  return parts.join('|');
}

/**
 * Runs sequential beam search in exact `actionOrder(state, true)` order to build up to `beamWidth`
 * coordinated multi-unit CandidatePlans (strictly Classic DOS AIORDER.BIN compatible: preMoves = []).
 */
export function sequentialBeamSearch(
  s: BattleState,
  snap: SimSnapshot,
  tmap: TacticalMap,
  strategy: Strategy,
  phase: BattlePhase,
  baseOrders: Order[],
  getOrderChoices: (u: BattleUnit, curOrder: Order) => Order[],
  getTacticChoices: (u: BattleUnit, standOrder: Order) => (TacticAction | null)[],
  getItemChoices: (u: BattleUnit) => (ItemAction | null)[],
  opts: SequentialBeamOptions,
): CandidatePlan[] {
  const beamWidth = Math.max(2, Math.min(6, opts.beamWidth));
  const maxBranch = Math.max(2, Math.min(5, opts.maxBranchPerUnit));
  const variant = Math.max(0, opts.variant ?? 0);
  const inFinish = phase === 'FINISH';
  const intel = snap.stageIntel;
  const activeDuels = intel?.duels ?? [];
  const activeTreasures = intel?.treasures ?? [];
  const hasAreaAmbush = snap.hasAreaAmbush;

  // Build clean root board state and compute exact MAIN.EXE actionOrder(state, true)
  const rootUnits: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, i) => {
    const src = snap.units[i];
    return src ? { ...src } : newUnit(i);
  });
  const rootOfficers: Officer[] = snap.officers.map((o) => ({ ...o, items: o.items.slice() }));
  const rootUnitAt = new Uint8Array(snap.width * snap.height).fill(NONE);
  const rootState = makeAiStateForNode(snap, rootUnits, rootOfficers, rootUnitAt, new Rng(opts.seed));
  rebuildUnitMap(rootState);

  const engineOrder = actionOrder(rootState, true);
  const bySlot = new Map(s.ours.map((u) => [u.slot, u]));
  const baseOrderBySlot = new Map(baseOrders.map((o) => [o.slot, o]));

  // Keep player units in exact MAIN.EXE actionOrder, appending any missing slot safely
  const orderedUnits: BattleUnit[] = [];
  const seenSlots = new Set<number>();
  for (const slot of engineOrder) {
    const bu = bySlot.get(slot);
    if (bu && !seenSlots.has(slot)) {
      seenSlots.add(slot);
      orderedUnits.push(bu);
    }
  }
  for (const bu of s.ours) {
    if (!seenSlots.has(bu.slot)) {
      seenSlots.add(bu.slot);
      orderedUnits.push(bu);
    }
  }
  if (!orderedUnits.length) return [];

  // Variant biases for Classic DOS multi-core diversity
  const expBias = variant === 1 ? 1.5 : variant === 2 ? 0.65 : 1.0;
  const safetyBias = variant === 2 ? 1.45 : variant === 1 ? 0.85 : 1.0;

  let beam: BeamNode[] = [
    {
      units: rootUnits,
      officers: rootOfficers,
      unitAt: rootUnitAt,
      orders: [],
      actions: [],
      itemActions: [],
      score: 0,
      triggeredDuels: new Set(),
      collectedTreasures: new Set(),
      ambushTriggered: false,
    },
  ];

  // Helper to build compact choice list lazily only for units actually expanded before deadline
  const buildUnitChoices = (u: BattleUnit): BeamUnitChoice[] => {
    const curOrder = baseOrderBySlot.get(u.slot) ?? {
      slot: u.slot,
      mode: MODE_HOLD,
      target: NONE,
      tx: u.x,
      ty: u.y,
      text: `${u.name}: 현위치 사수 대기`,
    };
    const choices: BeamUnitChoice[] = [];
    const seenKey = new Set<string>();
    const pushChoice = (c: BeamUnitChoice) => {
      const k = `${c.order.mode}:${c.order.target}:${c.order.tx},${c.order.ty}|${c.tactic ? `${c.tactic.tactic}>${c.tactic.target}` : ''}|${c.item ? `${c.item.itemIdx}:${c.item.itemId}>${c.item.target}` : ''}`;
      if (seenKey.has(k)) return;
      seenKey.add(k);
      choices.push(c);
    };

    const orderList = getOrderChoices(u, curOrder);
    for (const o of orderList.slice(0, maxBranch)) {
      pushChoice({ order: o, tactic: null, item: null });
    }
    const standOrder: Order =
      curOrder.mode === MODE_MOVE_ONLY
        ? { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 현위치 책략 시전` }
        : curOrder;
    if (u.mp >= 4) {
      const tacs = getTacticChoices(u, standOrder);
      for (const t of tacs) {
        if (t) {
          pushChoice({ order: standOrder, tactic: t, item: null });
          break;
        }
      }
    }
    if (u.items && u.items.some((id) => id !== NONE)) {
      const items = getItemChoices(u);
      for (const ia of items) {
        if (ia) {
          pushChoice({ order: standOrder, tactic: null, item: ia });
          break;
        }
      }
    }
    return choices.slice(0, maxBranch + 1);
  };

  let steppedUnits = 0;
  for (let ui = 0; ui < orderedUnits.length; ui++) {
    if (nowMs() >= opts.untilMs) break;
    const bu = orderedUnits[ui];
    const choices = buildUnitChoices(bu);
    if (!choices.length) continue;
    steppedUnits++;

    const nextBeam: BeamNode[] = [];
    const seenStates = new Map<string, number>();

    for (let bi = 0; bi < beam.length; bi++) {
      if (nowMs() >= opts.untilMs) break;
      const node = beam[bi];
      const uBefore = node.units[bu.slot];
      if (!uBefore || uBefore.status !== Status.Field) continue;

      // Confused or already-acted unit just records its base order cleanly
      if (uBefore.flags & (UnitFlag.Acted | UnitFlag.Confused)) {
        const defaultCh = choices[0];
        nextBeam.push({
          ...node,
          orders: [...node.orders, defaultCh.order],
        });
        continue;
      }

      for (let ci = 0; ci < choices.length; ci++) {
        const ch = choices[ci];
        const cloned = cloneUnitsAndOfficers(snap, node.units, node.officers, node.unitAt);
        const stepSeed = (opts.seed * 73 + ui * 31 + ci * 13 + variant * 19 + 7) & 0x7fffffff;
        const stepState = makeAiStateForNode(snap, cloned.units, cloned.officers, cloned.unitAt, new Rng(stepSeed));
        const u = cloned.units[bu.slot];
        const oSelf = cloned.officers[u.officer];

        // Snapshot pre-step metrics
        const preX = u.x;
        const preY = u.y;
        const preSelfExp = oSelf.level * 100 + oSelf.exp;
        let preEnemyHp = 0;
        let preEnemyCount = 0;
        let preBossHp = 0;
        let preAllyHp = 0;
        let preAllyConfused = 0;
        let preEnemyConfused = 0;
        for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
          const eu = cloned.units[es];
          if (eu.status !== Status.Field) continue;
          preEnemyCount++;
          const ehp = cloned.officers[eu.officer].hp;
          preEnemyHp += ehp;
          if (es === snap.victorySlot) preBossHp = ehp;
          if (eu.flags & UnitFlag.Confused) preEnemyConfused++;
        }
        for (const ps of snap.playerSlots) {
          const pu = cloned.units[ps];
          if (pu.status !== Status.Field) continue;
          preAllyHp += cloned.officers[pu.officer].hp;
          if (pu.flags & UnitFlag.Confused) preAllyConfused++;
        }

        // Apply unit order
        u.mode = ch.order.mode;
        u.target = ch.order.target;
        u.tx = ch.order.tx;
        u.ty = ch.order.ty;

        let itemCost = 0;
        if (ch.tactic) {
          const isMoraleDrop = ch.tactic.tactic >= 18 && ch.tactic.tactic <= 20;
          const tBefore =
            isMoraleDrop && ch.tactic.target >= PLAYER_SLOTS && ch.tactic.target < UNIT_SLOTS
              ? cloned.units[ch.tactic.target]
              : null;
          const wasConf = tBefore ? (tBefore.flags & UnitFlag.Confused) !== 0 : false;
          const res = castTactic(stepState, u.slot, ch.tactic.tactic, ch.tactic.target);
          if (tBefore && tBefore.status === Status.Field) {
            if (tBefore.morale < 1) tBefore.morale = 1;
            if (!wasConf) tBefore.flags &= ~UnitFlag.Confused;
          }
          for (const ls of res.left) unitLeaves(stepState, ls);
        } else if (ch.item) {
          const isBook = tacticBookSpec(ch.item.itemId) !== null;
          const res = isBook
            ? useTacticBookItem(stepState, u.slot, ch.item.itemIdx, ch.item.target, true)
            : useHealingItem(stepState, u.slot, ch.item.itemIdx, ch.item.target);
          if (res.ok) itemCost = isBook ? 350 : 2_200;
        } else {
          const out = aiTakeTurn(stepState, u);
          if (out?.hit) for (const ls of out.hit.left) unitLeaves(stepState, ls);
          if (out?.cast) for (const ls of out.cast.left) unitLeaves(stepState, ls);
        }

        // Measure immediate single-unit step impact
        let postEnemyHp = 0;
        let postEnemyCount = 0;
        let postBossHp = 0;
        let postAllyHp = 0;
        let postAllyConfused = 0;
        let postEnemyConfused = 0;
        for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
          const eu = cloned.units[es];
          if (eu.status !== Status.Field) continue;
          postEnemyCount++;
          const ehp = cloned.officers[eu.officer].hp;
          postEnemyHp += ehp;
          if (es === snap.victorySlot) postBossHp = ehp;
          if (eu.flags & UnitFlag.Confused) postEnemyConfused++;
        }
        for (const ps of snap.playerSlots) {
          const pu = cloned.units[ps];
          if (pu.status !== Status.Field) continue;
          postAllyHp += cloned.officers[pu.officer].hp;
          if (pu.flags & UnitFlag.Confused) postAllyConfused++;
        }

        const enemyDmg = Math.max(0, preEnemyHp - postEnemyHp);
        const bossDmg = Math.max(0, preBossHp - postBossHp);
        const enemyKills = Math.max(0, preEnemyCount - postEnemyCount);
        const allyHeal = Math.max(0, postAllyHp - preAllyHp);
        const selfDmg = Math.max(0, preAllyHp - postAllyHp);
        const expDelta = Math.max(0, oSelf.level * 100 + oSelf.exp - preSelfExp);
        const curedConf = Math.max(0, preAllyConfused - postAllyConfused);
        const inflictedConf = Math.max(0, postEnemyConfused - preEnemyConfused);

        const nextDuels = new Set(node.triggeredDuels);
        const nextTreasures = new Set(node.collectedTreasures);
        let nextAmbush = node.ambushTriggered;

        let delta = -itemCost;

        // 1. Hard survival & overflow checks
        const isLeaderOrVip = bu.slot === snap.leader || bu.slot === snap.vipSlot;
        if (u.status !== Status.Field) {
          delta -= isLeaderOrVip ? 1_000_000 : 240_000;
        } else {
          if (oSelf.intel === 94 && oSelf.level >= 99) delta -= 250_000;
          const cell = u.y * snap.width + u.x;
          const def = terrainDefence(snap.terrain[cell]);
          const postMaxHp = Math.max(1, maxHp(oSelf));
          const hpRatio = oSelf.hp / postMaxHp;
          // Evaluate incoming threat at landing cell using precomputed tactical map
          const inc = tmap.incomingDamageAt(bu, u.x, u.y, cell);
          const atkCount = tmap.attackersAt(u.x, u.y);

          if (inc >= oSelf.hp * (isLeaderOrVip ? 0.55 : 0.9)) {
            delta -= (isLeaderOrVip ? 160_000 : 75_000) * safetyBias;
          } else if (inc > 0) {
            delta -= inc * (isLeaderOrVip ? 14 : 6.5) * safetyBias;
          }
          if (atkCount >= 3 && !inFinish) {
            delta -= (atkCount - 2) * (isLeaderOrVip ? 12_000 : 3_200) * safetyBias;
          }
          delta += def * (atkCount > 0 ? 180 : 45);
          if (RECOVERY.has(snap.terrain[cell]) && hpRatio < 0.72) {
            delta += (0.85 - hpRatio) * 8_000;
          }

          // 2. Scenario events (duels, treasures, ambush discipline, exit)
          const actorOffId = snap.officerIds[u.officer];
          for (let di = 0; di < activeDuels.length; di++) {
            if (nextDuels.has(di)) continue;
            const d = activeDuels[di];
            if (d.actorOfficer !== 0x400 && d.actorOfficer !== actorOffId) continue;
            for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
              const eu = cloned.units[es];
              if (eu.status !== Status.Field || snap.officerIds[eu.officer] !== d.enemyOfficer) continue;
              if (Math.abs(u.x - eu.x) + Math.abs(u.y - eu.y) === 1) {
                nextDuels.add(di);
                const otherEnemies = Math.max(0, postEnemyCount - 1);
                const endsEarly =
                  isBattleEndingEvent(d, s, snap.victorySlot) &&
                  strategy.farming &&
                  !inFinish &&
                  otherEnemies >= 1;
                const deferred = isEventDeferred(
                  d,
                  s,
                  snap.victorySlot,
                  inFinish,
                  Boolean(strategy.farming),
                  snap.mixedAggro || snap.imminentReinforcement,
                );
                delta += endsEarly ? -70_000 : deferred ? -12_000 : 42_000 * expBias;
              }
            }
          }
          if (!inFinish && activeTreasures.length) {
            for (let ti = 0; ti < activeTreasures.length; ti++) {
              if (nextTreasures.has(ti)) continue;
              const tr = activeTreasures[ti];
              if (tr.officer !== 0x400 && tr.officer !== actorOffId) continue;
              if (isInTreasureZone(intel, actorOffId, u.x, u.y)) {
                nextTreasures.add(ti);
                delta += 28_000 * expBias;
              }
            }
          }
          if (hasAreaAmbush && !nextAmbush && !inFinish && isInAmbushZone(intel, actorOffId, u.x, u.y)) {
            nextAmbush = true;
            const alliesNear = snap.playerSlots.filter((ps) => {
              const pu = cloned.units[ps];
              return pu.status === Status.Field && ps !== u.slot && dist(pu, u) <= 4;
            }).length;
            if (hpRatio < 0.72 || isLeaderOrVip || alliesNear < 2) {
              delta -= 120_000 * safetyBias;
            }
          }
          if (intel?.exits.length && isInExitZone(intel, actorOffId, u.x, u.y)) {
            if (intel.preferredVictory === 'exit' || inFinish) delta += 160_000;
            else delta -= 90_000;
          }

          // 3. Phase-specific positional progress
          if (intel?.preferredVictory === 'exit' && snap.exitDistMap) {
            const c0 = snap.exitDistMap[preY * snap.width + preX];
            const c1 = snap.exitDistMap[cell];
            if (c0 < EXIT_UNREACHABLE && c1 < EXIT_UNREACHABLE) {
              delta += (c0 - c1) * (isLeaderOrVip ? 2_200 : 900);
            }
          } else if (phase === 'FINISH' && snap.cmdDistMap) {
            const c0 = snap.cmdDistMap[preY * snap.width + preX];
            const c1 = snap.cmdDistMap[cell];
            if (c0 < EXIT_UNREACHABLE && c1 < EXIT_UNREACHABLE) {
              delta += (c0 - c1) * 1_600;
            }
          } else if ((phase === 'AMBUSH_OPEN' || phase === 'SIEGE_HOLD') && snap.cmdDistMap) {
            const c0 = snap.cmdDistMap[preY * snap.width + preX];
            const c1 = snap.cmdDistMap[cell];
            if (c0 < EXIT_UNREACHABLE && c1 < EXIT_UNREACHABLE) {
              delta += (c0 - c1) * 450;
            }
          } else if (phase === 'FARM_DRAIN' && oSelf.cls !== CLASS_BAND) {
            const adjBand = snap.playerSlots.some((ps) => {
              const pu = cloned.units[ps];
              return pu.status === Status.Field && cloned.officers[pu.officer].cls === CLASS_BAND && dist(pu, u) === 1;
            });
            if (adjBand) delta += 2_200 * expBias;
          }
        }

        // 4. Combat, healing, status, and EXP rewards
        const bossKilled = snap.victorySlot < UNIT_SLOTS && preBossHp > 0 && postBossHp === 0;
        const prematureBoss = bossKilled && strategy.farming && !inFinish && postEnemyCount > 0;
        if (prematureBoss) {
          delta -= 90_000;
        } else if (bossKilled || postEnemyCount === 0) {
          delta += inFinish ? 220_000 : 120_000;
        }

        const nonBossDmg = Math.max(0, enemyDmg - bossDmg);
        if (inFinish) {
          delta += bossDmg * 24 + nonBossDmg * 1.5 + enemyKills * 1_800;
        } else if (phase === 'FARM_DRAIN') {
          delta += enemyKills * 1_000 + nonBossDmg * 2.0;
        } else {
          delta += nonBossDmg * 7.5 + bossDmg * (activeDuels.length > 0 ? 0.5 : 2.5) + enemyKills * 10_500;
        }
        delta -= selfDmg * 9.0 * safetyBias;
        delta += allyHeal * 8.5 + curedConf * 14_000 + inflictedConf * 5_500;

        const urgW = snap.initUrgencyWeight.get(bu.slot) ?? 1.0;
        const expW = phase === 'FARM_DRAIN' ? 190 : inFinish ? 10 : 135;
        delta += expDelta * urgW * expW * expBias;

        const totalScore = node.score + delta;
        const sig = stateSignature(snap, cloned.units, cloned.officers);
        const existingIdx = seenStates.get(sig);
        if (existingIdx !== undefined) {
          if (totalScore > nextBeam[existingIdx].score) {
            nextBeam[existingIdx] = {
              units: cloned.units,
              officers: cloned.officers,
              unitAt: cloned.unitAt,
              orders: [...node.orders, ch.order],
              actions: ch.tactic ? [...node.actions, ch.tactic] : node.actions,
              itemActions: ch.item ? [...node.itemActions, ch.item] : node.itemActions,
              score: totalScore,
              triggeredDuels: nextDuels,
              collectedTreasures: nextTreasures,
              ambushTriggered: nextAmbush,
            };
          }
        } else {
          seenStates.set(sig, nextBeam.length);
          nextBeam.push({
            units: cloned.units,
            officers: cloned.officers,
            unitAt: cloned.unitAt,
            orders: [...node.orders, ch.order],
            actions: ch.tactic ? [...node.actions, ch.tactic] : node.actions,
            itemActions: ch.item ? [...node.itemActions, ch.item] : node.itemActions,
            score: totalScore,
            triggeredDuels: nextDuels,
            collectedTreasures: nextTreasures,
            ambushTriggered: nextAmbush,
          });
        }
      }
    }

    if (!nextBeam.length) break;
    nextBeam.sort((a, b) => b.score - a.score);
    beam = nextBeam.slice(0, beamWidth);
  }

  if (steppedUnits === 0) return [];
  // Convert completed beam nodes into valid full-squad CandidatePlans (Classic DOS preMoves = [])
  const results: CandidatePlan[] = [];
  for (let i = 0; i < beam.length; i++) {
    const node = beam[i];
    const orderBySlot = new Map(node.orders.map((o) => [o.slot, o]));
    const fullOrders: Order[] = s.ours.map(
      (u) =>
        orderBySlot.get(u.slot) ??
        baseOrderBySlot.get(u.slot) ?? {
          slot: u.slot,
          mode: MODE_HOLD,
          target: NONE,
          tx: u.x,
          ty: u.y,
          text: `${u.name}: 현위치 사수 대기`,
        },
    );
    results.push({
      label: `순차 빔 탐색 #${i + 1}`,
      orders: fullOrders,
      actions: node.actions,
      itemActions: node.itemActions,
      preMoves: [],
    });
  }
  return results;
}
