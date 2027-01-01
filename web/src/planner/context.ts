// Working-state simulation adapters, threat maps, pathfinding, and BattleContext construction.

import { computeReachGrid } from '../direct';
import { createAiState, onRecoveryTerrain, type AiState } from '../engine/battle/ai';
import { healingItemSpec, type CombatState } from '../engine/battle/combat';
import { floodMove, neighbour, rangeOffsetsFor, rebuildUnitMap, sideOf, terrainAt, unitAt, type Field } from '../engine/battle/hex';
import {
  Rng,
  attackPower,
  castableTactics,
  defencePower,
  healKind,
  maxHp,
  maxMp,
  movePoints,
  physicalDamage,
  regenerate,
  setMorale,
  tacticTerrainOk,
  type ItemLookup,
} from '../engine/battle/rules';
import {
  AiMode,
  CLASS_ATTACK_TYPE,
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
  TERRAIN_FOREST,
  UNIT_SLOTS,
  UnitFlag,
  WEATHER_TYPE,
  moveCost,
  type Officer,
  type Unit,
} from '../engine/battle/types';
import type { BattleState, BattleUnit } from '../commander';
import {
  manhattan,
  tdiv,
  u16,
  type ActiveDuel,
  type BattleContext,
  type DirectPlanOptions,
  type ThreatInfo,
  type ThreatMaps,
  type TreasureTarget,
  type WorkingState,
} from './types';

// ============================================================================
// 1. Exact Engine Helpers & State Builders
// ============================================================================

/** Deterministic expected tactic damage (without random roll) for planning. */
export function expectedTacticDamage(
  caster: Officer,
  target: Officer,
  element: number,
  power: number,
  targetTerrain: number,
  weather: number,
  kind: 2 | 3,
): { dmg: number; hitChance: number } {
  if (element === 0 && WEATHER_TYPE[weather] === RAIN) return { dmg: 0, hitChance: 0 };
  if (!tacticTerrainOk(element, targetTerrain)) return { dmg: 0, hitChance: 0 };
  const pc = caster.intel + tdiv(caster.level * caster.intel, 100);
  let pt = tdiv(target.intel + tdiv(target.level * target.intel, 100), 4);
  const base = (power * 4 + element + 2) * 100;
  const bonus = kind === 2 ? (tdiv(caster.level * caster.intel, 50) + caster.intel) * 2 : 0;
  let dmg = u16(bonus - tdiv(target.level * target.intel, 50) - target.intel + base);
  const resists = target.cls === 12 || target.cls === 15 || target.cls === 18;
  if (resists) {
    pt *= 2;
    dmg = Math.trunc(dmg / 2);
  }
  if ((element === 0 && targetTerrain === TERRAIN_FOREST) || (element === 1 && WEATHER_TYPE[weather] === RAIN)) {
    dmg += Math.trunc(dmg / 4);
  }
  dmg = Math.min(dmg, target.hp);
  const hitChance = kind === 3 ? 1 : pc > 0 ? Math.max(0, Math.min(1, (pc - 1 - pt) / pc)) : 0;
  return { dmg, hitChance };
}

/** Builds a clean headless Field + AiState + CombatState from BattleState + terrain. */
export function buildWorkingState(
  bs: BattleState,
  terrain: Uint8Array,
  items: ItemLookup,
  seed = 12345,
): WorkingState {
  const width = bs.width;
  const height = bs.height;
  const units: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, slot) => ({
    officer: 0,
    slot,
    x: 0,
    y: 0,
    target: NONE,
    tx: 0,
    ty: 0,
    order: NONE,
    status: Status.Empty,
    flags: 0,
    mode: AiMode.AttackNearest,
    morale: 80,
    mp: 0,
  }));
  const officers: Officer[] = [];
  const officerIds: number[] = [];
  const officerNames: string[] = [];
  const idToLocal = new Map<number, number>();
  const addOfficer = (bu: BattleUnit): number => {
    const existing = idToLocal.get(bu.officer);
    if (existing !== undefined) return existing;
    const idx = officers.length;
    idToLocal.set(bu.officer, idx);
    officerIds.push(bu.officer);
    officerNames.push(bu.name);
    officers.push({
      lead: bu.lead ?? 70,
      force: bu.force ?? 70,
      intel: bu.intel ?? 70,
      hp: bu.troops,
      cls: bu.cls,
      level: bu.level,
      exp: bu.exp,
      items: bu.items ? bu.items.slice(0, 8) : new Array(8).fill(NONE),
    });
    return idx;
  };
  const controllable = new Set<number>(bs.ours.map((u) => u.slot));
  for (const bu of bs.bySlot.values()) {
    const oid = addOfficer(bu);
    units[bu.slot] = {
      officer: oid,
      slot: bu.slot,
      x: bu.x,
      y: bu.y,
      target: bu.target,
      tx: bu.tx,
      ty: bu.ty,
      order: NONE,
      status: Status.Field,
      flags: bu.flags,
      mode: bu.mode,
      morale: bu.morale,
      mp: bu.mp,
    };
  }
  if (bs.reserves) {
    for (const bu of bs.reserves) {
      if (bu.slot >= UNIT_SLOTS || units[bu.slot].status !== Status.Empty) continue;
      const oid = addOfficer(bu);
      units[bu.slot] = {
        officer: oid,
        slot: bu.slot,
        x: bu.x,
        y: bu.y,
        target: bu.target,
        tx: bu.tx,
        ty: bu.ty,
        order: NONE,
        status: Status.Reserve,
        flags: bu.flags,
        mode: bu.mode,
        morale: bu.morale,
        mp: bu.mp,
      };
    }
  }
  const field: Field = {
    width,
    height,
    terrain,
    units,
    officers,
    unitAt: new Uint8Array(width * height).fill(NONE),
  };
  rebuildUnitMap(field);
  const rng = new Rng(seed);
  const weather = bs.weather ?? 0;
  const ai = createAiState(field, rng, items, bs.learnTable, weather);
  const cs: CombatState = {
    ...field,
    rng,
    items,
    weather,
    closeup: bs.closeup ?? true,
    officerIds,
  };
  return { field, ai, cs, controllable, officerNames };
}

export function cloneWorkingState(src: WorkingState, seed: number): WorkingState {
  const units = src.field.units.map((u) => ({ ...u }));
  const officers = src.field.officers.map((o) => ({ ...o, items: o.items.slice() }));
  const field: Field = {
    width: src.field.width,
    height: src.field.height,
    terrain: src.field.terrain,
    units,
    officers,
    unitAt: src.field.unitAt.slice(),
  };
  const rng = new Rng(seed);
  const ai = createAiState(field, rng, src.ai.items, src.ai.learn, src.ai.weather);
  const cs: CombatState = {
    ...field,
    rng,
    items: src.cs.items,
    weather: src.cs.weather,
    closeup: src.cs.closeup,
    officerIds: src.cs.officerIds,
  };
  return {
    field,
    ai,
    cs,
    controllable: src.controllable,
    officerNames: src.officerNames,
  };
}

export function getAliveEnemies(ai: AiState): number[] {
  const out: number[] = [];
  for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
    if (ai.units[s].status === Status.Field) out.push(s);
  }
  return out;
}

export function getActableOurs(ai: AiState, controllable: ReadonlySet<number>): number[] {
  const out: number[] = [];
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (
      controllable.has(s) &&
      ai.units[s].status === Status.Field &&
      !(ai.units[s].flags & (UnitFlag.Acted | UnitFlag.Confused | UnitFlag.Scripted))
    ) {
      out.push(s);
    }
  }
  return out;
}

let threatScratchGrid = new Uint8Array(1024);

const ZERO_THREAT = Object.freeze({
  totalDmg: 0,
  maxSingleHit: 0,
  attackers: 0,
  hasControlTactic: false,
});

