// Stage 3 Large Neighborhood Search (LNS) Per-Unit & 2-Unit Joint Optimizer.
// Preserves proven main-parity baseline on solved/healthy turns and activates targeted
// multi-unit LNS breakthroughs strictly where single-policy / 1-unit search fails:
// 1. Topological execution-order resolution (`resolveExecutionOrder`) for vacate chains & heal ordering.
// 2. Emergency Joint LNS Rescue (triggers ONLY when VIP still dies after standard retreat/heal):
//    - Failing-seed CRN screening
//    - 1-ally kill / Confuse (#15..#17) / 2-ally atomic Focus-Fire Kill on VIP's killer (+ VIP retreat)
//    - Vacatable ally-tile retreat chains + Joint {Healer + ZOC Bodyguard}
// 3. Siege / Zero-Kill 2-Unit Atomic Focus-Fire Kill (triggers on tight/garrison zero-kill turns,
//    verified by multi-seed MC + 4-turn CRN beam gate).

import { DirectKind, computeReachGrid, type DirectAction } from '../direct';
import { onRecoveryTerrain, type AiState } from '../engine/battle/ai';
import { healingItemSpec } from '../engine/battle/combat';
import { neighbour, rangeCells, terrainAt, unitAt, unitsInRange } from '../engine/battle/hex';
import {
  attackPower,
  castableTactics,
  defencePower,
  maxHp,
  movePoints,
  physicalDamage,
  tacticTerrainOk,
} from '../engine/battle/rules';
import {
  CLASS_BAND,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  Status,
  TACTIC_MP,
  TACTIC_POWER,
  UnitFlag,
  WEATHER_TYPE,
  moveCost,
  terrainDefence,
} from '../engine/battle/types';
import {
  cellIncomingThreat,
  computeEnemyThreatMaps,
  expectedTacticDamage,
  getAliveEnemies,
  reachableTiles,
} from './context';
import { actionSignature } from './policy';
import { verifyPlanMultiSeed } from './search';
import {
  manhattan,
  tdiv,
  type BattleContext,
  type MultiSeedEval,
  type PolicyId,
  type SearchSnapshot,
  type TacticalPolicy,
  type WorkingState,
} from './types';

// ============================================================================
// 1. Execution-Order Dependency Resolution (Classic DOS Format v3 Legality)
// ============================================================================

/**
 * Validates destination uniqueness/occupancy and topologically orders `actions` so that:
 * - Any ally vacating tile `(x,y)` executes strictly BEFORE an ally moving onto `(x,y)`.
 * - Any ally targeted by a single-target heal/item executes in the order matching the caster's range.
 * - Optional soft `orderHints` (`[beforeSlot, afterSlot]`) are respected whenever acyclic.
 * Returns `null` if two actions share a destination, land on a stationary occupant, or form a move cycle.
 */
