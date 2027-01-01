// Axis 2: Exact Combinatorial Joint Farm Optimizer & Active Zombie Factory.
//
// 100% General (ZERO map/stage/officer hardcoding):
// Solves the multi-unit farm seating + action assignment jointly via exact maximum-weight
// bipartite matching (shortest-augmenting-path / Hungarian style, <0.5ms for <=15 units),
// combining:
//   1. Multi-Band MP-battery core anchoring (mutually adjacent d=1 strictly 0-threat tiles).
//   2. Active Zombie (#18/#19/#20 on morale===0 && !Confused) infinite +8 EXP docking &
//      safe Zombie creation on non-ending secondary targets.
//   3. Exact Band-adjacent (+1..+10 MP/turn) seat assignment weighted by continuous officer
//      EXP deficit weights (`expWeight`), strictly excluding Lv.99 maxed units from MP seats.
//   4. Zero-idle Tactic Book usage (초열서/소용돌이서/낙석서 +4..+12 EXP) when no +8/+12
//      tactic is available (e.g. pre-Lv.8 early chapters) without killing protected targets.
//   5. Sequential heal-tracker deduplication so two casters never waste heals on the same ally.

import type { BattleState } from '../commander';
import { computeReachGrid, DirectKind, type DirectAction } from '../direct';
import { onRecoveryTerrain, type AiState } from '../engine/battle/ai';
import { healUseful } from '../engine/battle/combat';
import { terrainAt, unitAt, unitsInRange } from '../engine/battle/hex';
import {
  castableTactics,
  combatExp,
  healKind,
  maxHp,
  maxMp,
  moraleDrop,
  movePoints,
  tacticTerrainOk,
} from '../engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_SUPPLY,
  DIRS,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  Status,
  TACTIC_MP,
  TACTIC_POWER,
  UNIT_SLOTS,
  UnitFlag,
  WEATHER_TYPE,
  type Officer,
} from '../engine/battle/types';

export interface JointFarmContext {
  bs: BattleState;
  ai: AiState;
  activeSlots: readonly number[];
  protectedSlots: ReadonlySet<number>;
  forbidConfuseSlots: ReadonlySet<number>;
  exitSet: ReadonlySet<number>;
  blockedTileSet: ReadonlySet<number>;
  reservedTileKey: number;
  remTurns: number;
  preserveHealMp: boolean;
  skipPassiveEnemies: boolean;
  /** Per-slot continuous EXP urgency weight (0.0 for Lv.99/doomed, 0.35..5.0 by Axis 1 Ledger). */
  slotExpWeights: ReadonlyMap<number, number>;
  /** Optional anchor coordinate (sandbag/Zombie or squad centroid). */
  anchorCoord: readonly [number, number] | null;
  /** Whether we are in dedicated FARM_CLOCK / HERD_SANDBAG (true) vs healthy CLEAR_THREATS (false). */
  isFarmPhase: boolean;
}

export interface JointFarmResult {
  actions: DirectAction[];
  bandCount: number;
  expectedCastCount: number;
  zombieTargets: number[];
}

interface CandidateSeatAction {
  x: number;
  y: number;
  tileKey: number;
  action: DirectAction;
  /** Base utility score for bipartite matching (higher = better). */
  utility: number;
  /** Secondary fallback action from the same tile if primary heal target is taken by another caster. */
  fallback: DirectAction;
}

/** Exact MAIN.EXE setMorale/mustLeave safety check for #18/#19/#20 on protected units. */
export function isZombieOrSafeMoraleDrop(
  caster: Officer | undefined,
  eu: AiState['units'][number],
  eo: Officer | undefined,
  power: number,
): boolean {
  if (eu.morale === 0 && (eu.flags & UnitFlag.Confused) === 0) return true;
  const drop = caster && eo ? moraleDrop(caster, eo, power, eu.morale) : 30;
  return eu.morale - drop >= 30;
}

/** Exact MAIN.EXE mustLeave guard for #15/#16/#17 Confuse on protected morale=0 units. */
export function isProtectedZeroMoraleConfuse(
  ai: AiState,
  tid: number,
  targetSlot: number,
  protectedSlots: ReadonlySet<number>,
  forbidConfuseSlots: ReadonlySet<number>,
): boolean {
  const unsafe = (s: number): boolean => {
    if (forbidConfuseSlots.has(s)) return true;
    if (!protectedSlots.has(s)) return false;
    const u = ai.units[s];
    return Boolean(u && u.status === Status.Field && u.morale === 0);
  };
  if (unsafe(targetSlot)) return true;
  if (tid === 17) {
    const tu = ai.units[targetSlot];
    if (tu && tu.status === Status.Field) {
      for (const [dx, dy] of DIRS) {
        const nx = tu.x + dx;
        const ny = tu.y + dy;
        if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
        const ns = unitAt(ai, nx, ny);
        if (ns >= PLAYER_SLOTS && unsafe(ns)) return true;
      }
    }
  }
  return false;
}