/** Computes worst-case incoming enemy attack & tactic reach at every map cell. */
export function computeEnemyThreatMaps(ai: AiState, enemySlots: number[]): ThreatMaps {
  const W = ai.width;
  const H = ai.height;
  const N = W * H;
  if (threatScratchGrid.length < N) threatScratchGrid = new Uint8Array(N);
  const grid = threatScratchGrid;
  const uAt = ai.unitAt;
  const terr = ai.terrain;
  const enemyReach = new Map<number, ThreatInfo>();
  const cellEnemyCount = new Uint8Array(N);

  for (const es of enemySlots) {
    const eu = ai.units[es];
    if (eu.status !== Status.Field || (eu.flags & UnitFlag.Confused)) continue;
    const eo = ai.officers[eu.officer];
    const atkCells = new Uint8Array(N);
    const mp = eu.mode === AiMode.Hold ? 0 : movePoints(eo, ai.items);
    floodMove(ai, eu, [eu.x, eu.y], grid, { flags: 0, maxCost: mp });

    const rt = CLASS_RANGE[eo.cls];
    const castable = castableTactics(eo, eu.mp, ai.learn);
    const elemPower = [-1, -1, -1];
    const elemAoe = [false, false, false];
    let bestTacDmg = 0;
    let maxCtrlPower = -1;
    let hasElem = false;
    for (const t of castable) {
      if (t <= 14) {
        const e = tdiv(t, 5);
        if (e === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
        const p = TACTIC_POWER[t];
        if (p > elemPower[e]) elemPower[e] = p;
        if (t % 5 >= 3) elemAoe[e] = true;
        hasElem = true;
        const d = (p * 4 + e + 2) * 100 + (tdiv(eo.level * eo.intel, 50) + eo.intel) * 2;
        if (d > bestTacDmg) bestTacDmg = d;
      } else if (t <= 20) {
        const p = TACTIC_POWER[t];
        if (p > maxCtrlPower) maxCtrlPower = p;
      }
    }

    const rtOffs = rt !== NONE ? rangeOffsetsFor(rt, false) : null;
    const elemOffs: (Int8Array | null)[] = [
      elemPower[0] >= 0 ? rangeOffsetsFor(elemPower[0] | 0x80, false) : null,
      elemPower[1] >= 0 ? rangeOffsetsFor(elemPower[1] | 0x80, false) : null,
      elemPower[2] >= 0 ? rangeOffsetsFor(elemPower[2] | 0x80, false) : null,
    ];
    const ctrlOffs = maxCtrlPower >= 0 ? rangeOffsetsFor(maxCtrlPower | 0x80, false) : null;

    const minY = eu.y - mp > 0 ? eu.y - mp : 0;
    const maxY = eu.y + mp < H ? eu.y + mp : H - 1;
    const minX = eu.x - mp > 0 ? eu.x - mp : 0;
    const maxX = eu.x + mp < W ? eu.x + mp : W - 1;

    for (let y = minY; y <= maxY; y++) {
      const row = y * W;
      for (let x = minX; x <= maxX; x++) {
        const idx = row + x;
        if (grid[idx] === NONE) continue;
        const occ = uAt[idx];
        if (occ !== NONE && occ !== es) continue;
        if (rtOffs) {
          for (let k = 0; k < rtOffs.length; k += 2) {
            const cx = x + rtOffs[k];
            const cy = y + rtOffs[k + 1];
            if (cx >= 0 && cy >= 0 && cx < W && cy < H) atkCells[cy * W + cx] |= 1;
          }
        }
        if (hasElem) {
          for (let e = 0; e < 3; e++) {
            const eoOffs = elemOffs[e];
            if (!eoOffs) continue;
            const aoe = elemAoe[e];
            for (let k = 0; k < eoOffs.length; k += 2) {
              const cx = x + eoOffs[k];
              const cy = y + eoOffs[k + 1];
              if (cx < 0 || cy < 0 || cx >= W || cy >= H) continue;
              const cIdx = cy * W + cx;
              if (tacticTerrainOk(e, terr[cIdx])) {
                atkCells[cIdx] |= 2;
                if (aoe) {
                  if (cy > 0 && tacticTerrainOk(e, terr[cIdx - W])) atkCells[cIdx - W] |= 2;
                  if (cx + 1 < W && tacticTerrainOk(e, terr[cIdx + 1])) atkCells[cIdx + 1] |= 2;
                  if (cy + 1 < H && tacticTerrainOk(e, terr[cIdx + W])) atkCells[cIdx + W] |= 2;
                  if (cx > 0 && tacticTerrainOk(e, terr[cIdx - 1])) atkCells[cIdx - 1] |= 2;
                }
              }
            }
          }
        }
        if (ctrlOffs) {
          for (let k = 0; k < ctrlOffs.length; k += 2) {
            const cx = x + ctrlOffs[k];
            const cy = y + ctrlOffs[k + 1];
            if (cx >= 0 && cy >= 0 && cx < W && cy < H) atkCells[cy * W + cx] |= 4;
          }
        }
      }
    }

    // Max range radius is 3 (+1 for AoE cardinal splash = 4).
    const pad = mp + 4;
    const cMinY = eu.y - pad > 0 ? eu.y - pad : 0;
    const cMaxY = eu.y + pad < H ? eu.y + pad : H - 1;
    const cMinX = eu.x - pad > 0 ? eu.x - pad : 0;
    const cMaxX = eu.x + pad < W ? eu.x + pad : W - 1;
    for (let y = cMinY; y <= cMaxY; y++) {
      const row = y * W;
      for (let x = cMinX; x <= cMaxX; x++) {
        const i = row + x;
        if (atkCells[i]) cellEnemyCount[i]++;
      }
    }

    const maxPhysAtk = attackPower(eo, eu.morale, ai.items);
    enemyReach.set(es, { atkCells, maxPhysAtk, cls: eo.cls, intel: eo.intel, level: eo.level, maxTacDmg: bestTacDmg });
  }
  return { enemyReach, cellEnemyCount };
}

export function cellIncomingThreat(
  ai: AiState,
  u: Unit,
  o: Officer,
  x: number,
  y: number,
  enemyReach: Map<number, ThreatInfo>,
  ignoreSlots?: ReadonlySet<number>,
  cellEnemyCount?: Uint8Array,
): { totalDmg: number; maxSingleHit: number; attackers: number; hasControlTactic: boolean } {
  const idx = y * ai.width + x;
  if (cellEnemyCount && cellEnemyCount[idx] === 0) return ZERO_THREAT;
  const terr = ai.terrain[idx];
  const def = defencePower(o, u.morale, ai.items);
  let totalDmg = 0;
  let maxSingleHit = 0;
  let attackers = 0;
  let hasControlTactic = false;

  for (const [es, info] of enemyReach) {
    if (ignoreSlots?.has(es)) continue;
    const eu = ai.units[es];
    if (eu.status !== Status.Field) continue;
    const mask = info.atkCells[idx];
    if (!mask) continue;
    if (mask & 4) hasControlTactic = true;
    if (!(mask & 3)) continue;
    let phys = 0;
    let tac = 0;
    if (mask & 1) {
      phys = physicalDamage({
        attack: info.maxPhysAtk,
        defence: def,
        attackerClass: info.cls,
        defenderClass: o.cls,
        defenderTerrain: terr,
        defenderHp: 9999,
        counter: false,
      });
    }
    if (mask & 2) {
      const resistDiv = o.cls === 12 || o.cls === 15 || o.cls === 18 ? 2 : 1;
      tac = Math.max(0, Math.trunc((info.maxTacDmg - tdiv(o.level * o.intel, 50) - o.intel) / resistDiv));
    }
    const best = phys >= tac ? phys : tac;
    if (best > 0) {
      totalDmg += best;
      if (best > maxSingleHit) maxSingleHit = best;
      attackers++;
    }
  }
  return { totalDmg, maxSingleHit, attackers, hasControlTactic };
}

const distBuckets: number[][] = Array.from({ length: 32 }, () => []);

/** Exact moveType-weighted Dijkstra distance map (respects rivers, bridges, castle walls). */
export function distanceMapTo(
  ai: AiState,
  goals: readonly [number, number][],
  uOrMoveType: Unit | number,
  ignoreImpassable = false,
  extraCost?: Uint8Array,
): Uint16Array {
  const W = ai.width;
  const H = ai.height;
  const terr = ai.terrain;
  const dist = new Uint16Array(W * H).fill(0xffff);
  const moveType =
    typeof uOrMoveType === 'number'
      ? uOrMoveType
      : CLASS_MOVE_TYPE[ai.officers[uOrMoveType.officer]?.cls ?? 0] ?? 0;

  for (let i = 0; i < 32; i++) distBuckets[i].length = 0;
  let activeCount = 0;
  for (const [gx, gy] of goals) {
    if (gx < 0 || gy < 0 || gx >= W || gy >= H) continue;
    const gi = gy * W + gx;
    if (dist[gi] === 0) continue;
    dist[gi] = 0;
    distBuckets[0].push(gi);
    activeCount++;
  }
  let curCost = 0;
  while (activeCount > 0 && curCost < 600) {
    const b = distBuckets[curCost & 31];
    while (b.length > 0) {
      const ci = b.pop()!;
      activeCount--;
      if (dist[ci] !== curCost) continue;
      if (!ignoreImpassable && curCost > 0 && moveCost(moveType, terr[ci]) >= 100) continue;
      const cx = ci % W;
      const cy = (ci - cx) / W;
      // N, E, S, W inlined without closure allocation
      if (cy > 0) {
        const ni = ci - W;
        const mc = moveCost(moveType, terr[ni]);
        if (ignoreImpassable || mc < 100) {
          const baseEdge = mc >= 100 ? 4 : mc < 1 ? 1 : mc > 6 ? 6 : mc;
          const nd = curCost + (extraCost ? Math.min(30, baseEdge + extraCost[ni]) : baseEdge);
          if (nd < dist[ni]) {
            dist[ni] = nd;
            distBuckets[nd & 31].push(ni);
            activeCount++;
          }
        }
      }
      if (cx + 1 < W) {
        const ni = ci + 1;
        const mc = moveCost(moveType, terr[ni]);
        if (ignoreImpassable || mc < 100) {
          const baseEdge = mc >= 100 ? 4 : mc < 1 ? 1 : mc > 6 ? 6 : mc;
          const nd = curCost + (extraCost ? Math.min(30, baseEdge + extraCost[ni]) : baseEdge);
          if (nd < dist[ni]) {
            dist[ni] = nd;
            distBuckets[nd & 31].push(ni);
            activeCount++;
          }
        }
      }
      if (cy + 1 < H) {
        const ni = ci + W;
        const mc = moveCost(moveType, terr[ni]);
        if (ignoreImpassable || mc < 100) {
          const baseEdge = mc >= 100 ? 4 : mc < 1 ? 1 : mc > 6 ? 6 : mc;
          const nd = curCost + (extraCost ? Math.min(30, baseEdge + extraCost[ni]) : baseEdge);
          if (nd < dist[ni]) {
            dist[ni] = nd;
            distBuckets[nd & 31].push(ni);
            activeCount++;
          }
        }
      }
      if (cx > 0) {
        const ni = ci - 1;
        const mc = moveCost(moveType, terr[ni]);
        if (ignoreImpassable || mc < 100) {
          const baseEdge = mc >= 100 ? 4 : mc < 1 ? 1 : mc > 6 ? 6 : mc;
          const nd = curCost + (extraCost ? Math.min(30, baseEdge + extraCost[ni]) : baseEdge);
          if (nd < dist[ni]) {
            dist[ni] = nd;
            distBuckets[nd & 31].push(ni);
            activeCount++;
          }
        }
      }
    }
    curCost++;
  }
  return dist;
}

export function reachableTilesFromGrid(ai: AiState, slot: number, grid: Uint8Array): [number, number][] {
  const u = ai.units[slot];
  if (u.status !== Status.Field) return [];
  const out: [number, number][] = [[u.x, u.y]];
  const W = ai.width;
  const H = ai.height;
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
      if (grid[idx] !== NONE && uAt[idx] === NONE) {
        out.push([x, y]);
      }
    }
  }
  return out;
}