export function resolveExecutionOrder(
  ai: AiState,
  actions: readonly DirectAction[],
  orderHints?: readonly [number, number][],
): DirectAction[] | null {
  const n = actions.length;
  if (n <= 1) return actions.slice();

  const W = ai.width;
  const H = ai.height;
  const slotToIdx = new Map<number, number>();
  const destKeys = new Int32Array(n);
  const startKeys = new Int32Array(n);
  const seenDest = new Set<number>();

  for (let i = 0; i < n; i++) {
    const a = actions[i];
    if (slotToIdx.has(a.slot)) return null;
    if (a.destX < 0 || a.destY < 0 || a.destX >= W || a.destY >= H) return null;
    const u = ai.units[a.slot];
    if (!u || u.status !== Status.Field) return null;
    const dk = a.destY * W + a.destX;
    if (seenDest.has(dk)) return null;
    seenDest.add(dk);
    slotToIdx.set(a.slot, i);
    destKeys[i] = dk;
    startKeys[i] = u.y * W + u.x;
  }

  const adj: number[][] = Array.from({ length: n }, () => []);
  const indeg = new Int32Array(n);
  const edgeSet = new Set<number>();

  const addHardEdge = (u: number, v: number): void => {
    if (u === v) return;
    const key = u * n + v;
    if (edgeSet.has(key)) return;
    edgeSet.add(key);
    adj[u].push(v);
    indeg[v]++;
  };

  // Hard constraint 1: Tile occupancy & vacate chains
  for (let i = 0; i < n; i++) {
    const a = actions[i];
    if (destKeys[i] === startKeys[i]) continue;
    const occ = ai.unitAt[destKeys[i]];
    if (occ === NONE || occ === a.slot) continue;
    const occIdx = slotToIdx.get(occ);
    if (occIdx === undefined) return null;
    if (destKeys[occIdx] === startKeys[occIdx]) return null;
    addHardEdge(occIdx, i);
  }

  // Hard constraint 2: Single-target ally heal/cure range dependencies
  for (let i = 0; i < n; i++) {
    const a = actions[i];
    if (a.target === NONE || a.target === a.slot || a.target >= PLAYER_SLOTS) continue;
    const tIdx = slotToIdx.get(a.target);
    if (tIdx === undefined || destKeys[tIdx] === startKeys[tIdx]) continue;

    let shape = -1;
    if (a.kind === DirectKind.Tactic && a.id >= 21 && a.id <= 29) {
      shape = TACTIC_POWER[a.id] | 0x80;
    } else if (a.kind === DirectKind.Item) {
      const u = ai.units[a.slot];
      const o = ai.officers[u.officer];
      const itemId = o.items[a.id];
      const hs = itemId !== undefined ? healingItemSpec(itemId) : null;
      if (hs && !hs.area) shape = hs.rangeShape;
    }
    if (shape < 0) continue;

    const tAct = actions[tIdx];
    const tu = ai.units[tAct.slot];
    const cells = rangeCells(ai, a.destX, a.destY, shape, true);
    let reachesDest = false;
    let reachesStart = false;
    for (const [rx, ry] of cells) {
      if (rx === tAct.destX && ry === tAct.destY) reachesDest = true;
      if (rx === tu.x && ry === tu.y) reachesStart = true;
    }
    if (reachesDest && !reachesStart) addHardEdge(tIdx, i);
    else if (reachesStart && !reachesDest) addHardEdge(i, tIdx);
  }

  // Soft ordering hints (only added when acyclic)
  if (orderHints && orderHints.length > 0) {
    const canReach = (src: number, dst: number): boolean => {
      const visited = new Uint8Array(n);
      const stack = [src];
      visited[src] = 1;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (cur === dst) return true;
        for (const nxt of adj[cur]) {
          if (!visited[nxt]) {
            visited[nxt] = 1;
            stack.push(nxt);
          }
        }
      }
      return false;
    };
    for (const [beforeSlot, afterSlot] of orderHints) {
      const u = slotToIdx.get(beforeSlot);
      const v = slotToIdx.get(afterSlot);
      if (u === undefined || v === undefined || u === v) continue;
      if (!canReach(v, u)) addHardEdge(u, v);
    }
  }

  // Kahn's topological sort breaking ties by original action index
  const used = new Uint8Array(n);
  const ordered: DirectAction[] = [];
  for (let step = 0; step < n; step++) {
    let pick = -1;
    for (let i = 0; i < n; i++) {
      if (!used[i] && indeg[i] === 0) {
        pick = i;
        break;
      }
    }
    if (pick < 0) return null;
    used[pick] = 1;
    ordered.push(actions[pick]);
    for (const nxt of adj[pick]) indeg[nxt]--;
  }

  return ordered;
}

// ============================================================================
// 2. Stage 3 Surgical Joint LNS Optimizer
// ============================================================================

interface StrikeOption {
  slot: number;
  action: DirectAction;
  expectedDmg: number;
  kills: boolean;
  score: number;
}

