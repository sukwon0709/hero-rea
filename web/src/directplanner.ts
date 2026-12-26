// Direct-Action Tactical Battle Planner for Classic DOS Format v3 (aiblob.asm).
//
// 100% general (zero hardcoded stages, officers, or coordinates). Uses exact DOS
// mechanics (floodMove ZOC BFS, rangeCells, physicalDamage, tacticDamage, combatExp,
// healUseful, counterattacks, Band MP adjacency, recovery-tile regen) to generate an
// ordered DirectAction[] queue executed natively by MAIN.EXE via aiblob.asm.

import { DirectKind, computeReachGrid, executeDirectUnit, type DirectAction } from './direct';
import {
  actionOrder,
  aiPrepare,
  aiTakeTurn,
  createAiState,
  onRecoveryTerrain,
  type AiState,
} from './engine/battle/ai';
import {
  healingItemSpec,
  healUseful,
  unitLeaves,
  type CombatState,
} from './engine/battle/combat';
import {
  enemyAdjacent,
  floodMove,
  neighbour,
  rangeCells,
  rebuildUnitMap,
  sideOf,
  terrainAt,
  unitAt,
  unitsInRange,
  type Field,
} from './engine/battle/hex';
import {
  Rng,
  attackPower,
  castableTactics,
  classGroup,
  combatExp,
  defencePower,
  healKind,
  maxHp,
  maxMp,
  movePoints,
  physicalDamage,
  tacticTerrainOk,
  tryCure,
  type ItemLookup,
} from './engine/battle/rules';
import {
  AiMode,
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_COUNT,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  Status,
  TACTIC_COUNT,
  TACTIC_MP,
  TACTIC_POWER,
  TERRAIN_FOREST,
  UNIT_SLOTS,
  UnitFlag,
  WEATHER_TYPE,
  moveCost,
  terrainDefence,
  type Officer,
  type Unit,
} from './engine/battle/types';
import type { BattleState, BattleUnit } from './commander';
import type { StageIntel } from './stageintel';

export type DirectPhase = 'COMBAT' | 'FARM' | 'FINISH' | 'ESCAPE';

export interface DirectPlanOptions {
  items?: ItemLookup;
  stageIntel?: StageIntel | null;
  priorityOfficers?: readonly number[];
  /** Optional cohort set of officer IDs prioritized for Lv.99 EXP concentration. */
  cohortOfficers?: ReadonlySet<number>;
  /** Allow full-turn sandbag farming (default true). */
  allowFarm?: boolean;
  /** Verify safety against enemy counter-turn (default true). */
  verifySafety?: boolean;
}

export interface DirectPlanResult {
  actions: DirectAction[];
  phase: DirectPhase;
  expectedExp: number;
  sandbagSlot: number;
  summary: string;
}

const DEFAULT_ITEM_LOOKUP: ItemLookup = () => ({ value: 0, type: 0 });
const tdiv = (a: number, b: number) => Math.trunc(a / b);
const u16 = (v: number) => v & 0xffff;

function manhattan(x1: number, y1: number, x2: number, y2: number): number {
  return Math.abs(x1 - x2) + Math.abs(y1 - y2);
}

/** Deterministic expected tactic damage (without random roll) for planning. */
function expectedTacticDamage(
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
function buildWorkingState(
  bs: BattleState,
  terrain: Uint8Array,
  items: ItemLookup,
  seed = 12345,
): { field: Field; ai: AiState; cs: CombatState; controllable: Set<number>; officerNames: string[] } {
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

function cloneWorkingState(src: { field: Field; ai: AiState; cs: CombatState }, seed: number): {
  field: Field;
  ai: AiState;
  cs: CombatState;
} {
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
  return { field, ai, cs };
}

/** Computes worst-case incoming enemy damage at every map cell for an ally of given officer stats. */
function computeEnemyThreatMaps(
  ai: AiState,
  enemySlots: number[],
  actedSlots?: ReadonlySet<number>,
): {
  /** Per enemy: Set of cells it can physically attack or cast an offensive tactic onto. */
  enemyReach: Map<number, { atkCells: Uint8Array; maxPhysAtk: number; cls: number; intel: number; level: number; maxTacDmg: number }>;
  /** Total enemy count threatening each cell (for quick crowd check). */
  cellEnemyCount: Uint8Array;
} {
  const W = ai.width;
  const H = ai.height;
  const N = W * H;
  const enemyReach = new Map<
    number,
    { atkCells: Uint8Array; maxPhysAtk: number; cls: number; intel: number; level: number; maxTacDmg: number }
  >();
  const cellEnemyCount = new Uint8Array(N);

  for (const es of enemySlots) {
    const eu = ai.units[es];
    if (eu.status !== Status.Field || (eu.flags & UnitFlag.Confused)) continue;
    const eo = ai.officers[eu.officer];
    const atkCells = new Uint8Array(N);
    const grid = new Uint8Array(N).fill(NONE);
    const mp = eu.mode === AiMode.Hold ? 0 : movePoints(eo, ai.items);
    floodMove(ai, eu, [eu.x, eu.y], grid, { flags: 0, maxCost: mp });

    const rt = CLASS_RANGE[eo.cls];
    const castable = castableTactics(eo, eu.mp, ai.learn);
    // Track ALL THREE offensive tactic elements (0=Fire, 1=Water, 2=Earth) so sorcerers on castles/rivers/mountains are never blind!
    const elemPower = [-1, -1, -1];
    const elemAoe = [false, false, false];
    let bestTacDmg = 0;
    let maxCtrlPower = -1;
    for (const t of castable) {
      if (t <= 14) {
        const e = tdiv(t, 5);
        if (e === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
        const p = TACTIC_POWER[t];
        if (p > elemPower[e]) elemPower[e] = p;
        if (t % 5 >= 3) elemAoe[e] = true;
        const d = (p * 4 + e + 2) * 100 + (tdiv(eo.level * eo.intel, 50) + eo.intel) * 2;
        if (d > bestTacDmg) bestTacDmg = d;
      } else if (t <= 20) {
        const p = TACTIC_POWER[t];
        if (p > maxCtrlPower) maxCtrlPower = p;
      }
    }

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = y * W + x;
        if (grid[idx] === NONE) continue;
        // Enemy can stop on empty cell or its own cell
        const occ = ai.unitAt[idx];
        if (occ !== NONE && occ !== es) continue;
        if (rt !== NONE) {
          for (const [cx, cy] of rangeCells(ai, x, y, rt, false)) {
            atkCells[cy * W + cx] |= 1;
          }
        }
        for (let e = 0; e < 3; e++) {
          const ep = elemPower[e];
          if (ep < 0) continue;
          for (const [cx, cy] of rangeCells(ai, x, y, ep | 0x80, false)) {
            if (tacticTerrainOk(e, ai.terrain[cy * W + cx])) {
              atkCells[cy * W + cx] |= 2;
              if (elemAoe[e]) {
                for (let d = 0; d < 4; d++) {
                  const nb = neighbour(ai, cx, cy, d);
                  if (nb && tacticTerrainOk(e, ai.terrain[nb[1] * W + nb[0]])) {
                    atkCells[nb[1] * W + nb[0]] |= 2;
                  }
                }
              }
            }
          }
        }
        if (maxCtrlPower >= 0) {
          for (const [cx, cy] of rangeCells(ai, x, y, maxCtrlPower | 0x80, false)) {
            atkCells[cy * W + cx] |= 4;
          }
        }
      }
    }

    for (let i = 0; i < N; i++) {
      if (atkCells[i]) cellEnemyCount[i]++;
    }

    const maxPhysAtk = attackPower(eo, eu.morale, ai.items);
    enemyReach.set(es, { atkCells, maxPhysAtk, cls: eo.cls, intel: eo.intel, level: eo.level, maxTacDmg: bestTacDmg });
  }
  return { enemyReach, cellEnemyCount };
}

/** Worst-case single-turn incoming damage for ally `u` at `(x, y)` from all threatening enemies. */
function cellIncomingThreat(
  ai: AiState,
  u: Unit,
  o: Officer,
  x: number,
  y: number,
  enemyReach: Map<number, { atkCells: Uint8Array; maxPhysAtk: number; cls: number; intel: number; level: number; maxTacDmg: number }>,
  ignoreSlots?: ReadonlySet<number>,
  _actedSlots?: ReadonlySet<number>,
  _conservative = true,
): { totalDmg: number; maxSingleHit: number; attackers: number; hasControlTactic: boolean } {
  const idx = y * ai.width + x;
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
      tac = Math.max(
        0,
        Math.trunc((info.maxTacDmg - tdiv(o.level * o.intel, 50) - o.intel) / resistDiv),
      );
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

/** Computes exact moveType-weighted Dijkstra movement cost grid to goals (respects rivers, bridges, castle walls!). */
function distanceMapTo(
  ai: AiState,
  goals: readonly [number, number][],
  uOrMoveType: Unit | number,
  ignoreImpassable = false,
  extraCost?: Uint8Array,
): Uint16Array {
  const W = ai.width;
  const H = ai.height;
  const dist = new Uint16Array(W * H).fill(0xffff);
  const moveType =
    typeof uOrMoveType === 'number'
      ? uOrMoveType
      : CLASS_MOVE_TYPE[ai.officers[uOrMoveType.officer]?.cls ?? 0] ?? 0;

  // Dial / bucket queue for small integer edge weights (moveCost 1..6 + optional soft penalty up to 24)
  const buckets: number[][] = Array.from({ length: 32 }, () => []);
  let activeCount = 0;
  for (const [gx, gy] of goals) {
    if (gx < 0 || gy < 0 || gx >= W || gy >= H) continue;
    const gi = gy * W + gx;
    if (dist[gi] === 0) continue;
    dist[gi] = 0;
    buckets[0].push(gi);
    activeCount++;
  }
  let curCost = 0;
  while (activeCount > 0 && curCost < 600) {
    const b = buckets[curCost & 31];
    while (b.length > 0) {
      const ci = b.pop()!;
      activeCount--;
      if (dist[ci] !== curCost) continue;
      const cx = ci % W;
      const cy = Math.trunc(ci / W);
      const stepCost = moveCost(moveType, ai.terrain[ci]);
      if (!ignoreImpassable && curCost > 0 && stepCost >= 100) continue;
      for (let d = 0; d < 4; d++) {
        const n = neighbour(ai, cx, cy, d);
        if (!n) continue;
        const ni = n[1] * W + n[0];
        const mc = moveCost(moveType, ai.terrain[ni]);
        if (!ignoreImpassable && mc >= 100) continue; // truly impassable (river/wall/cliff) for this moveType!
        const baseEdge = mc >= 100 ? 4 : Math.max(1, Math.min(6, mc));
        const edge = Math.min(30, baseEdge + (extraCost ? extraCost[ni] : 0));
        const nd = curCost + edge;
        if (nd < dist[ni]) {
          dist[ni] = nd;
          buckets[nd & 31].push(ni);
          activeCount++;
        }
      }
    }
    curCost++;
  }
  return dist;
}

/** Computes officer EXP priority weight (general, level & class based, zero hardcoded IDs). */
function computeExpWeights(
  bs: BattleState,
  priorityOfficers?: readonly number[],
  cohortOfficers?: ReadonlySet<number>,
): Map<number, number> {
  const prio = new Set(priorityOfficers ?? []);
  const levels = bs.ours.filter((u) => u.level < 99).map((u) => u.level);
  const avgLv = levels.length ? levels.reduce((a, b) => a + b, 0) / levels.length : 1;
  const out = new Map<number, number>();
  for (const u of bs.ours) {
    if (u.level >= 99) {
      out.set(u.slot, 0.04); // Lv.99 officers never steal kills; they chip/tank/heal!
      continue;
    }
    if (u.intel === 94 && u.level >= 98) {
      out.set(u.slot, 0.08); // preserve natural Lv.98 cap guard
      continue;
    }
    let w = 1.0;
    // Mandatory leader must keep pace with squad & reach Lv.15/Lv.30 promotions to survive mid/late-game!
    if (u.slot === bs.leader && (u.level < avgLv + 2 || u.level < 30)) w += 0.55;
    // Lower-level deployed units gain more EXP per action & catch up to cohort milestones
    if (u.level < avgLv - 1) w += Math.min(0.45, (avgLv - u.level) * 0.14);
    // Support classes below Lv.24 urgently unlock high-tier area tactics (#30/#33)
    if ((u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) && u.level < 24) w += 0.48;
    // Cavalry below Lv.12 unlock #18 견제 (Lv.8) & #21 격려 (Lv.12) — turns frontliners into +8/turn farmers!
    if (u.cls >= 6 && u.cls <= 8 && u.level < 12) w += 0.22;
    // Archers below Lv.6 urgently unlock #5 와류 / #1 초열 tactic farming & ranged scaling!
    if (u.cls >= 3 && u.cls <= 5) {
      if (u.level < 6) w += 0.42;
      else if (u.level < 8) w += 0.22;
    }
    if (prio.has(u.officer)) w += 0.30;
    if (cohortOfficers && cohortOfficers.size > 0) {
      w *= cohortOfficers.has(u.officer) ? 1.35 : 0.45;
    }
    out.set(u.slot, w);
  }
  return out;
}

/** Returns all legal empty-or-own reachable tiles for `slot` via exact 1cb6:c9bc(flags=0). */
function reachableTiles(ai: AiState, slot: number): [number, number][] {
  const u = ai.units[slot];
  if (u.status !== Status.Field) return [];
  const grid = computeReachGrid(ai, slot);
  const out: [number, number][] = [[u.x, u.y]];
  const W = ai.width;
  const H = ai.height;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (x === u.x && y === u.y) continue;
      const idx = y * W + x;
      if (grid[idx] !== NONE && ai.unitAt[idx] === NONE) {
        out.push([x, y]);
      }
    }
  }
  return out;
}

/** Picks the best enemy to serve as a recovery-tile / low-threat sandbag during FARM phase. */
function pickSandbagSlot(
  ai: AiState,
  enemySlots: number[],
  bossSlot: number,
  endingDuelEnemySlots: ReadonlySet<number>,
): number {
  if (enemySlots.length === 0) return NONE;
  let bestSlot = NONE;
  let bestScore = -1e9;
  for (const es of enemySlots) {
    const eu = ai.units[es];
    const eo = ai.officers[eu.officer];
    let score = 0;
    // Huge preference for enemy standing on a recovery tile (heals 150-250 HP/turn!)
    if (onRecoveryTerrain(ai, eu.x, eu.y)) score += 600;
    // Boss / commander is ideal sandbag because killing boss ends the battle AND boss often sits on a fortress/barracks!
    if (es === bossSlot) score += 260;
    // Prefer higher level enemy (grants more hit/chip EXP!)
    score += eo.level * 12;
    // Prefer higher remaining HP so it can absorb many non-lethal chips
    score += Math.min(300, Math.trunc(eo.hp / 6));
    // Prefer stationary / hold / wait enemies over mobile attackers
    if (eu.mode === AiMode.Hold || eu.mode === AiMode.Wait) score += 120;
    // Lower offensive threat is safer to tank
    const atk = attackPower(eo, eu.morale, ai.items);
    score -= Math.trunc(atk / 8);
    if (endingDuelEnemySlots.has(es)) score += 80;
    if (score > bestScore) {
      bestScore = score;
      bestSlot = es;
    }
  }
  return bestSlot;
}

/** Evaluates a single candidate DirectAction for `slot` on the current live working state. */
interface ScoredCandidate {
  action: DirectAction;
  score: number;
  expectedExp: number;
  expectedDmg: number;
  killsTarget: boolean;
  targetSlot: number;
  isChipSetup: boolean;
}

/**
 * Main Direct-Action Planner entry point.
 * Produces an ordered DirectAction[] queue ready for Classic DOS Format v3 AIORDER.BIN
 * AND identical execution in the headless simulator.
 */