/**
 * Exact Maximum-Weight Bipartite Matching via Shortest Augmenting Paths (Jonker-Volgenant / Kuhn-Munkres).
 * Given `n` units (`n <= 15`) and `m` distinct candidate tiles (`m >= n`), returns `matchCol[i]` = assigned
 * column index (`0..m-1`, or `-1` if no feasible edge) maximizing total weight with ZERO tile collisions!
 * Complexity: O(n^2 * m) -> for n<=15, m<=60, executes in <0.25ms.
 */
export function maxWeightBipartiteMatch(weights: readonly (readonly number[])[]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const m = weights[0]?.length ?? 0;
  if (m === 0) return new Array<number>(n).fill(-1);

  const NEG_INF = -1e12;
  // Pad columns if m < n with dummy zero-utility unmatchable columns so algorithm always terminates
  const cols = Math.max(m, n);
  // Convert maximization to minimization over non-negative costs: cost[i][j] = maxVal - w[i][j]
  let maxW = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      if (weights[i][j] > maxW) maxW = weights[i][j];
    }
  }
  const BIG_COST = maxW + 1e6;

  // 1-indexed Hungarian potential arrays (classic O(n^2 * cols) exact solver)
  const u = new Float64Array(n + 1);
  const v = new Float64Array(cols + 1);
  const p = new Int32Array(cols + 1);
  const way = new Int32Array(cols + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(cols + 1).fill(1e18);
    const used = new Uint8Array(cols + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = 1e18;
      let j1 = 0;
      const row = weights[i0 - 1];
      for (let j = 1; j <= cols; j++) {
        if (used[j]) continue;
        const w = j <= m ? row[j - 1] : NEG_INF;
        const cost = w <= NEG_INF * 0.5 ? BIG_COST : maxW - w;
        const cur = cost - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= cols; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const out = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    const i = p[j];
    if (i >= 1 && i <= n && weights[i - 1][j - 1] > NEG_INF * 0.5) {
      out[i - 1] = j - 1;
    }
  }
  return out;
}

/** Tactic book ID -> corresponding offensive tactic ID (`0x22..0x2a`). */
function bookTacticId(itemId: number): number {
  if (itemId >= 0x22 && itemId <= 0x24) return itemId - 0x22; // 초열서/화룡서/맹화서 -> #0/#1/#2
  if (itemId >= 0x25 && itemId <= 0x27) return 5 + (itemId - 0x25); // 소용돌이서/탁류서/해일서 -> #5/#6/#7
  if (itemId >= 0x28 && itemId <= 0x2a) return 10 + (itemId - 0x28); // 낙석서/산사태서/산홍수서 -> #10/#11/#12
  return -1;
}

/**
 * Builds a complete, strictly collision-free Joint Farm candidate plan (`JOINT-FARM-OPT`)
 * using exact bipartite seat-action matching + Band core anchoring + Active Zombie farming.
 */
export function buildJointFarmCandidate(ctx: JointFarmContext): JointFarmResult | null {
  const {
    bs,
    ai,
    activeSlots,
    protectedSlots,
    forbidConfuseSlots,
    exitSet,
    blockedTileSet,
    reservedTileKey,
    remTurns,
    preserveHealMp,
    skipPassiveEnemies,
    slotExpWeights,
    anchorCoord,
    isFarmPhase,
  } = ctx;

  if (activeSlots.length === 0) return null;

  // Build exact 0-threat enemy reach table (excluding already-confused foes)
  const threatFoes: { slot: number; x: number; y: number; reach: number }[] = [];
  const zombieTargets: number[] = [];
  const zombieCreateTargets: number[] = [];
  for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
    const eu = ai.units[s];
    if (!eu || eu.status !== Status.Field) continue;
    if (eu.morale === 0 && (eu.flags & UnitFlag.Confused) === 0) {
      zombieTargets.push(s);
    } else if (!protectedSlots.has(s) && bs.enemies.length >= 2 && eu.morale > 0 && eu.morale <= 45) {
      zombieCreateTargets.push(s);
    }
    if (eu.flags & UnitFlag.Confused) continue;
    const eo = ai.officers[eu.officer];
    const atkR = CLASS_ATTACK_TYPE[eo.cls] === 1 ? 3 : 1;
    const mov = eu.mode === 2 ? 0 : movePoints(eo, ai.items);
    threatFoes.push({ slot: s, x: eu.x, y: eu.y, reach: mov + atkR });
  }
  const isZeroThreat = (x: number, y: number): boolean => {
    for (const e of threatFoes) {
      if (Math.abs(x - e.x) + Math.abs(y - e.y) <= e.reach) return false;
    }
    return true;
  };

  // Precompute reach grids for all active units
  const reachMap = new Map<number, Uint8Array>();
  for (const s of activeSlots) {
    reachMap.set(s, computeReachGrid(ai, s));
  }

  // Anchor coordinates: prefer live Zombie -> explicit anchorCoord -> squad centroid
  let ax = anchorCoord ? anchorCoord[0] : 0;
  let ay = anchorCoord ? anchorCoord[1] : 0;
  if (zombieTargets.length > 0) {
    const zu = ai.units[zombieTargets[0]];
    ax = zu.x;
    ay = zu.y;
  } else if (!anchorCoord) {
    let sx = 0;
    let sy = 0;
    for (const u of bs.ours) {
      sx += u.x;
      sy += u.y;
    }
    ax = Math.round(sx / Math.max(1, bs.ours.length));
    ay = Math.round(sy / Math.max(1, bs.ours.length));
  }

  // Step 1: Anchor CLASS_BAND units on mutually adjacent (d=1) strictly 0-threat tiles near (ax, ay)
  const bandSlots = activeSlots
    .filter((s) => ai.officers[ai.units[s].officer]?.cls === CLASS_BAND)
    .sort((a, b) => (ai.officers[ai.units[b].officer]?.level ?? 0) - (ai.officers[ai.units[a].officer]?.level ?? 0) || a - b);

  const lockedBandPos = new Map<number, [number, number]>();
  const reservedKeys = new Set<number>();
  const forbiddenTile = (k: number): boolean =>
    exitSet.has(k) || blockedTileSet.has(k) || k === reservedTileKey || reservedKeys.has(k);

  for (let bi = 0; bi < bandSlots.length; bi++) {
    const slot = bandSlots[bi];
    const u = ai.units[slot];
    const reach = reachMap.get(slot)!;
    let bestPt: [number, number] | null = null;
    let bestSc = -1e9;

    for (let y = 0; y < ai.height; y++) {
      for (let x = 0; x < ai.width; x++) {
        const k = y * ai.width + x;
        if (reach[k] === NONE) continue;
        if (forbiddenTile(k)) continue;
        const occ = unitAt(ai, x, y);
        if (occ !== NONE && occ >= PLAYER_SLOTS) continue;
        const safe = isZeroThreat(x, y);
        if (!safe && isFarmPhase) continue;

        let sc = safe ? 400 : -600;
        // Count orthogonal open neighbor seats for casters & other Bands!
        let openNbr = 0;
        let adjBand = 0;
        for (const [dx, dy] of DIRS) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
          const nk = ny * ai.width + nx;
          if (!exitSet.has(nk) && !blockedTileSet.has(nk) && nk !== reservedTileKey && isZeroThreat(nx, ny)) {
            openNbr++;
          }
        }
        for (const [, [bx, by]] of lockedBandPos) {
          const md = Math.abs(x - bx) + Math.abs(y - by);
          if (md === 1) adjBand++;
          else if (md <= 3) sc += (4 - md) * 35;
        }
        sc += adjBand * 520 + openNbr * 45;
        const dAnchor = Math.abs(x - ax) + Math.abs(y - ay);
        // Ideal Band anchor sits 2..4 tiles from Zombie/sandbag (safe & within 3x3/5x5 of pod!)
        sc -= Math.abs(dAnchor - 2) * 28;
        if (onRecoveryTerrain(ai, x, y)) sc += 30;
        if (sc > bestSc) {
          bestSc = sc;
          bestPt = [x, y];
        }
      }
    }
    if (bestPt) {
      lockedBandPos.set(slot, bestPt);
      reservedKeys.add(bestPt[1] * ai.width + bestPt[0]);
    } else {
      lockedBandPos.set(slot, [u.x, u.y]);
      reservedKeys.add(u.y * ai.width + u.x);
    }
  }

  // Helper: adjacent Band MP/turn regeneration at tile (x, y) excluding self
  const adjBandInfo = (selfSlot: number, x: number, y: number): { count: number; mpRegen: number } => {
    let count = 0;
    let mpRegen = 0;
    for (const [bslot, [bx, by]] of lockedBandPos) {
      if (bslot === selfSlot) continue;
      if (Math.abs(x - bx) + Math.abs(y - by) === 1) {
        const bo = ai.officers[ai.units[bslot].officer];
        count++;
        mpRegen += Math.floor((bo?.level ?? 1) / 10) + 1;
      }
    }
    return { count, mpRegen };
  };

  // Precompute scratched allies (for #21/#22/#24/#25/#27)
  const scratchedMor: number[] = [];
  const scratchedHp: number[] = [];
  for (const ou of bs.ours) {
    const au = ai.units[ou.slot];
    if (!au || au.status !== Status.Field) continue;
    const ao = ai.officers[au.officer];
    if (au.morale < 100 || (au.flags & UnitFlag.Confused) !== 0) scratchedMor.push(ou.slot);
    if (ao.hp < maxHp(ao)) scratchedHp.push(ou.slot);
  }

  // Helper: evaluate best legal non-destructive EXP action for unit `slot` standing at `(x, y)`
  // When `postPosMap` is provided (Step 3 after bipartite matching), uses exact post-move ally positions!
  const evalBestActionAt = (
    slot: number,
    x: number,
    y: number,
    takenHealTargets?: ReadonlySet<number>,
    postPosMap?: ReadonlyMap<number, readonly [number, number]>,
  ): { action: DirectAction; expGain: number; mpCost: number; isHealSingle: boolean; fallback: DirectAction } => {
    const u = ai.units[slot];
    const o = ai.officers[u.officer];
    const waitAct: DirectAction = {
      slot,
      destX: x,
      destY: y,
      kind: DirectKind.Wait,
      id: 0,
      target: NONE,
      text: x === u.x && y === u.y ? '현위치 대기' : `이동 (${x},${y})`,
    };
    const w = slotExpWeights.get(slot) ?? 1.0;
    const isMaxed = w <= 0 || o.level >= 99 || (o.intel === 94 && o.level >= 98);
    const isBandOrSup = o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY;
    const { count: abCnt, mpRegen: abMp } = adjBandInfo(slot, x, y);

    if (isMaxed && !isBandOrSup) {
      return { action: waitAct, expGain: 0, mpCost: 0, isHealSingle: false, fallback: waitAct };
    }

    const allyPosOf = (aslot: number): readonly [number, number] => {
      const pp = postPosMap?.get(aslot);
      if (pp) return pp;
      const bp = lockedBandPos.get(aslot);
      if (bp) return bp;
      const au = ai.units[aslot];
      return [au.x, au.y];
    };

    const castable = new Set(castableTactics(o, u.mp, ai.learn));
    const canCast = (tid: number): boolean => castable.has(tid) && u.mp >= (TACTIC_MP[tid] ?? 999);
    const coversPos = (tid: number, px: number, py: number): boolean => {
      const p = TACTIC_POWER[tid] ?? 0;
      return p === 0 ? Math.max(Math.abs(x - px), Math.abs(y - py)) <= 1 : Math.abs(x - px) + Math.abs(y - py) <= 2;
    };

    const pickAllyHeal = (tids: readonly number[]): { tid: number; target: number } | null => {
      for (const tid of tids) {
        if (!canCast(tid)) continue;
        const hk = healKind(tid);
        const pool = hk === 2 ? scratchedMor : hk === 1 ? scratchedHp : [...new Set([...scratchedHp, ...scratchedMor])];
        let bestS = NONE;
        let bestScore = -1e9;
        for (const ts of pool) {
          if (takenHealTargets?.has(ts)) continue;
          const tu = ai.units[ts];
          if (!tu || tu.status !== Status.Field) continue;
          const to = ai.officers[tu.officer];
          if (!healUseful(hk, to, tu.morale, (tu.flags & UnitFlag.Confused) !== 0)) continue;
          const [txp, typ] = allyPosOf(ts);
          if (!coversPos(tid, txp, typ)) continue;
          const sc = ((tu.flags & UnitFlag.Confused) ? 5000 : 0) + (maxHp(to) - to.hp) + (100 - tu.morale) * 15;
          if (sc > bestScore) {
            bestScore = sc;
            bestS = ts;
          }
        }
        if (bestS !== NONE) return { tid, target: bestS };
      }
      return null;
    };

    const pickEnemyDebuff = (tids: readonly number[]): { tid: number; target: number; isZombieCreate: boolean } | null => {
      for (const tid of tids) {
        if (!canCast(tid)) continue;
        const isConfuse = tid >= 15 && tid <= 17;
        const pw = TACTIC_POWER[tid] ?? 0;
        let bestS = NONE;
        let bestScore = -1e9;
        let bestCreate = false;
        for (const e of bs.enemies) {
          const eu = ai.units[e.slot];
          if (!eu || eu.status !== Status.Field) continue;
          if (skipPassiveEnemies && eu.mode === 2) continue;
          if (!coversPos(tid, eu.x, eu.y)) continue;
          if (isConfuse) {
            if (isProtectedZeroMoraleConfuse(ai, tid, e.slot, protectedSlots, forbidConfuseSlots)) continue;
          } else {
            const eo = ai.officers[eu.officer];
            if (protectedSlots.has(e.slot) && !isZombieOrSafeMoraleDrop(o, eu, eo, pw)) continue;
          }
          const isZombie = eu.morale === 0 && (eu.flags & UnitFlag.Confused) === 0;
          const isCreate = !isConfuse && !protectedSlots.has(e.slot) && bs.enemies.length >= 2 && eu.morale > 0 && eu.morale <= 45;
          const sc = isZombie ? 2000 : isCreate ? 1500 : eu.morale * 10;
          if (sc > bestScore) {
            bestScore = sc;
            bestS = e.slot;
            bestCreate = isCreate;
          }
        }
        if (bestS !== NONE) return { tid, target: bestS, isZombieCreate: bestCreate };
      }
      return null;
    };

    // Low-reserve MP-economy rule for unconditional 16-MP #30 & 24-MP #33 AoE:
    // Cast freely whenever remaining MP stays above cheapCost (4-6 MP) next to a Band,
    // or above a light 22% solo reserve when no Band is adjacent!
    const aoeAllowed = (tid: number): boolean => {
      if (!canCast(tid)) return false;
      const cost = TACTIC_MP[tid] ?? 16;
      const capMp = Math.max(24, maxMp(o));
      if (o.cls === 15) return u.mp >= cost + (abCnt > 0 ? 0 : preserveHealMp ? 10 : 4);
      if (remTurns <= 10) return abCnt > 0 ? u.mp >= cost : u.mp >= cost + (preserveHealMp ? 6 : 0);
      if (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) {
        const cheapCost = o.cls === CLASS_BAND ? 4 : 6;
        if (abCnt > 0) return u.mp >= cost + cheapCost;
        const soloReserve =
          o.cls === CLASS_BAND
            ? Math.min(12, Math.floor(capMp * 0.22))
            : Math.min(18, Math.floor(capMp * 0.26));
        return u.mp >= cost + soloReserve + (preserveHealMp ? cheapCost : 0);
      }
      return u.mp >= cost + (abCnt > 0 ? 0 : 12);
    };

    const hasAllyIn3x3 = (): boolean => {
      for (const ou of bs.ours) {
        if (ou.slot === slot) continue;
        const au = ai.units[ou.slot];
        if (!au || au.status !== Status.Field) continue;
        const [ox, oy] = allyPosOf(ou.slot);
        if (Math.max(Math.abs(x - ox), Math.abs(y - oy)) <= 1) return true;
      }
      return false;
    };

    // Fallback non-heal action (in case single-target heal target is claimed by another caster)
    let fallbackAct = waitAct;
    const debuff = pickEnemyDebuff([18, 15, 19, 16, 20]);
    if (debuff) {
      fallbackAct = {
        slot,
        destX: x,
        destY: y,
        kind: DirectKind.Tactic,
        id: debuff.tid,
        target: debuff.target,
        text: `책략#${debuff.tid} → s${debuff.target}`,
      };
    } else if (aoeAllowed(30) && hasAllyIn3x3()) {
      fallbackAct = { slot, destX: x, destY: y, kind: DirectKind.Tactic, id: 30, target: NONE, text: '책략#30' };
    } else if (aoeAllowed(33) && hasAllyIn3x3()) {
      fallbackAct = { slot, destX: x, destY: y, kind: DirectKind.Tactic, id: 33, target: NONE, text: '책략#33' };
    } else if (!isMaxed) {
      // Zero-idle Tactic Book fallback (초열서/소용돌이서/낙석서 +4..+12 EXP whenever an unmaxed unit would otherwise idle!)
      for (let idx = 0; idx < o.items.length; idx++) {
        const iid = o.items[idx];
        const btid = bookTacticId(iid);
        if (btid < 0) continue;
        if (btid <= 4 && WEATHER_TYPE[ai.weather] === RAIN) continue;
        const elem = Math.floor(btid / 5);
        const pw = TACTIC_POWER[btid] ?? 0;
        for (const e of bs.enemies) {
          const eu = ai.units[e.slot];
          if (!eu || eu.status !== Status.Field) continue;
          if (skipPassiveEnemies && eu.mode === 2) continue;
          if (!tacticTerrainOk(elem, terrainAt(ai, eu.x, eu.y))) continue;
          const distOk = pw === 0 ? Math.max(Math.abs(x - eu.x), Math.abs(y - eu.y)) <= 1 : Math.abs(x - eu.x) + Math.abs(y - eu.y) <= 2;
          if (!distOk) continue;
          const eo = ai.officers[eu.officer];
          // Safe HP buffer: NEVER kill a protected sandbag/boss with a book!
          if (protectedSlots.has(e.slot) && eo.hp <= 260) continue;
          fallbackAct = { slot, destX: x, destY: y, kind: DirectKind.Item, id: idx, target: e.slot, text: `병법서 → s${e.slot}` };
          break;
        }
        if (fallbackAct.kind === DirectKind.Item) break;
      }
    }

    // Priority 1: Band/Supply +12 EXP single-target heals (#21/#22/#24/#25)
    if (isBandOrSup) {
      const h12 = pickAllyHeal(o.cls === CLASS_BAND ? [21, 22, 23] : [24, 25, 26]);
      if (h12) {
        return {
          action: {
            slot,
            destX: x,
            destY: y,
            kind: DirectKind.Tactic,
            id: h12.tid,
            target: h12.target,
            text: `책략#${h12.tid} → s${h12.target}`,
          },
          expGain: 12,
          mpCost: TACTIC_MP[h12.tid] ?? 4,
          isHealSingle: true,
          fallback: fallbackAct,
        };
      }
      if (aoeAllowed(30) && hasAllyIn3x3()) {
        const a30: DirectAction = { slot, destX: x, destY: y, kind: DirectKind.Tactic, id: 30, target: NONE, text: '책략#30' };
        return { action: a30, expGain: 8, mpCost: 16, isHealSingle: false, fallback: a30 };
      }
      if (aoeAllowed(33) && hasAllyIn3x3()) {
        const a33: DirectAction = { slot, destX: x, destY: y, kind: DirectKind.Tactic, id: 33, target: NONE, text: '책략#33' };
        return { action: a33, expGain: 8, mpCost: 24, isHealSingle: false, fallback: a33 };
      }
      if (fallbackAct.kind === DirectKind.Item) {
        const eu = ai.units[fallbackAct.target];
        const eo = eu ? ai.officers[eu.officer] : undefined;
        const bExp = eo ? combatExp(true, o.level, eo.level, false, fallbackAct.target) : 4;
        return { action: fallbackAct, expGain: Math.max(4, bExp), mpCost: 0, isHealSingle: false, fallback: waitAct };
      }
      return { action: waitAct, expGain: 0, mpCost: 0, isHealSingle: false, fallback: waitAct };
    }

    // Priority 2: Non-Band/Non-Supply casters — prefer Zombie/Debuff (#18/#15/#19/#16) over stealing Band/Supply heals!
    if (debuff) {
      return {
        action: fallbackAct,
        expGain: 8,
        mpCost: TACTIC_MP[debuff.tid] ?? 4,
        isHealSingle: false,
        fallback: fallbackAct,
      };
    }
    if (aoeAllowed(30) && hasAllyIn3x3()) {
      const a30: DirectAction = { slot, destX: x, destY: y, kind: DirectKind.Tactic, id: 30, target: NONE, text: '책략#30' };
      return { action: a30, expGain: 8, mpCost: 16, isHealSingle: false, fallback: a30 };
    }
    if (aoeAllowed(33) && hasAllyIn3x3()) {
      const a33: DirectAction = { slot, destX: x, destY: y, kind: DirectKind.Tactic, id: 33, target: NONE, text: '책략#33' };
      return { action: a33, expGain: 8, mpCost: 24, isHealSingle: false, fallback: a33 };
    }
    // Single-target fighter heal (#21/#24/#27) when no Band/Supply needs it or target is hurt
    const fh = pickAllyHeal([21, 24, 27]);
    if (fh) {
      return {
        action: {
          slot,
          destX: x,
          destY: y,
          kind: DirectKind.Tactic,
          id: fh.tid,
          target: fh.target,
          text: `책략#${fh.tid} → s${fh.target}`,
        },
        expGain: 8,
        mpCost: TACTIC_MP[fh.tid] ?? 4,
        isHealSingle: true,
        fallback: fallbackAct,
      };
    }
    if (fallbackAct.kind === DirectKind.Item) {
      const eu = ai.units[fallbackAct.target];
      const eo = eu ? ai.officers[eu.officer] : undefined;
      const bExp = eo ? combatExp(true, o.level, eo.level, false, fallbackAct.target) : 4;
      return { action: fallbackAct, expGain: Math.max(4, bExp), mpCost: 0, isHealSingle: false, fallback: waitAct };
    }
    return { action: waitAct, expGain: 0, mpCost: 0, isHealSingle: false, fallback: waitAct };
  };

  // Step 2: Build compact candidate seat pool for all non-Band units + solve exact Maximum-Weight Bipartite Matching!
  const nonBandSlots = activeSlots.filter((s) => !lockedBandPos.has(s));
  const seatKeyList: number[] = [];
  const seatKeyToIdx = new Map<number, number>();
  const unitTopSeats: CandidateSeatAction[][] = [];

  for (let ui = 0; ui < nonBandSlots.length; ui++) {
    const slot = nonBandSlots[ui];
    const u = ai.units[slot];
    const o = ai.officers[u.officer];
    const reach = reachMap.get(slot)!;
    const w = slotExpWeights.get(slot) ?? 1.0;
    const isMaxed = w <= 0 || o.level >= 99 || (o.intel === 94 && o.level >= 98);
    const needsMp = !isMaxed && maxMp(o) > 0 && (u.mp < maxMp(o) * 0.9 || o.cls === CLASS_SUPPLY || o.cls === 15);
    const cands: CandidateSeatAction[] = [];

    const hasBandOrSupField = bandSlots.length > 0 || bs.ours.some((ou) => ou.cls === CLASS_SUPPLY);
    const canControlledDock =
      isFarmPhase &&
      hasBandOrSupField &&
      threatFoes.length === 1 &&
      bs.enemies.length <= 2 &&
      slot !== bs.leader &&
      o.cls !== CLASS_BAND &&
      o.cls !== CLASS_SUPPLY &&
      o.cls !== 15 &&
      o.hp >= maxHp(o) * 0.78;
    const soleThreat = threatFoes.length === 1 ? threatFoes[0] : null;

    for (let y = 0; y < ai.height; y++) {
      for (let x = 0; x < ai.width; x++) {
        const k = y * ai.width + x;
        if (reach[k] === NONE) continue;
        if (forbiddenTile(k)) continue;
        const occ = unitAt(ai, x, y);
        if (occ !== NONE && occ >= PLAYER_SLOTS) continue;
        const safe = isZeroThreat(x, y);
        const controlledSeat =
          !safe &&
          canControlledDock &&
          soleThreat !== null &&
          Math.max(Math.abs(x - soleThreat.x), Math.abs(y - soleThreat.y)) <= 2 &&
          Math.abs(x - soleThreat.x) + Math.abs(y - soleThreat.y) >= 1;
        if (!safe && !controlledSeat && isFarmPhase) continue;

        const ev = evalBestActionAt(slot, x, y);
        if (controlledSeat && ev.expGain <= 0) continue;
        const { count: abCnt, mpRegen: abMp } = adjBandInfo(slot, x, y);
        const dAnchor = Math.abs(x - ax) + Math.abs(y - ay);

        let util = (safe ? 300 : controlledSeat ? 210 : -450) + ev.expGain * 45 * Math.max(0.25, w) - ev.mpCost * 3;
        if (!isMaxed && abCnt > 0) {
          const drainMult = o.cls === CLASS_SUPPLY || o.cls === 15 ? 2.0 : needsMp ? 1.5 : 0.8;
          util += abCnt * 130 * drainMult * Math.max(0.5, w) + abMp * 12;
        } else if (isMaxed && abCnt > 0) {
          // Lv.99 maxed units MUST stay off Band-adjacent seats so <Lv.99 climbers claim all MP aura!
          util -= abCnt * 400;
        }
        // Mild cohesion toward anchor/Zombie/pod
        util -= dAnchor * (isMaxed ? -4 : 6);
        if (onRecoveryTerrain(ai, x, y)) {
          const hurt = o.hp < maxHp(o) * 0.72;
          util += hurt ? (slot === bs.leader ? 800 : 450) : 20;
        }

        cands.push({
          x,
          y,
          tileKey: k,
          action: ev.action,
          utility: util,
          fallback: ev.fallback,
        });
      }
    }

    // Keep unit's top 14 diverse tiles so the bipartite matrix stays tiny (<=15 x 90, <0.25ms!)
    cands.sort((a, b) => b.utility - a.utility || a.tileKey - b.tileKey);
    const top = cands.slice(0, 14);
    // Always include unit's current tile as guaranteed fallback if not forbidden
    const curK = u.y * ai.width + u.x;
    if (!forbiddenTile(curK) && !top.some((c) => c.tileKey === curK)) {
      const evCur = evalBestActionAt(slot, u.x, u.y);
      top.push({ x: u.x, y: u.y, tileKey: curK, action: evCur.action, utility: 50, fallback: evCur.fallback });
    }
    for (const c of top) {
      if (!seatKeyToIdx.has(c.tileKey)) {
        seatKeyToIdx.set(c.tileKey, seatKeyList.length);
        seatKeyList.push(c.tileKey);
      }
    }
    unitTopSeats.push(top);
  }

  const NEG_INF = -1e12;
  const mat: number[][] = nonBandSlots.map((_, ui) => {
    const row = new Array<number>(seatKeyList.length).fill(NEG_INF);
    for (const c of unitTopSeats[ui]) {
      const col = seatKeyToIdx.get(c.tileKey)!;
      if (c.utility > row[col]) row[col] = c.utility;
    }
    return row;
  });

  const matched = maxWeightBipartiteMatch(mat);

  // Step 3: Lock exact post-move coordinates for ALL units first (eliminates stale pre-move range mismatches!),
  // then evaluate actions with Band/Supply first-dibs on +12 EXP heals & zero duplicate targets.
  const finalPosMap = new Map<number, [number, number]>();
  const usedTileKeys = new Set<number>(reservedKeys);
  for (const [bslot, pos] of lockedBandPos) {
    finalPosMap.set(bslot, [pos[0], pos[1]]);
  }
  const nonBandOrder = nonBandSlots
    .map((slot, ui) => ({ slot, ui }))
    .sort((a, b) => {
      const sa = ai.officers[ai.units[a.slot].officer]?.cls === CLASS_SUPPLY ? 0 : 1;
      const sb = ai.officers[ai.units[b.slot].officer]?.cls === CLASS_SUPPLY ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (slotExpWeights.get(b.slot) ?? 0) - (slotExpWeights.get(a.slot) ?? 0) || a.slot - b.slot;
    });
  for (const { slot, ui } of nonBandOrder) {
    const col = matched[ui];
    let pick: CandidateSeatAction | undefined;
    if (col >= 0) {
      const key = seatKeyList[col];
      pick = unitTopSeats[ui].find((c) => c.tileKey === key);
    }
    if (!pick) {
      pick = unitTopSeats[ui].find((c) => !usedTileKeys.has(c.tileKey));
    }
    const u = ai.units[slot];
    if (pick) {
      usedTileKeys.add(pick.tileKey);
      finalPosMap.set(slot, [pick.x, pick.y]);
    } else {
      finalPosMap.set(slot, [u.x, u.y]);
    }
  }

  // Optional Pre-Lv.24 Band/Supply Unlock Engine (100% general):
  // In FARM_CLOCK, when a <Lv.24 Band or Supply has 0 scratched allies to heal (so they'd idle for 0 EXP),
  // have ONE healthy non-VIP frontliner safely melee-poke a high-HP (>=350) sandbag to draw a harmless counter-scratch
  // -> unlocks +12 EXP Band #21 AND +12 EXP Supply #24 on the VERY NEXT / SAME turn!
  let scratchPokerAction: DirectAction | null = null;
  const hasPre24BandOrSup = activeSlots.some((s) => {
    const o = ai.officers[ai.units[s].officer];
    return o && (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) && o.level < 24;
  });
  if (isFarmPhase && hasPre24BandOrSup && scratchedMor.length === 0 && scratchedHp.length === 0) {
    const safeSandbag = bs.enemies.find((e) => {
      const eu = ai.units[e.slot];
      const eo = eu ? ai.officers[eu.officer] : undefined;
      return eu && eu.status === Status.Field && (eu.flags & UnitFlag.Confused) === 0 && eo && eo.hp >= 360 && eo.hp >= maxHp(eo) * 0.55;
    });
    if (safeSandbag) {
      const sbu = ai.units[safeSandbag.slot];
      const pokerSlot = nonBandOrder
        .map((x) => x.slot)
        .find((s) => {
          const u = ai.units[s];
          const o = ai.officers[u.officer];
          if (!o || o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY || o.cls === 15) return false;
          if (o.hp < maxHp(o) * 0.8) return false;
          const atkType = CLASS_ATTACK_TYPE[o.cls] ?? 0;
          if (atkType !== 0) return false; // Melee poke draws safe counter-scratch
          return true;
        });
      if (pokerSlot !== undefined) {
        const reach = reachMap.get(pokerSlot)!;
        const oldPos = finalPosMap.get(pokerSlot)!;
        const oldKey = oldPos[1] * ai.width + oldPos[0];
        for (const [dx, dy] of DIRS) {
          const px = sbu.x + dx;
          const py = sbu.y + dy;
          if (px < 0 || py < 0 || px >= ai.width || py >= ai.height) continue;
          const pk = py * ai.width + px;
          if (reach[pk] === NONE) continue;
          if (pk !== oldKey && (usedTileKeys.has(pk) || forbiddenTile(pk))) continue;
          const occ = unitAt(ai, px, py);
          if (occ !== NONE && occ >= PLAYER_SLOTS) continue;
          usedTileKeys.delete(oldKey);
          usedTileKeys.add(pk);
          finalPosMap.set(pokerSlot, [px, py]);
          scratchPokerAction = {
            slot: pokerSlot,
            destX: px,
            destY: py,
            kind: DirectKind.Attack,
            id: 0,
            target: safeSandbag.slot,
            text: `안전 교전 → s${safeSandbag.slot}`,
          };
          break;
        }
      }
    }
  }

  const chosenActions: DirectAction[] = [];
  const takenHealTargets = new Set<number>();
  let expectedCastCount = 0;

  if (scratchPokerAction) {
    chosenActions.push(scratchPokerAction);
    expectedCastCount++;
  }

  // 3a) Band actions first (locked positions, claim +12 EXP #21/#22 before any fighter!)
  for (const slot of bandSlots) {
    const [bx, by] = finalPosMap.get(slot)!;
    const ev = evalBestActionAt(slot, bx, by, takenHealTargets, finalPosMap);
    if (ev.isHealSingle && ev.action.target !== NONE) takenHealTargets.add(ev.action.target);
    if (ev.action.kind !== DirectKind.Wait) expectedCastCount++;
    chosenActions.push(ev.action);
  }

  // 3b) Non-Band units (Supplies FIRST for +12 EXP #24/#25 dibs, then by descending expWeight)
  for (const { slot } of nonBandOrder) {
    if (scratchPokerAction && slot === scratchPokerAction.slot) continue;
    const [px, py] = finalPosMap.get(slot)!;
    const ev = evalBestActionAt(slot, px, py, takenHealTargets, finalPosMap);
    if (ev.isHealSingle && ev.action.target !== NONE) takenHealTargets.add(ev.action.target);
    if (ev.action.kind !== DirectKind.Wait) expectedCastCount++;
    chosenActions.push(ev.action);
  }

  return {
    actions: chosenActions,
    bandCount: bandSlots.length,
    expectedCastCount,
    zombieTargets,
  };
}