export function reachableTiles(ai: AiState, slot: number): [number, number][] {
  const u = ai.units[slot];
  if (u.status !== Status.Field) return [];
  const grid = computeReachGrid(ai, slot);
  return reachableTilesFromGrid(ai, slot, grid);
}

/** Computes officer EXP priority weight (general, level & class based, zero hardcoded IDs). */
export function computeExpWeights(
  bs: BattleState,
  priorityOfficers?: readonly number[],
  cohortOfficers?: ReadonlySet<number>,
  duelAllySlots?: ReadonlySet<number>,
  officerExpWeights?: ReadonlyMap<number, number>,
): Map<number, number> {
  const levels = bs.ours.filter((u) => u.level < 99).map((u) => u.level);
  const avgLv = levels.length ? levels.reduce((a, b) => a + b, 0) / levels.length : 1;
  const maxLv = levels.length ? Math.max(...levels) : 1;
  const maxEnemyLv = bs.enemies.reduce((m, e) => Math.max(m, e.level), 1);
  const earlyGrowth = avgLv < 5.5 && maxLv < 8;
  const defaultPrio =
    priorityOfficers ??
    bs.ours
      .filter((u) => u.level < 99 && !(u.intel === 94 && u.level >= 98))
      .sort((a, b) => {
        const aSup = (a.cls === CLASS_BAND || a.cls === CLASS_SUPPLY) && a.level < 24 ? 1 : 0;
        const bSup = (b.cls === CLASS_BAND || b.cls === CLASS_SUPPLY) && b.level < 24 ? 1 : 0;
        if (aSup !== bSup) return bSup - aSup;
        return earlyGrowth ? a.level - b.level : b.level - a.level;
      })
      .slice(0, 4)
      .map((u) => u.officer);
  const prio = new Set(defaultPrio);
  const out = new Map<number, number>();
  // Identify primary & secondary combat hyper-carries dynamically by stats (force+lead+intel/4)
  const carryCands = bs.ours
    .filter((u) => u.slot !== bs.leader && u.level < 35 && ((u.force ?? 0) + (u.lead ?? 0) >= 165))
    .sort(
      (a, b) =>
        (b.force ?? 0) + (b.lead ?? 0) + (b.intel ?? 0) * 0.25 -
        ((a.force ?? 0) + (a.lead ?? 0) + (a.intel ?? 0) * 0.25),
    );
  const primaryCarrySlot = carryCands[0]?.slot ?? -1;
  const secondaryCarrySlot = carryCands[1]?.slot ?? -1;
  const earlySnowball = avgLv < 18;
  const primaryLv = primaryCarrySlot >= 0 ? (bs.ours.find((x) => x.slot === primaryCarrySlot)?.level ?? 1) : 1;
  const secondaryLv = secondaryCarrySlot >= 0 ? (bs.ours.find((x) => x.slot === secondaryCarrySlot)?.level ?? 1) : 1;
  const secondaryCatchup = !earlyGrowth && primaryLv >= 8 && secondaryLv < 15 && primaryLv >= secondaryLv + 3;

  // General 6-climber Lv.99 cohort (works identically in Classic Mode without hardcoded IDs!):
  // Leader + Top-2 Elite Martial Carries (force>=90, force>=98 preferred) + #1 Band + #1 Supply + #1 Sorcerer!
  let effCohort: ReadonlySet<number> | null = cohortOfficers && cohortOfficers.size > 0
    ? cohortOfficers
    : (() => {
        const sub99 = bs.ours.filter((u) => u.level < 99 && !(u.intel === 94 && u.level >= 98));
        if (sub99.length <= 6) return null;
        const set = new Set<number>();
        const ldr = sub99.find((u) => u.slot === bs.leader);
        if (ldr) set.add(ldr.officer);
        const topBand = sub99
          .filter((u) => u.cls === CLASS_BAND)
          .sort((a, b) => b.level - a.level || b.exp - a.exp || a.slot - b.slot)[0];
        if (topBand) set.add(topBand.officer);
        const topSup = sub99
          .filter((u) => u.cls === CLASS_SUPPLY)
          .sort((a, b) => b.level - a.level || b.exp - a.exp || a.slot - b.slot)[0];
        if (topSup) set.add(topSup.officer);
        const topSorc = sub99
          .filter((u) => u.cls === 15)
          .sort((a, b) => b.level - a.level || b.exp - a.exp || a.slot - b.slot)[0];
        if (topSorc) set.add(topSorc.officer);
        const martial = sub99
          .filter((u) => !set.has(u.officer) && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && u.cls !== 15)
          .sort((a, b) => {
            const sc = (u: typeof a) =>
              ((u.force ?? 0) >= 98 ? 45 : (u.force ?? 0) >= 95 ? 18 : 0) +
              u.level * 1.4 +
              ((u.force ?? 0) + (u.lead ?? 0)) * 0.2;
            return sc(b) - sc(a) || a.slot - b.slot;
          });
        for (const u of martial) {
          if (set.size >= 6) break;
          set.add(u.officer);
        }
        return set;
      })();

  for (const u of bs.ours) {
    const ledgerW = officerExpWeights?.get(u.officer);
    if (u.level >= 99 || (ledgerW !== undefined && ledgerW <= 0)) {
      out.set(u.slot, 0.04);
      continue;
    }
    if (u.intel === 94 && u.level >= 98) {
      out.set(u.slot, 0.08);
      continue;
    }
    let w = 1.0;
    const isLeader = u.slot === bs.leader;
    const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
    const isEarlyFiller =
      earlySnowball &&
      !isLeader &&
      !isSupport &&
      u.cls !== 15 &&
      u.cls !== 14 &&
      (u.force ?? 0) < 70 &&
      (u.intel ?? 0) < 70;
    if (isEarlyFiller) {
      out.set(u.slot, 0.35);
      continue;
    }
    const primaryPromoted = primaryLv >= 15;
    if (earlySnowball && u.slot === primaryCarrySlot && u.level < 28) {
      w += earlyGrowth ? 3.60 : secondaryCatchup ? 2.25 : u.level < 15 ? 2.65 : 1.55;
    } else if (earlySnowball && u.slot === secondaryCarrySlot && u.level < 22) {
      w += earlyGrowth ? 2.40 : secondaryCatchup ? 3.35 : u.level < 15 ? (primaryPromoted ? 3.15 : 2.35) : 1.40;
    } else if (earlySnowball && (u.force ?? 0) + (u.lead ?? 0) >= 165 && u.level < 18) {
      w += earlyGrowth ? 1.60 : 1.15;
    }
    if (isLeader && (u.level < 28 || u.level < avgLv + 4 || u.level < 99)) {
      if (earlyGrowth) {
        w += 0.45; // Let primary carry pull ahead first in #1-#3, then leader ramps from #4 onward
      } else {
        w += u.level < 12 ? 3.45 : u.level < 16 ? 2.65 : u.level < 28 ? 1.65 : 1.15;
        if (u.level + 6 <= maxLv && u.level < 20) w += 0.75;
      }
    }
    if (isSupport && u.level < 24) {
      w += earlySnowball ? 1.65 : 0.85;
    } else if (isSupport && effCohort?.has(u.officer)) {
      w += 0.95; // Concentrate Band #1 & Supply #1 to Lv.99!
    }
    if (u.cls === 15 && (u.level < 20 || effCohort?.has(u.officer))) w += u.level < 20 ? 1.25 : 0.85;
    if (u.cls === 14 && u.level < 14) w += 0.85;
    if (u.cls >= 3 && u.cls <= 5 && u.level < 12 && (u.intel ?? 0) >= 70) {
      w += 0.55;
    }
    if (prio.has(u.officer) && !(earlyGrowth && isLeader)) w += earlyGrowth ? 0.35 : 0.45;
    if (effCohort && effCohort.size > 0 && !earlyGrowth) {
      w *= effCohort.has(u.officer) ? 1.75 : 0.32;
    }
    // Keep Band/Supply below Rust's 2.5 frontline melee carry override once out of early snowball
    if (isSupport && !earlySnowball && w > 2.4) {
      w = 2.4;
    }
    out.set(u.slot, w);
  }
  return out;
}