export function optimizeTurnWithLNS(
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
  const W = ai.width;
  const H = ai.height;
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

  const reserved = (arr: readonly DirectAction[]) => new Set(arr.map((a) => a.destY * W + a.destX));

  const evalSeeds = (plan: DirectAction[], seedList: readonly number[]): MultiSeedEval =>
    verifyPlanMultiSeed(
      baseWork,
      plan,
      policyChain,
      ctx,
      snap,
      seedList,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
    );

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
      const k = a.destY * W + a.destX;
      if (taken.has(k)) continue;
      if (vipTarget && !policy.escapeMode && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) continue;
      if (out.some((prev) => sameAction(prev, a))) continue;
      out.push({ ...a });
      if (out.length >= 3) break;
    }
    return out;
  };

  // Standard proven candidate tester (100% parity with baseline on untouched turns)
  const tryCandidate = (trial: DirectAction[], minGain = 0): boolean => {
    const quick = evalSeeds(trial, fastSeed);
    if (quick.vipDeadCount > 0 && bestEval.vipDeadCount === 0) return false;
    if (minGain > 0 ? quick.score <= bestEval.score + minGain : quick.score <= bestEval.score - 3000) return false;
    const ev = evalSeeds(trial, seeds);
    if (ev.vipDeadCount > bestEval.vipDeadCount) return false;
    if (ev.score > bestEval.score + minGain) {
      bestActs = trial;
      bestEval = ev;
      changed = true;
      return true;
    }
    return false;
  };

  // --- Shared LNS Helpers (allocated lazily ONLY when Joint LNS triggers!) ---
  const actableSet = new Set<number>(bestActs.map((a) => a.slot));
  const reachGridCache = new Map<number, Uint8Array>();
  const getVacatableTiles = (slot: number): [number, number][] => {
    let grid = reachGridCache.get(slot);
    if (!grid) {
      grid = computeReachGrid(ai, slot);
      reachGridCache.set(slot, grid);
    }
    const u = ai.units[slot];
    const out: [number, number][] = [[u.x, u.y]];
    const mp = movePoints(ai.officers[u.officer], ai.items);
    const minY = u.y - mp > 0 ? u.y - mp : 0;
    const maxY = u.y + mp < H ? u.y + mp : H - 1;
    const minX = u.x - mp > 0 ? u.x - mp : 0;
    const maxX = u.x + mp < W ? u.x + mp : W - 1;
    const uAt = ai.unitAt;
    for (let y = minY; y <= maxY; y++) {
      const row = y * W;
      for (let x = minX; x <= maxX; x++) {
        if (x === u.x && y === u.y) continue;
        const idx = row + x;
        if (grid[idx] === NONE) continue;
        const occ = uAt[idx];
        if (occ === NONE || actableSet.has(occ)) out.push([x, y]);
      }
    }
    return out;
  };

  const isLegalDest = (tx: number, ty: number, vipTarget: boolean): boolean => {
    const k = ty * W + tx;
    if (vipTarget && !policy.escapeMode && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) return false;
    if (!vipTarget && ctx.escapeCells.has(k) && !(policy.escapeMode && ctx.anyAllyExit)) return false;
    return true;
  };

  const isProtectedEnemy = (es: number, attackerSlot: number, kills: boolean): boolean => {
    if (policy.protectBoss && es === ctx.bossSlot) return true;
    if (
      kills &&
      ctx.remTurns > 3 &&
      ctx.activeDuels.some(
        (d) =>
          (d.isDefect || d.isMapUnlock) &&
          d.enemySlot === es &&
          d.allySlot !== attackerSlot &&
          ai.units[d.allySlot]?.status === Status.Field,
      )
    ) {
      return true;
    }
    return false;
  };

  const findBestStrikeAgainst = (
    slot: number,
    enemySlot: number,
    taken: ReadonlySet<number>,
    allowLethalRisk: boolean,
  ): StrikeOption | null => {
    const u = ai.units[slot];
    const o = ai.officers[u.officer];
    const eu = ai.units[enemySlot];
    const eo = ai.officers[eu.officer];
    const vipTarget = ctx.isVipSlot(ai, cs, slot);
    const tiles = getVacatableTiles(slot);
    const eTerr = terrainAt(ai, eu.x, eu.y);
    const killExclude = new Set<number>([enemySlot]);
    const maxThrRatio = allowLethalRisk ? (vipTarget ? 0.55 : 0.98) : vipTarget ? 0.40 : 0.85;

    let best: StrikeOption | null = null;
    const consider = (act: DirectAction, expectedDmg: number, kills: boolean, thrDmg: number, bonus = 0) => {
      if (isProtectedEnemy(enemySlot, slot, kills)) return;
      if (thrDmg >= o.hp * maxThrRatio) return;
      const tDef = terrainDefence(ai.terrain[act.destY * W + act.destX]);
      const sc = (kills ? 3000 : 0) + expectedDmg * 3.0 - thrDmg * 2.4 + tDef * 6 + bonus;
      if (!best || sc > best.score) best = { slot, action: act, expectedDmg, kills, score: sc };
    };

    const atkRange = CLASS_RANGE[o.cls];
    if (atkRange !== NONE && o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY) {
      const dmg = physicalDamage({
        attack: attackPower(o, u.morale, ai.items),
        defence: defencePower(eo, eu.morale, ai.items),
        attackerClass: o.cls,
        defenderClass: eo.cls,
        defenderTerrain: eTerr,
        defenderHp: eo.hp,
        counter: false,
      });
      const kills = dmg >= eo.hp;
      for (const [tx, ty] of tiles) {
        const k = ty * W + tx;
        if (taken.has(k) || !isLegalDest(tx, ty, vipTarget)) continue;
        if (!unitsInRange(ai, u, atkRange, tx, ty, false).includes(enemySlot)) continue;
        const thr = cellIncomingThreat(
          ai,
          u,
          o,
          tx,
          ty,
          baseThreat.enemyReach,
          kills ? killExclude : undefined,
          baseThreat.cellEnemyCount,
        );
        consider(
          {
            slot,
            destX: tx,
            destY: ty,
            kind: DirectKind.Attack,
            id: 0,
            target: enemySlot,
            text: `${nameOf(enemySlot)} 협공${kills ? '(격파)' : ''}`,
          },
          dmg,
          kills,
          thr.totalDmg,
        );
      }
    }

    for (const tid of castableTactics(o, u.mp, ai.learn)) {
      if (tid > 14) continue;
      const elem = tdiv(tid, 5);
      if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
      if (!tacticTerrainOk(elem, eTerr)) continue;
      const power = TACTIC_POWER[tid];
      const est = expectedTacticDamage(o, eo, elem, power, eTerr, ai.weather, 2);
      if (est.dmg < 100 || est.hitChance < 0.45) continue;
      const kills = est.dmg >= eo.hp && est.hitChance >= 0.65;
      for (const [tx, ty] of tiles) {
        const k = ty * W + tx;
        if (taken.has(k) || !isLegalDest(tx, ty, vipTarget)) continue;
        if (!unitsInRange(ai, u, power | 0x80, tx, ty, false).includes(enemySlot)) continue;
        const thr = cellIncomingThreat(
          ai,
          u,
          o,
          tx,
          ty,
          baseThreat.enemyReach,
          kills ? killExclude : undefined,
          baseThreat.cellEnemyCount,
        );
        consider(
          {
            slot,
            destX: tx,
            destY: ty,
            kind: DirectKind.Tactic,
            id: tid,
            target: enemySlot,
            text: `책략#${tid} → ${nameOf(enemySlot)}`,
          },
          est.dmg * est.hitChance,
          kills,
          thr.totalDmg,
          -TACTIC_MP[tid] * 4,
        );
      }
    }

    for (let itemIdx = 0; itemIdx < o.items.length; itemIdx++) {
      const itemId = o.items[itemIdx];
      if (itemId < 0x22 || itemId > 0x2a) continue;
      const d = itemId - 0x22;
      const elem = 2 - tdiv(d, 3);
      const power = d % 3;
      if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
      if (!tacticTerrainOk(elem, eTerr)) continue;
      const est = expectedTacticDamage(o, eo, elem, power, eTerr, ai.weather, 3);
      if (est.dmg < 120) continue;
      const kills = est.dmg >= eo.hp;
      for (const [tx, ty] of tiles) {
        const k = ty * W + tx;
        if (taken.has(k) || !isLegalDest(tx, ty, vipTarget)) continue;
        if (!unitsInRange(ai, u, power | 0x80, tx, ty, false).includes(enemySlot)) continue;
        const thr = cellIncomingThreat(
          ai,
          u,
          o,
          tx,
          ty,
          baseThreat.enemyReach,
          kills ? killExclude : undefined,
          baseThreat.cellEnemyCount,
        );
        consider(
          {
            slot,
            destX: tx,
            destY: ty,
            kind: DirectKind.Item,
            id: itemIdx,
            target: enemySlot,
            text: `책략서#${itemId} → ${nameOf(enemySlot)}`,
          },
          est.dmg,
          kills,
          thr.totalDmg,
          -120,
        );
      }
    }

    return best;
  };

  const findBestConfuseAgainst = (
    slot: number,
    enemySlot: number,
    taken: ReadonlySet<number>,
    allowLethalRisk: boolean,
  ): { action: DirectAction; score: number } | null => {
    const eu = ai.units[enemySlot];
    if (!eu || eu.status !== Status.Field || (eu.flags & UnitFlag.Confused)) return null;
    const u = ai.units[slot];
    const o = ai.officers[u.officer];
    const vipTarget = ctx.isVipSlot(ai, cs, slot);
    const castable = castableTactics(o, u.mp, ai.learn).filter((t) => t >= 15 && t <= 17);
    if (castable.length === 0) return null;

    const confExclude = new Set<number>([enemySlot]);
    const tiles = getVacatableTiles(slot);
    const maxThrRatio = allowLethalRisk ? (vipTarget ? 0.55 : 0.98) : vipTarget ? 0.45 : 0.85;
    let best: { action: DirectAction; score: number } | null = null;
    for (const tid of castable) {
      const power = TACTIC_POWER[tid];
      for (const [tx, ty] of tiles) {
        const k = ty * W + tx;
        if (taken.has(k) || !isLegalDest(tx, ty, vipTarget)) continue;
        if (!unitsInRange(ai, u, power | 0x80, tx, ty, false).includes(enemySlot)) continue;
        const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach, confExclude, baseThreat.cellEnemyCount);
        if (thr.totalDmg >= o.hp * maxThrRatio) continue;
        const sc = -thr.totalDmg * 3 + terrainDefence(ai.terrain[k]) * 6 - TACTIC_MP[tid] * 5;
        if (!best || sc > best.score) {
          best = {
            action: {
              slot,
              destX: tx,
              destY: ty,
              kind: DirectKind.Tactic,
              id: tid,
              target: enemySlot,
              text: `혼란#${tid} → ${nameOf(enemySlot)}`,
            },
            score: sc,
          };
        }
      }
    }
    return best;
  };

  // ============================================================================
  // Phase A: Emergency VIP / Ally Rescue (main parity + Joint LNS on VIP-death cliffs)
  // ============================================================================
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

    // A0: Direct portfolio crossover actions for endangered units
    for (const ds of targetsToFix) {
      const curIdx0 = bestActs.findIndex((a) => a.slot === ds);
      if (curIdx0 < 0) continue;
      const curAct0 = bestActs[curIdx0];
      const taken = reserved(bestActs);
      taken.delete(curAct0.destY * W + curAct0.destX);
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

    // A2: VIP / Ally Safe Retreat + Blocker Vacate
    for (const ds of targetsToFix) {
      if (bestActs.findIndex((a) => a.slot === ds) < 0) continue;
      const u = ai.units[ds];
      const o = ai.officers[u.officer];
      const vipTarget = ctx.isVipSlot(ai, cs, ds);

      const tiles = reachableTiles(ai, ds);
      const ranked: { x: number; y: number; sc: number; blockerSlot: number }[] = [];
      const res0 = reserved(bestActs);
      const curAct0 = bestActs.find((a) => a.slot === ds)!;
      res0.delete(curAct0.destY * W + curAct0.destX);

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
        const k = ty * W + tx;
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
            if (moveCost(vMt, ai.terrain[nb[1] * W + nb[0]]) >= 100) continue;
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
          if (!policy.escapeMode && !onRecoveryTerrain(ai, tx, ty) && (tx <= 0 || tx >= W - 1 || ty <= 0 || ty >= H - 1)) {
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
                  const bk = by * W + bx;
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

    // A3: Teammate rescue heal or ZOC bodyguard wall if VIP is still endangered
    let savedHealCand: { slot: number; action: DirectAction } | null = null;
    let savedGuardCand: { slot: number; action: DirectAction } | null = null;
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
              const k = hy * W + hx;
              if ((res.has(k) && !(hx === hu.x && hy === hu.y)) || (hx === vx && hy === vy)) continue;
              if (!rangeCells(ai, hx, hy, rShape, true).some(([rx, ry]) => rx === vx && ry === vy)) continue;
              const healAct: DirectAction = {
                slot: helperSlot,
                destX: hx,
                destY: hy,
                kind: rKind,
                id: rId,
                target: vipAct.slot,
                text: `긴급 구원 → ${nameOf(vipAct.slot)}`,
              };
              if (!savedHealCand) savedHealCand = { slot: helperSlot, action: healAct };
              const curH = bestActs.findIndex((a) => a.slot === helperSlot);
              if (curH < 0) break;
              const trial = bestActs.slice();
              trial.splice(curH, 1);
              const vIdx = trial.findIndex((a) => a.slot === vipAct.slot);
              trial.splice(vIdx >= 0 ? vIdx + 1 : 0, 0, healAct);
              if (tryCandidate(trial)) break;
            }
          }

          if (bestEval.vipDeadCount > 0 || bestEval.vipMinHpRatio < 0.35) {
            const hSet = new Set(hTiles.map(([x, y]) => y * W + x));
            for (let d = 0; d < 4; d++) {
              const nb = neighbour(ai, vx, vy, d);
              if (!nb) continue;
              const k = nb[1] * W + nb[0];
              const resNow = reserved(bestActs);
              if (!hSet.has(k) || (resNow.has(k) && !(nb[0] === hu.x && nb[1] === hu.y))) continue;
              const guardAct: DirectAction = {
                slot: helperSlot,
                destX: nb[0],
                destY: nb[1],
                kind: DirectKind.Wait,
                id: 0,
                target: NONE,
                text: `유비 호위 (${nb[0]},${nb[1]})`,
              };
              if (!savedGuardCand && (!savedHealCand || savedHealCand.slot !== helperSlot)) {
                savedGuardCand = { slot: helperSlot, action: guardAct };
              }
              const curH = bestActs.findIndex((a) => a.slot === helperSlot);
              if (curH < 0) break;
              const trial = bestActs.slice();
              trial[curH] = guardAct;
              if (tryCandidate(trial) && bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4) break;
            }
          }
        }
      }
    }

    // A4 (LNS Escalation — fires ONLY when VIP STILL DIES after all single-unit rescues failed!):
    // Anchor on the exact failing seed and run Joint Killer Neutralization (1-ally kill, Confuse #15..#17,
    // 2-ally atomic Focus-Fire Kill), Vacate-Chain Retreat, and Joint {Healer + ZOC Bodyguard}.
    if (bestEval.vipDeadCount > 0) {
      let lnsBase = evalSeeds(bestActs, seeds);
      let screenSeed = seeds[0];
      let bestFast = evalSeeds(bestActs, [screenSeed]);
      if (bestFast.vipDeadCount === 0 && lnsBase.vipDeadCount > 0) {
        for (let i = 1; i < seeds.length; i++) {
          const probe = evalSeeds(bestActs, [seeds[i]]);
          if (probe.vipDeadCount > 0) {
            screenSeed = seeds[i];
            bestFast = probe;
            break;
          }
        }
      }

      const triedSigs = new Set<string>([actionSignature(bestActs)]);
      let lnsFast = 0;
      let lnsFull = 0;
      const tryJointVipRescue = (trial: DirectAction[], hints?: readonly [number, number][]): boolean => {
        if (lnsFast >= 20 || lnsFull >= 8) return false;
        const ordered = resolveExecutionOrder(ai, trial, hints);
        if (!ordered) return false;
        const sig = actionSignature(ordered);
        if (triedSigs.has(sig)) return false;
        triedSigs.add(sig);

        lnsFast++;
        const quick = evalSeeds(ordered, [screenSeed]);
        if (quick.vipDeadCount >= bestFast.vipDeadCount && quick.score <= bestFast.score - 1500) return false;

        lnsFull++;
        const ev = evalSeeds(ordered, seeds);
        if (ev.vipDeadCount < lnsBase.vipDeadCount || (ev.vipDeadCount === lnsBase.vipDeadCount && ev.score > lnsBase.score)) {
          bestActs = ordered;
          bestEval = ev;
          lnsBase = ev;
          bestFast = quick;
          changed = true;
          return true;
        }
        return false;
      };

      const vipAct = bestActs.find((a) => ctx.isVipSlot(ai, cs, a.slot));
      if (vipAct) {
        const vipSlot = vipAct.slot;
        const vu = ai.units[vipSlot];
        const vo = ai.officers[vu.officer];
        const vKeys = new Set<number>([vipAct.destY * W + vipAct.destX, vu.y * W + vu.x]);

        // 1) Identify top 2 enemies directly threatening VIP
        const killers: { es: number; threat: number }[] = [];
        for (const es of aliveEnemies) {
          const eu = ai.units[es];
          if (eu.flags & UnitFlag.Confused) continue;
          const reach = baseThreat.enemyReach.get(es);
          if (!reach) continue;
          let hits = false;
          for (const vk of vKeys) {
            if (reach.atkCells[vk] !== 0) {
              hits = true;
              break;
            }
          }
          if (!hits) continue;
          const eo = ai.officers[eu.officer];
          const dmg = physicalDamage({
            attack: attackPower(eo, eu.morale, ai.items),
            defence: defencePower(vo, vu.morale, ai.items),
            attackerClass: eo.cls,
            defenderClass: vo.cls,
            defenderTerrain: terrainAt(ai, vipAct.destX, vipAct.destY),
            defenderHp: vo.hp,
            counter: false,
          });
          killers.push({ es, threat: dmg + (eu.mp >= 8 ? 160 : 0) });
        }
        killers.sort((a, b) => b.threat - a.threat);

        for (const { es: killerSlot } of killers.slice(0, 2)) {
          if (bestEval.vipDeadCount === 0) break;
          const ko = ai.officers[ai.units[killerSlot].officer];
          const helperSlots = bestActs.map((a) => a.slot).filter((s) => s !== vipSlot);
          const baseTaken = reserved(bestActs);

          const strikes: StrikeOption[] = [];
          let bestConfuse: { slot: number; action: DirectAction; score: number } | null = null;
          for (const hs of helperSlots) {
            const hAct = bestActs.find((a) => a.slot === hs)!;
            const takenWithout = new Set(baseTaken);
            takenWithout.delete(hAct.destY * W + hAct.destX);
            const st = findBestStrikeAgainst(hs, killerSlot, takenWithout, true);
            if (st) strikes.push(st);
            const cf = findBestConfuseAgainst(hs, killerSlot, takenWithout, true);
            if (cf && (!bestConfuse || cf.score > bestConfuse.score)) {
              bestConfuse = { slot: hs, action: cf.action, score: cf.score };
            }
          }
          strikes.sort((a, b) => b.score - a.score);

          // A4a: 1-ally kill or Confuse (#15..#17) on VIP's killer
          const soloKill = strikes.find((s) => s.kills);
          if (soloKill) {
            const hi = bestActs.findIndex((a) => a.slot === soloKill.slot);
            if (hi >= 0) {
              const trial = bestActs.slice();
              trial[hi] = soloKill.action;
              tryJointVipRescue(trial, [[soloKill.slot, vipSlot]]);
            }
          }
          if (bestEval.vipDeadCount > 0 && bestConfuse) {
            const hi = bestActs.findIndex((a) => a.slot === bestConfuse.slot);
            if (hi >= 0) {
              const trial = bestActs.slice();
              trial[hi] = bestConfuse.action;
              tryJointVipRescue(trial, [[bestConfuse.slot, vipSlot]]);
            }
          }

          // A4b: 2-ally atomic Focus-Fire Kill on VIP's killer
          if (bestEval.vipDeadCount > 0 && strikes.length >= 2) {
            let bestPair: [StrikeOption, StrikeOption] | null = null;
            let bestPairSc = -1e9;
            for (let i = 0; i < Math.min(strikes.length, 5); i++) {
              for (let j = i + 1; j < Math.min(strikes.length, 5); j++) {
                const a1 = strikes[i];
                const a2 = strikes[j];
                if (a1.action.destX === a2.action.destX && a1.action.destY === a2.action.destY) continue;
                if (a1.expectedDmg + a2.expectedDmg < ko.hp * 0.96) continue;
                const sc = a1.score + a2.score;
                if (sc > bestPairSc) {
                  bestPairSc = sc;
                  bestPair = [a1, a2];
                }
              }
            }
            if (bestPair) {
              const [p1, p2] = bestPair;
              const i1 = bestActs.findIndex((a) => a.slot === p1.slot);
              const i2 = bestActs.findIndex((a) => a.slot === p2.slot);
              if (i1 >= 0 && i2 >= 0) {
                const trial = bestActs.slice();
                trial[i1] = p1.action;
                trial[i2] = p2.action;
                tryJointVipRescue(trial, [
                  [p1.slot, p2.slot],
                  [p2.slot, vipSlot],
                ]);
              }
            }
          }
        }

        // A4c: Vacatable ally-tile retreat (tiles held by allies who can vacate via resolveExecutionOrder)
        if (bestEval.vipDeadCount > 0) {
          const curRes = reserved(bestActs);
          curRes.delete(vipAct.destY * W + vipAct.destX);
          const vacCands: { x: number; y: number; sc: number; occSlot: number }[] = [];
          for (const [tx, ty] of getVacatableTiles(vipSlot)) {
            const k = ty * W + tx;
            const occ = ai.unitAt[k];
            if (occ === NONE || occ === vipSlot || !actableSet.has(occ)) continue;
            if (!isLegalDest(tx, ty, true)) continue;
            const thr = cellIncomingThreat(ai, vu, vo, tx, ty, baseThreat.enemyReach, undefined, baseThreat.cellEnemyCount);
            vacCands.push({ x: tx, y: ty, sc: -thr.totalDmg * 5 + terrainDefence(ai.terrain[k]) * 5, occSlot: occ });
          }
          vacCands.sort((a, b) => b.sc - a.sc);
          for (const vc of vacCands.slice(0, 3)) {
            if (bestEval.vipDeadCount === 0) break;
            const vi = bestActs.findIndex((a) => a.slot === vipSlot);
            const oi = bestActs.findIndex((a) => a.slot === vc.occSlot);
            if (vi < 0 || oi < 0) continue;
            const trial = bestActs.slice();
            trial[vi] = {
              slot: vipSlot,
              destX: vc.x,
              destY: vc.y,
              kind: DirectKind.Wait,
              id: 0,
              target: NONE,
              text: `양보 후퇴 (${vc.x},${vc.y})`,
            };
            // If occupant didn't already vacate (vc.x, vc.y), move occupant to its safest free tile
            if (trial[oi].destX === vc.x && trial[oi].destY === vc.y) {
              const takenNow = reserved(trial);
              const ou = ai.units[vc.occSlot];
              const oo = ai.officers[ou.officer];
              let bestAlt: [number, number] | null = null;
              let bestAltSc = -1e9;
              for (const [bx, by] of reachableTiles(ai, vc.occSlot)) {
                const bk = by * W + bx;
                if (takenNow.has(bk) || !isLegalDest(bx, by, false)) continue;
                const bThr = cellIncomingThreat(ai, ou, oo, bx, by, baseThreat.enemyReach, undefined, baseThreat.cellEnemyCount);
                const bSc = -bThr.totalDmg * 2 + terrainDefence(ai.terrain[bk]) * 3;
                if (bSc > bestAltSc) {
                  bestAltSc = bSc;
                  bestAlt = [bx, by];
                }
              }
              if (!bestAlt) continue;
              trial[oi] = {
                slot: vc.occSlot,
                destX: bestAlt[0],
                destY: bestAlt[1],
                kind: DirectKind.Wait,
                id: 0,
                target: NONE,
                text: `양보 이동 (${bestAlt[0]},${bestAlt[1]})`,
              };
            }
            tryJointVipRescue(trial, [[vc.occSlot, vipSlot]]);
          }
        }

        // A4d: Joint {Healer + ZOC Bodyguard}
        if (
          bestEval.vipDeadCount > 0 &&
          savedHealCand &&
          savedGuardCand &&
          savedHealCand.slot !== savedGuardCand.slot &&
          (savedHealCand.action.destX !== savedGuardCand.action.destX ||
            savedHealCand.action.destY !== savedGuardCand.action.destY)
        ) {
          const hi = bestActs.findIndex((a) => a.slot === savedHealCand!.slot);
          const gi = bestActs.findIndex((a) => a.slot === savedGuardCand!.slot);
          if (hi >= 0 && gi >= 0) {
            const trial = bestActs.slice();
            trial[hi] = savedHealCand.action;
            trial[gi] = savedGuardCand.action;
            tryJointVipRescue(trial, [[vipSlot, savedHealCand.slot]]);
          }
        }
      }
    }

    return { actions: bestActs, evalRes: bestEval, isEmergency: true, changed };
  }

  // ============================================================================
  // Phase B: Non-Emergency Refinement (main-parity 1-pass + Siege 2-Unit Focus-Fire Kill)
  // ============================================================================
  if (bestEval.wonRate >= 1 || policy.escapeMode || policy.farmMode || aliveEnemies.length === 0) {
    return { actions: bestActs, evalRes: bestEval, isEmergency: false, changed };
  }

  // B1 (Surgical Siege Breakthrough): ONLY when current plan has ZERO kills on a tight/garrison turn,
  // check if 2 non-VIP allies can atomically KILL a high-value enemy!
  const planHasKill = bestActs.some(
    (a) =>
      (a.kind === DirectKind.Attack || a.kind === DirectKind.Tactic || a.kind === DirectKind.Item) &&
      a.text.includes('격파'),
  );
  if (!planHasKill && ctx.paceTight && bestActs.length >= 2) {
    const priorityEnemies = aliveEnemies
      .filter((es) => !isProtectedEnemy(es, -1, true))
      .map((es) => {
        const eu = ai.units[es];
        const eo = ai.officers[eu.officer];
        let sc = eo.hp < maxHp(eo) ? (1 - eo.hp / Math.max(1, maxHp(eo))) * 700 : 100;
        if (es === ctx.bossSlot && policy.focusBoss) sc += 1500;
        let nearby = 0;
        for (const a of bestActs) {
          if (ctx.isVipSlot(ai, cs, a.slot)) continue;
          const au = ai.units[a.slot];
          if (manhattan(au.x, au.y, eu.x, eu.y) <= movePoints(ai.officers[au.officer], ai.items) + 2) nearby++;
        }
        if (nearby < 2) sc -= 2000;
        return { es, sc: sc + nearby * 120 };
      })
      .filter((e) => e.sc > 0)
      .sort((a, b) => b.sc - a.sc)
      .slice(0, 2);

    for (const { es } of priorityEnemies) {
      const eo = ai.officers[ai.units[es].officer];
      const baseTaken = reserved(bestActs);
      const attackers = bestActs.map((a) => a.slot).filter((s) => !ctx.isVipSlot(ai, cs, s));
      const strikes: StrikeOption[] = [];
      for (const s of attackers) {
        const curA = bestActs.find((a) => a.slot === s)!;
        const takenWithout = new Set(baseTaken);
        takenWithout.delete(curA.destY * W + curA.destX);
        const st = findBestStrikeAgainst(s, es, takenWithout, false);
        if (st && !st.kills) strikes.push(st);
      }
      strikes.sort((a, b) => b.score - a.score);
      let bestPair: [StrikeOption, StrikeOption] | null = null;
      let bestPairSc = -1e9;
      for (let i = 0; i < Math.min(strikes.length, 4); i++) {
        for (let j = i + 1; j < Math.min(strikes.length, 4); j++) {
          const s1 = strikes[i];
          const s2 = strikes[j];
          if (s1.action.destX === s2.action.destX && s1.action.destY === s2.action.destY) continue;
          if (s1.expectedDmg + s2.expectedDmg < eo.hp * 1.02) continue;
          if (s1.score + s2.score > bestPairSc) {
            bestPairSc = s1.score + s2.score;
            bestPair = [s1, s2];
          }
        }
      }
      if (bestPair) {
        const [a1, a2] = bestPair;
        const i1 = bestActs.findIndex((a) => a.slot === a1.slot);
        const i2 = bestActs.findIndex((a) => a.slot === a2.slot);
        if (i1 >= 0 && i2 >= 0) {
          const trial = bestActs.slice();
          trial[i1] = a1.action;
          trial[i2] = a2.action;
          const ordered = resolveExecutionOrder(ai, trial, [[a1.slot, a2.slot]]);
          if (ordered) tryCandidate(ordered, 3_200);
        }
      }
    }
  }

  // B2: Exact main-parity 1-pass per-unit crossover & best-response refinement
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
    taken.delete(curAct.destY * W + curAct.destX);

    const alts: DirectAction[] = getPortfolioAlts(ds, curAct, taken, vipTarget);

    let bestHold: DirectAction | null = null;
    let bestHoldSc = -1e9;
    for (const [tx, ty] of tiles) {
      const k = ty * W + tx;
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
        const k = ty * W + tx;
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
        const k = ty * W + tx;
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