export function planDirectTurn(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult {
  const items = options.items ?? DEFAULT_ITEM_LOOKUP;
  const intel = options.stageIntel ?? null;
  const allowFarm = options.allowFarm ?? true;
  const verifySafety = options.verifySafety ?? true;
  const terrain = mapTerrain ?? new Uint8Array(bs.width * bs.height);

  const work = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
  const { ai, cs, controllable, officerNames } = work;
  const nameOf = (slot: number) => officerNames[ai.units[slot]?.officer] || `부대#${slot}`;

  const rawLimit = bs.turnLimit > 0 ? bs.turnLimit : 99;
  const effectiveLimit = intel?.scriptDeadline ? Math.min(rawLimit, intel.scriptDeadline) : rawLimit;
  const remTurns = Math.max(0, effectiveLimit - (bs.turn + 1));
  const leaderSlot = bs.leader;
  const defeatOfficer = intel?.defeatOfficer ?? (bs.scriptContext?.defeatEnabled ? bs.scriptContext.defeatOfficer : -1);
  const victoryOfficer = intel?.victoryOfficer ?? (bs.scriptContext?.victoryEnabled ? bs.scriptContext.victoryOfficer : -1);

  const isVipSlot = (slot: number): boolean => {
    if (slot === leaderSlot) return true;
    const u = ai.units[slot];
    if (!u || u.status !== Status.Field) return false;
    const oid = cs.officerIds?.[u.officer] ?? -1;
    return oid === 0 || (defeatOfficer >= 0 && oid === defeatOfficer);
  };

  // Identify active enemies & victory target / boss
  const getAliveEnemies = () => {
    const out: number[] = [];
    for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
      if (ai.units[s].status === Status.Field) out.push(s);
    }
    return out;
  };
  const getAliveOurs = () => {
    const out: number[] = [];
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      if (controllable.has(s) && ai.units[s].status === Status.Field && !(ai.units[s].flags & (UnitFlag.Acted | UnitFlag.Confused | UnitFlag.Scripted))) {
        out.push(s);
      }
    }
    return out;
  };

  const enemySlots = getAliveEnemies();
  const ourSlots = getAliveOurs();

  // Identify victory target / enemy commander slot
  let bossSlot = NONE;
  let victoryOfficerOnField = victoryOfficer < 0;
  if (victoryOfficer >= 0) {
    for (const es of enemySlots) {
      const oid = cs.officerIds?.[ai.units[es].officer] ?? -1;
      if (oid === victoryOfficer) {
        bossSlot = es;
        victoryOfficerOnField = true;
        break;
      }
    }
  }
  if (bossSlot === NONE && ai.units[PLAYER_SLOTS]?.status === Status.Field) {
    bossSlot = PLAYER_SLOTS;
  }
  if (bossSlot === NONE && enemySlots.length > 0) {
    bossSlot = enemySlots[0];
  }

  // Stage intel features (100% general from SNR script parsing)
  const escapeCells = new Set<number>();
  const escapeCoords: [number, number][] = [];
  if (intel?.exits) {
    for (const z of intel.exits) {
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
  const hasMultipleVictory = Boolean(intel?.hasCombatVictory && escapeCoords.length > 0 && intel?.preferredVictory !== 'exit');

  // Active duels & beneficial adjacency events (persuasion/defection/gate-unlock)
  const activeDuels: {
    allySlot: number;
    enemySlot: number;
    endsBattle: boolean;
    priority: boolean; // gate/bridge, item reward, or recruit/defect trigger
    givesDuelExp: boolean; // winning duel awards +100 EXP (strictly > +32..+64 normal kill EXP!)
  }[] = [];
  const endingDuelEnemySlots = new Set<number>();
  const findAllySlot = (actorOfficer: number): number => {
    if (actorOfficer === 0x400) return ourSlots[0] ?? NONE;
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      if (ai.units[s].status === Status.Field && cs.officerIds?.[ai.units[s].officer] === actorOfficer) return s;
    }
    return NONE;
  };
  const findEnemySlot = (enemyOfficer: number): number => {
    for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
      if (ai.units[s].status === Status.Field && cs.officerIds?.[ai.units[s].officer] === enemyOfficer) return s;
    }
    return NONE;
  };
  if (intel?.duels) {
    for (const d of intel.duels) {
      const aSlot = findAllySlot(d.actorOfficer);
      const eSlot = findEnemySlot(d.enemyOfficer);
      if (aSlot !== NONE && eSlot !== NONE) {
        const ends =
          Boolean(d.endsBattle) ||
          (Boolean(d.defeatsEnemy) && (eSlot === bossSlot || enemySlots.length <= 1));
        const prio = Boolean(d.unlocksMap) || Boolean(d.givesItem);
        const givesDuelExp = Boolean(d.defeatsEnemy);
        activeDuels.push({ allySlot: aSlot, enemySlot: eSlot, endsBattle: ends, priority: prio, givesDuelExp });
        if (ends) endingDuelEnemySlots.add(eSlot);
      }
    }
  }
  if (intel?.adjEvents) {
    for (const ev of intel.adjEvents) {
      const aSlot = findAllySlot(ev.actorOfficer);
      const eSlot = findEnemySlot(ev.enemyOfficer);
      if (aSlot !== NONE && eSlot !== NONE) {
        const ends = Boolean(ev.endsBattle);
        const prio = ev.kind === 'defect' || ev.kind === 'item' || Boolean(ev.unlocksMap);
        const givesDuelExp = false;
        activeDuels.push({ allySlot: aSlot, enemySlot: eSlot, endsBattle: ends, priority: prio, givesDuelExp });
        if (ends) endingDuelEnemySlots.add(eSlot);
      }
    }
  }

  // Uncollected treasures & map switches (bridges/gates)
  const treasures: { x: number; y: number; whoOfficer: number | null; isSwitch?: boolean }[] = [];
  if (intel?.treasures) {
    for (const tr of intel.treasures) {
      const tx = Math.trunc((tr.x1 + tr.x2) / 2);
      const ty = Math.trunc((tr.y1 + tr.y2) / 2);
      if (tx >= 0 && ty >= 0 && tx < ai.width && ty < ai.height) {
        treasures.push({ x: tx, y: ty, whoOfficer: tr.officer === 0x400 ? null : tr.officer });
      }
    }
  }
  if (intel?.mapSwitches) {
    for (const sw of intel.mapSwitches) {
      const tx = Math.trunc((sw.x1 + sw.x2) / 2);
      const ty = Math.trunc((sw.y1 + sw.y2) / 2);
      if (tx >= 0 && ty >= 0 && tx < ai.width && ty < ai.height) {
        treasures.push({ x: tx, y: ty, whoOfficer: sw.officer === 0x400 ? null : sw.officer, isSwitch: true });
      }
    }
  }

  // Ambush hazard cells
  const ambushCells = new Set<number>();
  if (intel?.ambushes) {
    for (const az of intel.ambushes) {
      if (az.kind !== 'area') continue;
      for (let y = az.y1; y <= az.y2; y++) {
        for (let x = az.x1; x <= az.x2; x++) {
          if (x >= 0 && y >= 0 && x < ai.width && y < ai.height) {
            ambushCells.add(y * ai.width + x);
          }
        }
      }
    }
  }

  // Compute dynamic finishBuffer so we NEVER time out (and never over-trigger FINISH due to moveCost inflation)!
  let finishBuffer = 4;
  if (bossSlot !== NONE && ourSlots.length > 0) {
    const bu = ai.units[bossSlot];
    const bo = ai.officers[bu.officer];
    let bossDistMap = distanceMapTo(ai, [[bu.x, bu.y]], ai.units[ourSlots[0]]);
    let dists = ourSlots
      .map((s) => bossDistMap[ai.units[s].y * ai.width + ai.units[s].x])
      .filter((d) => d < 0xffff)
      .sort((a, b) => a - b);
    if (dists.length === 0) {
      // Boss is currently behind a locked gate/river/wall: estimate distance via unblocked BFS
      bossDistMap = distanceMapTo(ai, [[bu.x, bu.y]], ai.units[ourSlots[0]], true);
      dists = ourSlots
        .map((s) => bossDistMap[ai.units[s].y * ai.width + ai.units[s].x])
        .filter((d) => d < 0xffff)
        .sort((a, b) => a - b);
    }
    const frontDist = dists.length >= 2 ? dists[Math.min(2, dists.length - 1)] : dists[0] ?? 12;
    // Divide moveCost-weighted frontDist by actual median squad movePoints (~4..6), not 3!
    const moves = ourSlots.map((s) => movePoints(ai.officers[ai.units[s].officer], ai.items)).sort((a, b) => a - b);
    const medMove = Math.max(4, moves[Math.trunc(moves.length / 2)] ?? 4);
    const turnsToReach = Math.ceil(Math.max(0, frontDist - 1) / medMove);
    // Estimate top-4 allies' best DPS (physical OR offensive tactic!) vs boss so castle sandbags don't inflate finishBuffer to 16 turns!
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
    const teamDps = Math.max(180, (dpsList[0] ?? 0) + (dpsList[1] ?? 0) + (dpsList[2] ?? 0) + (dpsList[3] ?? 0));
    // Account for recovery-tile boss regen (~220 HP/turn)
    const regenPerTurn = onRecoveryTerrain(ai, bu.x, bu.y) ? 220 : 0;
    const netDps = Math.max(120, teamDps - regenPerTurn);
    const rawTurnsToKill = Math.ceil(bo.hp / netDps);
    const turnsToKill = enemySlots.length <= 2 ? Math.min(5, rawTurnsToKill) : rawTurnsToKill;
    const recExtra = regenPerTurn > 0 ? 1 : 0;
    finishBuffer = Math.max(3, Math.min(18, turnsToReach + turnsToKill + 2 + recExtra));
    // If an ending duel exists and ally is close, boss can be finished faster via duel, but keep safe margin
    if (activeDuels.some((d) => d.endsBattle && d.enemySlot === bossSlot)) {
      finishBuffer = Math.max(3, Math.min(finishBuffer, turnsToReach + 2));
    }
  }

  // Decide global phase: ESCAPE / FINISH / FARM / COMBAT
  let phase: DirectPhase = 'COMBAT';
  let sandbagSlot = NONE;

  // Check if emergency escape is needed (leader can reach escape, boss cannot be killed in remTurns, or vastly outnumbered escape map!)
  let leaderDistToEscape = 999;
  if (escapeCoords.length > 0 && leaderSlot !== NONE && ai.units[leaderSlot]?.status === Status.Field) {
    const lu = ai.units[leaderSlot];
    const emap = distanceMapTo(ai, escapeCoords, lu);
    const d = emap[lu.y * ai.width + lu.x];
    if (d < 0xffff) leaderDistToEscape = d;
  }

  // Check if we have sustainable EXP farming tools: 0-damage EXP tactics (#15..#35) with MP, or a Band (군악대)
  const hasBandUnit = ourSlots.some((s) => ai.officers[ai.units[s].officer].cls === CLASS_BAND);
  const hasHealTactic = ourSlots.some((s) => {
    const o = ai.officers[ai.units[s].officer];
    return castableTactics(o, maxMp(o), ai.learn).some((t) => t >= 24);
  });
  const hasAreaHealNow = ourSlots.some((s) => {
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    return castableTactics(o, u.mp, ai.learn).some((t) => t >= 30);
  });
  const hasAllySupportTacticNow = ourSlots.some((s) => {
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    if (o.cls === CLASS_BAND) return true;
    return castableTactics(o, u.mp, ai.learn).some((t) => t >= 21);
  });
  const hasControlMoraleTacticNow = ourSlots.some((s) => {
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    return castableTactics(o, u.mp, ai.learn).some((t) => t >= 18 && t <= 20);
  });
  const hasConfuseTacticNow = ourSlots.some((s) => {
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    return castableTactics(o, u.mp, ai.learn).some((t) => t >= 15 && t <= 17);
  });
  const canControlFarmSandbag = (es: number): boolean => {
    const eu = ai.units[es];
    if (eu.status !== Status.Field) return false;
    if (hasControlMoraleTacticNow && !(eu.flags & UnitFlag.Confused) && eu.morale > 45) return true;
    if (hasConfuseTacticNow && eu.morale > 30) return true;
    return false;
  };
  const hasFarmTacticNow = hasAllySupportTacticNow || enemySlots.some(canControlFarmSandbag);
  let alliedNpcCount = 0;
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (!controllable.has(s) && ai.units[s].status === Status.Field) alliedNpcCount++;
  }

  // Check if an allied NPC is right next to the boss and could steal the +58 commander kill!
  let npcThreatensBoss = false;
  if (bossSlot !== NONE && alliedNpcCount > 0) {
    const bu = ai.units[bossSlot];
    const bo = ai.officers[bu.officer];
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      if (controllable.has(s)) continue;
      const nu = ai.units[s];
      if (nu.status !== Status.Field) continue;
      const no = ai.officers[nu.officer];
      const maxNpcReach = movePoints(no, ai.items) + (CLASS_RANGE[no.cls] >= 2 ? 2 : 1);
      if (manhattan(nu.x, nu.y, bu.x, bu.y) <= maxNpcReach && bo.hp <= 420) {
        npcThreatensBoss = true;
        break;
      }
    }
  }

  const hasRangedChipper = ourSlots.some((s) => {
    const o = ai.officers[ai.units[s].officer];
    return CLASS_RANGE[o.cls] >= 2 && o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY;
  });
  let totalTeamHpItems = 0;
  for (const s of ourSlots) {
    const o = ai.officers[ai.units[s].officer];
    for (const id of o.items) {
      const h = healingItemSpec(id);
      if (h && !h.area && (h.kind & 1) !== 0) totalTeamHpItems++;
    }
  }
  const hasRecoveryBossChipSustain = hasRangedChipper || (ourSlots.length >= 2 && totalTeamHpItems >= 3);
  const hasAoECaster = ourSlots.some((s) => {
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    return castableTactics(o, u.mp, ai.learn).some((t) => t <= 14 && t % 5 >= 3);
  });

  // A recovery-tile enemy is farmable via tactics/Band/healers OR safe ranged/sustained physical chipping!
  const isRealRecoverySandbag = (es: number): boolean => {
    const eu = ai.units[es];
    if (eu.status !== Status.Field) return false;
    return onRecoveryTerrain(ai, eu.x, eu.y);
  };
  const isFarmableSandbag = (es: number): boolean => {
    const eu = ai.units[es];
    if (eu.status !== Status.Field) return false;
    const canTacticFarmEs = hasAllySupportTacticNow || canControlFarmSandbag(es);
    if (
      isRealRecoverySandbag(es) &&
      (hasBandUnit || hasAreaHealNow || canTacticFarmEs || hasHealTactic || hasRecoveryBossChipSustain)
    ) {
      return true;
    }
    if (hasBandUnit && (enemySlots.length <= 2 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) return true;
    if (hasAreaHealNow && (enemySlots.length <= 2 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) return true;
    if (canTacticFarmEs && (hasHealTactic || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait || (enemySlots.length === 1 && ourSlots.length >= 2))) {
      return true;
    }
    return false;
  };

  const leaderMove =
    leaderSlot !== NONE && ai.units[leaderSlot]?.status === Status.Field
      ? movePoints(ai.officers[ai.units[leaderSlot].officer], ai.items)
      : 4;
  const escapeReachable = leaderDistToEscape <= remTurns * Math.max(2, leaderMove);

  const depletedZeroSustainEscape =
    (ourSlots.length <= 1 && enemySlots.length >= 3) ||
    (!hasHealTactic && totalTeamHpItems === 0 && ourSlots.length <= 2 && enemySlots.length >= 4);

  const vastlyOutnumberedEscape =
    escapeCoords.length > 0 &&
    escapeReachable &&
    (depletedZeroSustainEscape ||
      (alliedNpcCount === 0 && ourSlots.length <= 6 && enemySlots.length >= 20) ||
      (Boolean(intel?.routVictoryOnly) &&
        ((ourSlots.length <= 4 && enemySlots.length >= 8) ||
          (ourSlots.length <= 5 && enemySlots.length >= 10) ||
          (ourSlots.length <= 6 && enemySlots.length >= 15))));

  const bossNearSquad =
    bossSlot !== NONE &&
    ourSlots.length >= 2 &&
    ourSlots.some((s) => manhattan(ai.units[s].x, ai.units[s].y, ai.units[bossSlot].x, ai.units[bossSlot].y) <= 5);

  const bossUnreachableEscape =
    escapeCoords.length > 0 &&
    bossSlot !== NONE &&
    !bossNearSquad &&
    !(enemySlots.length <= 2 && ourSlots.length >= 3) &&
    remTurns <= Math.min(6, finishBuffer) &&
    leaderDistToEscape <= remTurns * Math.max(2, leaderMove - 1) &&
    (ourSlots.length <= 3 || finishBuffer >= remTurns + 3);

  const allowFarmNow = allowFarm && victoryOfficerOnField;

  if (enemySlots.length === 0 && escapeCoords.length > 0) {
    phase = 'ESCAPE';
  } else if (
    escapeCoords.length > 0 &&
    (intel?.preferredVictory === 'exit' || vastlyOutnumberedEscape || bossUnreachableEscape)
  ) {
    phase = 'ESCAPE';
  } else if (remTurns <= finishBuffer || (npcThreatensBoss && enemySlots.length <= 2)) {
    phase = 'FINISH';
  } else if (allowFarmNow && enemySlots.length > 0) {
    const farmCandidates = enemySlots.filter(isFarmableSandbag);
    const allPassiveOrFar = enemySlots.every((es) => {
      const eu = ai.units[es];
      if (eu.mode === AiMode.Hold || eu.mode === AiMode.Wait) return true;
      return ourSlots.every((os) => manhattan(ai.units[os].x, ai.units[os].y, eu.x, eu.y) >= 6);
    });
    // Enter FARM on the last enemy with a sandbag, OR <=2 enemies when passive/far with tactic/ranged farmers, OR <=2-3 with Band!
    if (
      farmCandidates.length > 0 &&
      (enemySlots.length <= 1 ||
        (enemySlots.length <= 2 &&
          allPassiveOrFar &&
          remTurns > finishBuffer + 2 &&
          (hasFarmTacticNow || hasRangedChipper)) ||
        (hasBandUnit &&
          (enemySlots.length <= 2 ||
            (enemySlots.length <= 3 && allPassiveOrFar && remTurns > finishBuffer + 3))))
    ) {
      phase = 'FARM';
      sandbagSlot = pickSandbagSlot(ai, farmCandidates, bossSlot, endingDuelEnemySlots);
    }
  }

  // Never protect boss if boss is actively charging VIP (<=5), squad is crippled (<=2), or depleted with zero sustain!
  let vipIsolatedNearBoss = false;
  if (bossSlot !== NONE && leaderSlot !== NONE && ai.units[leaderSlot]?.status === Status.Field) {
    const lu = ai.units[leaderSlot];
    const bu = ai.units[bossSlot];
    const dVipBoss = manhattan(lu.x, lu.y, bu.x, bu.y);
    const bossActive = bu.mode !== AiMode.Hold && bu.mode !== AiMode.Wait;
    if (ourSlots.length <= 2 || (bossActive && dVipBoss <= 4)) {
      vipIsolatedNearBoss = true;
    } else if (!hasHealTactic && totalTeamHpItems === 0 && ourSlots.length <= 3 && dVipBoss <= 5) {
      vipIsolatedNearBoss = true;
    } else if (dVipBoss <= 3) {
      const hasNearbyAlly = ourSlots.some(
        (s) => s !== leaderSlot && manhattan(ai.units[s].x, ai.units[s].y, lu.x, lu.y) <= 5,
      );
      if (!hasNearbyAlly) vipIsolatedNearBoss = true;
    }
  }

  // Protect boss while non-boss enemies remain (clear whole map for full EXP!) OR while boss is a real farmable sandbag.
  // Never protect a non-farmable last boss by HP threshold (causes stall deadlock when boss HP is in 1-hit range!).
  const protectBoss =
    allowFarmNow &&
    !vipIsolatedNearBoss &&
    phase !== 'FINISH' &&
    phase !== 'ESCAPE' &&
    bossSlot !== NONE &&
    remTurns > finishBuffer &&
    !npcThreatensBoss &&
    (enemySlots.length > 1 || (isFarmableSandbag(bossSlot) && remTurns > finishBuffer + 1));
  if (protectBoss && sandbagSlot === NONE && enemySlots.length <= 2 && isFarmableSandbag(bossSlot)) {
    sandbagSlot = bossSlot;
  }

  const expWeights = computeExpWeights(bs, options.priorityOfficers, options.cohortOfficers);

  // Precompute global navigation distance maps to primary targets (exact moveCost Dijkstra per moveType 0..3
  // with 3-tier fallback: primaryGoals -> all alive enemies -> ignoreImpassable BFS so locked gates NEVER freeze!)
  const primaryGoals: [number, number][] = [];
  if (phase === 'ESCAPE' && escapeCoords.length > 0) {
    primaryGoals.push(...escapeCoords);
  } else if (phase === 'FINISH' && bossSlot !== NONE) {
    primaryGoals.push([ai.units[bossSlot].x, ai.units[bossSlot].y]);
  } else if (enemySlots.length === 0 && intel?.ambushes && intel.ambushes.length > 0) {
    // All current-wave enemies defeated while victory target hasn't spawned -> step into ambush trigger!
    for (const az of intel.ambushes) {
      if (az.kind !== 'area') continue;
      primaryGoals.push([Math.trunc((az.x1 + az.x2) / 2), Math.trunc((az.y1 + az.y2) / 2)]);
    }
  } else {
    // Non-protected enemies first; if none, sandbag/boss
    const nonProtected = enemySlots.filter((s) => s !== sandbagSlot && !(protectBoss && s === bossSlot));
    const goalSlots = nonProtected.length > 0 ? nonProtected : enemySlots;
    for (const es of goalSlots) primaryGoals.push([ai.units[es].x, ai.units[es].y]);
  }
  const allEnemyGoals: [number, number][] = enemySlots.map((es) => [ai.units[es].x, ai.units[es].y]);

  const leaderRef = ourSlots.length > 0 ? ai.units[ourSlots[0]] : ai.units[0];
  let escapeExtraCost: Uint8Array | undefined;
  if (phase === 'ESCAPE') {
    escapeExtraCost = new Uint8Array(ai.width * ai.height);
    for (const idx of ambushCells) escapeExtraCost[idx] = Math.min(24, escapeExtraCost[idx] + 14);
    for (const es of enemySlots) {
      const eu = ai.units[es];
      if (eu.status !== Status.Field) continue;
      const eo = ai.officers[eu.officer];
      const rad = Math.min(5, Math.max(2, movePoints(eo, ai.items) - 1));
      for (let dy = -rad; dy <= rad; dy++) {
        const ey = eu.y + dy;
        if (ey < 0 || ey >= ai.height) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const ex = eu.x + dx;
          if (ex < 0 || ex >= ai.width) continue;
          const md = Math.abs(dx) + Math.abs(dy);
          if (md > rad) continue;
          const idx = ey * ai.width + ex;
          const pen = md <= 1 ? 14 : md <= 2 ? 9 : 5;
          escapeExtraCost[idx] = Math.min(24, escapeExtraCost[idx] + pen);
        }
      }
    }
    // Never penalize the actual exit cells themselves
    for (const ec of escapeCells) escapeExtraCost[ec] = 0;
  }
  const goalDistCache = new Map<number, Uint16Array>();
  const anyEnemyDistCache = new Map<number, Uint16Array>();
  const unblockedDistCache = new Map<number, Uint16Array>();
  const getGoalDistForUnit = (unit: Unit): Uint16Array | null => {
    if (primaryGoals.length === 0) return null;
    const mt = CLASS_MOVE_TYPE[ai.officers[unit.officer]?.cls ?? 0] ?? 0;
    const uIdx = unit.y * ai.width + unit.x;
    let map = goalDistCache.get(mt);
    if (!map) {
      map = distanceMapTo(ai, primaryGoals, mt, false, escapeExtraCost);
      goalDistCache.set(mt, map);
    }
    if (map[uIdx] < 0xffff) return map;
    // Fallback 1: Primary goal is behind a locked gate/river/mountain -> engage reachable outer enemies/gatekeepers!
    if (allEnemyGoals.length > 0) {
      let anyMap = anyEnemyDistCache.get(mt);
      if (!anyMap) {
        anyMap = distanceMapTo(ai, allEnemyGoals, mt, false);
        anyEnemyDistCache.set(mt, anyMap);
      }
      if (anyMap[uIdx] < 0xffff) return anyMap;
    }
    // Fallback 2: All enemies behind locked gate/river -> unblocked BFS toward primary goals so units never freeze!
    let unb = unblockedDistCache.get(mt);
    if (!unb) {
      unb = distanceMapTo(ai, primaryGoals, mt, true);
      unblockedDistCache.set(mt, unb);
    }
    return unb;
  };

  // Precompute all recovery terrain coordinates (villages/forts/castles/barracks) for zero-bean wounded healing retreats
  const allRecCoords: [number, number][] = [];
  for (let ry = 0; ry < ai.height; ry++) {
    for (let rx = 0; rx < ai.width; rx++) {
      if (onRecoveryTerrain(ai, rx, ry)) allRecCoords.push([rx, ry]);
    }
  }

  // Compute local escort centroid for a VIP using ONLY its closest 2-3 healthy COMBAT fighters (never defenseless Band/Supply!)
  const getLocalVipEscort = (
    vipUnit: Unit,
    vipGoalDist: Uint16Array | null,
  ): { cx: number; cy: number; frontDist: number; allWounded: boolean } => {
    const allNonVip = ourSlots.filter((s) => !isVipSlot(s) && ai.units[s].status === Status.Field);
    const combatNonVip = allNonVip.filter((s) => {
      const c = ai.officers[ai.units[s].officer].cls;
      return c !== CLASS_BAND && c !== CLASS_SUPPLY;
    });
    const basePool = combatNonVip.length > 0 ? combatNonVip : allNonVip;
    const nonVip = basePool
      .map((s) => {
        const au = ai.units[s];
        const ao = ai.officers[au.officer];
        const healthy = ao.hp >= maxHp(ao) * 0.45;
        return { s, au, healthy, d: manhattan(vipUnit.x, vipUnit.y, au.x, au.y) };
      })
      .sort((a, b) => (a.healthy !== b.healthy ? (a.healthy ? -1 : 1) : a.d - b.d));
    const nearby = nonVip.filter((x) => x.d <= 8).slice(0, 3);
    const group = nearby.length > 0 ? nearby : nonVip.slice(0, 2);
    if (group.length === 0) return { cx: vipUnit.x, cy: vipUnit.y, frontDist: 999, allWounded: true };
    const allWounded = group.every((g) => !g.healthy);
    let sx = 0;
    let sy = 0;
    let frontDist = 999;
    for (const g of group) {
      sx += g.au.x;
      sy += g.au.y;
      if (vipGoalDist) {
        const gd = vipGoalDist[g.au.y * ai.width + g.au.x];
        if (gd < frontDist) frontDist = gd;
      }
    }
    return { cx: Math.round(sx / group.length), cy: Math.round(sy / group.length), frontDist, allWounded };
  };

  // Dedicated durable tank in FARM phase: takes 1 safe hit/turn if everyone is at 100% HP/morale so #21/#24 stay castable!
  let farmTankSlot = NONE;
  let squadNeedsFarmScratch = false;
  let sandbagDistCache = new Map<number, Uint16Array>();
  const getSandbagDistForUnit = (unit: Unit): Uint16Array | null => {
    if (sandbagSlot === NONE || ai.units[sandbagSlot].status !== Status.Field) return null;
    const mt = CLASS_MOVE_TYPE[ai.officers[unit.officer]?.cls ?? 0] ?? 0;
    let m = sandbagDistCache.get(mt);
    if (!m) {
      const su = ai.units[sandbagSlot];
      m = distanceMapTo(ai, [[su.x, su.y]], mt, false);
      sandbagDistCache.set(mt, m);
    }
    return m;
  };
  if (phase === 'FARM' && sandbagSlot !== NONE && (hasBandUnit || hasHealTactic)) {
    const anyHurtOrLowMorale = ourSlots.some((s) => {
      const u = ai.units[s];
      const o = ai.officers[u.officer];
      return o.hp < maxHp(o) || u.morale < 98;
    });
    squadNeedsFarmScratch = !anyHurtOrLowMorale;
    const tankCands = ourSlots
      .filter((s) => {
        if (isVipSlot(s)) return false;
        const o = ai.officers[ai.units[s].officer];
        return o.cls !== CLASS_BAND && o.hp >= 480;
      })
      .sort((a, b) => {
        const oa = ai.officers[ai.units[a].officer];
        const ob = ai.officers[ai.units[b].officer];
        const aNoCounter = CLASS_ATTACK_TYPE[oa.cls] !== 0 ? 1 : 0;
        const bNoCounter = CLASS_ATTACK_TYPE[ob.cls] !== 0 ? 1 : 0;
        if (aNoCounter !== bNoCounter) return bNoCounter - aNoCounter;
        return ob.hp - oa.hp;
      });
    farmTankSlot = tankCands[0] ?? NONE;
  }

  // Identify "active wave" enemies (within 7 tiles of any ally, or closest 3 non-protected enemies)
  const activeWaveEnemies = new Set<number>();
  {
    const nonProt = enemySlots.filter((s) => s !== sandbagSlot && !(protectBoss && s === bossSlot));
    const scored = nonProt.map((es) => {
      const eu = ai.units[es];
      let minD = 999;
      for (const os of ourSlots) {
        const d = manhattan(ai.units[os].x, ai.units[os].y, eu.x, eu.y);
        if (d < minD) minD = d;
      }
      return { es, minD };
    });
    scored.sort((a, b) => a.minD - b.minD);
    const closestDist = scored[0]?.minD ?? 999;
    for (const item of scored) {
      if (item.minD <= Math.max(7, closestDist + 3)) activeWaveEnemies.add(item.es);
    }
  }

  // Track which Band (군악대) units exist so casters cluster around them in `+` crosses
  const bandSlots = new Set<number>(ourSlots.filter((s) => ai.officers[ai.units[s].officer].cls === CLASS_BAND));
  const casterSlots = new Set<number>(
    ourSlots.filter((s) => {
      const o = ai.officers[ai.units[s].officer];
      if (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) return true;
      return castableTactics(o, maxMp(o), ai.learn).some((t) => t >= 15 || t <= 14);
    }),
  );

  // ============================================================================
  // Sequential Multi-Unit Direct Action Selection (AI-Chosen Action Order!)
  // ============================================================================
  const plannedActions: DirectAction[] = [];
  const actedSlots = new Set<number>();
  let totalExpectedExp = 0;

  // Dynamic threat map refreshed whenever enemies die
  let threatState = computeEnemyThreatMaps(ai, getAliveEnemies());
  // Track projected enemy HP reduction / kills as we sequence actions
  const remainingUnacted = () => ourSlots.filter((s) => !actedSlots.has(s) && ai.units[s].status === Status.Field);

  /** Helper: is an ending boss duel an emergency lifeline (VIP threatened, crippled squad, or zero-sustain duelist/team battered)? */
  const isEmergencyBossDuel = (d: (typeof activeDuels)[number]): boolean => {
    if (!d.endsBattle) return false;
    const eu = ai.units[d.enemySlot];
    const au = ai.units[d.allySlot];
    if (eu.status !== Status.Field || au.status !== Status.Field) return false;
    if (vipIsolatedNearBoss) return true;
    const ao = ai.officers[au.officer];
    const bossActive = eu.mode !== AiMode.Hold && eu.mode !== AiMode.Wait;
    const zeroSustain = !hasHealTactic && totalTeamHpItems === 0;
    if (zeroSustain && manhattan(au.x, au.y, eu.x, eu.y) <= 5) {
      const allyLow = ao.hp * 100 < maxHp(ao) * 52;
      const teamWoundedCount = ourSlots.filter((s) => {
        const so = ai.officers[ai.units[s].officer];
        return so.hp * 100 < maxHp(so) * 58;
      }).length;
      if (bossActive && (allyLow || teamWoundedCount >= Math.max(2, ourSlots.length - 1))) return true;
      if (ourSlots.length <= 3 && (allyLow || teamWoundedCount >= 2)) return true;
    }
    return false;
  };

  /** Helper: does stepping `slot` onto `(x,y)` trigger a deferred ending duel (while enemies/farm/boss chip remain)? */
  const triggersDeferredEndingDuel = (slot: number, x: number, y: number): boolean => {
    const oid = cs.officerIds?.[ai.units[slot].officer] ?? -1;
    const aliveNow = getAliveEnemies();
    for (const d of activeDuels) {
      const eu = ai.units[d.enemySlot];
      if (eu.status !== Status.Field) continue;
      if (d.endsBattle && isEmergencyBossDuel(d)) continue;
      const eo = ai.officers[eu.officer];
      // Never defer non-ending gate/item/recruit duels; DO defer battle-ending recruit/duel events during active FARM!
      const stillFarming = phase === 'FARM' && remTurns > finishBuffer + 1;
      if (d.priority && !(d.endsBattle && stillFarming)) continue;
      const moreEnemies = aliveNow.length > 1;
      const canChipLastBoss =
        isFarmableSandbag(d.enemySlot) || hasBandUnit || hasHealTactic || hasFarmTacticNow || ourSlots.length >= 5;
      const bossHasChip =
        d.enemySlot === bossSlot &&
        canChipLastBoss &&
        eo.hp > 280 &&
        remTurns > finishBuffer + 1 &&
        !npcThreatensBoss;
      const shouldDefer = d.endsBattle && phase !== 'FINISH' && (moreEnemies || stillFarming || bossHasChip);
      if (!shouldDefer) continue;
      const aOid = cs.officerIds?.[ai.units[d.allySlot].officer] ?? -1;
      if (oid !== aOid) continue;
      if (manhattan(x, y, eu.x, eu.y) === 1) return true;
    }
    return false;
  };

  /** Helper: does stepping leader onto `(x,y)` trigger early escape when we still want EXP? */
  const triggersEarlyEscape = (slot: number, x: number, y: number): boolean => {
    if (phase === 'ESCAPE') return false;
    if (!hasMultipleVictory) return false;
    if (!isVipSlot(slot)) return false;
    return escapeCells.has(y * ai.width + x);
  };

  // Per-step cache of reachable tiles for exact Engine A Last-Hit Auction checks
  let stepReachCache = new Map<number, [number, number][]>();
  const getStepReachable = (s: number): [number, number][] => {
    let r = stepReachCache.get(s);
    if (!r) {
      r = reachableTiles(ai, s);
      stepReachCache.set(s, r);
    }
    return r;
  };

  /** Evaluates ALL legal direct actions for one unacted `slot` on current working state. */
  const evaluateUnitCandidates = (slot: number): ScoredCandidate[] => {
    const u = ai.units[slot];
    const o = ai.officers[u.officer];
    const wExp = expWeights.get(slot) ?? 1.0;
    const vip = isVipSlot(slot);
    const tiles = getStepReachable(slot);
    const castable = castableTactics(o, u.mp, ai.learn);
    const atkRange = CLASS_RANGE[o.cls];
    const atk = attackPower(o, u.morale, ai.items);
    const aliveEnemies = getAliveEnemies();
    const isBand = o.cls === CLASS_BAND;
    const isSupply = o.cls === CLASS_SUPPLY;
    const isCounterClass = CLASS_ATTACK_TYPE[o.cls] === 0;
    const unitHasAoE = castable.some((t) => t <= 14 && t % 5 >= 3);
    const unactedAllies = remainingUnacted();

    // Engine A — Exact Last-Hit Auction: verify whether a higher-priority unacted ally can reach `es`
    // and actually finish it (accounting for damage & safe reach without self-blocking false negatives)!
    const betterFinisherExists = (es: number, targetHp?: number): boolean => {
      const eu = ai.units[es];
      const eo = ai.officers[eu.officer];
      const needHp = targetHp ?? eo.hp;
      const myKillExp = combatExp(true, o.level, eo.level, true, es) * wExp;
      const eTerr = terrainAt(ai, eu.x, eu.y);
      const eDef = defencePower(eo, eu.morale, ai.items);
      for (const other of unactedAllies) {
        if (other === slot) continue;
        const ou = ai.units[other];
        const oo = ai.officers[ou.officer];
        const oRange = CLASS_RANGE[oo.cls];
        if (oRange === NONE || oo.cls === CLASS_BAND || oo.cls === CLASS_SUPPLY) continue;
        const oW = expWeights.get(other) ?? 1.0;
        const oKillExp = combatExp(true, oo.level, eo.level, true, es) * oW;
        if (oKillExp <= myKillExp + 6) continue;
        const maxReach = movePoints(oo, ai.items) + (oRange >= 2 ? 2 : 1);
        if (manhattan(ou.x, ou.y, eu.x, eu.y) > maxReach) continue;
        // Exact damage check: can `other` finish `es` at needHp (with 15% buffer for variance/chip)?
        const oDmg = physicalDamage({
          attack: attackPower(oo, ou.morale, ai.items),
          defence: eDef,
          attackerClass: oo.cls,
          defenderClass: eo.cls,
          defenderTerrain: eTerr,
          defenderHp: needHp,
          counter: false,
        });
        if (oDmg >= needHp * 0.85) return true;
      }
      return false;
    };

    // Precompute ally healing needs
    const allyNeedsHeal = new Map<number, { missingHp: number; hpRatio: number; missingMorale: number; confused: boolean; inDanger: boolean }>();
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const au = ai.units[s];
      if (au.status !== Status.Field) continue;
      const ao = ai.officers[au.officer];
      const mhp = maxHp(ao);
      const thr = cellIncomingThreat(ai, au, ao, au.x, au.y, threatState.enemyReach);
      allyNeedsHeal.set(s, {
        missingHp: Math.max(0, mhp - ao.hp),
        hpRatio: mhp > 0 ? ao.hp / mhp : 1,
        missingMorale: Math.max(0, 100 - au.morale),
        confused: (au.flags & UnitFlag.Confused) !== 0,
        inDanger: thr.totalDmg >= ao.hp * (isVipSlot(s) ? 0.65 : 0.85),
      });
    }

    // Precompute Band MP neighbours score + convergence gradient so Band<->Band & Band<->Supply/Sorcerer `+` crosses stay locked!
    const isSupportCaster = isBand || isSupply || o.cls === 15;
    const bandBonusAt = (x: number, y: number): number => {
      if (phase === 'ESCAPE') return 0;
      if (phase === 'FINISH' && !isBand && !isSupply) return 0; // fighters commit to boss; non-attacking Band/Supply keep farming!
      const mul = phase === 'FARM' ? 2.0 : isSupportCaster ? 1.0 : 0.35;
      let b = 0;
      if (isBand) {
        let adjCasters = 0;
        let adjBand = false;
        for (let d = 0; d < 4; d++) {
          const n = neighbour(ai, x, y, d);
          if (!n) continue;
          const v = unitAt(ai, n[0], n[1]);
          if (v !== NONE && v !== slot && v < PLAYER_SLOTS && casterSlots.has(v)) {
            adjCasters++;
            const vu = ai.units[v];
            const vo = ai.officers[vu.officer];
            const mpMissing = Math.max(0, maxMp(vo) - vu.mp);
            if (vo.cls === CLASS_BAND) {
              adjBand = true;
              b += 260; // Dual-Band mutual infinite MP engine!
            } else if (vo.cls === CLASS_SUPPLY || vo.cls === 15) {
              b += mpMissing > 0 ? 220 : 160;
            } else {
              b += mpMissing > 0 ? 110 : 55;
            }
          }
        }
        if (adjCasters >= 2) b += adjCasters * 45;
        // Converge toward another Band first (for infinite mutual MP!), then toward Supply/Sorcerer/casters!
        if (!adjBand && bandSlots.size >= 2) {
          let bestGain = 0;
          for (const bsSlot of bandSlots) {
            if (bsSlot === slot) continue;
            const bu = ai.units[bsSlot];
            if (bu.status !== Status.Field) continue;
            const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
            const dNow = manhattan(x, y, bu.x, bu.y);
            if (dNow < dPrev && dNow >= 1) {
              const g = (dPrev - dNow) * 95;
              if (g > bestGain) bestGain = g;
            }
          }
          b += bestGain;
        } else if (adjCasters < 2) {
          let bestGain = 0;
          for (const csSlot of casterSlots) {
            if (csSlot === slot) continue;
            const cu = ai.units[csSlot];
            if (cu.status !== Status.Field) continue;
            const co = ai.officers[cu.officer];
            const prio = co.cls === CLASS_SUPPLY || co.cls === 15 ? 72 : 34;
            const dPrev = manhattan(u.x, u.y, cu.x, cu.y);
            const dNow = manhattan(x, y, cu.x, cu.y);
            if (dNow < dPrev && dNow >= 1) {
              const g = (dPrev - dNow) * prio;
              if (g > bestGain) bestGain = g;
            }
          }
          b += bestGain;
        }
      } else if (casterSlots.has(slot) && bandSlots.size > 0) {
        const mpMissing = Math.max(0, maxMp(o) - u.mp);
        const lowMp = u.mp < maxMp(o) * 0.72;
        let adjBand = false;
        let minBandPrev = 999;
        let minBandNow = 999;
        for (const bsSlot of bandSlots) {
          if (bsSlot === slot) continue;
          const bu = ai.units[bsSlot];
          if (bu.status !== Status.Field) continue;
          const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
          const dNow = manhattan(x, y, bu.x, bu.y);
          if (dNow === 1) {
            adjBand = true;
            if (isSupply) b += mpMissing > 0 ? 340 : 250;
            else if (o.cls === 15) b += lowMp ? 320 : 180;
            else b += mpMissing > 0 ? 95 : 42;
          }
          if (dPrev < minBandPrev) minBandPrev = dPrev;
          if (dNow < minBandNow) minBandNow = dNow;
        }
        const wantConverge = phase === 'FARM' || isSupply || (o.cls === 15 && lowMp) || mpMissing >= 12;
        if (!adjBand && wantConverge && minBandNow < minBandPrev) {
          const stepW = isSupply ? 92 : o.cls === 15 ? 75 : phase === 'FARM' ? 42 : 22;
          b += (minBandPrev - minBandNow) * stepW;
        }
      }
      return Math.round(b * mul);
    };

    // Check if this unit has a duel it SHOULD trigger now (gate/item/recruit, +100 EXP ready duel, or finish!)
    const desiredDuel = activeDuels.find((d) => {
      if (d.allySlot !== slot) return false;
      const eu = ai.units[d.enemySlot];
      if (eu.status !== Status.Field) return false;
      const eo = ai.officers[eu.officer];
      if (d.priority) return !(d.endsBattle && phase === 'FARM' && remTurns > finishBuffer + 1); // gate/bridge, item reward, or recruit/defect!
      if (d.endsBattle) {
        if (phase === 'FINISH') return !vip || eo.hp <= 280;
        if (isEmergencyBossDuel(d)) return true;
        const canFinishBossDuel =
          aliveEnemies.length <= 1 &&
          phase !== 'FARM' &&
          (eo.hp <= 280 || remTurns <= finishBuffer + 1 || (!isFarmableSandbag(d.enemySlot) && !hasBandUnit && !hasHealTactic && ourSlots.length < 5));
        if (canFinishBossDuel) {
          return !vip || eo.hp <= 280;
        }
        return false;
      }
      // Non-ending winning duel: awards +100 EXP and removes a dangerous enemy general cleanly without ending the battle!
      // Trigger immediately when zero-sustain or outnumbered — as long as the duel target is active or nearby (<=6)!
      const zeroSustain = !hasHealTactic && totalTeamHpItems === 0;
      const outnumberedWave = ourSlots.length <= 5 && aliveEnemies.length >= 6;
      const duelCloseOrActive =
        manhattan(u.x, u.y, eu.x, eu.y) <= 6 || (eu.mode !== AiMode.Hold && eu.mode !== AiMode.Wait);
      return d.givesDuelExp && (eo.hp <= 420 || aliveEnemies.length <= 2 || ((zeroSustain || outnumberedWave) && duelCloseOrActive));
    });

    // Check if an alive teammate has a +100 EXP duel on enemy `es` (so others should chip, NOT steal the kill!)
    const reservedForDuel = (es: number): boolean => {
      if (phase === 'FINISH' && remTurns <= 2) return false;
      return activeDuels.some((d) => {
        if (d.enemySlot !== es || !d.givesDuelExp) return false;
        if (d.allySlot === slot) return false;
        const au = ai.units[d.allySlot];
        if (au.status !== Status.Field || (au.flags & UnitFlag.Confused)) return false;
        return manhattan(au.x, au.y, ai.units[es].x, ai.units[es].y) <= 7;
      });
    };

    // Check if this unit is closest to an uncollected treasure
    const myTreasure = treasures.find((tr) => {
      if (tr.whoOfficer !== null && cs.officerIds?.[u.officer] !== tr.whoOfficer) return false;
      return unitAt(ai, tr.x, tr.y) === NONE || (u.x === tr.x && u.y === tr.y);
    });

    const candidates: ScoredCandidate[] = [];
    const unitGoalDist = getGoalDistForUnit(u);
    const myDistGoal = unitGoalDist ? unitGoalDist[u.y * ai.width + u.x] : 0;
    const vipEscort = vip ? getLocalVipEscort(u, unitGoalDist) : null;
    const sandbagDistMap = phase === 'FARM' ? getSandbagDistForUnit(u) : null;
    const myDistSandbag = sandbagDistMap ? sandbagDistMap[u.y * ai.width + u.x] : 0xffff;
    const hasControlFarmTactic = phase === 'FARM' && castable.some((t) => t >= 15 && t <= 20);

    // Zero-bean recovery-tile healing: hold nearby villages/forts for +20% HP/turn & +20-30% def,
    // and shuttle to nearby safe recovery tiles between waves (NEVER abandon VIP or flee onto flat plains!)
    const unitHpRatio = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
    const hasOwnHpItem = o.items.some((id) => {
      const h = healingItemSpec(id);
      return Boolean(h && !h.area && (h.kind & 1) !== 0);
    });
    const onRecNow = onRecoveryTerrain(ai, u.x, u.y);
    const vipFacingLastEnemy =
      aliveEnemies.length <= 1 &&
      leaderSlot !== NONE &&
      ai.units[leaderSlot].status === Status.Field &&
      manhattan(ai.units[leaderSlot].x, ai.units[leaderSlot].y, ai.units[aliveEnemies[0]].x, ai.units[aliveEnemies[0]].y) <= 7;
    const vipUnderPressure =
      !vip &&
      leaderSlot !== NONE &&
      ai.units[leaderSlot].status === Status.Field &&
      (threatState.cellEnemyCount[ai.units[leaderSlot].y * ai.width + ai.units[leaderSlot].x] > 0 ||
        aliveEnemies.some(
          (es) => manhattan(ai.units[leaderSlot].x, ai.units[leaderSlot].y, ai.units[es].x, ai.units[es].y) <= 4,
        ));
    const needsRecTileHeal =
      phase === 'COMBAT' &&
      !hasOwnHpItem &&
      !hasHealTactic &&
      allRecCoords.length > 0 &&
      !vipFacingLastEnemy &&
      !(vipUnderPressure && !onRecNow && unitHpRatio >= 0.35) &&
      (unitHpRatio < (vip ? 0.65 : 0.55) || (onRecNow && unitHpRatio < 0.85));
    let recDistMap: Uint16Array | null = null;
    let myRecDist = 0xffff;
    if (needsRecTileHeal) {
      const safeRec = allRecCoords.filter(([rx, ry]) => {
        const idx = ry * ai.width + rx;
        if (threatState.cellEnemyCount[idx] > 0) return false;
        const occ = unitAt(ai, rx, ry);
        return occ === NONE || occ === slot;
      });
      if (safeRec.length > 0) {
        recDistMap = distanceMapTo(ai, safeRec, u, false);
        myRecDist = recDistMap[u.y * ai.width + u.x];
      }
    }

    for (const [tx, ty] of tiles) {
      if (triggersEarlyEscape(slot, tx, ty)) continue;
      if (triggersDeferredEndingDuel(slot, tx, ty)) continue;

      const tidx = ty * ai.width + tx;
      const tDef = terrainDefence(ai.terrain[tidx]);
      const isRecTile = onRecoveryTerrain(ai, tx, ty);
      const thr = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, undefined, actedSlots, vip);

      // Positional base score (safety + terrain + formation + objectives)
      let posScore = 0;
      const vipCritMul = vip ? 1.28 : 1.0;
      const baseThreat = thr.totalDmg * vipCritMul;
      const effThreat = thr.attackers >= 2 ? baseThreat * (vip ? 1.14 : 1.08) : baseThreat;
      const hpRatio = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
      const lethalRatio = vip
        ? hpRatio < 0.65
          ? 0.56
          : 0.74
        : phase === 'FINISH'
          ? 1.15
          : 0.95;
      const safeAfterHit = o.hp - effThreat;
      const moraleRoutRisk = u.morale < (vip ? 46 : 34);
      const isLethalTile =
        effThreat >= o.hp * lethalRatio ||
        (vip && thr.maxSingleHit * 1.75 >= o.hp) ||
        (vip && u.morale < 35 && (thr.attackers > 0 || thr.hasControlTactic));
      let lethalPen = 0;
      if (isLethalTile) {
        // Hard survival penalty for genuinely lethal HP or imminent VIP morale-rout!
        // In FINISH, non-VIP units never flee to map edges — use a mild caution so they commit to finishing the boss!
        lethalPen = vip
          ? 13500 + effThreat * 4
          : phase === 'FINISH'
            ? 380 + effThreat * 0.4
            : 4200 + effThreat * 2;
        posScore -= lethalPen;
      } else {
        if (vip && thr.hasControlTactic) {
          // Smoothly steer VIP away from confusion/morale-drop sorcerers without trapping VIP in corners
          posScore -= hpRatio < 0.58 ? 1400 : 620;
        }
        if (vip && thr.attackers >= 2) {
          // VIP must avoid multi-enemy crossfire (prevents burst + morale rout!)
          posScore -= 1600 + (thr.attackers - 2) * 650;
        } else if (vip && thr.attackers >= 1 && ourSlots.length >= 4 && aliveEnemies.length >= 4 && phase !== 'ESCAPE') {
          // On large battles with plenty of escorts, VIP prefers zero-threat tiles
          posScore -= hpRatio < 0.72 ? 620 : 280;
        }
        if (thr.totalDmg > 0) {
          // Smooth damage penalty: decisive on 8+ enemy maps so frontliners clear threats quickly!
          const noSustain = !hasOwnHpItem && !hasHealTactic && phase === 'COMBAT';
          const bigMap = phase === 'COMBAT' && aliveEnemies.length >= 8;
          const baseDmgCost = vip ? 0.60 : phase === 'FINISH' ? 0.05 : isBand || isSupply ? 0.38 : bigMap ? 0.14 : 0.12;
          const dmgCost = noSustain && !vip ? baseDmgCost * 1.45 : baseDmgCost;
          posScore -= thr.totalDmg * dmgCost;
          if (effThreat >= o.hp * 0.65 && phase !== 'FINISH') posScore -= vip ? 720 : 240;
          if (!vip && phase === 'COMBAT' && hpRatio < 0.40) posScore -= 240; // badly wounded frontliners rotate back!
          if (noSustain && !vip && thr.attackers >= 2 && safeAfterHit < maxHp(o) * 0.45) {
            posScore -= 460; // Without beans or healers, never solo-dive into 2+ enemies on open ground!
          }
          if (moraleRoutRisk) posScore -= (vip ? 55 : 22) * (46 - u.morale);
          // Divide-and-conquer crowd penalty: avoid diving solo into 3+ enemies!
          if (thr.attackers >= 3 && phase !== 'FINISH') posScore -= (thr.attackers - 2) * (bigMap ? 820 : 650);
          // During FARM with healers/Band, designated tank takes 1 controlled safe hit so #21/#24 stay castable!
          if (phase === 'FARM' && (hasHealTactic || hasBandUnit) && !moraleRoutRisk && safeAfterHit >= maxHp(o) * (vip ? 0.58 : 0.42) && thr.attackers === 1) {
            if (slot === farmTankSlot && squadNeedsFarmScratch) posScore += 520;
            else posScore += vip ? 10 : 75;
          } else if (phase === 'FARM' && !hasHealTactic && !hasBandUnit) {
            posScore -= 90;
          }
          // Engine C — Counter-tank & 5-enemy `+` cluster luring on high-defense terrain!
          if (isCounterClass && !moraleRoutRisk && safeAfterHit >= maxHp(o) * 0.45 && thr.attackers >= 1 && thr.attackers <= 3) {
            if (thr.attackers <= 2) {
              posScore += 45 + tDef * 1.6;
            }
            if (!vip && hasAoECaster && phase === 'COMBAT' && aliveEnemies.length >= 4 && (tDef >= 15 || isRecTile)) {
              let lureCount = 0;
              for (const es of aliveEnemies) {
                const eu = ai.units[es];
                if (eu.mode === AiMode.Hold || eu.mode === AiMode.Wait || (eu.flags & UnitFlag.Confused)) continue;
                const eo = ai.officers[eu.officer];
                if (manhattan(tx, ty, eu.x, eu.y) <= movePoints(eo, ai.items) + 1) lureCount++;
              }
              if (lureCount >= 2) {
                posScore += 90 + Math.min(4, lureCount) * 35;
              }
            }
          }
        } else {
          // Safe zero-threat bonus for VIP on crowded mid/late maps + wounded rotation
          if (vip && aliveEnemies.length >= 3 && phase !== 'ESCAPE') posScore += 380;
          if (phase !== 'FINISH' && (hpRatio < (vip ? 0.68 : 0.44) || moraleRoutRisk)) {
            posScore += vip ? 340 : 220;
          }
          // Engine C — AoE caster parks safely 2..4 tiles behind a forward counter-tank to blast clustered enemies!
          if (unitHasAoE && phase === 'COMBAT' && aliveEnemies.length >= 4) {
            for (const os of ourSlots) {
              if (os === slot || isVipSlot(os)) continue;
              const ou = ai.units[os];
              const oo = ai.officers[ou.officer];
              if (ou.status === Status.Field && CLASS_ATTACK_TYPE[oo.cls] === 0) {
                const dTank = manhattan(tx, ty, ou.x, ou.y);
                if (dTank >= 2 && dTank <= 4) {
                  posScore += 55;
                  break;
                }
              }
            }
          }
        }
      }

      // Terrain defense & recovery tile bonus (extra high when unit has zero beans & no healer!)
      const noSustainDefMul = !hasOwnHpItem && !hasHealTactic && phase === 'COMBAT' ? 1.6 : 1.0;
      posScore += tDef * (thr.attackers > 0 ? 2.0 * noSustainDefMul : 0.45);
      if (isRecTile && (hpRatio < 0.88 || u.morale < 75)) posScore += hpRatio < 0.55 || moraleRoutRisk ? 260 : 120;
      if (ambushCells.has(tidx) && aliveEnemies.length >= 2 && phase !== 'FINISH') {
        posScore -= phase === 'ESCAPE' ? (vip ? 60 : 2400) : vip ? 2400 : 220;
      }
      if (phase === 'ESCAPE' && !vip && escapeCells.has(tidx)) {
        posScore -= 6000; // Never let a non-VIP ally occupy/block the VIP's escape exit tile!
      }
      // VIP dead-end / peninsula trap guard: avoid water/mountain/edge pockets with <=1..2 passable exits!
      if (vip && aliveEnemies.length >= 2 && !(phase === 'ESCAPE' && escapeCells.has(tidx))) {
        const vipMt = CLASS_MOVE_TYPE[o.cls] ?? 0;
        let openExits = 0;
        for (let d = 0; d < 4; d++) {
          const nb = neighbour(ai, tx, ty, d);
          if (!nb) continue;
          const nIdx = nb[1] * ai.width + nb[0];
          if (moveCost(vipMt, ai.terrain[nIdx]) >= 100) continue;
          const occ = unitAt(ai, nb[0], nb[1]);
          if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
          openExits++;
        }
        if (openExits <= 1) posScore -= 480;
      }

      // Team cohesion: stay near controllable allies in COMBAT so units don't get picked off solo
      if (phase === 'COMBAT' && aliveEnemies.length >= 3) {
        let nearAllies = 0;
        for (const os of ourSlots) {
          if (os === slot) continue;
          const ou = ai.units[os];
          if (ou.status === Status.Field && manhattan(tx, ty, ou.x, ou.y) <= 3) nearAllies++;
        }
        posScore += Math.min(3, nearAllies) * 26;
      }

      // Band `+` cross MP adjacency & convergence bonus
      posScore += bandBonusAt(tx, ty);

      // Engine B — FARM pursuit: route farmTankSlot, Band, #18..#20 farmers, AND early ranged/recovery-tile chippers into position!
      if (phase === 'FARM' && sandbagSlot !== NONE && ai.units[sandbagSlot].status === Status.Field) {
        const su = ai.units[sandbagSlot];
        const so = ai.officers[su.officer];
        const sbOnRec = onRecoveryTerrain(ai, su.x, su.y);
        // Never park a melee counterattacking unit adjacent to a fragile sandbag where counterattack would kill it!
        if (CLASS_ATTACK_TYPE[o.cls] === 0 && manhattan(tx, ty, su.x, su.y) === 1) {
          const ourCounter = physicalDamage({
            attack: atk,
            defence: defencePower(so, su.morale, ai.items),
            attackerClass: o.cls,
            defenderClass: so.cls,
            defenderTerrain: terrainAt(ai, su.x, su.y),
            defenderHp: so.hp,
            counter: true,
          });
          if (Math.ceil(ourCounter * 1.5) >= so.hp * (sbOnRec ? 0.85 : 0.55)) {
            posScore -= 1800;
          }
        }
        if (sandbagDistMap && myDistSandbag < 0xffff && sandbagDistMap[tidx] < 0xffff) {
          const sbProgress = myDistSandbag - sandbagDistMap[tidx];
          const dSb = manhattan(tx, ty, su.x, su.y);
          if (slot === farmTankSlot && squadNeedsFarmScratch && safeAfterHit >= maxHp(o) * 0.42) {
            posScore += sbProgress * 125;
          } else if (isBand && thr.totalDmg === 0) {
            if (myDistSandbag > 3) posScore += sbProgress * 52;
            if (dSb >= 2 && dSb <= 3) posScore += 75;
          } else if (hasControlFarmTactic && !isBand && !isSupply && myDistSandbag > 1 && safeAfterHit >= maxHp(o) * 0.45) {
            posScore += sbProgress * 55;
          } else if (sbOnRec && !isBand && !isSupply && atkRange >= 2 && dSb >= 2) {
            // Ranged zero-counter chipper moves into range 2 of recovery-tile boss!
            if (myDistSandbag > 2) posScore += sbProgress * 65;
            if (dSb === 2 && thr.totalDmg === 0) posScore += 110;
          } else if (sbOnRec && !vip && !isBand && !isSupply && !hasBandUnit && !hasHealTactic && safeAfterHit >= maxHp(o) * 0.50) {
            // Early-game melee chipper closes in on recovery-tile boss!
            if (myDistSandbag > 1) posScore += sbProgress * 42;
          }
        }
      }

      // Zero-bean recovery-tile healing: hold villages/forts (+20% HP/turn & +20-30% def) instead of fleeing onto plains,
      // and calmly shuttle to a nearby safe village between waves when unthreatened!
      if (needsRecTileHeal) {
        if (isRecTile && !isLethalTile && safeAfterHit >= maxHp(o) * 0.25) {
          if (thr.totalDmg === 0) {
            posScore += unitHpRatio < 0.65 ? 540 : unitHpRatio < (vip ? 0.85 : 0.82) ? 420 : 120;
          } else if (!vip && thr.attackers === 1 && unitHpRatio < 0.82) {
            posScore += unitHpRatio < 0.65 ? 460 : 360; // Hold the village/fort & auto-regen while counter-tanking 1 pursuer!
          }
        } else if (
          recDistMap &&
          thr.totalDmg === 0 &&
          myRecDist <= 7 &&
          recDistMap[tidx] < 0xffff &&
          unitHpRatio < (vip ? 0.65 : 0.55)
        ) {
          posScore += (myRecDist - recDistMap[tidx]) * 55;
        }
      }

      // VIP Rear-Guard: VIP stays safely behind its local combat escort (never drift >6 tiles away when unthreatened!)
      const vipRearGuard = vip && phase !== 'ESCAPE' && ourSlots.length >= 2 && aliveEnemies.length >= 2;
      if (vipRearGuard && vipEscort) {
        const dCentPrev = manhattan(u.x, u.y, vipEscort.cx, vipEscort.cy);
        const dCentNow = manhattan(tx, ty, vipEscort.cx, vipEscort.cy);
        posScore += (dCentPrev - dCentNow) * (dCentPrev >= 6 ? 62 : 32);
        if (ourSlots.length >= 3 && dCentNow > 6 && dCentNow > dCentPrev && threatState.cellEnemyCount[u.y * ai.width + u.x] === 0) {
          posScore -= (dCentNow - 6) * 85;
        }
        const overtakeUnsafe = ourSlots.length >= 4 || thr.totalDmg > 0 || vipEscort.allWounded;
        if (overtakeUnsafe && unitGoalDist && unitGoalDist[tidx] < vipEscort.frontDist && vipEscort.frontDist < 999) {
          posScore -= 620; // never overtake the local frontline!
        }
      } else if (phase === 'ESCAPE' && !vip && leaderSlot !== NONE && ai.units[leaderSlot].status === Status.Field) {
        // Non-VIP allies in ESCAPE screen & escort the VIP instead of racing ahead to block the exit or trigger ambushes!
        const lu = ai.units[leaderSlot];
        const dVipPrev = manhattan(u.x, u.y, lu.x, lu.y);
        const dVipNow = manhattan(tx, ty, lu.x, lu.y);
        if (dVipNow >= 2 && dVipNow <= 4) posScore += 140;
        else posScore += (dVipPrev - dVipNow) * 45;
      } else if (unitGoalDist && unitGoalDist[tidx] < 0xffff && myDistGoal < 0xffff) {
        // Progress toward goal / wave using exact moveCost Dijkstra (with locked-gate fallback!)
        const progress = myDistGoal - unitGoalDist[tidx];
        const supportCrossHold = (isBand || isSupply) && bandSlots.size > 0 && phase !== 'ESCAPE';
        const moveWeight =
          phase === 'ESCAPE'
            ? vip
              ? 220
              : 110
            : supportCrossHold
              ? myDistGoal > 7
                ? 16
                : 4
              : phase === 'FINISH'
                ? 165
                : phase === 'FARM'
                  ? 10
                  : alliedNpcCount > 0
                    ? 34
                    : 26;
        posScore += progress * moveWeight;
      }

      // Escape objective bonus for VIP/leader in ESCAPE phase
      if (phase === 'ESCAPE' && vip && escapeCells.has(tidx)) {
        posScore += 15000;
      }

      // Treasure pickup bonus (in COMBAT too for nearby non-VIP units so we grab 고취구/청낭서!)
      if (myTreasure && tx === myTreasure.x && ty === myTreasure.y && safeAfterHit > 0) {
        posScore += 520;
      } else if (myTreasure && !vip && !isBand && !isSupply && (phase === 'FARM' || manhattan(u.x, u.y, myTreasure.x, myTreasure.y) <= 7)) {
        const dPrev = manhattan(u.x, u.y, myTreasure.x, myTreasure.y);
        const dNow = manhattan(tx, ty, myTreasure.x, myTreasure.y);
        if (dNow < dPrev && safeAfterHit > o.hp * 0.4) posScore += (dPrev - dNow) * 45;
      }

      // Desired duel adjacency bonus (+100 EXP instant win or gate/item trigger!)
      if (desiredDuel) {
        const eu = ai.units[desiredDuel.enemySlot];
        if (eu.status === Status.Field) {
          const dNow = manhattan(tx, ty, eu.x, eu.y);
          const safeForVipDuel = !vip || desiredDuel.priority || effThreat < o.hp * 0.52;
          if (dNow === 1 && safeForVipDuel) {
            // Only refund lethalPen if the duel is GUARANTEED to defeat the enemy AND unit is not VIP
            // (gated/multi-part duels like 삼영전여포 may not defeat the boss on step 1!).
            if (!vip && desiredDuel.givesDuelExp && lethalPen > 0) {
              const thrWithoutDuel = cellIncomingThreat(
                ai,
                u,
                o,
                tx,
                ty,
                threatState.enemyReach,
                new Set([desiredDuel.enemySlot]),
                actedSlots,
                false,
              );
              const effWithoutDuel = thrWithoutDuel.attackers >= 2 ? thrWithoutDuel.totalDmg * 1.08 : thrWithoutDuel.totalDmg;
              if (desiredDuel.endsBattle || effWithoutDuel < o.hp * lethalRatio) {
                posScore += lethalPen;
              }
            }
            posScore += desiredDuel.priority ? 3000 : 2400;
          } else if (safeForVipDuel) {
            const dPrev = manhattan(u.x, u.y, eu.x, eu.y);
            posScore += (dPrev - dNow) * 75;
          }
        }
      }

      // 1) Candidate: WAIT at (tx, ty)
      // Don't passively stand in enemy attack range while wounded doing nothing (step back or heal instead!)
      const waitIdlePen =
        !isRecTile && phase !== 'FARM' && thr.totalDmg > 0 && hpRatio < (vip ? 0.78 : 0.72) ? 320 : 0;
      candidates.push({
        action: {
          slot,
          destX: tx,
          destY: ty,
          kind: DirectKind.Wait,
          id: 0,
          target: NONE,
          text: tx === u.x && ty === u.y ? '현위치 대기' : `이동 (${tx},${ty})`,
        },
        score: posScore - waitIdlePen,
        expectedExp: desiredDuel && manhattan(tx, ty, ai.units[desiredDuel.enemySlot].x, ai.units[desiredDuel.enemySlot].y) === 1 && desiredDuel.givesDuelExp ? 100 : 0,
        expectedDmg: 0,
        killsTarget: false,
        targetSlot: NONE,
        isChipSetup: false,
      });

      // 2) Candidates: PHYSICAL ATTACK from (tx, ty)
      if (atkRange !== NONE && !isBand && !isSupply) {
        const targets = unitsInRange(ai, u, atkRange, tx, ty, false);
        for (const es of targets) {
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
          const bossChipOnly =
            es === bossSlot &&
            aliveEnemies.length <= 1 &&
            !isFarmableSandbag(bossSlot) &&
            eo.hp <= 240;
          const dynamicBossFarm =
            allowFarmNow &&
            phase !== 'FINISH' &&
            phase !== 'ESCAPE' &&
            remTurns > finishBuffer + 1 &&
            !npcThreatensBoss &&
            es === bossSlot &&
            isFarmableSandbag(bossSlot);
          const isProtected =
            (((protectBoss || dynamicBossFarm) && !bossChipOnly) && es === bossSlot) ||
            (phase === 'FARM' && (es === sandbagSlot || aliveEnemies.length <= 1));

          // HARD GUARD: Never kill protected boss or last sandbag while farming!
          if (kills && isProtected) continue;
          // In ESCAPE phase, VIP must never waste HP on non-lethal counterattacking fights!
          if (phase === 'ESCAPE' && vip && !kills) continue;
          // VIP guard on larger battles or zero-sustain squads: never walk into multi-enemy / heavy-hit / sorcerer melee without a kill!
          if (
            vip &&
            !kills &&
            (ourSlots.length >= 4 || (!hasOwnHpItem && !hasHealTactic && aliveEnemies.length >= 4)) &&
            phase !== 'FINISH' &&
            (thr.attackers >= 2 || effThreat >= o.hp * 0.48 || thr.hasControlTactic)
          ) {
            continue;
          }
          // Don't kill an enemy reserved for a teammate's +100 EXP duel (chip it instead!)
          if (kills && reservedForDuel(es)) continue;
          // Engine B — Crit-safe (1.55x) & counter-safe HP floor on protected sandbags / bosses so FARM NEVER ends early!
          const sbIsRec = isRealRecoverySandbag(es);
          const minKeepHp =
            es === bossSlot && alliedNpcCount > 0 && protectBoss
              ? Math.max(380, Math.trunc(maxHp(eo) * 0.45))
              : sbIsRec
                ? Math.max(240, Math.trunc(maxHp(eo) * 0.32))
                : isFarmableSandbag(es)
                  ? Math.max(380, Math.trunc(maxHp(eo) * 0.55))
                  : 120;
          if (isProtected && eo.hp - Math.ceil(dmg * 1.55) < minKeepHp) continue;

          // Estimate counterattack risk if enemy is counter class (attackType 0) and survives
          let counterDmg = 0;
          if (!kills && CLASS_ATTACK_TYPE[eo.cls] === 0 && !(eu.flags & UnitFlag.Confused)) {
            const cProb = Math.min(1, eo.force / 150);
            const rawC = physicalDamage({
              attack: attackPower(eo, eu.morale, ai.items),
              defence: defencePower(o, u.morale, ai.items),
              attackerClass: eo.cls,
              defenderClass: o.cls,
              defenderTerrain: ai.terrain[tidx],
              defenderHp: o.hp,
              counter: true,
            });
            counterDmg = rawC * cProb;
            if (rawC >= o.hp * (vip ? 0.62 : phase === 'FINISH' ? 1.05 : 0.96)) continue;
            // Combined counterattack + enemy-turn follow-up lethality check (VIP dying is ALWAYS a loss, even in FINISH!)
            if (vip && rawC + effThreat >= o.hp * 0.86) continue;
            if (!vip && phase === 'COMBAT' && !hasOwnHpItem && !hasHealTactic && rawC + effThreat >= o.hp * 0.92) {
              continue;
            }
          }

          const rawExp = combatExp(true, o.level, eo.level, kills, es);
          const eMaxHp = maxHp(eo);
          const eMissingRatio = eMaxHp > 0 ? Math.max(0, 1 - eo.hp / eMaxHp) : 0;
          let sc = posScore + rawExp * 24 * wExp - counterDmg * 0.5;
          // Focus-fire bonus: concentrate damage on already-wounded enemies to eliminate threats faster!
          if (!isProtected && eMissingRatio > 0.05) sc += Math.round(eMissingRatio * 220);

          // Huge bonus to kill/damage an enemy threatening a CONFUSED ally (especially confused VIP!)
          const eReach = threatState.enemyReach.get(es);
          if (eReach) {
            for (const [as, need] of allyNeedsHeal) {
              if (!need.confused || (!controllable.has(as) && !isVipSlot(as))) continue;
              const au = ai.units[as];
              if (eReach.atkCells[au.y * ai.width + au.x]) {
                sc += kills ? (isVipSlot(as) ? 4500 : 1200) : isVipSlot(as) ? 900 : 300;
              }
            }
          }

          // If killing an enemy removes its threat from THIS tile (or wins the battle!), refund the FULL lethalPen!
          if (kills) {
            const winsBattleNow =
              aliveEnemies.length <= 1 || (es === bossSlot && !intel?.routVictoryOnly);
            const thrWithout = cellIncomingThreat(
              ai,
              u,
              o,
              tx,
              ty,
              threatState.enemyReach,
              new Set([es]),
              actedSlots,
              vip,
            );
            const effWithout = thrWithout.attackers >= 2 ? thrWithout.totalDmg * (vip ? 1.14 : 1.08) : thrWithout.totalDmg;
            if (lethalPen > 0 && (winsBattleNow || effWithout < o.hp * lethalRatio)) {
              sc += lethalPen;
            }
            if (winsBattleNow && !isProtected) {
              sc += 5500;
            }
            // Engine A — Last-Hit Auction: defer kill when a reachable higher-EXP ally can finish it!
            if (phase !== 'FINISH' && !winsBattleNow && betterFinisherExists(es)) {
              sc -= 380;
            } else {
              sc += 280 + (es === bossSlot && phase === 'FINISH' ? 2800 : 0);
            }
            // Breakthrough bonus in FINISH: kill enemies blocking the pass to bossSlot!
            if (phase === 'FINISH' && es !== bossSlot) sc += 380;
          } else {
            // Non-lethal hit: reward overleveled/high-tier units chipping an enemy down so a lower-level ally can finish it!
            const hpAfter = eo.hp - dmg;
            const isChipSetup =
              !isProtected &&
              hpAfter > 0 &&
              hpAfter <= 380 &&
              o.level >= eo.level &&
              betterFinisherExists(es, hpAfter);
            if (isChipSetup) sc += 220;
            // Reward focusing boss OR enemies blocking the way in FINISH!
            if (phase === 'FINISH' && es === bossSlot) sc += 820 + dmg * 0.65;
            else if (phase === 'FINISH') sc += 340 + dmg * 0.4;
            else if (es !== bossSlot && activeWaveEnemies.has(es)) sc += 95 + dmg * 0.14;
            // Engine B — Safe FARM chipping on recovery-tile bosses (free ranged +8..16 EXP/turn & rotational melee!)
            // Conversely, avoid physically grinding down a non-recovery sandbag when zero-damage tactic farming is active!
            if (es === bossSlot && aliveEnemies.length <= 1 && effThreat < o.hp * lethalRatio) {
              sc += sbIsRec ? (atkRange >= 2 ? 420 : 320) : hasBandUnit || hasAreaHealNow || hasFarmTacticNow ? -240 : 220;
            } else if (phase === 'FARM' && es === sandbagSlot && effThreat < o.hp * lethalRatio) {
              sc += sbIsRec ? (atkRange >= 2 ? 420 : 280) : hasBandUnit || hasAreaHealNow || hasFarmTacticNow ? -280 : 120;
            }
          }

          candidates.push({
            action: {
              slot,
              destX: tx,
              destY: ty,
              kind: DirectKind.Attack,
              id: 0,
              target: es,
              text: `${nameOf(es)} 공격${kills ? '(격파)' : ''}`,
            },
            score: sc,
            expectedExp: rawExp,
            expectedDmg: dmg,
            killsTarget: kills,
            targetSlot: es,
            isChipSetup: !kills && !isProtected && eo.hp - dmg > 0 && eo.hp - dmg <= 380 && o.level >= eo.level,
          });
        }
      }

      // 3) Candidates: TACTICS from (tx, ty) (MOVE-THEN-CAST!)
      for (const tid of castable) {
        const power = TACTIC_POWER[tid];
        if (tid <= 14) {
          // Offensive damage / AoE tactics!
          const elem = tdiv(tid, 5);
          if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
          const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
          for (const es of targets) {
            const eu = ai.units[es];
            const eo = ai.officers[eu.officer];
            const eTerr = terrainAt(ai, eu.x, eu.y);
            if (!tacticTerrainOk(elem, eTerr)) continue;

            // Evaluate center + 4 orthogonal neighbours if AoE (tid % 5 >= 3)!
            const hitList: number[] = [es];
            if (tid % 5 >= 3) {
              for (let d = 0; d < 4; d++) {
                const n = neighbour(ai, eu.x, eu.y, d);
                if (!n || !tacticTerrainOk(elem, terrainAt(ai, n[0], n[1]))) continue;
                const v = unitAt(ai, n[0], n[1]);
                if (v !== NONE && !sideOf(v)) hitList.push(v);
              }
            }

            let sumExp = 0;
            let sumDmg = 0;
            let killsAny = false;
            let violatesProtect = false;
            let killedSlots: number[] = [];

            for (const hs of hitList) {
              const hu = ai.units[hs];
              const ho = ai.officers[hu.officer];
              const est = expectedTacticDamage(o, ho, elem, power, terrainAt(ai, hu.x, hu.y), ai.weather, 2);
              const kills = est.dmg >= ho.hp;
              const isProt =
                (protectBoss && hs === bossSlot) ||
                (phase === 'FARM' && (hs === sandbagSlot || aliveEnemies.length <= 1));
              const protFloor = isRealRecoverySandbag(hs)
                ? Math.max(240, Math.trunc(maxHp(ho) * 0.32))
                : Math.max(380, Math.trunc(maxHp(ho) * 0.55));
              if ((isProt && (kills || ho.hp - Math.ceil(est.dmg * 1.35) < protFloor)) || (kills && reservedForDuel(hs))) {
                violatesProtect = true;
                break;
              }
              const eGain = combatExp(true, o.level, ho.level, kills, hs) * est.hitChance;
              sumExp += eGain;
              sumDmg += est.dmg * est.hitChance;
              if (kills) {
                killsAny = true;
                killedSlots.push(hs);
              }
            }
            if (violatesProtect || sumExp < 1) continue;

            let sc = posScore + sumExp * 23 * wExp + sumDmg * 0.28 - TACTIC_MP[tid] * 1.4;
            // Big bonus for multi-target AoE clusters (3-5 enemies hit in one cast!)
            if (hitList.length >= 2) sc += (hitList.length - 1) * 260;
            if (killsAny) {
              const killSet = new Set(killedSlots);
              const winsBattleNow =
                killedSlots.length >= aliveEnemies.length ||
                (killSet.has(bossSlot) && !intel?.routVictoryOnly);
              const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, killSet, actedSlots, vip);
              const effWithout = thrWithout.attackers >= 2 ? thrWithout.totalDmg * 1.08 : thrWithout.totalDmg;
              if (lethalPen > 0 && (winsBattleNow || effWithout < o.hp * lethalRatio)) {
                sc += lethalPen;
              }
              if (winsBattleNow) sc += 5200;
              if (phase === 'FINISH' && killSet.has(bossSlot)) sc += 2600;
            } else if (phase === 'FINISH' && hitList.includes(bossSlot)) {
              sc += 650 + sumDmg * 0.55;
            }
            // Prefer saving MP if physical kill gives identical/better EXP on single target
            candidates.push({
              action: {
                slot,
                destX: tx,
                destY: ty,
                kind: DirectKind.Tactic,
                id: tid,
                target: es,
                text: `책략#${tid} → ${nameOf(es)}${hitList.length > 1 ? `(${hitList.length}기)` : ''}`,
              },
              score: sc,
              expectedExp: sumExp,
              expectedDmg: sumDmg,
              killsTarget: killsAny,
              targetSlot: es,
              isChipSetup: !killsAny && hitList.length >= 1,
            });
          }
        } else if (tid <= 20) {
          // Confusion (15..17) or Morale drop (18..20): ALWAYS +8 EXP on cast (even if target resists!), zero HP damage!
          // Suppress zero-damage control farming in FINISH/ESCAPE so fighters march & attack!
          if (phase === 'FINISH' || phase === 'ESCAPE') continue;
          const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
          for (const es of targets) {
            const eu = ai.units[es];
            const eo = ai.officers[eu.officer];
            const isProt =
              (protectBoss && es === bossSlot) ||
              (phase === 'FARM' && (es === sandbagSlot || aliveEnemies.length <= 1));
            // Guard: NEVER drop a protected sandbag's morale near 0 (setMorale <30 can auto-confuse + 0 morale = instant rout!)
            if (isProt && tid >= 18 && ((eu.flags & UnitFlag.Confused) || eu.morale <= 45)) continue;
            if (isProt && tid <= 17 && eu.morale <= 30) continue;
            // In FARM before area heals (#30..#35) are unlocked, don't confuse an unconfused sandbag on the exact turn we need a scratch!
            if (phase === 'FARM' && es === sandbagSlot && tid <= 17 && !hasAreaHealNow && squadNeedsFarmScratch && !(eu.flags & UnitFlag.Confused)) continue;
            // Skip redundant confusion on already-confused enemy unless farming EXP
            if (tid <= 17 && (eu.flags & UnitFlag.Confused) && phase !== 'FARM') continue;
            const rawExp = 8;
            let sc = posScore + rawExp * 22 * wExp - TACTIC_MP[tid] * 1.6;
            // Extra tactical value for confusing dangerous threats in COMBAT; penalize 0-damage morale drops in heavy COMBAT
            if (phase === 'COMBAT' && tid <= 17 && !(eu.flags & UnitFlag.Confused)) sc += 120;
            if (phase === 'COMBAT' && tid >= 18 && aliveEnemies.length >= 6) sc -= 160;
            if (phase === 'FARM') sc += 260; // high-priority zero-damage +8 EXP farming!
            candidates.push({
              action: {
                slot,
                destX: tx,
                destY: ty,
                kind: DirectKind.Tactic,
                id: tid,
                target: es,
                text: `${tid <= 17 ? '혼란' : '견제'}#${tid} → ${nameOf(es)}`,
              },
              score: sc,
              expectedExp: rawExp,
              expectedDmg: 0,
              killsTarget: false,
              targetSlot: es,
              isChipSetup: false,
            });
          }
        } else if (tid <= 29) {
          // Single heal / morale (#21..#29): +12 EXP for Band/Supply, +8 EXP for everyone else!
          const hKind = healKind(tid);
          // In FINISH/ESCAPE, fighters skip pure morale-encourage; non-attacking Band/Supply still cast in FINISH!
          if (phase === 'ESCAPE' && (hKind & 1) === 0) continue;
          if (phase === 'FINISH' && !isBand && !isSupply && (hKind & 1) === 0) continue;
          const rawExp = isBand || isSupply ? 12 : 8;
          const allies = unitsInRange(ai, u, power | 0x80, tx, ty, true);
          for (const as of allies) {
            const au = ai.units[as];
            const ao = ai.officers[au.officer];
            if (!healUseful(hKind, ao, au.morale, (au.flags & UnitFlag.Confused) !== 0)) continue;
            const need = allyNeedsHeal.get(as);
            const isEmergencyHeal = Boolean(
              need && (((hKind & 1) && (need.inDanger || need.hpRatio < 0.58)) || ((hKind & 2) && (need.confused || au.morale < 42))),
            );
            if (phase === 'ESCAPE' && !isEmergencyHeal) continue;
            if (phase === 'FINISH' && !isBand && !isSupply && !isEmergencyHeal) continue;
            // In COMBAT (3+ enemies), combat fighters only cast #21..#23 encourage if target is actually low morale/confused (don't camp at spawn!)
            if (phase === 'COMBAT' && !isBand && !isSupply && !vip && aliveEnemies.length >= 3 && (hKind & 1) === 0 && !isEmergencyHeal && au.morale >= 72) {
              continue;
            }
            const expMul = phase === 'FARM' ? 32 : isBand || isSupply || vip ? 24 : 18;
            let sc = posScore + rawExp * expMul * wExp - TACTIC_MP[tid] * 1.5;
            // Emergency heal bonus!
            if (need) {
              if ((hKind & 1) && need.inDanger) sc += isVipSlot(as) ? 4500 : 1800;
              else if ((hKind & 1) && need.hpRatio < 0.65) sc += 320 + (1 - need.hpRatio) * 350;
              if ((hKind & 2) && need.confused) sc += 480;
              if ((hKind & 2) && au.morale < 45) sc += 220;
            }
            // Prefer cheaper single-stat heals (#21/#24, 4 MP) over big/dual heals (#27..#29) so multiple healers share 1 wounded tank!
            if (TACTIC_MP[tid] <= 6) sc += 55;
            if (phase === 'FARM' && (tid === 21 || tid === 24)) sc += 85;
            if (phase === 'FARM' && hKind === 3) sc -= 90;
            candidates.push({
              action: {
                slot,
                destX: tx,
                destY: ty,
                kind: DirectKind.Tactic,
                id: tid,
                target: as,
                text: `지원#${tid} → ${nameOf(as)}`,
              },
              score: sc,
              expectedExp: rawExp,
              expectedDmg: 0,
              killsTarget: false,
              targetSlot: as,
              isChipSetup: false,
            });
          }
        } else {
          // Area heal (#30..#35): +8 EXP! Note: MAIN.EXE 1cb6:baf6 executes without healUseful check whenever allies.length > 0!
          const sub = (tid - 30) % 3;
          const hKind = healKind(tid);
          if (phase === 'ESCAPE' && (hKind & 1) === 0) continue;
          if (phase === 'FINISH' && !isBand && !isSupply && (hKind & 1) === 0) continue;
          const allies = unitsInRange(ai, u, sub | 0x80, tx, ty, true);
          let usefulCount = 0;
          let dangerSaved = 0;
          let urgentAny = false;
          for (const as of allies) {
            const au = ai.units[as];
            const ao = ai.officers[au.officer];
            if (healUseful(hKind, ao, au.morale, (au.flags & UnitFlag.Confused) !== 0)) {
              usefulCount++;
              const need = allyNeedsHeal.get(as);
              if (need && (need.inDanger || need.hpRatio < 0.58 || need.confused)) urgentAny = true;
              if ((hKind & 1) && need?.inDanger) {
                dangerSaved += isVipSlot(as) ? 4500 : 1600;
              }
            }
          }
          if (phase === 'ESCAPE' && !urgentAny) continue;
          if (phase === 'FINISH' && !isBand && !isSupply && !urgentAny) continue;
          if (phase === 'COMBAT' && !isBand && !isSupply && !vip && aliveEnemies.length >= 3 && (hKind & 1) === 0 && !urgentAny) {
            continue;
          }
          // Band/Supply/Sorcerer (cls 12/18/15) move-and-cast #30..#35 (+8 EXP/turn, 1cb6:baf6) while staying in their infinite-MP `+` cross!
          const canFarmArea =
            allies.length > 0 &&
            (phase === 'FARM' ||
              ((phase === 'COMBAT' || (phase === 'FINISH' && (isBand || isSupply))) &&
                isSupportCaster &&
                thr.totalDmg === 0));
          if (usefulCount > 0 || canFarmArea) {
            const rawExp = 8;
            const expMul = phase === 'FARM' ? 31 : usefulCount > 0 ? 24 : 22;
            const sc =
              posScore +
              rawExp * expMul * wExp +
              usefulCount * 55 +
              dangerSaved -
              TACTIC_MP[tid] * 1.4 -
              (usefulCount === 0 ? 30 : 0);
            candidates.push({
              action: {
                slot,
                destX: tx,
                destY: ty,
                kind: DirectKind.Tactic,
                id: tid,
                target: NONE,
                text: `광역지원#${tid}(${usefulCount || allies.length}기)`,
              },
              score: sc,
              expectedExp: rawExp,
              expectedDmg: 0,
              killsTarget: false,
              targetSlot: NONE,
              isChipSetup: false,
            });
          }
        }
      }

      // 4) Candidates: EMERGENCY HEALING ITEMS (콩/보리/쌀/상약/원군서) & TACTIC BOOKS!
      for (let itemIdx = 0; itemIdx < o.items.length; itemIdx++) {
        const itemId = o.items[itemIdx];
        if (itemId === NONE) continue;
        const hSpec = healingItemSpec(itemId);
        if (hSpec) {
          if (hSpec.area) {
            const allies = unitsInRange(ai, u, hSpec.rangeShape, tx, ty, true);
            let dangerCount = 0;
            let vipSaved = false;
            for (const as of allies) {
              // NEVER spend 0-EXP healing items on disposable allied NPCs (only controllable allies or VIP!)
              if (!controllable.has(as) && !isVipSlot(as)) continue;
              const need = allyNeedsHeal.get(as);
              if (need && ((hSpec.kind & 1) && (need.inDanger || need.hpRatio < 0.45))) {
                dangerCount++;
                if (isVipSlot(as)) vipSaved = true;
              }
            }
            if (dangerCount >= 2 || vipSaved) {
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Item,
                  id: itemIdx,
                  target: NONE,
                  text: `도구 ${hSpec.defaultName}`,
                },
                score: posScore + (vipSaved ? 4200 : 1400) + dangerCount * 220,
                expectedExp: 0,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: NONE,
                isChipSetup: false,
              });
            }
          } else {
            const allies = unitsInRange(ai, u, hSpec.rangeShape, tx, ty, true);
            for (const as of allies) {
              // NEVER spend 0-EXP healing items on disposable allied NPCs (only controllable allies or VIP!)
              if (!controllable.has(as) && !isVipSlot(as)) continue;
              // Never walk onto a lethal tile just to hand a bean to another non-VIP ally!
              if (as !== slot && !isVipSlot(as) && isLethalTile) continue;
              const au = ai.units[as];
              const ao = ai.officers[au.officer];
              const need = allyNeedsHeal.get(as);
              if (!need || !healUseful(hSpec.kind, ao, au.morale, need.confused)) continue;
              // Prevent double-beaning an ally that hasn't moved yet unless its HP is already critically low!
              const alreadyActed = actedSlots.has(as) || as === slot;
              const critHp = need.hpRatio < (isVipSlot(as) ? 0.55 : 0.42);
              const preEngageSelfHeal = as === slot && need.hpRatio < 0.72 && need.missingHp >= 160;
              const urgentHp = (hSpec.kind & 1) !== 0 && (critHp || preEngageSelfHeal || (alreadyActed && need.inDanger && need.hpRatio < 0.78));
              // Never waste a turn using a morale-only item (술) on a critically low-HP ally when HP heal is what saves them!
              const urgentMorale =
                (hSpec.kind & 2) !== 0 &&
                ((need.confused && need.hpRatio >= 0.45) || (au.morale < 34 && need.hpRatio >= 0.45));
              if (!urgentHp && !urgentMorale) continue;
              const healBonus = isVipSlot(as) && (need.inDanger || critHp)
                ? 4400
                : alreadyActed && need.inDanger
                  ? 1750
                  : critHp
                    ? 620
                    : 220;
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Item,
                  id: itemIdx,
                  target: as,
                  text: `${hSpec.defaultName} → ${nameOf(as)}`,
                },
                score: posScore + healBonus,
                expectedExp: 0,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: as,
                isChipSetup: false,
              });
            }
          }
        } else if (itemId >= 0x22 && itemId <= 0x2a) {
          // Offensive bomb / tactic book (0x22..0x2a) -> grants FULL combatExp (including kill!)
          const d = itemId - 0x22;
          const elem = 2 - tdiv(d, 3);
          const power = d % 3;
          if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
          const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
          for (const es of targets) {
            const eu = ai.units[es];
            const eo = ai.officers[eu.officer];
            const eTerr = terrainAt(ai, eu.x, eu.y);
            if (!tacticTerrainOk(elem, eTerr)) continue;
            const est = expectedTacticDamage(o, eo, elem, power, eTerr, ai.weather, 3);
            const kills = est.dmg >= eo.hp;
            const isProt =
              (protectBoss && es === bossSlot) ||
              (phase === 'FARM' && (es === sandbagSlot || aliveEnemies.length <= 1));
            const minKeepHp =
              es === bossSlot && alliedNpcCount > 0 && protectBoss
                ? Math.max(360, Math.trunc(maxHp(eo) * 0.45))
                : 180;
            if (isProt && (kills || eo.hp - est.dmg < minKeepHp)) continue;
            const rawExp = combatExp(true, o.level, eo.level, kills, es);
            // Only spend books when they give meaningful EXP (>= 12) or lethal finish!
            if (rawExp < 12 && !kills && phase !== 'FINISH') continue;
            candidates.push({
              action: {
                slot,
                destX: tx,
                destY: ty,
                kind: DirectKind.Item,
                id: itemIdx,
                target: es,
                text: `책략서#${itemId} → ${nameOf(es)}`,
              },
              score: posScore + rawExp * 20 * wExp + (kills ? 160 : 0) - 65,
              expectedExp: rawExp,
              expectedDmg: est.dmg,
              killsTarget: kills,
              targetSlot: es,
              isChipSetup: !kills,
            });
          }
        }
      }
    }

    return candidates;
  };

  // Iteratively select the highest-leverage next unit & action (dynamic AI-chosen execution order!)
  const maxSteps = ourSlots.length;
  for (let step = 0; step < maxSteps; step++) {
    stepReachCache = new Map();
    const unacted = remainingUnacted();
    if (unacted.length === 0) break;

    let chosenBest: ScoredCandidate | null = null;
    let chosenPriority = -1e9;

    for (const slot of unacted) {
      const cands = evaluateUnitCandidates(slot);
      if (cands.length === 0) continue;
      let best = cands[0];
      for (let i = 1; i < cands.length; i++) {
        if (cands[i].score > best.score) best = cands[i];
      }

      // Action-ordering priority:
      //  1. Emergency heals/saves act FIRST (before wounded allies move/fight)
      //  2. In FARM, small single-stat heals (#21/#24, +12 EXP for Band/Supply) act BEFORE full/area heals!
      //  3. Weak non-lethal chippers act BEFORE heavy hitters/finishers (maximizes hits & EXP per enemy!)
      //  4. Highest-EXP-weight finishers act BEFORE lower-weight finishers (Engine A Last-Hit Auction!)
      //  5. Positional moves / support farmers act last
      let orderPrio = best.score;
      const wSlot = expWeights.get(slot) ?? 1.0;
      if (best.action.kind === DirectKind.Item && best.score >= 1200) orderPrio += 5000;
      else if (best.action.kind === DirectKind.Tactic && best.action.id >= 21 && best.score >= 1400) orderPrio += 4800;
      else if (phase === 'FARM' && best.action.kind === DirectKind.Tactic && (best.action.id === 21 || best.action.id === 24)) orderPrio += 1500;
      else if (best.isChipSetup && phase !== 'FINISH') orderPrio += 1200;
      else if (best.killsTarget) orderPrio += 650 + Math.round(wSlot * 260);
      else if (best.action.kind === DirectKind.Wait) orderPrio -= 400;

      if (orderPrio > chosenPriority) {
        chosenPriority = orderPrio;
        chosenBest = best;
      }
    }

    if (!chosenBest) break;

    const act = chosenBest.action;
    plannedActions.push(act);
    actedSlots.add(act.slot);
    totalExpectedExp += chosenBest.expectedExp;

    // Advance the working state cleanly so subsequent units see updated positions, HP, MP, & dead enemies!
    let enemyDied = false;
    executeDirectUnit(ai, cs, act, (leftSlot) => {
      unitLeaves(ai, leftSlot);
      if (leftSlot >= PLAYER_SLOTS) enemyDied = true;
    });
    if (enemyDied) {
      threatState = computeEnemyThreatMaps(ai, getAliveEnemies(), actedSlots);
    }
  }

  // ============================================================================
  // Fast 3-Seed Exact 1-Ply Safety Verification & Multi-Unit Repair (0 VIP deaths / ~0 retreats!)
  // ============================================================================
  if (verifySafety && plannedActions.length > 0 && enemySlots.length > 0) {
    type PlanEval = {
      vipKilled: boolean;
      deadAllies: number[];
      vipCrit: boolean;
      vipMinHpRatio: number;
      earlyWin: boolean;
    };

    const isPlanBetter = (cand: PlanEval, baseEval: PlanEval): boolean => {
      if (cand.vipKilled !== baseEval.vipKilled) return !cand.vipKilled;
      if (cand.deadAllies.length !== baseEval.deadAllies.length) {
        return cand.deadAllies.length < baseEval.deadAllies.length;
      }
      if (cand.vipCrit !== baseEval.vipCrit) return !cand.vipCrit;
      if (phase === 'FARM' && cand.earlyWin !== baseEval.earlyWin) return !cand.earlyWin;
      return cand.vipMinHpRatio > baseEval.vipMinHpRatio + 0.06;
    };

    const evalPlanOneSeed = (acts: DirectAction[], simSeed: number): PlanEval => {
      const sim = cloneWorkingState(buildWorkingState(bs, terrain, items, simSeed), simSeed);
      const origHpBySlot = new Int32Array(PLAYER_SLOTS);
      for (const s of ourSlots) {
        if (sim.ai.units[s].status === Status.Field) {
          origHpBySlot[s] = sim.ai.officers[sim.ai.units[s].officer].hp;
        }
      }
      const deadAllies: number[] = [];
      let vipKilled = false;
      const onLeave = (s: number) => {
        unitLeaves(sim.ai, s);
        if (s < PLAYER_SLOTS && (controllable.has(s) || isVipSlot(s))) {
          if (!deadAllies.includes(s)) deadAllies.push(s);
          if (isVipSlot(s)) vipKilled = true;
        }
      };
      for (const a of acts) {
        executeDirectUnit(sim.ai, sim.cs, a, onLeave);
        // Check immediate escape win
        if (phase === 'ESCAPE' && isVipSlot(a.slot)) {
          const vu = sim.ai.units[a.slot];
          if (vu.status === Status.Field && escapeCells.has(vu.y * sim.ai.width + vu.x)) {
            return { vipKilled, deadAllies, vipCrit: false, vipMinHpRatio: vipKilled ? 0 : 1, earlyWin: false };
          }
        }
        // Check immediate duel triggers (winning duels remove enemy opponent; ending duels win battle immediately!)
        for (const d of activeDuels) {
          const au = sim.ai.units[d.allySlot];
          const eu = sim.ai.units[d.enemySlot];
          if (au.status !== Status.Field || eu.status !== Status.Field) continue;
          if (manhattan(au.x, au.y, eu.x, eu.y) !== 1) continue;
          if (d.givesDuelExp) unitLeaves(sim.ai, d.enemySlot);
          if (d.endsBattle && phase !== 'FARM') {
            return { vipKilled, deadAllies, vipCrit: false, vipMinHpRatio: vipKilled ? 0 : 1, earlyWin: false };
          }
        }
      }
      const enemiesAfterOurs: number[] = [];
      for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
        if (sim.ai.units[s].status === Status.Field) enemiesAfterOurs.push(s);
      }
      // If battle is already won on player turn (boss defeated or all enemies routed with no exit requirement), no enemy turn occurs!
      const bossDeadBeforeEnemy =
        bossSlot !== NONE &&
        !intel?.routVictoryOnly &&
        victoryOfficerOnField &&
        sim.ai.units[bossSlot].status !== Status.Field;
      if (phase !== 'FARM' && (bossDeadBeforeEnemy || (enemiesAfterOurs.length === 0 && escapeCoords.length === 0))) {
        return { vipKilled, deadAllies, vipCrit: false, vipMinHpRatio: vipKilled ? 0 : 1, earlyWin: false };
      }

      const simCombined = { ...sim.ai, closeup: sim.cs.closeup, officerIds: sim.cs.officerIds };
      // Match MAIN.EXE pass 1: tryCure + clear Moved/Acted + actionOrder(false)
      for (const es of enemiesAfterOurs) {
        const eu = simCombined.units[es];
        if (eu.status !== Status.Field) continue;
        eu.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
        tryCure(simCombined.rng, eu, simCombined.officers[eu.officer].lead);
      }
      for (const es of actionOrder(simCombined, false)) {
        const eu = simCombined.units[es];
        if (eu.status !== Status.Field) continue;
        aiPrepare(simCombined, eu);
        const turnRes = aiTakeTurn(simCombined, eu);
        if (!turnRes) continue;
        if (turnRes.hit) for (const l of turnRes.hit.left) onLeave(l);
        if (turnRes.cast) for (const l of turnRes.cast.left) onLeave(l);
      }

      // Check earlyWin AFTER enemy turn too (catches accidental counterattack kills on sandbag during FARM!)
      let enemiesAfterAll = 0;
      for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
        if (simCombined.units[s].status === Status.Field) enemiesAfterAll++;
      }
      const bossDeadAfter = bossSlot !== NONE && simCombined.units[bossSlot].status !== Status.Field;
      const earlyWin = phase === 'FARM' && (enemiesAfterAll === 0 || (protectBoss && bossDeadAfter));

      // Zero-sustain non-VIP crit-margin guard: with 0 beans and no healer in COMBAT, dropping below 22% HP after
      // taking damage leaves the ally 1 crit from death with no way to heal — flag it for verifySafety retreat!
      if (phase === 'COMBAT' && !hasHealTactic && totalTeamHpItems === 0) {
        for (const s of ourSlots) {
          if (isVipSlot(s) || deadAllies.includes(s)) continue;
          const au = simCombined.units[s];
          if (au.status !== Status.Field) continue;
          const ao = simCombined.officers[au.officer];
          const origHp = origHpBySlot[s];
          if (ao.hp < origHp && ao.hp * 100 < maxHp(ao) * 22) {
            deadAllies.push(s);
          }
        }
      }

      // Track VIP confusion/critical low HP separately from VIP death!
      let vipCrit = false;
      let vipMinHpRatio = vipKilled ? 0 : 1;
      for (let s = 0; s < PLAYER_SLOTS; s++) {
        if (!isVipSlot(s)) continue;
        const vu = simCombined.units[s];
        if (vu.status !== Status.Field) {
          vipMinHpRatio = 0;
          continue;
        }
        const vo = simCombined.officers[vu.officer];
        const mhp = maxHp(vo);
        const ratio = mhp > 0 ? vo.hp / mhp : 1;
        if (ratio < vipMinHpRatio) vipMinHpRatio = ratio;
        const vipHasHpItem = vo.items.some((id) => {
          const h = healingItemSpec(id);
          return Boolean(h && !h.area && (h.kind & 1) !== 0);
        });
        let inEnemyZoc = false;
        for (let d = 0; d < 4; d++) {
          const nb = neighbour(simCombined, vu.x, vu.y, d);
          if (!nb) continue;
          const occ = unitAt(simCombined, nb[0], nb[1]);
          if (occ >= PLAYER_SLOTS && occ !== NONE && !(simCombined.units[occ].flags & UnitFlag.Confused)) {
            inEnemyZoc = true;
            break;
          }
        }
        const critThresh = !vipHasHpItem ? (inEnemyZoc ? 0.68 : 0.52) : inEnemyZoc ? 0.48 : 0.28;
        if ((vu.flags & UnitFlag.Confused) || ratio < critThresh || vu.morale < 30) {
          vipCrit = true;
        }
      }
      return { vipKilled, deadAllies, vipCrit, vipMinHpRatio, earlyWin };
    };

    const evalPlan = (acts: DirectAction[]): PlanEval => {
      const seeds = [98765 + bs.turn * 31, 424242 + bs.turn * 131, 77777 + bs.turn * 59];
      let vipKilled = false;
      let vipCrit = false;
      let vipMinHpRatio = 1;
      let earlyWin = false;
      const deadSet = new Set<number>();
      for (const sd of seeds) {
        const r = evalPlanOneSeed(acts, sd);
        if (r.vipKilled) vipKilled = true;
        if (r.vipCrit) vipCrit = true;
        if (r.vipMinHpRatio < vipMinHpRatio) vipMinHpRatio = r.vipMinHpRatio;
        if (r.earlyWin) earlyWin = true;
        for (const d of r.deadAllies) deadSet.add(d);
      }
      return {
        vipKilled,
        deadAllies: [...deadSet],
        vipCrit,
        vipMinHpRatio,
        earlyWin,
      };
    };

    const check = evalPlan(plannedActions);
    const needRepair =
      phase === 'FINISH'
        ? check.vipKilled || check.vipCrit
        : check.vipKilled || check.deadAllies.length > 0 || check.vipCrit || (phase === 'FARM' && check.earlyWin);
    if (needRepair) {
      const base = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
      const baseThreat = computeEnemyThreatMaps(base.ai, enemySlots);
      let repaired = plannedActions.map((a) => ({ ...a }));
      let checkRep = check;

      // Repair Step 0 (Engine B): If FARM plan accidentally kills the sandbag (via crit or counterattack!),
      // cancel attacks targeting the sandbag from last to first until earlyWin clears!
      if (phase === 'FARM' && checkRep.earlyWin) {
        for (let i = repaired.length - 1; i >= 0 && checkRep.earlyWin; i--) {
          const a = repaired[i];
          const hitsSandbag =
            a.kind === DirectKind.Attack ||
            (a.kind === DirectKind.Tactic && a.id <= 14);
          if (!hitsSandbag) continue;
          const trial = repaired.slice();
          trial[i] = {
            slot: a.slot,
            destX: a.destX,
            destY: a.destY,
            kind: DirectKind.Wait,
            id: 0,
            target: NONE,
            text: `샌드백 보호 대기 (${a.destX},${a.destY})`,
          };
          const ev = evalPlan(trial);
          if (isPlanBetter(ev, checkRep)) {
            repaired = trial;
            checkRep = ev;
          }
        }
        // If sandbag STILL dies via enemy-turn counterattack, step adjacent melee ally 1 tile back!
        if (checkRep.earlyWin && sandbagSlot !== NONE && base.ai.units[sandbagSlot].status === Status.Field) {
          const su = base.ai.units[sandbagSlot];
          const res0 = new Set(repaired.map((a) => a.destY * base.ai.width + a.destX));
          for (let i = repaired.length - 1; i >= 0 && checkRep.earlyWin; i--) {
            const a = repaired[i];
            if (manhattan(a.destX, a.destY, su.x, su.y) !== 1) continue;
            const tiles0 = reachableTiles(base.ai, a.slot);
            const safeStep = tiles0.find(
              ([tx, ty]) =>
                manhattan(tx, ty, su.x, su.y) >= 2 &&
                (!res0.has(ty * base.ai.width + tx) || (tx === base.ai.units[a.slot].x && ty === base.ai.units[a.slot].y)),
            );
            if (!safeStep) continue;
            const trial = repaired.slice();
            trial[i] = {
              slot: a.slot,
              destX: safeStep[0],
              destY: safeStep[1],
              kind: DirectKind.Wait,
              id: 0,
              target: NONE,
              text: `반격 회피 (${safeStep[0]},${safeStep[1]})`,
            };
            const ev = evalPlan(trial);
            if (isPlanBetter(ev, checkRep)) {
              repaired = trial;
              checkRep = ev;
            }
          }
        }
      }

      // Priority list of slots to protect: VIP first if killed or crit, then other dying allies (skip non-VIP in FINISH!)
      const targetsToFix: number[] = [];
      for (let s = 0; s < PLAYER_SLOTS; s++) {
        if (isVipSlot(s) && (check.vipKilled || check.vipCrit)) targetsToFix.push(s);
      }
      if (phase !== 'FINISH') {
        for (const ds of check.deadAllies) {
          if (!targetsToFix.includes(ds)) targetsToFix.push(ds);
        }
      }

      const reservedDest = () => {
        const set = new Set<number>();
        for (const a of repaired) set.add(a.destY * base.ai.width + a.destX);
        return set;
      };

      // Repair Step 1: For each dying/critical ally, test top 6 safest tiles (+ self-heal/cure) via live evalPlan!
      // For VIP, also allow claiming a safe tile reserved by a non-VIP teammate (evicting the teammate to a free tile)!
      for (const deadSlot of targetsToFix) {
        const idx = repaired.findIndex((a) => a.slot === deadSlot);
        if (idx < 0) continue; // confused ally can't move itself -> handled in Step 2!
        const u = base.ai.units[deadSlot];
        const o = base.ai.officers[u.officer];
        const vipTarget = isVipSlot(deadSlot);
        const escortRef = vipTarget && phase !== 'ESCAPE' ? getLocalVipEscort(u, null) : null;
        const vipEscDist = vipTarget && phase === 'ESCAPE' ? getGoalDistForUnit(u) : null;
        const vipEscCur = vipEscDist ? vipEscDist[u.y * base.ai.width + u.x] : 0xffff;
        const res = reservedDest();
        const curKey = repaired[idx].destY * base.ai.width + repaired[idx].destX;
        res.delete(curKey);
        const tiles = reachableTiles(base.ai, deadSlot);
        const rankedTiles: { x: number; y: number; sc: number; thr: number; blockerSlot: number }[] = [];
        for (const [tx, ty] of tiles) {
          if (triggersEarlyEscape(deadSlot, tx, ty)) continue;
          const key = ty * base.ai.width + tx;
          let blockerSlot = NONE;
          if (res.has(key)) {
            const bAct = repaired.find((a) => a.slot !== deadSlot && a.destX === tx && a.destY === ty);
            if (!bAct) continue;
            // Only allow VIP to evict a non-VIP teammate, or allow staying on own tile if blocker can step aside
            if (!vipTarget && !(tx === u.x && ty === u.y)) continue;
            if (isVipSlot(bAct.slot)) continue;
            blockerSlot = bAct.slot;
          }
          const thr = cellIncomingThreat(base.ai, u, o, tx, ty, baseThreat.enemyReach);
          const onEdge = tx === 0 || ty === 0 || tx === base.ai.width - 1 || ty === base.ai.height - 1;
          const onCorner = (tx === 0 || tx === base.ai.width - 1) && (ty === 0 || ty === base.ai.height - 1);
          let pocketPen = 0;
          if (vipTarget && !(phase === 'ESCAPE' && escapeCells.has(key))) {
            const vMt = CLASS_MOVE_TYPE[o.cls] ?? 0;
            let exits = 0;
            for (let d = 0; d < 4; d++) {
              const nb = neighbour(base.ai, tx, ty, d);
              if (!nb) continue;
              const nIdx = nb[1] * base.ai.width + nb[0];
              if (moveCost(vMt, base.ai.terrain[nIdx]) >= 100) continue;
              const occ = unitAt(base.ai, nb[0], nb[1]);
              if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
              exits++;
            }
            if (exits <= 1) pocketPen = 650;
          }
          const escortBonus = escortRef ? -manhattan(tx, ty, escortRef.cx, escortRef.cy) * 35 : 0;
          const escProgBonus =
            vipEscDist && vipEscCur < 0xffff && vipEscDist[key] < 0xffff
              ? (vipEscCur - vipEscDist[key]) * 55 + (escapeCells.has(key) ? 8000 : 0)
              : 0;
          const ambPen =
            phase === 'COMBAT' && ambushCells.has(key) && enemySlots.length >= 2 ? (vipTarget ? 900 : 350) : 0;
          const sc =
            -thr.totalDmg * 5 -
            (vipTarget && thr.maxSingleHit * 1.85 >= o.hp ? 4500 : 0) -
            (vipTarget && thr.hasControlTactic ? 700 : 0) +
            terrainDefence(base.ai.terrain[key]) * 3 +
            (onRecoveryTerrain(base.ai, tx, ty) ? 140 : 0) +
            escortBonus +
            escProgBonus -
            ambPen -
            pocketPen -
            (onCorner ? 320 : onEdge ? 120 : 0) -
            (blockerSlot !== NONE ? 40 : 0);
          rankedTiles.push({ x: tx, y: ty, sc, thr: thr.totalDmg, blockerSlot });
        }
        rankedTiles.sort((a, b) => b.sc - a.sc);
        const topTiles = rankedTiles.slice(0, 6);

        // Find best self-heal/cure item (ALWAYS prioritize HP heal over morale-only when HP < 78%!)
        const lowMorale = u.morale < 42;
        let healItemIdx = -1;
        let bestItemPrio = -1;
        for (let k = 0; k < o.items.length; k++) {
          const hs = healingItemSpec(o.items[k]);
          if (!hs || hs.area) continue;
          const usefulHp = (hs.kind & 1) !== 0 && o.hp < maxHp(o);
          const usefulMorale = (hs.kind & 2) !== 0 && lowMorale;
          if (!usefulHp && !usefulMorale) continue;
          const prio = (usefulHp ? 100 + hs.power * 20 : 0) + (usefulMorale ? 30 : 0);
          if (prio > bestItemPrio) {
            bestItemPrio = prio;
            healItemIdx = k;
          }
        }

        let bestTrial: DirectAction[] | null = null;
        let bestEval = checkRep;
        for (const t of topTiles) {
          const candActs: DirectAction[] = [
            {
              slot: deadSlot,
              destX: t.x,
              destY: t.y,
              kind: DirectKind.Wait,
              id: 0,
              target: NONE,
              text: `안전 후퇴 (${t.x},${t.y})`,
            },
          ];
          if (healItemIdx >= 0) {
            candActs.push({
              slot: deadSlot,
              destX: t.x,
              destY: t.y,
              kind: DirectKind.Item,
              id: healItemIdx,
              target: deadSlot,
              text: `안전 후퇴·회복 (${t.x},${t.y})`,
            });
          }
          for (const repAct of candActs) {
            // Try BOTH end-of-turn (lets teammates vacate safe tiles & clear ZOC first!) and start-of-turn!
            for (const putAtEnd of [true, false]) {
              const trial = repaired.slice();
              trial.splice(idx, 1);
              if (putAtEnd) trial.push(repAct);
              else trial.unshift(repAct);
              // If another ally had planned to end on (t.x, t.y), shift it to a free reachable tile to prevent collision!
              if (t.blockerSlot !== NONE) {
                const bIdx = trial.findIndex((a) => a.slot === t.blockerSlot);
                if (bIdx >= 0) {
                  const bu = base.ai.units[t.blockerSlot];
                  const bo = base.ai.officers[bu.officer];
                  const taken = new Set(trial.map((a) => a.destY * base.ai.width + a.destX));
                  const bTiles = reachableTiles(base.ai, t.blockerSlot);
                  let alt: [number, number] | null = null;
                  let altSc = -1e9;
                  for (const [bx, by] of bTiles) {
                    const bKey = by * base.ai.width + bx;
                    if (taken.has(bKey)) continue;
                    const bThr = cellIncomingThreat(base.ai, bu, bo, bx, by, baseThreat.enemyReach);
                    const bSc =
                      -bThr.totalDmg * 2 +
                      terrainDefence(base.ai.terrain[bKey]) * 2 +
                      (onRecoveryTerrain(base.ai, bx, by) ? 160 : 0) -
                      manhattan(bx, by, t.x, t.y) * 18;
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
              const ev = evalPlan(trial);
              if (isPlanBetter(ev, bestEval)) {
                bestEval = ev;
                bestTrial = trial;
              }
              if (!bestEval.vipKilled && bestEval.deadAllies.length === 0 && !bestEval.vipCrit) break;
            }
            if (!bestEval.vipKilled && bestEval.deadAllies.length === 0 && !bestEval.vipCrit) break;
          }
          if (!bestEval.vipKilled && bestEval.deadAllies.length === 0 && !bestEval.vipCrit) break;
        }
        if (bestTrial) {
          repaired = bestTrial;
          checkRep = bestEval;
        }
      }

      // Repair Step 2: If VIP or any ally (including CONFUSED VIP!) STILL dies/crits, redirect a nearby ally to heal/cure it!
      if (checkRep.vipKilled || checkRep.deadAllies.length > 0 || checkRep.vipCrit) {
        const stillDying: number[] = [];
        for (let s = 0; s < PLAYER_SLOTS; s++) {
          if (isVipSlot(s) && (checkRep.vipKilled || checkRep.vipCrit)) stillDying.push(s);
        }
        for (const ds of checkRep.deadAllies) {
          if (!stillDying.includes(ds)) stillDying.push(ds);
        }
        for (const ds of stillDying) {
          const dIdx = repaired.findIndex((a) => a.slot === ds);
          const du = base.ai.units[ds];
          const doff = base.ai.officers[du.officer];
          const dHpLow = doff.hp < maxHp(doff) * 0.72;
          const dx = dIdx >= 0 ? repaired[dIdx].destX : du.x;
          const dy = dIdx >= 0 ? repaired[dIdx].destY : du.y;
          const needCure = (du.flags & UnitFlag.Confused) !== 0 || du.morale < 45;
          const res = reservedDest();
          for (let i = 0; i < repaired.length; i++) {
            const helperSlot = repaired[i].slot;
            if (helperSlot === ds || isVipSlot(helperSlot) || checkRep.deadAllies.includes(helperSlot)) continue;
            const hu = base.ai.units[helperSlot];
            const ho = base.ai.officers[hu.officer];
            let rescueKind: DirectKind | null = null;
            let rescueId = 0;
            let rescueShape = 0x80;
            for (const tid of castableTactics(ho, hu.mp, base.ai.learn)) {
              if (tid >= 24 && tid <= 29 && doff.hp < maxHp(doff)) {
                rescueKind = DirectKind.Tactic;
                rescueId = tid;
                rescueShape = TACTIC_POWER[tid] | 0x80;
                break;
              }
              if (tid >= 21 && tid <= 23 && needCure) {
                rescueKind = DirectKind.Tactic;
                rescueId = tid;
                rescueShape = TACTIC_POWER[tid] | 0x80;
                break;
              }
            }
            if (rescueKind === null) {
              let bestR = -1;
              for (let k = 0; k < ho.items.length; k++) {
                const hs = healingItemSpec(ho.items[k]);
                if (!hs || hs.area) continue;
                const okHp = (hs.kind & 1) !== 0 && doff.hp < maxHp(doff);
                const okCure = (hs.kind & 2) !== 0 && needCure;
                if (!okHp && !okCure) continue;
                const prio = (okHp ? (dHpLow ? 200 : 80) + hs.power * 20 : 0) + (okCure ? 90 : 0);
                if (prio > bestR) {
                  bestR = prio;
                  rescueKind = DirectKind.Item;
                  rescueId = k;
                  rescueShape = hs.rangeShape;
                }
              }
            }
            if (rescueKind === null) continue;
            const hTiles = reachableTiles(base.ai, helperSlot);
            let chosenTile: [number, number] | null = null;
            for (const [hx, hy] of hTiles) {
              const key = hy * base.ai.width + hx;
              if ((res.has(key) && !(hx === hu.x && hy === hu.y)) || (hx === dx && hy === dy)) continue;
              const inR = rangeCells(base.ai, hx, hy, rescueShape, true).some(([rx, ry]) => rx === dx && ry === dy);
              if (!inR) continue;
              const hThr = cellIncomingThreat(base.ai, hu, ho, hx, hy, baseThreat.enemyReach);
              if (hThr.totalDmg < ho.hp * 0.9) {
                chosenTile = [hx, hy];
                break;
              }
            }
            if (chosenTile) {
              const healAct: DirectAction = {
                slot: helperSlot,
                destX: chosenTile[0],
                destY: chosenTile[1],
                kind: rescueKind,
                id: rescueId,
                target: ds,
                text: `긴급 구원 → ${nameOf(ds)}`,
              };
              const trial = repaired.slice();
              trial.splice(i, 1);
              const newDIdx = trial.findIndex((a) => a.slot === ds);
              trial.splice(newDIdx >= 0 ? newDIdx + 1 : 0, 0, healAct);
              const trialCheck = evalPlan(trial);
              if (isPlanBetter(trialCheck, checkRep)) {
                repaired = trial;
                checkRep = trialCheck;
                break;
              }
            }
          }
        }
      }

      // Repair Step 2b: If VIP or ally STILL dies, redirect a teammate to ATTACK/KILL an enemy threatening them!
      if (checkRep.vipKilled || checkRep.deadAllies.length > 0) {
        const stillDying = checkRep.vipKilled
          ? checkRep.deadAllies.filter(isVipSlot).concat(checkRep.deadAllies.filter((s) => !isVipSlot(s)))
          : checkRep.deadAllies;
        const res = reservedDest();
        for (const ds of stillDying) {
          const dIdx = repaired.findIndex((a) => a.slot === ds);
          const du = base.ai.units[ds];
          const dx = dIdx >= 0 ? repaired[dIdx].destX : du.x;
          const dy = dIdx >= 0 ? repaired[dIdx].destY : du.y;
          const dKey = dy * base.ai.width + dx;
          // Enemies able to hit (dx, dy)
          const threatEnemies: number[] = [];
          for (const [es, reach] of baseThreat.enemyReach) {
            if (reach.atkCells[dKey]) threatEnemies.push(es);
          }
          if (threatEnemies.length === 0) continue;
          let rescued = false;
          for (let i = 0; i < repaired.length && !rescued; i++) {
            const helperSlot = repaired[i].slot;
            if (helperSlot === ds || isVipSlot(helperSlot)) continue;
            const hu = base.ai.units[helperSlot];
            const ho = base.ai.officers[hu.officer];
            const hRange = CLASS_RANGE[ho.cls];
            if (hRange === NONE) continue;
            const hTiles = reachableTiles(base.ai, helperSlot);
            for (const es of threatEnemies) {
              const eu = base.ai.units[es];
              if (eu.status !== Status.Field) continue;
              const eo = base.ai.officers[eu.officer];
              for (const [hx, hy] of hTiles) {
                const key = hy * base.ai.width + hx;
                if (res.has(key) && !(hx === hu.x && hy === hu.y)) continue;
                const inR = rangeCells(base.ai, hx, hy, hRange, false).some(([rx, ry]) => rx === eu.x && ry === eu.y);
                if (!inR) continue;
                const dmg = physicalDamage({
                  attack: attackPower(ho, hu.morale, base.ai.items),
                  defence: defencePower(eo, eu.morale, base.ai.items),
                  attackerClass: ho.cls,
                  defenderClass: eo.cls,
                  defenderTerrain: terrainAt(base.ai, eu.x, eu.y),
                  defenderHp: eo.hp,
                  counter: false,
                });
                if (dmg < eo.hp * 0.45) continue;
                const atkAct: DirectAction = {
                  slot: helperSlot,
                  destX: hx,
                  destY: hy,
                  kind: DirectKind.Attack,
                  id: 0,
                  target: es,
                  text: `위협 제거 → ${nameOf(es)}`,
                };
                const trial = repaired.slice();
                trial[i] = atkAct;
                const trialCheck = evalPlan(trial);
                if (isPlanBetter(trialCheck, checkRep)) {
                  repaired = trial;
                  checkRep = trialCheck;
                  rescued = true;
                  break;
                }
              }
              if (rescued) break;
            }
          }
        }
      }

      // Repair Step 2c: ZOC Bodyguard Wall — if VIP STILL dies or crits, move a durable non-VIP teammate
      // orthogonally between VIP and the threatening enemy to physically block ZOC approach!
      if (checkRep.vipKilled || checkRep.vipCrit) {
        const vipSlotFix = repaired.find((a) => isVipSlot(a.slot))?.slot ?? NONE;
        if (vipSlotFix !== NONE) {
          const vIdx = repaired.findIndex((a) => a.slot === vipSlotFix);
          const vx = repaired[vIdx].destX;
          const vy = repaired[vIdx].destY;
          const vKey = vy * base.ai.width + vx;
          const threatEnemies: number[] = [];
          for (const [es, reach] of baseThreat.enemyReach) {
            if (reach.atkCells[vKey]) threatEnemies.push(es);
          }
          if (threatEnemies.length > 0) {
            // Candidate ZOC intercept cells: orthogonal neighbors of VIP + orthogonal neighbors of nearest threatening enemy
            const interceptCells: [number, number][] = [];
            const seenInt = new Set<number>();
            const pushCell = (cx: number, cy: number) => {
              const k = cy * base.ai.width + cx;
              if (!seenInt.has(k)) {
                seenInt.add(k);
                interceptCells.push([cx, cy]);
              }
            };
            for (let d = 0; d < 4; d++) {
              const nb = neighbour(base.ai, vx, vy, d);
              if (nb) pushCell(nb[0], nb[1]);
            }
            const primaryThreat = threatEnemies
              .slice()
              .sort((a, b) => manhattan(base.ai.units[a].x, base.ai.units[a].y, vx, vy) - manhattan(base.ai.units[b].x, base.ai.units[b].y, vx, vy))[0];
            if (primaryThreat !== undefined) {
              const teu = base.ai.units[primaryThreat];
              for (let d = 0; d < 4; d++) {
                const nb = neighbour(base.ai, teu.x, teu.y, d);
                if (nb) pushCell(nb[0], nb[1]);
              }
            }
            const res = reservedDest();
            let blocked = false;
            for (let i = 0; i < repaired.length && !blocked; i++) {
              const helperSlot = repaired[i].slot;
              if (isVipSlot(helperSlot)) continue;
              const hu = base.ai.units[helperSlot];
              const ho = base.ai.officers[hu.officer];
              if (ho.hp < maxHp(ho) * 0.42) continue;
              const hTiles = reachableTiles(base.ai, helperSlot);
              const hSet = new Set(hTiles.map(([x, y]) => y * base.ai.width + x));
              for (const [ix, iy] of interceptCells) {
                const k = iy * base.ai.width + ix;
                if (!hSet.has(k)) continue;
                if (res.has(k) && !(ix === hu.x && iy === hu.y)) continue;
                const guardAct: DirectAction = {
                  slot: helperSlot,
                  destX: ix,
                  destY: iy,
                  kind: DirectKind.Wait,
                  id: 0,
                  target: NONE,
                  text: `유비 호위 차단 (${ix},${iy})`,
                };
                const trial = repaired.slice();
                trial[i] = guardAct;
                const trialCheck = evalPlan(trial);
                if (isPlanBetter(trialCheck, checkRep)) {
                  repaired = trial;
                  checkRep = trialCheck;
                  if (!checkRep.vipKilled && !checkRep.vipCrit) {
                    blocked = true;
                    break;
                  }
                }
              }
            }
          }
        }
      }

      if (isPlanBetter(checkRep, check)) {
        plannedActions.splice(0, plannedActions.length, ...repaired);
      }
    } else if (phase === 'COMBAT' && plannedActions.every((a) => a.kind === DirectKind.Wait)) {
      // Simulation-Backed Stalemate Breaker:
      // Static worst-case threat maps assume ALL waiting enemies focus 1 unit simultaneously, causing
      // healthy squads to freeze doing all-Wait outside clustered waiting enemies. When net progress
      // toward primaryGoals is <= 0, test safe 1-unit edge-lure (or 2-unit split-aggro push) via exact evalPlan!
      const base = buildWorkingState(bs, terrain, items, 12345 + bs.turn * 97);
      let netProgress = 0;
      for (const a of plannedActions) {
        const u0 = base.ai.units[a.slot];
        const gd = getGoalDistForUnit(u0);
        if (!gd) continue;
        const d0 = gd[u0.y * base.ai.width + u0.x];
        const d1 = gd[a.destY * base.ai.width + a.destX];
        if (d0 < 0xffff && d1 < 0xffff) netProgress += d0 - d1;
      }
      if (netProgress <= 0) {
        const baseThreat = computeEnemyThreatMaps(base.ai, enemySlots);
        const healthyFighters = plannedActions
          .map((a, idx) => ({ a, idx, u: base.ai.units[a.slot], o: base.ai.officers[base.ai.units[a.slot].officer] }))
          .filter(({ a, u, o }) => {
            if (isVipSlot(a.slot)) return false;
            if (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) return false;
            if (o.hp * 100 < maxHp(o) * 65) return false;
            if (onRecoveryTerrain(base.ai, u.x, u.y) && o.hp * 100 < maxHp(o) * 85) return false;
            return true;
          });
        // Only trigger on a TRUE freeze where every healthy frontliner stood completely still (never during kiting!)
        const trueFreeze =
          healthyFighters.length > 0 && healthyFighters.every(({ a, u }) => a.destX === u.x && a.destY === u.y);
        const breakers = trueFreeze
          ? healthyFighters
              .slice()
              .sort((x, y) => {
                const xDuel = activeDuels.some((d) => d.allySlot === x.a.slot && !d.endsBattle && d.givesDuelExp) ? 1 : 0;
                const yDuel = activeDuels.some((d) => d.allySlot === y.a.slot && !d.endsBattle && d.givesDuelExp) ? 1 : 0;
                if (xDuel !== yDuel) return yDuel - xDuel;
                return y.o.hp - x.o.hp;
              })
              .slice(0, 3)
          : [];

        const squadCx = Math.round(
          plannedActions.reduce((s, a) => s + a.destX, 0) / Math.max(1, plannedActions.length),
        );
        const squadCy = Math.round(
          plannedActions.reduce((s, a) => s + a.destY, 0) / Math.max(1, plannedActions.length),
        );
        const isCleanSafe = (ev: PlanEval) => !ev.vipKilled && ev.deadAllies.length === 0 && !ev.vipCrit;
        const resDest = new Set(plannedActions.map((a) => a.destY * base.ai.width + a.destX));

        const topAdvanceActsFor = (b: (typeof breakers)[number]): { act: DirectAction; gain: number }[] => {
          const gd = getGoalDistForUnit(b.u);
          if (!gd) return [];
          const curD = gd[b.u.y * base.ai.width + b.u.x];
          if (curD >= 0xffff) return [];
          const curKey = b.a.destY * base.ai.width + b.a.destX;
          const tiles = reachableTiles(base.ai, b.a.slot);
          const ranked: { tx: number; ty: number; prog: number; rankSc: number }[] = [];
          for (const [tx, ty] of tiles) {
            const k = ty * base.ai.width + tx;
            if (k !== curKey && resDest.has(k)) continue;
            if (ambushCells.has(k) && enemySlots.length >= 2) continue;
            if (triggersDeferredEndingDuel(b.a.slot, tx, ty)) continue;
            if (manhattan(tx, ty, b.u.x, b.u.y) > 3 || manhattan(tx, ty, squadCx, squadCy) > 5) continue;
            const nd = gd[k];
            if (nd >= curD) continue;
            const prog = curD - nd;
            const thr = cellIncomingThreat(base.ai, b.u, b.o, tx, ty, baseThreat.enemyReach);
            // Prefer edge-lure tiles (fewest attackers, lowest damage, best terrain) that make real forward progress!
            const rankSc = -thr.attackers * 600 - thr.totalDmg * 1.5 + terrainDefence(base.ai.terrain[k]) * 6 + prog * 120;
            ranked.push({ tx, ty, prog, rankSc });
          }
          ranked.sort((x, y) => y.rankSc - x.rankSc);
          const out: { act: DirectAction; gain: number }[] = [];
          const atkRange = CLASS_RANGE[b.o.cls];
          for (const r of ranked.slice(0, 5)) {
            // Check if a non-protected attack is available from this advancing tile
            if (atkRange !== NONE) {
              const targs = unitsInRange(base.ai, b.u, atkRange, r.tx, r.ty, false).filter(
                (es) => !(protectBoss && es === bossSlot),
              );
              if (targs.length > 0) {
                const es = targs[0];
                out.push({
                  act: {
                    slot: b.a.slot,
                    destX: r.tx,
                    destY: r.ty,
                    kind: DirectKind.Attack,
                    id: 0,
                    target: es,
                    text: `선봉 돌파 → ${nameOf(es)}`,
                  },
                  gain: r.prog * 100 + 250,
                });
              }
            }
            out.push({
              act: {
                slot: b.a.slot,
                destX: r.tx,
                destY: r.ty,
                kind: DirectKind.Wait,
                id: 0,
                target: NONE,
                text: `선봉 유인 (${r.tx},${r.ty})`,
              },
              gain: r.prog * 100,
            });
          }
          return out;
        };

        let bestBreak: DirectAction[] | null = null;
        let bestGain = 0;
        const perBreaker = breakers.map((b) => ({ b, cands: topAdvanceActsFor(b) }));
        for (const { b, cands } of perBreaker) {
          for (const c of cands) {
            if (c.gain <= bestGain) continue;
            const trial = plannedActions.map((a) => ({ ...a }));
            trial[b.idx] = c.act;
            if (isCleanSafe(evalPlan(trial))) {
              bestBreak = trial;
              bestGain = c.gain;
            }
          }
        }
        // Fallback: if 1 lone frontliner gets focus-killed, try 2 healthy frontliners advancing together to split aggro!
        if (!bestBreak && perBreaker.length >= 2) {
          const b0 = perBreaker[0];
          const b1 = perBreaker[1];
          for (const c0 of b0.cands.slice(0, 2)) {
            for (const c1 of b1.cands.slice(0, 2)) {
              if (c0.act.destX === c1.act.destX && c0.act.destY === c1.act.destY) continue;
              const trial = plannedActions.map((a) => ({ ...a }));
              trial[b0.b.idx] = c0.act;
              trial[b1.b.idx] = c1.act;
              if (isCleanSafe(evalPlan(trial))) {
                bestBreak = trial;
                break;
              }
            }
            if (bestBreak) break;
          }
        }
        if (bestBreak) {
          plannedActions.splice(0, plannedActions.length, ...bestBreak);
        }
      }
    }
  }

  const phaseKo: Record<DirectPhase, string> = {
    COMBAT: '교전',
    FARM: '육성',
    FINISH: '마무리',
    ESCAPE: '탈출',
  };

  return {
    actions: plannedActions,
    phase,
    expectedExp: Math.round(totalExpectedExp),
    sandbagSlot,
    summary: `[직접지휘·${phaseKo[phase]}] ${plannedActions.length}부대 · 예상 +${Math.round(totalExpectedExp)} EXP`,
  };
}