export function pickSandbagSlot(
  ai: AiState,
  enemySlots: number[],
  bossSlot: number,
  endingDuelEnemySlots: ReadonlySet<number>,
  allRecCoords: readonly [number, number][] = [],
  ourSlots: readonly number[] = [],
  zeroItems = false,
): number {
  if (enemySlots.length === 0) return NONE;
  let bestSlot = NONE;
  let bestScore = -1e9;
  for (const es of enemySlots) {
    const eu = ai.units[es];
    const eo = ai.officers[eu.officer];
    const onRec = onRecoveryTerrain(ai, eu.x, eu.y);
    const mp = movePoints(eo, ai.items);
    let minSquadDist = 0;
    if (ourSlots.length > 0) {
      minSquadDist = 999;
      for (const os of ourSlots) {
        const ou = ai.units[os];
        if (ou.status !== Status.Field) continue;
        const d = manhattan(eu.x, eu.y, ou.x, ou.y);
        if (d < minSquadDist) minSquadDist = d;
      }
      if (minSquadDist === 999) minSquadDist = 0;
    }
    let minRecDist = 999;
    if (!onRec && eu.mode !== AiMode.Hold && allRecCoords.length > 0) {
      const maxD = eu.mode === AiMode.Wait ? Math.max(6, mp + 2) : Math.max(8, mp + 4);
      for (const [rx, ry] of allRecCoords) {
        const d = manhattan(eu.x, eu.y, rx, ry);
        if (d <= maxD && d < minRecDist) {
          const occ = unitAt(ai, rx, ry);
          if (occ === NONE || occ === es || occ < PLAYER_SLOTS) minRecDist = d;
        }
      }
    }
    const oneTurnRec = !onRec && minRecDist <= mp;
    const nearRec = !onRec && minRecDist < 999;
    const noCounter = CLASS_ATTACK_TYPE[eo.cls] !== 0;
    let score = 0;
    if (onRec) score += 950;
    else if (oneTurnRec) score += 780 - minRecDist * 28;
    else if (nearRec) score += 480 - minRecDist * 22;
    if (zeroItems && noCounter) score += 460;
    if (eu.mode !== AiMode.Wait && eu.mode !== AiMode.Hold) score += 220;
    if (es === bossSlot) score += onRec || oneTurnRec ? 300 : nearRec ? 180 : 70;
    score += eo.level * 18;
    score += Math.min(320, Math.trunc(eo.hp / 6));
    if (onRec && (eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) score += 160;
    if (minSquadDist > 8) score -= (minSquadDist - 8) * 55;
    score -= Math.trunc(attackPower(eo, eu.morale, ai.items) / 8);
    if (endingDuelEnemySlots.has(es)) score += zeroItems ? 260 : 80;
    if (score > bestScore) {
      bestScore = score;
      bestSlot = es;
    }
  }
  return bestSlot;
}

/** Exact MAIN.EXE start-of-turn recovery (1cb6:7cc8): terrain regen + Band MP adjacency + empty-slot RNG parity. */
export function applySideRegen(ai: AiState, playerSide: boolean): void {
  const start = playerSide ? 0 : PLAYER_SLOTS;
  const end = playerSide ? PLAYER_SLOTS : UNIT_SLOTS;
  for (let slot = start; slot < end; slot++) {
    const u = ai.units[slot];
    if (u.status !== Status.Field || u.officer >= ai.officers.length) {
      // 1cb6:7cc8 ALWAYS draws rand(11) then rand(5) for every slot in 0..14 or 15..44, even empty/dead ones.
      ai.rng.rand(11);
      ai.rng.rand(5);
      continue;
    }
    const o = ai.officers[u.officer];
    const terr = terrainAt(ai, u.x, u.y);
    const r = regenerate(ai.rng, o, u.morale, true, terr, o.cls === CLASS_BAND ? o.level : undefined);
    o.hp = r.hp;
    if (r.morale !== null) setMorale(ai.rng, u, o.lead, r.morale);
    if (r.bandMp) {
      for (let d = 0; d < 4; d++) {
        const n = neighbour(ai, u.x, u.y, d);
        if (!n) continue;
        const v = unitAt(ai, n[0], n[1]);
        if (v === NONE) continue;
        const vu = ai.units[v];
        if (vu.status !== Status.Field) continue;
        vu.mp = Math.min(vu.mp + r.bandMp, maxMp(ai.officers[vu.officer])) & 0xff;
      }
    }
  }
}

// ============================================================================
// 2. Battle Context Analysis (100% General, Zero Hardcoding)
// ============================================================================

export function buildBattleContext(
  bs: BattleState,
  work: WorkingState,
  options: DirectPlanOptions,
): BattleContext {
  const { ai, cs, controllable } = work;
  const intel = options.stageIntel ?? null;
  const allowFarm = options.allowFarm ?? true;

  const rawLimit = bs.turnLimit > 0 ? bs.turnLimit : 99;
  const effectiveLimit = intel?.scriptDeadline ? Math.min(rawLimit, Math.max(1, intel.scriptDeadline - 1)) : rawLimit;
  const remTurns = Math.max(0, effectiveLimit - (bs.turn + 1));
  const leaderSlot = bs.leader;
  const defeatOfficer = intel?.defeatOfficer ?? (bs.scriptContext?.defeatEnabled ? bs.scriptContext.defeatOfficer : -1);
  const victoryOfficer = intel?.victoryOfficer ?? (bs.scriptContext?.victoryEnabled ? bs.scriptContext.victoryOfficer : -1);

  const isVipSlot = (stAi: AiState, stCs: CombatState, slot: number): boolean => {
    if (slot === leaderSlot) return true;
    const u = stAi.units[slot];
    if (!u || u.status !== Status.Field) return false;
    const oid = stCs.officerIds?.[u.officer] ?? -1;
    return oid === 0 || (defeatOfficer >= 0 && oid === defeatOfficer);
  };

  const enemySlots = getAliveEnemies(ai);
  const ourSlots = getActableOurs(ai, controllable);

  let bossSlot = NONE;
  let victoryOfficerOnField = victoryOfficer < 0;
  if (victoryOfficer >= 0) {
    for (const es of enemySlots) {
      if ((cs.officerIds?.[ai.units[es].officer] ?? -1) === victoryOfficer) {
        bossSlot = es;
        victoryOfficerOnField = true;
        break;
      }
    }
  }
  if (bossSlot === NONE && ai.units[PLAYER_SLOTS]?.status === Status.Field) bossSlot = PLAYER_SLOTS;
  if (bossSlot === NONE && enemySlots.length > 0) bossSlot = enemySlots[0];

  const controllableOfficerIds = new Set<number>();
  for (const s of ourSlots) {
    const u = ai.units[s];
    if (u && u.status === Status.Field) {
      const oid = cs.officerIds?.[u.officer] ?? u.officer;
      controllableOfficerIds.add(oid);
    }
  }
  const escapeCells = new Set<number>();
  const escapeCoords: [number, number][] = [];
  let anyAllyExit = false;
  let exitBonusExp = 0;
  const exitOfficers = new Set<number>();
  if (intel?.exits) {
    for (const z of intel.exits) {
      if (z.officer !== undefined && z.officer !== 0x400 && !controllableOfficerIds.has(z.officer)) continue;
      if (z.officer === 0x400) anyAllyExit = true;
      else if (z.officer !== undefined) exitOfficers.add(z.officer);
      if ((z.teamBonusExp ?? 0) > exitBonusExp) exitBonusExp = z.teamBonusExp ?? 0;
      for (let y = z.y1; y <= z.y2; y++) {
        for (let x = z.x1; x <= z.x2; x++) {
          if (x >= 0 && y >= 0 && x < ai.width && y < ai.height) {
            escapeCells.add(y * ai.width + x);
            escapeCoords.push([x, y]);
          }
        }
      }
    }
  }
  const combatBonusExp = intel?.combatVictoryBonusExp ?? 0;
  const canUnitTriggerExit = (stAi: AiState, stCs: CombatState, slot: number): boolean => {
    if (escapeCells.size === 0) return false;
    if (anyAllyExit) return slot < PLAYER_SLOTS;
    const u = stAi.units[slot];
    if (!u || u.status !== Status.Field) return false;
    const oid = stCs.officerIds?.[u.officer] ?? -1;
    if (exitOfficers.has(oid)) return true;
    return exitOfficers.size === 0 && isVipSlot(stAi, stCs, slot);
  };
  const hasMultipleVictory = Boolean(intel?.hasCombatVictory && escapeCoords.length > 0 && intel?.preferredVictory !== 'exit');

  const activeDuels: ActiveDuel[] = [];
  const endingDuelEnemySlots = new Set<number>();
  const findAllySlot = (actorOfficer: number, includeReserve = false): number => {
    if (actorOfficer === 0x400) return ourSlots[0] ?? NONE;
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const st = ai.units[s].status;
      if ((st === Status.Field || (includeReserve && st === Status.Reserve)) && cs.officerIds?.[ai.units[s].officer] === actorOfficer) return s;
    }
    return NONE;
  };
  const findEnemySlot = (enemyOfficer: number, includeReserve = false): number => {
    for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
      const st = ai.units[s].status;
      if ((st === Status.Field || (includeReserve && st === Status.Reserve)) && cs.officerIds?.[ai.units[s].officer] === enemyOfficer) return s;
    }
    return NONE;
  };
  const resolveRoutSlots = (routsOfficers?: number[]): number[] | undefined => {
    if (!routsOfficers?.length) return undefined;
    const out: number[] = [];
    for (const offId of routsOfficers) {
      const rs = findEnemySlot(offId, true);
      if (rs !== NONE && !out.includes(rs)) out.push(rs);
    }
    return out.length ? out : undefined;
  };
  const matchingAllySlots = (actorOfficer: number, includeReserve = false): number[] => {
    if (actorOfficer === 0x400) return ourSlots.slice();
    const s = findAllySlot(actorOfficer, includeReserve);
    return s !== NONE ? [s] : [];
  };
  for (const [list, incRes] of [
    [intel?.duels, false],
    [intel?.reserveDuels, true],
  ] as const) {
    if (!list) continue;
    for (const d of list) {
      if (incRes && !d.endsBattle && !d.unlocksMap && (d.routsOfficers?.length ?? 0) < 2) continue;
      const eSlot = findEnemySlot(d.enemyOfficer, incRes);
      if (eSlot === NONE) continue;
      const routsSlots = resolveRoutSlots(d.routsOfficers);
      for (const aSlot of matchingAllySlots(d.actorOfficer, false)) {
        const ends =
          Boolean(d.endsBattle) ||
          (Boolean(d.defeatsEnemy) && ((!intel?.routVictoryOnly && eSlot === bossSlot) || (!incRes && enemySlots.length <= 1)));
        const prio = Boolean(d.unlocksMap) || Boolean(d.givesItem) || (routsSlots?.length ?? 0) >= 2;
        activeDuels.push({
          allySlot: aSlot,
          enemySlot: eSlot,
          endsBattle: ends,
          priority: prio,
          givesDuelExp: Boolean(d.defeatsEnemy),
          isMapUnlock: Boolean(d.unlocksMap),
          ...(d.mapChips?.length ? { mapChips: d.mapChips } : {}),
          ...(routsSlots ? { routsSlots } : {}),
        });
        if (ends && !incRes) endingDuelEnemySlots.add(eSlot);
      }
    }
  }
  if (intel?.adjEvents) {
    for (const ev of intel.adjEvents) {
      const eSlot = findEnemySlot(ev.enemyOfficer, false);
      if (eSlot === NONE) continue;
      const routsSlots = resolveRoutSlots(ev.routsOfficers);
      for (const aSlot of matchingAllySlots(ev.actorOfficer, false)) {
        const ends = Boolean(ev.endsBattle || ev.kind === 'victory');
        const prio = ev.kind === 'defect' || ev.kind === 'item' || ev.kind === 'victory' || Boolean(ev.unlocksMap) || (routsSlots?.length ?? 0) >= 2;
        activeDuels.push({
          allySlot: aSlot,
          enemySlot: eSlot,
          endsBattle: ends,
          priority: prio,
          givesDuelExp: false,
          isDefect: ev.kind === 'defect',
          isMapUnlock: Boolean(ev.unlocksMap),
          ...(ev.mapChips?.length ? { mapChips: ev.mapChips } : {}),
          ...(routsSlots ? { routsSlots } : {}),
        });
        if (ends) endingDuelEnemySlots.add(eSlot);
      }
    }
  }

  // Always place MAP_CHIP gate/bridge switches BEFORE optional item treasures so units never ignore a locked castle gate!
  const treasures: TreasureTarget[] = [];
  if (intel?.mapSwitches) {
    for (const sw of intel.mapSwitches) {
      if (
        !sw.endsBattle &&
        sw.mapChips?.length &&
        sw.mapChips.every((ch) => ch.x >= 0 && ch.y >= 0 && ch.x < ai.width && ch.y < ai.height && ai.terrain[ch.y * ai.width + ch.x] === ch.terrain)
      ) {
        continue;
      }
      const tx = Math.trunc((sw.x1 + sw.x2) / 2);
      const ty = Math.trunc((sw.y1 + sw.y2) / 2);
      if (tx >= 0 && ty >= 0 && tx < ai.width && ty < ai.height) {
        treasures.push({
          x: tx,
          y: ty,
          whoOfficer: sw.officer === 0x400 ? null : sw.officer,
          isSwitch: true,
          ...(sw.endsBattle ? { isVictorySwitch: true } : {}),
          ...(sw.mapChips?.length ? { mapChips: sw.mapChips } : {}),
          ...(sw.spawnCount ? { spawnCount: sw.spawnCount } : {}),
          ...(sw.spawnCoords?.length ? { spawnCoords: sw.spawnCoords.slice() } : {}),
          ...(sw.spawnOfficers?.length ? { spawnOfficers: sw.spawnOfficers.slice() } : {}),
        });
      }
    }
  }
  if (intel?.treasures) {
    const teamHasConsumables = ourSlots.some((s) =>
      ai.officers[ai.units[s].officer].items.some((id) => healingItemSpec(id) != null || (id >= 0x22 && id <= 0x2a)),
    );
    const seekGoldVillages = teamHasConsumables && ourSlots.length <= 6 && enemySlots.length <= 14;
    for (const tr of intel.treasures) {
      if (tr.itemIds.length === 0 && !seekGoldVillages) continue;
      const tx = Math.trunc((tr.x1 + tr.x2) / 2);
      const ty = Math.trunc((tr.y1 + tr.y2) / 2);
      if (tx >= 0 && ty >= 0 && tx < ai.width && ty < ai.height) {
        treasures.push({ x: tx, y: ty, whoOfficer: tr.officer === 0x400 ? null : tr.officer });
      }
    }
  }

  const ambushCells = new Set<number>();
  const ambushList: BattleContext['ambushList'] = [];
  let ambushAreaSpawnCount = 0;
  const turnReinforcements: BattleContext['turnReinforcements'] = [];
  const currentTurn1Based = bs.turn + 1;
  if (intel?.ambushes) {
    for (const az of intel.ambushes) {
      const hasWake = (az.wakeups?.length ?? 0) > 0;
      const hasSpawnOff = (az.spawnOfficers?.length ?? 0) > 0;
      const effectFlags =
        (Math.min(3, az.halvePlayerHp ?? 0) & 3) |
        ((Math.min(3, az.halvePlayerMorale ?? 0) & 3) << 2) |
        (az.expiresVictorySwitches ? 16 : 0) |
        ((az.halveEnemyHp ?? 0) > 0 ? 32 : 0) |
        ((az.halveEnemyMorale ?? 0) > 0 ? 64 : 0) |
        (az.leavesGroup ? 128 : 0);
      if (az.kind === 'turn' && az.turn > currentTurn1Based && (az.spawnCount > 0 || hasSpawnOff || hasWake || effectFlags !== 0)) {
        turnReinforcements.push({
          turn: az.turn,
          spawnCount: az.spawnCount,
          spawnCoords: az.spawnCoords ? az.spawnCoords.slice() : [],
          ...(hasSpawnOff ? { spawnOfficers: az.spawnOfficers!.slice() } : {}),
          ...(hasWake ? { wakeups: az.wakeups!.slice() } : {}),
          ...(effectFlags !== 0 ? { effectFlags } : {}),
        });
        continue;
      }
      if (az.kind === 'defeat' && az.officer >= 0 && (az.spawnCount > 0 || hasSpawnOff || hasWake || effectFlags !== 0)) {
        ambushList.push({
          officer: az.officer,
          x1: 255,
          y1: 255,
          x2: 255,
          y2: 255,
          spawnCount: az.spawnCount,
          ...(az.spawnCoords?.length ? { spawnCoords: az.spawnCoords.slice() } : {}),
          ...(hasSpawnOff ? { spawnOfficers: az.spawnOfficers!.slice() } : {}),
          ...(hasWake ? { wakeups: az.wakeups!.slice() } : {}),
          ...(effectFlags !== 0 ? { effectFlags } : {}),
        });
        continue;
      }
      if (az.kind !== 'area') continue;
      ambushList.push({
        officer: az.officer,
        x1: az.x1,
        y1: az.y1,
        x2: az.x2,
        y2: az.y2,
        spawnCount: az.spawnCount,
        ...(az.spawnCoords?.length ? { spawnCoords: az.spawnCoords.slice() } : {}),
        ...(hasSpawnOff ? { spawnOfficers: az.spawnOfficers!.slice() } : {}),
        ...(hasWake ? { wakeups: az.wakeups!.slice() } : {}),
        ...(effectFlags !== 0 ? { effectFlags } : {}),
      });
      ambushAreaSpawnCount += az.spawnCount;
      for (let y = az.y1; y <= az.y2; y++) {
        for (let x = az.x1; x <= az.x2; x++) {
          if (x >= 0 && y >= 0 && x < ai.width && y < ai.height) ambushCells.add(y * ai.width + x);
        }
      }
    }
  }
  const surviveVictoryTurn = intel?.surviveVictoryTurn ?? 0;
  const npcExits = (intel?.npcExits ?? []).map((ex) => ({
    officer: ex.officer,
    x1: ex.x1,
    y1: ex.y1,
    x2: ex.x2,
    y2: ex.y2,
  }));

  const allRecCoords: [number, number][] = [];
  for (let ry = 0; ry < ai.height; ry++) {
    for (let rx = 0; rx < ai.width; rx++) {
      if (onRecoveryTerrain(ai, rx, ry)) allRecCoords.push([rx, ry]);
    }
  }

  // Dynamic finishBuffer (accounts for real path distance, team DPS, and boss regen)
  let finishBuffer = 4;
  let bossMinDistToSquad = 999;
  let bossActivelyCharging = false;
  if (bossSlot !== NONE && ourSlots.length > 0) {
    const bu = ai.units[bossSlot];
    const bo = ai.officers[bu.officer];
    for (const s of ourSlots) {
      const d = manhattan(ai.units[s].x, ai.units[s].y, bu.x, bu.y);
      if (d < bossMinDistToSquad) bossMinDistToSquad = d;
    }
    bossActivelyCharging =
      bu.mode !== AiMode.Hold &&
      bu.mode !== AiMode.Wait &&
      bossMinDistToSquad <= 8 &&
      !(onRecoveryTerrain(ai, bu.x, bu.y) && bo.hp <= Math.trunc(maxHp(bo) * 0.60));

    let bossDistMap = distanceMapTo(ai, [[bu.x, bu.y]], ai.units[ourSlots[0]]);
    let dists = ourSlots
      .map((s) => bossDistMap[ai.units[s].y * ai.width + ai.units[s].x])
      .filter((d) => d < 0xffff)
      .sort((a, b) => a - b);
    if (dists.length === 0) {
      bossDistMap = distanceMapTo(ai, [[bu.x, bu.y]], ai.units[ourSlots[0]], true);
      dists = ourSlots
        .map((s) => bossDistMap[ai.units[s].y * ai.width + ai.units[s].x])
        .filter((d) => d < 0xffff)
        .sort((a, b) => a - b);
    }
    const frontDist = dists.length >= 2 ? dists[Math.min(2, dists.length - 1)] : dists[0] ?? 12;
    const moves = ourSlots.map((s) => movePoints(ai.officers[ai.units[s].officer], ai.items)).sort((a, b) => a - b);
    const medMove = Math.max(4, moves[Math.trunc(moves.length / 2)] ?? 4);
    const turnsToReach = Math.ceil(Math.max(0, frontDist - 1) / medMove);
    const bossTerr = terrainAt(ai, bu.x, bu.y);
    const dpsList = ourSlots
      .map((s) => {
        const u = ai.units[s];
        const o = ai.officers[u.officer];
        let best = 0;
        if (CLASS_RANGE[o.cls] !== NONE) {
          best = physicalDamage({
            attack: attackPower(o, u.morale, ai.items),
            defence: defencePower(bo, bu.morale, ai.items),
            attackerClass: o.cls,
            defenderClass: bo.cls,
            defenderTerrain: bossTerr,
            defenderHp: bo.hp,
            counter: false,
          });
        }
        for (const tid of castableTactics(o, u.mp, ai.learn)) {
          if (tid > 14) continue;
          const elem = tdiv(tid, 5);
          if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
          if (!tacticTerrainOk(elem, bossTerr)) continue;
          const est = expectedTacticDamage(o, bo, elem, TACTIC_POWER[tid], bossTerr, ai.weather, 2);
          if (est.dmg * est.hitChance > best) best = Math.round(est.dmg * est.hitChance);
        }
        return best;
      })
      .sort((a, b) => b - a);
    const teamDps = Math.max(
      180,
      (dpsList[0] ?? 0) + (dpsList[1] ?? 0) + (dpsList[2] ?? 0) + (dpsList[3] ?? 0) + (dpsList[4] ?? 0),
    );
    const regenPerTurn = onRecoveryTerrain(ai, bu.x, bu.y) ? Math.trunc(maxHp(bo) * 0.2) : 0;
    const netDps = Math.max(120, teamDps - regenPerTurn);
    const rawTurnsToKill = bo.hp <= teamDps ? 1 : 1 + Math.ceil((bo.hp - teamDps) / netDps);
    const turnsToKill = enemySlots.length <= 2 ? Math.min(4, rawTurnsToKill) : rawTurnsToKill;
    const pad = turnsToReach <= 1 ? 1 : 2;
    finishBuffer = Math.max(2, Math.min(18, turnsToReach + turnsToKill + pad));
    if (turnsToReach === 0 && rawTurnsToKill === 1 && bo.hp <= teamDps && enemySlots.length <= 5) {
      finishBuffer = 1;
    }
    if (activeDuels.some((d) => d.endsBattle && d.enemySlot === bossSlot)) {
      finishBuffer = Math.max(1, Math.min(finishBuffer, turnsToReach + 1));
    }
  }

  const hasBandUnit = ourSlots.some((s) => ai.officers[ai.units[s].officer].cls === CLASS_BAND);
  const hasHealTactic = ourSlots.some((s) => {
    const o = ai.officers[ai.units[s].officer];
    return castableTactics(o, maxMp(o), ai.learn).some((t) => t >= 24);
  });
  const hasAreaHealNow = ourSlots.some((s) => {
    const u = ai.units[s];
    return castableTactics(ai.officers[u.officer], u.mp, ai.learn).some((t) => t >= 30);
  });
  const hasAllySupportTacticNow = ourSlots.some((s) => {
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    if (o.cls === CLASS_BAND) return true;
    return castableTactics(o, u.mp, ai.learn).some((t) => t >= 21);
  });
  const hasControlMoraleTacticNow = ourSlots.some((s) => {
    const u = ai.units[s];
    return castableTactics(ai.officers[u.officer], u.mp, ai.learn).some((t) => t >= 18 && t <= 20);
  });
  const hasConfuseTacticNow = ourSlots.some((s) => {
    const u = ai.units[s];
    return castableTactics(ai.officers[u.officer], u.mp, ai.learn).some((t) => t >= 15 && t <= 17);
  });
  const hasRangedChipper = ourSlots.some((s) => {
    const o = ai.officers[ai.units[s].officer];
    return CLASS_RANGE[o.cls] >= 2 && o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY;
  });
  const hasAoECaster = ourSlots.some((s) => {
    const u = ai.units[s];
    return castableTactics(ai.officers[u.officer], u.mp, ai.learn).some((t) => t <= 14 && t % 5 >= 3);
  });

  let totalTeamHpItems = 0;
  let totalTacticBooks = 0;
  for (const s of ourSlots) {
    const o = ai.officers[ai.units[s].officer];
    for (const id of o.items) {
      const h = healingItemSpec(id);
      if (h && !h.area && (h.kind & 1) !== 0) totalTeamHpItems++;
      else if (id >= 0x22 && id <= 0x2a) totalTacticBooks++;
    }
  }
  const hasRecoveryBossChipSustain =
    hasRangedChipper || totalTacticBooks >= 1 || (ourSlots.length >= 2 && totalTeamHpItems >= 2);

  let alliedNpcCount = 0;
  let npcThreatensBoss = false;
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (!controllable.has(s) && ai.units[s].status === Status.Field) {
      alliedNpcCount++;
      if (bossSlot !== NONE) {
        const nu = ai.units[s];
        const no = ai.officers[nu.officer];
        const bu = ai.units[bossSlot];
        const bo = ai.officers[bu.officer];
        const maxNpcReach = movePoints(no, ai.items) + (CLASS_RANGE[no.cls] >= 2 ? 2 : 1);
        if (manhattan(nu.x, nu.y, bu.x, bu.y) <= maxNpcReach && bo.hp <= 420) {
          npcThreatensBoss = true;
        }
      }
    }
  }

  const canControlFarm = (stAi: AiState, es: number): boolean => {
    const eu = stAi.units[es];
    if (eu.status !== Status.Field) return false;
    if (hasControlMoraleTacticNow && !(eu.flags & UnitFlag.Confused) && eu.morale > 45) return true;
    if (hasConfuseTacticNow) return true;
    return false;
  };
  const hasFarmTacticNow = hasAllySupportTacticNow || enemySlots.some((es) => canControlFarm(ai, es));

  let nearbyChargingEnemies = 0;
  let nearbyEnemies = 0;
  for (const es of enemySlots) {
    const eu = ai.units[es];
    let minD = 999;
    for (const os of ourSlots) {
      const d = manhattan(eu.x, eu.y, ai.units[os].x, ai.units[os].y);
      if (d < minD) minD = d;
    }
    if (minD <= 10) {
      nearbyEnemies++;
      if (eu.mode !== AiMode.Wait && eu.mode !== AiMode.Hold) nearbyChargingEnemies++;
    }
  }
  const hasZeroItemFarmMechanism =
    hasAreaHealNow ||
    hasBandUnit ||
    hasHealTactic ||
    hasAllySupportTacticNow ||
    hasConfuseTacticNow ||
    hasControlMoraleTacticNow ||
    hasRangedChipper ||
    allRecCoords.length > 0;
  const hasFarmSustain = totalTeamHpItems > 0 || hasZeroItemFarmMechanism;

  const isFarmableSandbag = (stAi: AiState, es: number, enemyCount: number, ourCount: number): boolean => {
    const eu = stAi.units[es];
    if (eu.status !== Status.Field) return false;
    const eo = stAi.officers[eu.officer];
    const canTactic = hasAllySupportTacticNow || canControlFarm(stAi, es);
    const noCounter = CLASS_ATTACK_TYPE[eo.cls] !== 0;
    if (
      onRecoveryTerrain(stAi, eu.x, eu.y) &&
      (hasBandUnit ||
        hasAreaHealNow ||
        canTactic ||
        hasHealTactic ||
        noCounter ||
        (hasFarmSustain && (hasRecoveryBossChipSustain || ourCount >= 2)))
    ) {
      return true;
    }
    if (noCounter && (enemyCount <= 3 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait) && ourCount >= 2) {
      return true;
    }
    if (hasBandUnit && (enemyCount <= 2 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) return true;
    if (hasAreaHealNow && (enemyCount <= 2 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) return true;
    if (canTactic && (hasHealTactic || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait || (enemyCount === 1 && ourCount >= 2))) {
      return true;
    }
    // Enemy near a recovery tile (within 1-2 turn move -> actually retreats & regens +20%/turn at <=40% HP!),
    // or last high-level / ending-duel boss with substantial HP left for safe non-lethal chip before finish.
    if (
      hasFarmSustain &&
      (es === bossSlot || enemyCount <= 4 || (enemyCount <= 5 && nearbyChargingEnemies <= 1)) &&
      ourCount >= 2 &&
      !npcThreatensBoss
    ) {
      if (eu.mode !== AiMode.Hold && allRecCoords.length > 0) {
        let minOurD = 999;
        for (const os of ourSlots) {
          const ou = stAi.units[os];
          if (ou.status !== Status.Field) continue;
          const d = manhattan(eu.x, eu.y, ou.x, ou.y);
          if (d < minOurD) minOurD = d;
        }
        const mp = movePoints(eo, stAi.items);
        const maxD = eu.mode === AiMode.Wait ? Math.max(6, mp + 2) : Math.max(8, mp + 4);
        if (eu.mode !== AiMode.Wait || minOurD <= 10 || es === bossSlot) {
          for (const [rx, ry] of allRecCoords) {
            if (manhattan(eu.x, eu.y, rx, ry) <= maxD) {
              const occ = unitAt(stAi, rx, ry);
              if (occ === NONE || occ === es || occ < PLAYER_SLOTS) return true;
            }
          }
        }
      }
      const pinataFloor = hasRecoveryBossChipSustain
        ? Math.max(320, Math.trunc(maxHp(eo) * 0.40))
        : Math.max(460, Math.trunc(maxHp(eo) * 0.58));
      if (enemyCount <= 2 && eo.hp >= pinataFloor) {
        const highLevelPinata = ourSlots.some((os) => {
          const ou = stAi.units[os];
          return ou.status === Status.Field && eo.level >= stAi.officers[ou.officer].level + 2;
        });
        if (highLevelPinata || endingDuelEnemySlots.has(es)) {
          return true;
        }
      }
    }
    return false;
  };

  const allowFarmNow = allowFarm && victoryOfficerOnField;
  const farmCands = enemySlots.filter((es) => isFarmableSandbag(ai, es, enemySlots.length, ourSlots.length));
  const sbPool =
    farmCands.length > 0
      ? farmCands
      : allowFarmNow && hasFarmSustain
        ? enemySlots.length <= 14
          ? enemySlots
          : bossSlot !== NONE && !intel?.routVictoryOnly
            ? [bossSlot]
            : []
        : [];
  const sandbagSlot =
    sbPool.length > 0
      ? pickSandbagSlot(ai, sbPool, bossSlot, endingDuelEnemySlots, allRecCoords, ourSlots, totalTeamHpItems === 0)
      : NONE;
  let hpSum = 0;
  let anyUnitCritical = false;
  let teamHpHealCasts = 0;
  for (const os of ourSlots) {
    const ou = ai.units[os];
    const o = ai.officers[ou.officer];
    const r = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
    hpSum += r;
    if (r < (isVipSlot(ai, cs, os) ? 0.65 : 0.48)) anyUnitCritical = true;
    let minHealMp = 999;
    for (const tid of castableTactics(o, ou.mp, ai.learn)) {
      if (tid >= 24 && (healKind(tid) & 1) !== 0 && TACTIC_MP[tid] > 0 && TACTIC_MP[tid] < minHealMp) {
        minHealMp = TACTIC_MP[tid];
      }
    }
    if (minHealMp < 999) {
      teamHpHealCasts += Math.min(10, Math.floor(ou.mp / minHealMp));
    }
  }
  const avgSquadHpRatio = ourSlots.length > 0 ? hpSum / ourSlots.length : 1;
  const healPool = totalTeamHpItems * 0.75 + teamHpHealCasts * 0.65;
  // Hold full 9,500 HP preservation when healPool <= 6 (early 0-item battles); decay smoothly toward 6,200 with deep multi-healer MP pools
  const excessHeal = Math.max(0, healPool - 6);
  const hpShadowPrice = Math.round(6_200 + 3_300 / (1 + excessHeal / 8));

  // Turn-pace budget (100% general squad-scaled geometric estimate of turns needed vs remaining turns)
  let estTurnsNeeded = 0;
  if (enemySlots.length > 0) {
    const phase2Reserve = !victoryOfficerOnField && ambushList.length > 0 ? 10 : 0;
    const squadKillRate = Math.max(0.65, ourSlots.length * 0.32);
    if (bossSlot !== NONE && !intel?.routVictoryOnly) {
      if (hasFarmSustain && enemySlots.length <= 10 && bossMinDistToSquad <= 2) {
        estTurnsNeeded = finishBuffer + phase2Reserve;
      } else if (hasFarmSustain && enemySlots.length <= 10) {
        const bu = ai.units[bossSlot];
        let blockingFoes = 0;
        for (const es of enemySlots) {
          if (es === bossSlot) continue;
          const eu = ai.units[es];
          let dSquad = 999;
          for (const os of ourSlots) {
            const d = manhattan(eu.x, eu.y, ai.units[os].x, ai.units[os].y);
            if (d < dSquad) dSquad = d;
          }
          if (dSquad <= bossMinDistToSquad + 3 || manhattan(eu.x, eu.y, bu.x, bu.y) <= Math.max(5, bossMinDistToSquad)) {
            blockingFoes++;
          }
        }
        const relevantFoes = Math.min(blockingFoes, 3 + Math.ceil(blockingFoes * 0.45));
        const travelTurns = bossMinDistToSquad < 999 ? Math.ceil(bossMinDistToSquad / 3.5) : 0;
        const clearTurns = Math.ceil(relevantFoes / squadKillRate);
        estTurnsNeeded = Math.max(finishBuffer, travelTurns + 3 + clearTurns) + phase2Reserve;
      } else {
        const blockingFoes = Math.max(0, enemySlots.length - 1);
        const relevantFoes = Math.min(blockingFoes, 3 + Math.ceil(blockingFoes * 0.45));
        const travelTurns = bossMinDistToSquad < 999 ? Math.ceil(bossMinDistToSquad / 3.5) : 0;
        const clearTurns = Math.ceil(relevantFoes / squadKillRate);
        estTurnsNeeded = Math.max(finishBuffer, travelTurns + 3 + clearTurns) + phase2Reserve;
      }
    } else {
      let maxEnemyDist = 0;
      for (const es of enemySlots) {
        const eu = ai.units[es];
        let minD = 999;
        for (const os of ourSlots) {
          const d = manhattan(eu.x, eu.y, ai.units[os].x, ai.units[os].y);
          if (d < minD) minD = d;
        }
        if (minD < 999 && minD > maxEnemyDist) maxEnemyDist = minD;
      }
      estTurnsNeeded = Math.ceil(maxEnemyDist / 4) + Math.ceil(enemySlots.length / squadKillRate) + phase2Reserve;
    }
  }
  const paceRatio = enemySlots.length > 0 ? estTurnsNeeded / Math.max(1, remTurns) : 0;
  const paceTight = paceRatio >= 0.85;

  return {
    width: ai.width,
    height: ai.height,
    remTurns,
    leaderSlot,
    defeatOfficer,
    victoryOfficer,
    victoryOfficerOnField,
    bossSlot,
    routVictoryOnly: Boolean(intel?.routVictoryOnly),
    preferredVictory: intel?.preferredVictory,
    hasMultipleVictory,
    allowFarmNow,
    exitBonusExp,
    combatBonusExp,
    finishBuffer,
    sandbagSlot,
    escapeCells,
    escapeCoords,
    anyAllyExit,
    ambushCells,
    allRecCoords,
    activeDuels,
    endingDuelEnemySlots,
    treasures,
    expWeights: computeExpWeights(
      bs,
      options.priorityOfficers,
      options.cohortOfficers,
      new Set(activeDuels.filter((d) => d.givesDuelExp).map((d) => d.allySlot)),
      options.officerExpWeights,
    ),
    hasBandUnit,
    hasHealTactic,
    hasAreaHealNow,
    hasFarmTacticNow,
    hasRangedChipper,
    hasAoECaster,
    totalTeamHpItems,
    alliedNpcCount,
    npcThreatensBoss,
    bossActivelyCharging,
    bossMinDistToSquad,
    nearbyChargingEnemies,
    nearbyEnemies,
    healPool,
    hpShadowPrice,
    paceRatio,
    paceTight,
    avgSquadHpRatio,
    anyUnitCritical,
    ambushList,
    ambushAreaSpawnCount,
    currentTurn1Based,
    turnReinforcements,
    surviveVictoryTurn,
    npcExits,
    isVipSlot,
    canUnitTriggerExit,
    isFarmableSandbag,
  };
}

// ============================================================================
// 3. Clean Orthogonal Tactical Policies (Branching Moves for 4-Turn Beam Search)
// ============================================================================
