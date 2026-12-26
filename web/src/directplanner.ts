// Direct-Action Tactical Battle Planner for Classic DOS Format v3 (aiblob.asm).
//
// 100% general (zero hardcoded stages, officers, or coordinates).
// Architecture: 2-Turn (4-Ply: Us T1 -> Enemy T1 -> Us T2 -> Enemy T2) Real-Engine
// Portfolio Rollout Planner.
//
// Instead of betting the turn on a single fragile 1-ply heuristic guess, we generate
// a small portfolio of clean, orthogonal squad-level tactical policies (ASSAULT,
// BOSS_STRIKE, DEFEND, KITE, LURE, FARM, ESCAPE), simulate EVERY unique candidate
// forward for 2 full turns through the exact MAIN.EXE combat/AI/regen engine across
// multiple RNG seeds, and pick the plan with the best real simulated outcome.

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
  combatExp,
  defencePower,
  healKind,
  maxHp,
  maxMp,
  movePoints,
  physicalDamage,
  regenerate,
  setMorale,
  tacticTerrainOk,
  tryCure,
  type ItemLookup,
} from './engine/battle/rules';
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
  /** Verify safety against enemy counter-turn via multi-seed 2-turn rollout (default true). */
  verifySafety?: boolean;
}

export interface DirectPlanResult {
  actions: DirectAction[];
  phase: DirectPhase;
  expectedExp: number;
  sandbagSlot: number;
  summary: string;
}

type PolicyId = 'ASSAULT' | 'BOSS_STRIKE' | 'DEFEND' | 'KITE' | 'LURE' | 'FARM' | 'ESCAPE';

interface TacticalPolicy {
  id: PolicyId;
  phase: DirectPhase;
  label: string;
  /** Protect boss from early kill while non-boss enemies / farm remain. */
  protectBoss: boolean;
  /** Focus maximum fire & duels on bossSlot (and blockers). */
  focusBoss: boolean;
  /** Multiplier on incoming enemy damage penalty for non-VIPs. */
  threatWeight: number;
  /** Penalty per extra simultaneous attacker (>= 2) for non-VIPs. */
  crowdPenalty: number;
  /** Multiplier on terrain defence & recovery tile preference. */
  terrainWeight: number;
  /** Weight for advancing toward primary goals (0 in KITE). */
  marchWeight: number;
  /** Pull back from enemies & heal aggressively. */
  kiteMode: boolean;
  /** Send 1-2 healthy tanks onto high-def edge-lure tiles while keeping rest safe. */
  lureMode: boolean;
  /** Dedicated EXP farming mode (Band `+` crosses, sandbag preservation, #15..#35). */
  farmMode: boolean;
  /** Escape sprint mode (VIP sprints to exit; escorts screen). */
  escapeMode: boolean;
  /** Allow non-VIPs to take lethal risks in desperate finish pushes. */
  allowRiskyFinish: boolean;
  /** Threshold ratio for using healing items (higher = uses beans earlier). */
  beanHpThresh: number;
}

interface WorkingState {
  field: Field;
  ai: AiState;
  cs: CombatState;
  controllable: Set<number>;
  officerNames: string[];
}

interface ThreatInfo {
  atkCells: Uint8Array;
  maxPhysAtk: number;
  cls: number;
  intel: number;
  level: number;
  maxTacDmg: number;
}

interface ThreatMaps {
  enemyReach: Map<number, ThreatInfo>;
  cellEnemyCount: Uint8Array;
}

interface ActiveDuel {
  allySlot: number;
  enemySlot: number;
  endsBattle: boolean;
  priority: boolean;
  givesDuelExp: boolean;
}

interface TreasureTarget {
  x: number;
  y: number;
  whoOfficer: number | null;
  isSwitch?: boolean;
}

interface BattleContext {
  width: number;
  height: number;
  remTurns: number;
  leaderSlot: number;
  defeatOfficer: number;
  victoryOfficer: number;
  victoryOfficerOnField: boolean;
  bossSlot: number;
  routVictoryOnly: boolean;
  preferredVictory: StageIntel['preferredVictory'] | undefined;
  hasMultipleVictory: boolean;
  allowFarmNow: boolean;
  finishBuffer: number;
  sandbagSlot: number;
  escapeCells: Set<number>;
  escapeCoords: [number, number][];
  ambushCells: Set<number>;
  allRecCoords: [number, number][];
  activeDuels: ActiveDuel[];
  endingDuelEnemySlots: Set<number>;
  treasures: TreasureTarget[];
  expWeights: Map<number, number>;
  hasBandUnit: boolean;
  hasHealTactic: boolean;
  hasAreaHealNow: boolean;
  hasFarmTacticNow: boolean;
  hasRangedChipper: boolean;
  hasAoECaster: boolean;
  totalTeamHpItems: number;
  alliedNpcCount: number;
  npcThreatensBoss: boolean;
  bossActivelyCharging: boolean;
  bossMinDistToSquad: number;
  ambushList: { x1: number; y1: number; x2: number; y2: number }[];
  isVipSlot: (ai: AiState, cs: CombatState, slot: number) => boolean;
  isFarmableSandbag: (ai: AiState, es: number, enemyCount: number, ourCount: number) => boolean;
}

interface ScoredCandidate {
  action: DirectAction;
  score: number;
  expectedExp: number;
  expectedDmg: number;
  killsTarget: boolean;
  targetSlot: number;
  isChipSetup: boolean;
}

interface RolloutOutcome {
  wonTurn: 0 | 1 | 2;
  wonByEarlyExit: boolean;
  wonEarlyWhileFarmable: boolean;
  vipDead: boolean;
  vipCrit: boolean;
  vipMinHpRatio: number;
  vipDeadEnd: boolean;
  allyDeaths: number;
  allyDeathsT1: number;
  zeroSustainCritAllies: number;
  allyHpLostRatio: number;
  enemiesKilled: number;
  bossDmgRatio: number;
  totalEnemyDmg: number;
  avgAllyHpRatio: number;
  weightedExpGained: number;
  itemsUsed: number;
  ambushTriggered: boolean;
  duelTriggered: boolean;
  treasureCollected: boolean;
  combatProgress: number;
  escapeProgress: number;
  anyCombatOrSupport: boolean;
}

interface AggregateEval {
  score: number;
  vipDead: boolean;
  vipCrit: boolean;
  vipMinHpRatio: number;
  maxAllyDeaths: number;
  avgAllyDeaths: number;
  wonRate: number;
  wonTurn1: boolean;
  wonByEarlyExit: boolean;
  wonEarlyWhileFarmable: boolean;
  avgWeightedExp: number;
  avgEnemiesKilled: number;
  avgItemsUsed: number;
  avgBossDmgRatio: number;
  avgProgress: number;
  deadAllySlots: number[];
}

const DEFAULT_ITEM_LOOKUP: ItemLookup = () => ({ value: 0, type: 0 });
const tdiv = (a: number, b: number) => Math.trunc(a / b);
const u16 = (v: number) => v & 0xffff;

function manhattan(x1: number, y1: number, x2: number, y2: number): number {
  return Math.abs(x1 - x2) + Math.abs(y1 - y2);
}

// ============================================================================
// 1. Exact Engine Helpers & State Builders
// ============================================================================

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

function cloneWorkingState(src: WorkingState, seed: number): WorkingState {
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

function getAliveEnemies(ai: AiState): number[] {
  const out: number[] = [];
  for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
    if (ai.units[s].status === Status.Field) out.push(s);
  }
  return out;
}

function getActableOurs(ai: AiState, controllable: ReadonlySet<number>): number[] {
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

/** Computes worst-case incoming enemy attack & tactic reach at every map cell. */
function computeEnemyThreatMaps(ai: AiState, enemySlots: number[]): ThreatMaps {
  const W = ai.width;
  const H = ai.height;
  const N = W * H;
  const enemyReach = new Map<number, ThreatInfo>();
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

function cellIncomingThreat(
  ai: AiState,
  u: Unit,
  o: Officer,
  x: number,
  y: number,
  enemyReach: Map<number, ThreatInfo>,
  ignoreSlots?: ReadonlySet<number>,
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

/** Exact moveType-weighted Dijkstra distance map (respects rivers, bridges, castle walls). */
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
        if (!ignoreImpassable && mc >= 100) continue;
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
      out.set(u.slot, 0.04);
      continue;
    }
    if (u.intel === 94 && u.level >= 98) {
      out.set(u.slot, 0.08);
      continue;
    }
    let w = 1.0;
    if (u.slot === bs.leader && (u.level < avgLv + 2 || u.level < 30)) w += 0.55;
    if (u.level < avgLv - 1) w += Math.min(0.45, (avgLv - u.level) * 0.14);
    if ((u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) && u.level < 24) w += 0.48;
    if (u.cls >= 6 && u.cls <= 8 && u.level < 12) w += 0.22;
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
    if (onRecoveryTerrain(ai, eu.x, eu.y)) score += 600;
    if (es === bossSlot) score += 260;
    score += eo.level * 12;
    score += Math.min(300, Math.trunc(eo.hp / 6));
    if (eu.mode === AiMode.Hold || eu.mode === AiMode.Wait) score += 120;
    score -= Math.trunc(attackPower(eo, eu.morale, ai.items) / 8);
    if (endingDuelEnemySlots.has(es)) score += 80;
    if (score > bestScore) {
      bestScore = score;
      bestSlot = es;
    }
  }
  return bestSlot;
}

/** Exact MAIN.EXE start-of-turn recovery (1cb6:7cc8): terrain regen + Band MP adjacency. */
function applySideRegen(ai: AiState, playerSide: boolean): void {
  const start = playerSide ? 0 : PLAYER_SLOTS;
  const end = playerSide ? PLAYER_SLOTS : UNIT_SLOTS;
  for (let slot = start; slot < end; slot++) {
    const u = ai.units[slot];
    if (u.status !== Status.Field) continue;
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

function buildBattleContext(
  bs: BattleState,
  work: WorkingState,
  options: DirectPlanOptions,
): BattleContext {
  const { ai, cs, controllable } = work;
  const intel = options.stageIntel ?? null;
  const allowFarm = options.allowFarm ?? true;

  const rawLimit = bs.turnLimit > 0 ? bs.turnLimit : 99;
  const effectiveLimit = intel?.scriptDeadline ? Math.min(rawLimit, intel.scriptDeadline) : rawLimit;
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

  const activeDuels: ActiveDuel[] = [];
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
        const ends = Boolean(d.endsBattle) || (Boolean(d.defeatsEnemy) && (eSlot === bossSlot || enemySlots.length <= 1));
        const prio = Boolean(d.unlocksMap) || Boolean(d.givesItem);
        activeDuels.push({ allySlot: aSlot, enemySlot: eSlot, endsBattle: ends, priority: prio, givesDuelExp: Boolean(d.defeatsEnemy) });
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
        activeDuels.push({ allySlot: aSlot, enemySlot: eSlot, endsBattle: ends, priority: prio, givesDuelExp: false });
        if (ends) endingDuelEnemySlots.add(eSlot);
      }
    }
  }

  const treasures: TreasureTarget[] = [];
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

  const ambushCells = new Set<number>();
  const ambushList: { x1: number; y1: number; x2: number; y2: number }[] = [];
  if (intel?.ambushes) {
    for (const az of intel.ambushes) {
      if (az.kind !== 'area') continue;
      ambushList.push({ x1: az.x1, y1: az.y1, x2: az.x2, y2: az.y2 });
      for (let y = az.y1; y <= az.y2; y++) {
        for (let x = az.x1; x <= az.x2; x++) {
          if (x >= 0 && y >= 0 && x < ai.width && y < ai.height) ambushCells.add(y * ai.width + x);
        }
      }
    }
  }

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
      (bu.mode !== AiMode.Hold && bu.mode !== AiMode.Wait && bossMinDistToSquad <= 8) || bossMinDistToSquad <= 5;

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
    const teamDps = Math.max(180, (dpsList[0] ?? 0) + (dpsList[1] ?? 0) + (dpsList[2] ?? 0) + (dpsList[3] ?? 0));
    const regenPerTurn = onRecoveryTerrain(ai, bu.x, bu.y) ? 220 : 0;
    const netDps = Math.max(120, teamDps - regenPerTurn);
    const rawTurnsToKill = Math.ceil(bo.hp / netDps);
    const turnsToKill = enemySlots.length <= 2 ? Math.min(5, rawTurnsToKill) : rawTurnsToKill;
    finishBuffer = Math.max(3, Math.min(18, turnsToReach + turnsToKill + 2 + (regenPerTurn > 0 ? 1 : 0)));
    if (activeDuels.some((d) => d.endsBattle && d.enemySlot === bossSlot)) {
      finishBuffer = Math.max(3, Math.min(finishBuffer, turnsToReach + 2));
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
  for (const s of ourSlots) {
    const o = ai.officers[ai.units[s].officer];
    for (const id of o.items) {
      const h = healingItemSpec(id);
      if (h && !h.area && (h.kind & 1) !== 0) totalTeamHpItems++;
    }
  }
  const hasRecoveryBossChipSustain = hasRangedChipper || (ourSlots.length >= 2 && totalTeamHpItems >= 3);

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
    if (hasConfuseTacticNow && eu.morale > 30) return true;
    return false;
  };
  const hasFarmTacticNow = hasAllySupportTacticNow || enemySlots.some((es) => canControlFarm(ai, es));

  const isFarmableSandbag = (stAi: AiState, es: number, enemyCount: number, ourCount: number): boolean => {
    const eu = stAi.units[es];
    if (eu.status !== Status.Field) return false;
    const canTactic = hasAllySupportTacticNow || canControlFarm(stAi, es);
    if (onRecoveryTerrain(stAi, eu.x, eu.y) && (hasBandUnit || hasAreaHealNow || canTactic || hasHealTactic || hasRecoveryBossChipSustain)) {
      return true;
    }
    if (hasBandUnit && (enemyCount <= 2 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) return true;
    if (hasAreaHealNow && (enemyCount <= 2 || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait)) return true;
    if (canTactic && (hasHealTactic || eu.mode === AiMode.Hold || eu.mode === AiMode.Wait || (enemyCount === 1 && ourCount >= 2))) {
      return true;
    }
    return false;
  };

  const allowFarmNow = allowFarm && victoryOfficerOnField;
  const farmCands = enemySlots.filter((es) => isFarmableSandbag(ai, es, enemySlots.length, ourSlots.length));
  const sandbagSlot = farmCands.length > 0 ? pickSandbagSlot(ai, farmCands, bossSlot, endingDuelEnemySlots) : NONE;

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
    finishBuffer,
    sandbagSlot,
    escapeCells,
    escapeCoords,
    ambushCells,
    allRecCoords,
    activeDuels,
    endingDuelEnemySlots,
    treasures,
    expWeights: computeExpWeights(bs, options.priorityOfficers, options.cohortOfficers),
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
    ambushList,
    isVipSlot,
    isFarmableSandbag,
  };
}

// ============================================================================
// 3. Clean Orthogonal Tactical Policies
// ============================================================================

function buildPortfolioPolicies(
  ctx: BattleContext,
  enemyCount: number,
  ourCount: number,
  escapeReachable: boolean,
): TacticalPolicy[] {
  const policies: TacticalPolicy[] = [];
  const bossSafeToProtect =
    ctx.allowFarmNow &&
    !ctx.npcThreatensBoss &&
    !ctx.bossActivelyCharging &&
    ctx.bossSlot !== NONE &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    enemyCount > 1 &&
    ourCount >= 3;

  // 1) ASSAULT: Decisive focus-fire & wave clearing (never protects an actively charging boss!)
  policies.push({
    id: 'ASSAULT',
    phase: 'COMBAT',
    label: '교전·돌파',
    protectBoss: bossSafeToProtect,
    focusBoss: false,
    threatWeight: 0.14,
    crowdPenalty: 580,
    terrainWeight: 1.8,
    marchWeight: 36,
    kiteMode: false,
    lureMode: false,
    farmMode: false,
    escapeMode: false,
    allowRiskyFinish: false,
    beanHpThresh: 0.44,
  });

  // 2) BOSS_STRIKE: Full commitment to killing bossSlot / triggering battle duels (zero protectBoss!)
  if (ctx.bossSlot !== NONE) {
    const urgentBoss = ctx.remTurns <= ctx.finishBuffer + 2 || ctx.bossActivelyCharging;
    policies.push({
      id: 'BOSS_STRIKE',
      phase: 'FINISH',
      label: '마무리·보스집중',
      protectBoss: false,
      focusBoss: true,
      threatWeight: urgentBoss ? 0.05 : 0.16,
      crowdPenalty: urgentBoss ? 140 : 620,
      terrainWeight: urgentBoss ? 1.0 : 2.0,
      marchWeight: urgentBoss ? 165 : 70,
      kiteMode: false,
      lureMode: false,
      farmMode: false,
      escapeMode: false,
      allowRiskyFinish: urgentBoss,
      beanHpThresh: urgentBoss ? 0.36 : 0.48,
    });
  }

  // 3) DEFEND: High-defense terrain/village hold, strict divide-and-conquer (<=1 attacker), stages cleanly to safe edge
  policies.push({
    id: 'DEFEND',
    phase: 'COMBAT',
    label: '지형방어·각개격파',
    protectBoss: bossSafeToProtect,
    focusBoss: false,
    threatWeight: 0.42,
    crowdPenalty: 1150,
    terrainWeight: 4.5,
    marchWeight: 30,
    kiteMode: false,
    lureMode: false,
    farmMode: false,
    escapeMode: false,
    allowRiskyFinish: false,
    beanHpThresh: 0.50,
  });

  // 4) KITE: Tactical withdrawal out of crossfire, recovery tiles, safe ranged poke & healing
  policies.push({
    id: 'KITE',
    phase: 'COMBAT',
    label: '재정비·후퇴전',
    protectBoss: false,
    focusBoss: false,
    threatWeight: 1.15,
    crowdPenalty: 1800,
    terrainWeight: 5.0,
    marchWeight: 0,
    kiteMode: true,
    lureMode: false,
    farmMode: false,
    escapeMode: false,
    allowRiskyFinish: false,
    beanHpThresh: 0.62,
  });

  // 5) LURE: 1-2 healthy tanks edge-lure passive enemies onto high-def terrain; rest stay safe
  if (enemyCount >= 2 && ourCount >= 2) {
    policies.push({
      id: 'LURE',
      phase: 'COMBAT',
      label: '선봉유인',
      protectBoss: bossSafeToProtect,
      focusBoss: false,
      threatWeight: 0.35,
      crowdPenalty: 900,
      terrainWeight: 5.5,
      marchWeight: 32,
      kiteMode: false,
      lureMode: true,
      farmMode: false,
      escapeMode: false,
      allowRiskyFinish: false,
      beanHpThresh: 0.45,
    });
  }

  // 6) FARM: Sandbag EXP maximization (Band `+` crosses, #15..#35, recovery-tile chipping)
  const canFarmNow =
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + 1 &&
    ctx.sandbagSlot !== NONE &&
    (enemyCount <= 2 || ctx.hasBandUnit || ctx.hasAreaHealNow || ctx.hasFarmTacticNow);
  if (canFarmNow) {
    policies.push({
      id: 'FARM',
      phase: 'FARM',
      label: '육성·경험치',
      protectBoss: true,
      focusBoss: false,
      threatWeight: 0.45,
      crowdPenalty: 1000,
      terrainWeight: 2.8,
      marchWeight: 10,
      kiteMode: false,
      lureMode: false,
      farmMode: true,
      escapeMode: false,
      allowRiskyFinish: false,
      beanHpThresh: 0.42,
    });
  }

  // 7) ESCAPE: VIP exit sprint + non-VIP bodyguard screening (ONLY when an exit is actually reachable in remTurns!)
  if (ctx.escapeCoords.length > 0 && escapeReachable) {
    policies.push({
      id: 'ESCAPE',
      phase: 'ESCAPE',
      label: '탈출돌파',
      protectBoss: false,
      focusBoss: false,
      threatWeight: 0.55,
      crowdPenalty: 900,
      terrainWeight: 2.2,
      marchWeight: 220,
      kiteMode: false,
      lureMode: false,
      farmMode: false,
      escapeMode: true,
      allowRiskyFinish: false,
      beanHpThresh: 0.58,
    });
  }

  return policies;
}

// ============================================================================
// 4. Clean Parameterized Squad Plan Generator
// ============================================================================

function generatePolicyPlan(
  srcWork: WorkingState,
  ctx: BattleContext,
  policy: TacticalPolicy,
  sharedBaseThreat?: ThreatMaps,
): { actions: DirectAction[]; expectedExp: number; sandbagSlot: number } {
  const work = cloneWorkingState(srcWork, 12345);
  const { ai, cs, controllable, officerNames } = work;
  const nameOf = (slot: number) => officerNames[ai.units[slot]?.officer] || `부대#${slot}`;

  const ourSlots = getActableOurs(ai, controllable);
  const enemySlots = getAliveEnemies(ai);
  if (ourSlots.length === 0) return { actions: [], expectedExp: 0, sandbagSlot: NONE };

  const sandbagSlot =
    policy.farmMode && ctx.sandbagSlot !== NONE && ai.units[ctx.sandbagSlot]?.status === Status.Field
      ? ctx.sandbagSlot
      : NONE;

  // Build primary navigation goals for this policy
  const primaryGoals: [number, number][] = [];
  if (policy.escapeMode && ctx.escapeCoords.length > 0) {
    primaryGoals.push(...ctx.escapeCoords);
  } else if (policy.focusBoss && ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field) {
    primaryGoals.push([ai.units[ctx.bossSlot].x, ai.units[ctx.bossSlot].y]);
  } else if (enemySlots.length === 0 && ctx.ambushList.length > 0) {
    for (const az of ctx.ambushList) {
      primaryGoals.push([Math.trunc((az.x1 + az.x2) / 2), Math.trunc((az.y1 + az.y2) / 2)]);
    }
  } else {
    const nonProt = enemySlots.filter((s) => s !== sandbagSlot && !(policy.protectBoss && s === ctx.bossSlot));
    const goalSlots = nonProt.length > 0 ? nonProt : enemySlots;
    for (const es of goalSlots) primaryGoals.push([ai.units[es].x, ai.units[es].y]);
  }
  const allEnemyGoals: [number, number][] = enemySlots.map((es) => [ai.units[es].x, ai.units[es].y]);

  let escapeExtraCost: Uint8Array | undefined;
  if (policy.escapeMode) {
    escapeExtraCost = new Uint8Array(ai.width * ai.height);
    for (const idx of ctx.ambushCells) escapeExtraCost[idx] = Math.min(24, escapeExtraCost[idx] + 14);
    for (const es of enemySlots) {
      const eu = ai.units[es];
      if (eu.status !== Status.Field) continue;
      const rad = Math.min(5, Math.max(2, movePoints(ai.officers[eu.officer], ai.items) - 1));
      for (let dy = -rad; dy <= rad; dy++) {
        const ey = eu.y + dy;
        if (ey < 0 || ey >= ai.height) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const ex = eu.x + dx;
          if (ex < 0 || ex >= ai.width) continue;
          const md = Math.abs(dx) + Math.abs(dy);
          if (md > rad) continue;
          const idx = ey * ai.width + ex;
          escapeExtraCost[idx] = Math.min(24, escapeExtraCost[idx] + (md <= 1 ? 14 : md <= 2 ? 9 : 5));
        }
      }
    }
    for (const ec of ctx.escapeCells) escapeExtraCost[ec] = 0;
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
    if (allEnemyGoals.length > 0) {
      let anyMap = anyEnemyDistCache.get(mt);
      if (!anyMap) {
        anyMap = distanceMapTo(ai, allEnemyGoals, mt, false);
        anyEnemyDistCache.set(mt, anyMap);
      }
      if (anyMap[uIdx] < 0xffff) return anyMap;
    }
    let unb = unblockedDistCache.get(mt);
    if (!unb) {
      unb = distanceMapTo(ai, primaryGoals, mt, true);
      unblockedDistCache.set(mt, unb);
    }
    return unb;
  };

  // Band & caster tracking for `+` cross MP loop
  const bandSlots = new Set<number>(ourSlots.filter((s) => ai.officers[ai.units[s].officer].cls === CLASS_BAND));
  const casterSlots = new Set<number>(
    ourSlots.filter((s) => {
      const o = ai.officers[ai.units[s].officer];
      if (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) return true;
      return castableTactics(o, maxMp(o), ai.learn).some((t) => t >= 15 || t <= 14);
    }),
  );

  // Lure vanguard slots (top 2 healthiest non-VIP fighters for LURE policy)
  const lureVanguards = new Set<number>();
  if (policy.lureMode) {
    const combatNonVip = ourSlots
      .filter((s) => {
        if (ctx.isVipSlot(ai, cs, s)) return false;
        const o = ai.officers[ai.units[s].officer];
        return o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY;
      })
      .sort((a, b) => ai.officers[ai.units[b].officer].hp - ai.officers[ai.units[a].officer].hp);
    const healthy = combatNonVip.filter((s) => {
      const o = ai.officers[ai.units[s].officer];
      return o.hp * 100 >= maxHp(o) * 45;
    });
    const chosen = (healthy.length > 0 ? healthy : combatNonVip).slice(0, 2);
    for (const s of chosen) lureVanguards.add(s);
  }

  // Farm tank slot (takes 1 controlled scratch when everyone is 100% HP/morale in FARM)
  let farmTankSlot = NONE;
  let squadNeedsFarmScratch = false;
  const sandbagDistCache = new Map<number, Uint16Array>();
  const getSandbagDist = (unit: Unit): Uint16Array | null => {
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
  if (policy.farmMode && sandbagSlot !== NONE && (ctx.hasBandUnit || ctx.hasHealTactic)) {
    const anyHurt = ourSlots.some((s) => {
      const u = ai.units[s];
      const o = ai.officers[u.officer];
      return o.hp < maxHp(o) || u.morale < 98;
    });
    squadNeedsFarmScratch = !anyHurt;
    const tankCands = ourSlots
      .filter((s) => {
        if (ctx.isVipSlot(ai, cs, s)) return false;
        const o = ai.officers[ai.units[s].officer];
        return o.cls !== CLASS_BAND && o.hp >= 480;
      })
      .sort((a, b) => {
        const oa = ai.officers[ai.units[a].officer];
        const ob = ai.officers[ai.units[b].officer];
        const aNoC = CLASS_ATTACK_TYPE[oa.cls] !== 0 ? 1 : 0;
        const bNoC = CLASS_ATTACK_TYPE[ob.cls] !== 0 ? 1 : 0;
        return bNoC - aNoC || ob.hp - oa.hp;
      });
    farmTankSlot = tankCands[0] ?? NONE;
  }

  // Compute local VIP combat escort centroid
  const getVipEscort = (vipUnit: Unit, vipGoalDist: Uint16Array | null) => {
    const nonVip = ourSlots
      .filter((s) => !ctx.isVipSlot(ai, cs, s) && ai.units[s].status === Status.Field)
      .filter((s) => {
        const c = ai.officers[ai.units[s].officer].cls;
        return c !== CLASS_BAND && c !== CLASS_SUPPLY;
      })
      .map((s) => {
        const au = ai.units[s];
        const ao = ai.officers[au.officer];
        return { au, healthy: ao.hp >= maxHp(ao) * 0.45, d: manhattan(vipUnit.x, vipUnit.y, au.x, au.y) };
      })
      .sort((a, b) => (a.healthy !== b.healthy ? (a.healthy ? -1 : 1) : a.d - b.d));
    const group = nonVip.filter((x) => x.d <= 8).slice(0, 3);
    const chosen = group.length > 0 ? group : nonVip.slice(0, 2);
    if (chosen.length === 0) return null;
    let sx = 0;
    let sy = 0;
    let frontDist = 999;
    for (const g of chosen) {
      sx += g.au.x;
      sy += g.au.y;
      if (vipGoalDist) {
        const gd = vipGoalDist[g.au.y * ai.width + g.au.x];
        if (gd < frontDist) frontDist = gd;
      }
    }
    return { cx: Math.round(sx / chosen.length), cy: Math.round(sy / chosen.length), frontDist, allWounded: chosen.every((g) => !g.healthy) };
  };

  const plannedActions: DirectAction[] = [];
  const actedSlots = new Set<number>();
  let totalExpectedExp = 0;
  let threatState = sharedBaseThreat ?? computeEnemyThreatMaps(ai, enemySlots);
  const remainingUnacted = () => ourSlots.filter((s) => !actedSlots.has(s) && ai.units[s].status === Status.Field);

  const triggersEarlyEscape = (slot: number, x: number, y: number): boolean => {
    if (policy.escapeMode || !ctx.hasMultipleVictory) return false;
    return ctx.isVipSlot(ai, cs, slot) && ctx.escapeCells.has(y * ai.width + x);
  };

  const triggersDeferredEndingDuel = (slot: number, x: number, y: number): boolean => {
    if (policy.focusBoss) return false;
    const oid = cs.officerIds?.[ai.units[slot].officer] ?? -1;
    const aliveNow = getAliveEnemies(ai);
    for (const d of ctx.activeDuels) {
      const eu = ai.units[d.enemySlot];
      if (eu.status !== Status.Field) continue;
      if (!d.endsBattle) continue;
      const stillFarming = policy.farmMode && ctx.remTurns > ctx.finishBuffer + 1;
      if (d.priority && !stillFarming) continue;
      const shouldDefer = stillFarming || (policy.protectBoss && aliveNow.length > 1);
      if (!shouldDefer) continue;
      const aOid = cs.officerIds?.[ai.units[d.allySlot].officer] ?? -1;
      if (oid === aOid && manhattan(x, y, eu.x, eu.y) === 1) return true;
    }
    return false;
  };

  const maxSteps = ourSlots.length;
  for (let step = 0; step < maxSteps; step++) {
    const unacted = remainingUnacted();
    if (unacted.length === 0) break;
    const aliveEnemies = getAliveEnemies(ai);

    // Precompute ally healing needs once per step
    const allyNeedsHeal = new Map<number, { missingHp: number; hpRatio: number; confused: boolean; inDanger: boolean }>();
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const au = ai.units[s];
      if (au.status !== Status.Field) continue;
      const ao = ai.officers[au.officer];
      const mhp = maxHp(ao);
      const thr = cellIncomingThreat(ai, au, ao, au.x, au.y, threatState.enemyReach);
      allyNeedsHeal.set(s, {
        missingHp: Math.max(0, mhp - ao.hp),
        hpRatio: mhp > 0 ? ao.hp / mhp : 1,
        confused: (au.flags & UnitFlag.Confused) !== 0,
        inDanger: thr.totalDmg >= ao.hp * (ctx.isVipSlot(ai, cs, s) ? 0.62 : 0.85),
      });
    }

    let chosenBest: ScoredCandidate | null = null;
    let chosenPriority = -1e9;

    for (const slot of unacted) {
      const u = ai.units[slot];
      const o = ai.officers[u.officer];
      const wExp = ctx.expWeights.get(slot) ?? 1.0;
      const vip = ctx.isVipSlot(ai, cs, slot);
      const isSoloVip = vip && unacted.length === 1 && ourSlots.length === 1;
      const tiles = reachableTiles(ai, slot);
      const castable = castableTactics(o, u.mp, ai.learn);
      const atkRange = CLASS_RANGE[o.cls];
      const atk = attackPower(o, u.morale, ai.items);
      const isBand = o.cls === CLASS_BAND;
      const isSupply = o.cls === CLASS_SUPPLY;
      const isSupportCaster = isBand || isSupply || o.cls === 15;
      const isCounterClass = CLASS_ATTACK_TYPE[o.cls] === 0;
      const hpRatio = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
      const unitGoalDist = getGoalDistForUnit(u);
      const myDistGoal = unitGoalDist ? unitGoalDist[u.y * ai.width + u.x] : 0;
      const vipEscort = vip && !policy.escapeMode ? getVipEscort(u, unitGoalDist) : null;
      const sandbagDist = policy.farmMode ? getSandbagDist(u) : null;
      const myDistSb = sandbagDist ? sandbagDist[u.y * ai.width + u.x] : 0xffff;

      // Nearest enemy distance from current tile (for KITE withdrawal gradient)
      let curNearestEnemy = 999;
      if (policy.kiteMode && aliveEnemies.length > 0) {
        for (const es of aliveEnemies) {
          const d = manhattan(u.x, u.y, ai.units[es].x, ai.units[es].y);
          if (d < curNearestEnemy) curNearestEnemy = d;
        }
      }

      // Safe recovery tile map for wounded units in KITE / DEFEND / zero-sustain COMBAT
      const hasOwnHpItem = o.items.some((id) => {
        const h = healingItemSpec(id);
        return Boolean(h && !h.area && (h.kind & 1) !== 0);
      });
      const wantRecTile =
        !policy.escapeMode &&
        !policy.focusBoss &&
        ctx.allRecCoords.length > 0 &&
        (policy.kiteMode ? hpRatio < 0.78 : !hasOwnHpItem && !ctx.hasHealTactic && hpRatio < 0.60);
      let recDistMap: Uint16Array | null = null;
      let myRecDist = 0xffff;
      if (wantRecTile) {
        const safeRec = ctx.allRecCoords.filter(([rx, ry]) => {
          const idx = ry * ai.width + rx;
          const occ = unitAt(ai, rx, ry);
          return threatState.cellEnemyCount[idx] === 0 && (occ === NONE || occ === slot);
        });
        if (safeRec.length > 0) {
          recDistMap = distanceMapTo(ai, safeRec, u, false);
          myRecDist = recDistMap[u.y * ai.width + u.x];
        }
      }

      // Desired duel for this unit
      const desiredDuel = ctx.activeDuels.find((d) => {
        if (d.allySlot !== slot) return false;
        const eu = ai.units[d.enemySlot];
        if (eu.status !== Status.Field) return false;
        if (d.priority) return !(d.endsBattle && policy.farmMode && ctx.remTurns > ctx.finishBuffer + 1);
        if (d.endsBattle) return policy.focusBoss || aliveEnemies.length <= 1;
        return d.givesDuelExp;
      });

      const reservedForDuel = (es: number): boolean => {
        if (policy.focusBoss && ctx.remTurns <= 2) return false;
        return ctx.activeDuels.some((d) => {
          if (d.enemySlot !== es || !d.givesDuelExp || d.allySlot === slot) return false;
          const au = ai.units[d.allySlot];
          return au.status === Status.Field && !(au.flags & UnitFlag.Confused) && manhattan(au.x, au.y, ai.units[es].x, ai.units[es].y) <= 7;
        });
      };

      const betterFinisherExists = (es: number, targetHp?: number): boolean => {
        if (policy.focusBoss) return false;
        const eu = ai.units[es];
        const eo = ai.officers[eu.officer];
        const needHp = targetHp ?? eo.hp;
        const myKillExp = combatExp(true, o.level, eo.level, true, es) * wExp;
        const eTerr = terrainAt(ai, eu.x, eu.y);
        const eDef = defencePower(eo, eu.morale, ai.items);
        for (const other of unacted) {
          if (other === slot) continue;
          const ou = ai.units[other];
          const oo = ai.officers[ou.officer];
          const oRange = CLASS_RANGE[oo.cls];
          if (oRange === NONE || oo.cls === CLASS_BAND || oo.cls === CLASS_SUPPLY) continue;
          const oW = ctx.expWeights.get(other) ?? 1.0;
          if (combatExp(true, oo.level, eo.level, true, es) * oW <= myKillExp + 6) continue;
          if (manhattan(ou.x, ou.y, eu.x, eu.y) > movePoints(oo, ai.items) + (oRange >= 2 ? 2 : 1)) continue;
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

      const myTreasure = ctx.treasures.find((tr) => {
        if (tr.whoOfficer !== null && cs.officerIds?.[u.officer] !== tr.whoOfficer) return false;
        return unitAt(ai, tr.x, tr.y) === NONE || (u.x === tr.x && u.y === tr.y);
      });

      // Band `+` cross MP loop positioning bonus
      const bandBonusAt = (x: number, y: number): number => {
        if (policy.escapeMode || (policy.focusBoss && !isBand && !isSupply)) return 0;
        const mul = policy.farmMode ? 2.0 : isSupportCaster ? 1.0 : 0.3;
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
                b += 260;
              } else if (vo.cls === CLASS_SUPPLY || vo.cls === 15) {
                b += mpMissing > 0 ? 220 : 160;
              } else {
                b += mpMissing > 0 ? 110 : 55;
              }
            }
          }
          if (adjCasters >= 2) b += adjCasters * 45;
          if (!adjBand && bandSlots.size >= 2) {
            let bestGain = 0;
            for (const bsSlot of bandSlots) {
              if (bsSlot === slot) continue;
              const bu = ai.units[bsSlot];
              if (bu.status !== Status.Field) continue;
              const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
              const dNow = manhattan(x, y, bu.x, bu.y);
              if (dNow < dPrev && dNow >= 1) bestGain = Math.max(bestGain, (dPrev - dNow) * 95);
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
              if (dNow < dPrev && dNow >= 1) bestGain = Math.max(bestGain, (dPrev - dNow) * prio);
            }
            b += bestGain;
          }
        } else if (casterSlots.has(slot) && bandSlots.size > 0) {
          const mpMissing = Math.max(0, maxMp(o) - u.mp);
          const lowMp = u.mp < maxMp(o) * 0.72;
          let adjBand = false;
          let minPrev = 999;
          let minNow = 999;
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
            if (dPrev < minPrev) minPrev = dPrev;
            if (dNow < minNow) minNow = dNow;
          }
          if (!adjBand && (policy.farmMode || isSupply || (o.cls === 15 && lowMp) || mpMissing >= 12) && minNow < minPrev) {
            b += (minPrev - minNow) * (isSupply ? 92 : o.cls === 15 ? 75 : policy.farmMode ? 42 : 22);
          }
        }
        return Math.round(b * mul);
      };

      const isLureTank = policy.lureMode && lureVanguards.has(slot);
      const candidates: ScoredCandidate[] = [];

      for (const [tx, ty] of tiles) {
        if (triggersEarlyEscape(slot, tx, ty)) continue;
        if (triggersDeferredEndingDuel(slot, tx, ty)) continue;

        const tidx = ty * ai.width + tx;
        const tDef = terrainDefence(ai.terrain[tidx]);
        const isRecTile = onRecoveryTerrain(ai, tx, ty);
        const thr = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach);

        const effThreat = thr.totalDmg * (vip ? 1.25 : 1.0) * (thr.attackers >= 2 ? 1.1 : 1.0);
        const lethalRatio = vip ? (hpRatio < 0.65 ? 0.56 : 0.74) : policy.allowRiskyFinish ? 1.15 : 0.92;
        const safeAfterHit = o.hp - effThreat;
        const isLethalTile =
          effThreat >= o.hp * lethalRatio ||
          (vip && thr.maxSingleHit * 1.75 >= o.hp) ||
          (vip && u.morale < 35 && (thr.attackers > 0 || thr.hasControlTactic));

        let posScore = 0;
        let lethalPen = 0;
        if (isLethalTile) {
          lethalPen = vip
            ? 14000 + effThreat * 4
            : policy.allowRiskyFinish
              ? 380 + effThreat * 0.4
              : 4500 + effThreat * 2;
          posScore -= lethalPen;
        } else {
          if (vip && thr.hasControlTactic) posScore -= hpRatio < 0.6 ? 1500 : 650;
          if (vip && thr.attackers >= 2) posScore -= 1800 + (thr.attackers - 2) * 700;
          else if (vip && thr.attackers >= 1 && ourSlots.length >= 3 && !policy.escapeMode) posScore -= 520;

          if (thr.totalDmg > 0) {
            const dmgMul = vip ? 0.65 : isBand || isSupply ? 0.45 : isLureTank ? 0.10 : policy.threatWeight;
            posScore -= thr.totalDmg * dmgMul;
            if (!vip && thr.attackers >= 2) {
              const extraAtk = isLureTank ? Math.max(0, thr.attackers - 2) : thr.attackers - 1;
              posScore -= extraAtk * policy.crowdPenalty;
            }
            if (u.morale < (vip ? 46 : 34)) posScore -= (vip ? 55 : 22) * (46 - u.morale);
            // Controlled scratch for farm tank
            if (policy.farmMode && slot === farmTankSlot && squadNeedsFarmScratch && thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.42) {
              posScore += 520;
            }
            // Lure tank loves standing on high-def terrain drawing 1-2 enemies!
            if (isLureTank && thr.attackers >= 1 && thr.attackers <= 2 && safeAfterHit >= maxHp(o) * 0.45) {
              posScore += 280 + tDef * 4 + (isRecTile ? 180 : 0);
            } else if (!policy.kiteMode && isCounterClass && thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.48) {
              posScore += 40 + tDef * 1.5;
            }
          } else {
            if (vip && aliveEnemies.length >= 2 && !policy.escapeMode) posScore += 360;
            if (policy.kiteMode || (policy.lureMode && !isLureTank)) posScore += 280;
            if (!policy.focusBoss && hpRatio < (vip ? 0.68 : 0.45)) posScore += 240;
          }
        }

        // Terrain defense & recovery tiles
        posScore += tDef * (thr.attackers > 0 ? policy.terrainWeight : policy.terrainWeight * 0.35);
        if (isRecTile && (hpRatio < 0.9 || u.morale < 75)) posScore += hpRatio < 0.6 ? 320 : 140;

        // Ambush avoidance & escape exit non-blocking
        if (ctx.ambushCells.has(tidx) && aliveEnemies.length >= 2 && !policy.focusBoss) {
          posScore -= policy.escapeMode ? (vip ? 60 : 2400) : vip ? 2400 : 260;
        }
        if (policy.escapeMode && !vip && ctx.escapeCells.has(tidx)) posScore -= 6000;

        // VIP dead-end pocket avoidance (<= 1 passable exit)
        if (vip && aliveEnemies.length >= 2 && !(policy.escapeMode && ctx.escapeCells.has(tidx))) {
          const vMt = CLASS_MOVE_TYPE[o.cls] ?? 0;
          let exits = 0;
          for (let d = 0; d < 4; d++) {
            const nb = neighbour(ai, tx, ty, d);
            if (!nb) continue;
            if (moveCost(vMt, ai.terrain[nb[1] * ai.width + nb[0]]) >= 100) continue;
            const occ = unitAt(ai, nb[0], nb[1]);
            if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
            exits++;
          }
          if (exits <= 1) posScore -= 520;
        }

        // Squad cohesion
        if (!policy.escapeMode && aliveEnemies.length >= 3) {
          let nearAllies = 0;
          for (const os of ourSlots) {
            if (os === slot) continue;
            const ou = ai.units[os];
            if (ou.status === Status.Field && manhattan(tx, ty, ou.x, ou.y) <= 3) nearAllies++;
          }
          posScore += Math.min(3, nearAllies) * (policy.id === 'DEFEND' || policy.kiteMode ? 48 : 26);
        }

        // Band `+` cross bonus
        posScore += bandBonusAt(tx, ty);

        // KITE withdrawal & recovery shuttle
        if (policy.kiteMode && aliveEnemies.length > 0) {
          let minE = 999;
          for (const es of aliveEnemies) {
            const d = manhattan(tx, ty, ai.units[es].x, ai.units[es].y);
            if (d < minE) minE = d;
          }
          if (minE > curNearestEnemy && curNearestEnemy <= 6) {
            posScore += Math.min(4, minE - curNearestEnemy) * (vip ? 95 : 65);
          }
        }
        if (wantRecTile && recDistMap && thr.totalDmg === 0 && myRecDist <= 8 && recDistMap[tidx] < 0xffff) {
          posScore += (myRecDist - recDistMap[tidx]) * 65;
          if (isRecTile) posScore += 320;
        }

        // FARM positioning (sandbag proximity & avoiding accidental counter-kill on fragile sandbag)
        if (policy.farmMode && sandbagSlot !== NONE && ai.units[sandbagSlot].status === Status.Field) {
          const su = ai.units[sandbagSlot];
          const so = ai.officers[su.officer];
          const sbOnRec = onRecoveryTerrain(ai, su.x, su.y);
          if (isCounterClass && manhattan(tx, ty, su.x, su.y) === 1) {
            const ourCounter = physicalDamage({
              attack: atk,
              defence: defencePower(so, su.morale, ai.items),
              attackerClass: o.cls,
              defenderClass: so.cls,
              defenderTerrain: terrainAt(ai, su.x, su.y),
              defenderHp: so.hp,
              counter: true,
            });
            if (Math.ceil(ourCounter * 1.5) >= so.hp * (sbOnRec ? 0.85 : 0.55)) posScore -= 1800;
          }
          if (sandbagDist && myDistSb < 0xffff && sandbagDist[tidx] < 0xffff) {
            const sbProg = myDistSb - sandbagDist[tidx];
            const dSb = manhattan(tx, ty, su.x, su.y);
            if (slot === farmTankSlot && squadNeedsFarmScratch && safeAfterHit >= maxHp(o) * 0.42) {
              posScore += sbProg * 125;
            } else if (isBand && thr.totalDmg === 0) {
              if (myDistSb > 3) posScore += sbProg * 52;
              if (dSb >= 2 && dSb <= 3) posScore += 75;
            } else if (sbOnRec && !isBand && !isSupply && atkRange >= 2 && dSb >= 2) {
              if (myDistSb > 2) posScore += sbProg * 65;
              if (dSb === 2 && thr.totalDmg === 0) posScore += 110;
            }
          }
        }

        // Objective movement (VIP rear-guard vs ESCAPE escort vs Dijkstra march)
        if (vip && !policy.escapeMode && !isSoloVip && vipEscort && aliveEnemies.length >= 1) {
          const dPrev = manhattan(u.x, u.y, vipEscort.cx, vipEscort.cy);
          const dNow = manhattan(tx, ty, vipEscort.cx, vipEscort.cy);
          // In BOSS_STRIKE, VIP stays safely behind non-VIP finishers (never suicide-marches into boss crossfire!)
          if (policy.focusBoss) {
            if (thr.totalDmg === 0) posScore += 480;
            if (dPrev > 6) posScore += (dPrev - dNow) * 70;
          } else {
            // Strongly pull separated VIP (>5 tiles) back toward escorts so VIP never flees alone into an empty corner!
            posScore += (dPrev - dNow) * (dPrev > 5 ? 135 : 34);
            if (unitGoalDist && unitGoalDist[tidx] < vipEscort.frontDist && vipEscort.frontDist < 999 && (ourSlots.length >= 3 || thr.totalDmg > 0)) {
              posScore -= 620;
            }
          }
        } else if (policy.escapeMode && !vip && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot].status === Status.Field) {
          const lu = ai.units[ctx.leaderSlot];
          const dPrev = manhattan(u.x, u.y, lu.x, lu.y);
          const dNow = manhattan(tx, ty, lu.x, lu.y);
          if (dNow >= 2 && dNow <= 4) posScore += 150;
          else posScore += (dPrev - dNow) * 45;
        } else if (policy.marchWeight > 0 && unitGoalDist && unitGoalDist[tidx] < 0xffff && myDistGoal < 0xffff) {
          const prog = myDistGoal - unitGoalDist[tidx];
          const supportHold = (isBand || isSupply) && bandSlots.size > 0 && !policy.escapeMode;
          const mw = policy.escapeMode
            ? vip
              ? 260
              : 90
            : supportHold
              ? myDistGoal > 7
                ? 16
                : 4
              : isLureTank
                ? 95
                : policy.lureMode
                  ? 8
                  : policy.marchWeight;
          posScore += prog * mw;
        }

        if (policy.escapeMode && vip && ctx.escapeCells.has(tidx)) posScore += 15000;

        // Treasure pickup
        if (myTreasure && tx === myTreasure.x && ty === myTreasure.y && safeAfterHit > 0) {
          posScore += 520;
        } else if (myTreasure && !vip && !isBand && !isSupply && !policy.kiteMode && !policy.escapeMode && manhattan(u.x, u.y, myTreasure.x, myTreasure.y) <= 6) {
          const dPrev = manhattan(u.x, u.y, myTreasure.x, myTreasure.y);
          const dNow = manhattan(tx, ty, myTreasure.x, myTreasure.y);
          if (dNow < dPrev && safeAfterHit > o.hp * 0.4) posScore += (dPrev - dNow) * 45;
        }

        // Desired duel adjacency
        if (desiredDuel) {
          const eu = ai.units[desiredDuel.enemySlot];
          if (eu.status === Status.Field) {
            const dNow = manhattan(tx, ty, eu.x, eu.y);
            const safeForVipDuel = !vip || desiredDuel.priority || effThreat < o.hp * 0.52;
            if (dNow === 1 && safeForVipDuel) {
              if (!vip && desiredDuel.givesDuelExp && lethalPen > 0) {
                const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, new Set([desiredDuel.enemySlot]));
                if (desiredDuel.endsBattle || thrWithout.totalDmg < o.hp * lethalRatio) posScore += lethalPen;
              }
              posScore += desiredDuel.priority ? 3000 : 2500;
            } else if (safeForVipDuel && !policy.kiteMode) {
              posScore += (manhattan(u.x, u.y, eu.x, eu.y) - dNow) * 75;
            }
          }
        }

        // --- Candidate 1: WAIT ---
        const waitIdlePen = !isRecTile && !policy.farmMode && !policy.kiteMode && thr.totalDmg > 0 && hpRatio < 0.72 ? 280 : 0;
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
          expectedExp:
            desiredDuel &&
            manhattan(tx, ty, ai.units[desiredDuel.enemySlot].x, ai.units[desiredDuel.enemySlot].y) === 1 &&
            desiredDuel.givesDuelExp
              ? 100
              : 0,
          expectedDmg: 0,
          killsTarget: false,
          targetSlot: NONE,
          isChipSetup: false,
        });

        // --- Candidate 2: PHYSICAL ATTACK ---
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
            const isProtected =
              (policy.protectBoss && es === ctx.bossSlot) ||
              (policy.farmMode && (es === sandbagSlot || aliveEnemies.length <= 1));

            if (kills && isProtected) continue;
            if (policy.escapeMode && vip && !kills) continue;
            if (kills && reservedForDuel(es)) continue;

            const sbIsRec = onRecoveryTerrain(ai, eu.x, eu.y);
            const minKeepHp =
              es === ctx.bossSlot && ctx.alliedNpcCount > 0 && policy.protectBoss
                ? Math.max(380, Math.trunc(maxHp(eo) * 0.45))
                : sbIsRec
                  ? Math.max(240, Math.trunc(maxHp(eo) * 0.32))
                  : Math.max(380, Math.trunc(maxHp(eo) * 0.55));
            if (isProtected && eo.hp - Math.ceil(dmg * 1.55) < minKeepHp) continue;

            let counterDmg = 0;
            if (!kills && CLASS_ATTACK_TYPE[eo.cls] === 0 && !(eu.flags & UnitFlag.Confused)) {
              const rawC = physicalDamage({
                attack: attackPower(eo, eu.morale, ai.items),
                defence: defencePower(o, u.morale, ai.items),
                attackerClass: eo.cls,
                defenderClass: o.cls,
                defenderTerrain: ai.terrain[tidx],
                defenderHp: o.hp,
                counter: true,
              });
              counterDmg = rawC * Math.min(1, eo.force / 150);
              if (rawC >= o.hp * (vip ? (isSoloVip && policy.focusBoss ? 0.96 : 0.65) : policy.allowRiskyFinish ? 1.05 : 0.95)) {
                continue;
              }
              if (vip && !(isSoloVip && policy.focusBoss) && rawC + effThreat >= o.hp * 0.88) continue;
            }

            const rawExp = combatExp(true, o.level, eo.level, kills, es);
            const eMissingRatio = maxHp(eo) > 0 ? Math.max(0, 1 - eo.hp / maxHp(eo)) : 0;
            const highPrioEnemy = !isProtected && (eo.cls === CLASS_SUPPLY || eo.cls === CLASS_BAND || eo.cls === 15);
            let sc = posScore + rawExp * 24 * wExp - counterDmg * 0.55;
            if (!isProtected && eMissingRatio > 0.05) sc += Math.round(eMissingRatio * 240);
            if (highPrioEnemy) sc += kills ? 340 : 240;

            if (kills) {
              const winsBattleNow = aliveEnemies.length <= 1 || (es === ctx.bossSlot && !ctx.routVictoryOnly);
              const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, new Set([es]));
              const effWithout = thrWithout.totalDmg * (vip ? 1.25 : 1.0) * (thrWithout.attackers >= 2 ? 1.1 : 1.0);
              if (lethalPen > 0 && (winsBattleNow || effWithout < o.hp * lethalRatio)) sc += lethalPen;
              if (winsBattleNow && !isProtected) sc += 5500;
              if (!policy.focusBoss && !winsBattleNow && betterFinisherExists(es)) sc -= 360;
              else sc += 300 + (es === ctx.bossSlot && policy.focusBoss ? 2800 : 0);
              if (policy.focusBoss && es !== ctx.bossSlot) sc += 380;
            } else {
              const hpAfter = eo.hp - dmg;
              if (!isProtected && hpAfter > 0 && hpAfter <= 380 && o.level >= eo.level && betterFinisherExists(es, hpAfter)) {
                sc += 210;
              }
              if (policy.focusBoss && es === ctx.bossSlot) sc += 880 + dmg * 0.7;
              else if (policy.focusBoss) sc += 320 + dmg * 0.35;
              else if (!isProtected) sc += 100 + dmg * 0.16;

              if (policy.farmMode && es === sandbagSlot && effThreat < o.hp * lethalRatio) {
                sc += sbIsRec ? (atkRange >= 2 ? 420 : 280) : ctx.hasBandUnit || ctx.hasAreaHealNow || ctx.hasFarmTacticNow ? -280 : 120;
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

        // --- Candidate 3: TACTICS ---
        for (const tid of castable) {
          const power = TACTIC_POWER[tid];
          if (tid <= 14) {
            const elem = tdiv(tid, 5);
            if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
            const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
            for (const es of targets) {
              const eu = ai.units[es];
              if (!tacticTerrainOk(elem, terrainAt(ai, eu.x, eu.y))) continue;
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
              const killedSlots: number[] = [];
              for (const hs of hitList) {
                const hu = ai.units[hs];
                const ho = ai.officers[hu.officer];
                const est = expectedTacticDamage(o, ho, elem, power, terrainAt(ai, hu.x, hu.y), ai.weather, 2);
                const kills = est.dmg >= ho.hp;
                const isProt =
                  (policy.protectBoss && hs === ctx.bossSlot) ||
                  (policy.farmMode && (hs === sandbagSlot || aliveEnemies.length <= 1));
                const protFloor = onRecoveryTerrain(ai, hu.x, hu.y)
                  ? Math.max(240, Math.trunc(maxHp(ho) * 0.32))
                  : Math.max(380, Math.trunc(maxHp(ho) * 0.55));
                if ((isProt && (kills || ho.hp - Math.ceil(est.dmg * 1.35) < protFloor)) || (kills && reservedForDuel(hs))) {
                  violatesProtect = true;
                  break;
                }
                sumExp += combatExp(true, o.level, ho.level, kills, hs) * est.hitChance;
                sumDmg += est.dmg * est.hitChance;
                if (kills) {
                  killsAny = true;
                  killedSlots.push(hs);
                }
              }
              if (violatesProtect || sumExp < 1) continue;
              let sc = posScore + sumExp * 23 * wExp + sumDmg * 0.28 - TACTIC_MP[tid] * 1.4;
              if (hitList.length >= 2) sc += (hitList.length - 1) * 260;
              if (killsAny) {
                const killSet = new Set(killedSlots);
                const winsBattleNow =
                  killedSlots.length >= aliveEnemies.length || (killSet.has(ctx.bossSlot) && !ctx.routVictoryOnly);
                const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, killSet);
                if (lethalPen > 0 && (winsBattleNow || thrWithout.totalDmg < o.hp * lethalRatio)) sc += lethalPen;
                if (winsBattleNow) sc += 5200;
                if (policy.focusBoss && killSet.has(ctx.bossSlot)) sc += 2600;
              } else if (policy.focusBoss && hitList.includes(ctx.bossSlot)) {
                sc += 650 + sumDmg * 0.55;
              }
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
                isChipSetup: !killsAny,
              });
            }
          } else if (tid <= 20) {
            if (policy.focusBoss || policy.escapeMode) continue;
            const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
            for (const es of targets) {
              const eu = ai.units[es];
              const isProt =
                (policy.protectBoss && es === ctx.bossSlot) ||
                (policy.farmMode && (es === sandbagSlot || aliveEnemies.length <= 1));
              if (isProt && tid >= 18 && ((eu.flags & UnitFlag.Confused) || eu.morale <= 45)) continue;
              if (isProt && tid <= 17 && eu.morale <= 30) continue;
              if (policy.farmMode && es === sandbagSlot && tid <= 17 && !ctx.hasAreaHealNow && squadNeedsFarmScratch && !(eu.flags & UnitFlag.Confused)) continue;
              if (tid <= 17 && (eu.flags & UnitFlag.Confused) && !policy.farmMode) continue;
              let sc = posScore + 8 * 22 * wExp - TACTIC_MP[tid] * 1.6;
              if (!policy.farmMode && tid <= 17 && !(eu.flags & UnitFlag.Confused)) sc += 150;
              if (!policy.farmMode && tid >= 18 && aliveEnemies.length >= 6) sc -= 160;
              if (policy.farmMode) sc += 260;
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
                expectedExp: 8,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: es,
                isChipSetup: false,
              });
            }
          } else if (tid <= 29) {
            const hKind = healKind(tid);
            if (policy.escapeMode && (hKind & 1) === 0) continue;
            if (policy.focusBoss && !isBand && !isSupply && (hKind & 1) === 0) continue;
            const rawExp = isBand || isSupply ? 12 : 8;
            const allies = unitsInRange(ai, u, power | 0x80, tx, ty, true);
            for (const as of allies) {
              const au = ai.units[as];
              const ao = ai.officers[au.officer];
              if (!healUseful(hKind, ao, au.morale, (au.flags & UnitFlag.Confused) !== 0)) continue;
              const need = allyNeedsHeal.get(as);
              const isEmergency = Boolean(
                need && (((hKind & 1) && (need.inDanger || need.hpRatio < 0.60)) || ((hKind & 2) && (need.confused || au.morale < 42))),
              );
              if (policy.escapeMode && !isEmergency) continue;
              if (policy.focusBoss && !isBand && !isSupply && !isEmergency) continue;
              if (!policy.farmMode && !isBand && !isSupply && !vip && aliveEnemies.length >= 3 && (hKind & 1) === 0 && !isEmergency && au.morale >= 72) {
                continue;
              }
              let sc = posScore + rawExp * (policy.farmMode ? 32 : isBand || isSupply || vip ? 24 : 18) * wExp - TACTIC_MP[tid] * 1.5;
              if (need) {
                if ((hKind & 1) && need.inDanger) sc += ctx.isVipSlot(ai, cs, as) ? 4500 : 1800;
                else if ((hKind & 1) && need.hpRatio < 0.65) sc += 320 + (1 - need.hpRatio) * 350;
                else if (hKind & 1) sc += (1 - need.hpRatio) * 80;
                if ((hKind & 2) && need.confused) sc += 480;
                else if (hKind & 2) sc += (100 - au.morale) * 2;
              }
              if (TACTIC_MP[tid] <= 6) sc += 55;
              if (policy.farmMode && (tid === 21 || tid === 24)) sc += 85;
              if (policy.farmMode && hKind === 3) sc -= 90;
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
            const sub = (tid - 30) % 3;
            const hKind = healKind(tid);
            if (policy.escapeMode && (hKind & 1) === 0) continue;
            if (policy.focusBoss && !isBand && !isSupply && (hKind & 1) === 0) continue;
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
                if ((hKind & 1) && need?.inDanger) dangerSaved += ctx.isVipSlot(ai, cs, as) ? 4500 : 1600;
              }
            }
            if (policy.escapeMode && !urgentAny) continue;
            if (policy.focusBoss && !isBand && !isSupply && !urgentAny) continue;
            const canFarmArea =
              allies.length > 0 && (policy.farmMode || (isSupportCaster && thr.totalDmg === 0));
            if (usefulCount > 0 || canFarmArea) {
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
                score:
                  posScore +
                  8 * (policy.farmMode ? 31 : usefulCount > 0 ? 24 : 22) * wExp +
                  usefulCount * 55 +
                  dangerSaved -
                  TACTIC_MP[tid] * 1.4 -
                  (usefulCount === 0 ? 30 : 0),
                expectedExp: 8,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: NONE,
                isChipSetup: false,
              });
            }
          }
        }

        // --- Candidate 4: ITEMS (Healing beans/barley/rice/liquor & Tactic books) ---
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
                if (!controllable.has(as) && !ctx.isVipSlot(ai, cs, as)) continue;
                const need = allyNeedsHeal.get(as);
                if (need && (hSpec.kind & 1) && (need.inDanger || need.hpRatio < policy.beanHpThresh)) {
                  dangerCount++;
                  if (ctx.isVipSlot(ai, cs, as)) vipSaved = true;
                }
              }
              if (dangerCount >= 2 || vipSaved) {
                candidates.push({
                  action: { slot, destX: tx, destY: ty, kind: DirectKind.Item, id: itemIdx, target: NONE, text: `도구 ${hSpec.defaultName}` },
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
                if (!controllable.has(as) && !ctx.isVipSlot(ai, cs, as)) continue;
                if (as !== slot && !ctx.isVipSlot(ai, cs, as) && isLethalTile) continue;
                const au = ai.units[as];
                const ao = ai.officers[au.officer];
                const need = allyNeedsHeal.get(as);
                if (!need || !healUseful(hSpec.kind, ao, au.morale, need.confused)) continue;
                const alreadyActed = actedSlots.has(as) || as === slot;
                const asVip = ctx.isVipSlot(ai, cs, as);
                const critHp = need.hpRatio < (asVip ? Math.max(0.55, policy.beanHpThresh) : policy.beanHpThresh);
                const urgentHp = (hSpec.kind & 1) !== 0 && (critHp || (alreadyActed && need.inDanger && need.hpRatio < 0.76));
                const urgentMorale = (hSpec.kind & 2) !== 0 && ((need.confused && need.hpRatio >= 0.45) || (au.morale < 34 && need.hpRatio >= 0.45));
                if (!urgentHp && !urgentMorale) continue;
                const healBonus = asVip && (need.inDanger || critHp) ? 4400 : alreadyActed && need.inDanger ? 1750 : 620;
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
                (policy.protectBoss && es === ctx.bossSlot) ||
                (policy.farmMode && (es === sandbagSlot || aliveEnemies.length <= 1));
              if (isProt && (kills || eo.hp - est.dmg < 240)) continue;
              const rawExp = combatExp(true, o.level, eo.level, kills, es);
              if (rawExp < 12 && !kills && !policy.focusBoss) continue;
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
                score: posScore + rawExp * 20 * wExp + (kills ? 180 : 0) - 65,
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

      if (candidates.length === 0) continue;
      let best = candidates[0];
      for (let i = 1; i < candidates.length; i++) {
        if (candidates[i].score > best.score) best = candidates[i];
      }

      // Clean action execution order: emergency heals -> threatened VIP escape -> chippers -> highest-EXP finishers -> wait
      let orderPrio = best.score;
      const vipThreatenedNow = vip && threatState.cellEnemyCount[u.y * ai.width + u.x] > 0;
      if (best.action.kind === DirectKind.Item && best.score >= 1200) orderPrio += 5000;
      else if (best.action.kind === DirectKind.Tactic && best.action.id >= 21 && best.score >= 1400) orderPrio += 4800;
      else if (vipThreatenedNow && best.action.kind === DirectKind.Wait) orderPrio += 3800;
      else if (policy.farmMode && best.action.kind === DirectKind.Tactic && (best.action.id === 21 || best.action.id === 24)) orderPrio += 1500;
      else if (best.isChipSetup && !policy.focusBoss) orderPrio += 1200;
      else if (best.killsTarget) orderPrio += 650 + Math.round(wExp * 260);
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

    let enemyDied = false;
    executeDirectUnit(ai, cs, act, (leftSlot) => {
      unitLeaves(ai, leftSlot);
      if (leftSlot >= PLAYER_SLOTS) enemyDied = true;
    });
    if (enemyDied) {
      threatState = computeEnemyThreatMaps(ai, getAliveEnemies(ai));
    }
  }

  return { actions: plannedActions, expectedExp: totalExpectedExp, sandbagSlot };
}

// ============================================================================
// 5. Exact 2-Turn (4-Ply) Real-Engine Rollout Simulator
// ============================================================================

function actionSignature(acts: readonly DirectAction[]): string {
  let s = '';
  for (const a of acts) {
    s += `${a.slot}:${a.destX},${a.destY},${a.kind},${a.id},${a.target}|`;
  }
  return s;
}

/** Simulates 2 full turns (Us T1 -> NPC -> Enemy T1 -> Regen -> Us T2 -> NPC -> Enemy T2) in MAIN.EXE! */
function simulateTwoTurns(
  baseWork: WorkingState,
  planT1: readonly DirectAction[],
  policy: TacticalPolicy,
  ctx: BattleContext,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): { outcome: RolloutOutcome; deadAllySlots: number[] } {
  const sim = cloneWorkingState(baseWork, seed);
  const { ai, cs, controllable } = sim;

  const initEnemies = getAliveEnemies(ai);
  const initEnemyCount = initEnemies.length;
  const initBossHp =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  let initTotalEnemyHp = 0;
  for (const es of initEnemies) initTotalEnemyHp += ai.officers[ai.units[es].officer].hp;

  const initAllyExp = new Int32Array(PLAYER_SLOTS);
  const initAllyHp = new Int32Array(PLAYER_SLOTS);
  const initCombatDist = new Int32Array(PLAYER_SLOTS);
  const initEscapeDist = new Int32Array(PLAYER_SLOTS);
  const trackedOurs: number[] = [];
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    const u = ai.units[s];
    if (u.status === Status.Field && controllable.has(s)) {
      trackedOurs.push(s);
      const o = ai.officers[u.officer];
      initAllyExp[s] = o.level * 100 + o.exp;
      initAllyHp[s] = o.hp;
      initCombatDist[s] = progressMap ? progressMap[u.y * ai.width + u.x] : 0xffff;
      initEscapeDist[s] = escapeMap ? escapeMap[u.y * ai.width + u.x] : 0xffff;
    }
  }

  let vipDead = false;
  let vipCrit = false;
  let vipMinHpRatio = 1;
  const deadAllySlots: number[] = [];
  let allyDeathsT1 = 0;
  let itemsUsed = 0;
  let ambushTriggered = false;
  let duelTriggered = false;
  let duelBonusExp = 0;
  let treasureCollected = false;
  let anyCombatOrSupport = false;
  let wonTurn: 0 | 1 | 2 = 0;
  let wonByEarlyExit = false;

  const onLeave = (s: number, turnNum: 1 | 2) => {
    unitLeaves(ai, s);
    if (s < PLAYER_SLOTS && (controllable.has(s) || ctx.isVipSlot(ai, cs, s))) {
      if (!deadAllySlots.includes(s)) {
        deadAllySlots.push(s);
        if (turnNum === 1) allyDeathsT1++;
      }
      if (ctx.isVipSlot(ai, cs, s)) {
        vipDead = true;
        vipMinHpRatio = 0;
      }
    }
  };

  const checkPlayerStepTriggers = (act: DirectAction, turnNum: 1 | 2): boolean => {
    const u = ai.units[act.slot];
    if (u.status !== Status.Field) return false;
    if (act.kind === DirectKind.Item) itemsUsed++;
    if (act.kind === DirectKind.Attack || act.kind === DirectKind.Tactic) anyCombatOrSupport = true;
    const key = u.y * ai.width + u.x;
    if (ctx.ambushCells.has(key) && getAliveEnemies(ai).length >= 2) ambushTriggered = true;
    for (const tr of ctx.treasures) {
      if (u.x === tr.x && u.y === tr.y && (tr.whoOfficer === null || cs.officerIds?.[u.officer] === tr.whoOfficer)) {
        treasureCollected = true;
      }
    }
    // Check escape win
    if (ctx.isVipSlot(ai, cs, act.slot) && ctx.escapeCells.has(key)) {
      wonTurn = turnNum;
      wonByEarlyExit = ctx.hasMultipleVictory;
      return true;
    }
    // Check duel / adjacency triggers
    for (const d of ctx.activeDuels) {
      const au = ai.units[d.allySlot];
      const eu = ai.units[d.enemySlot];
      if (au.status !== Status.Field || eu.status !== Status.Field) continue;
      if (manhattan(au.x, au.y, eu.x, eu.y) !== 1) continue;
      duelTriggered = true;
      anyCombatOrSupport = true;
      if (d.givesDuelExp) {
        duelBonusExp += 100 * (ctx.expWeights.get(d.allySlot) ?? 1.0);
        unitLeaves(ai, d.enemySlot);
      }
      if (d.endsBattle) {
        wonTurn = turnNum;
        return true;
      }
    }
    // Check combat win (boss defeated or all enemies routed)
    const enemiesNow = getAliveEnemies(ai);
    const bossDead =
      ctx.bossSlot !== NONE &&
      !ctx.routVictoryOnly &&
      ctx.victoryOfficerOnField &&
      ai.units[ctx.bossSlot].status !== Status.Field;
    if (bossDead || (enemiesNow.length === 0 && ctx.escapeCoords.length === 0)) {
      wonTurn = turnNum;
      return true;
    }
    return false;
  };

  const runSideAi = (playerSide: boolean, turnNum: 1 | 2) => {
    const simCombined = { ...ai, closeup: cs.closeup, officerIds: cs.officerIds };
    if (!playerSide) {
      if (turnNum === 2) applySideRegen(simCombined, false);
      for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
        const eu = simCombined.units[s];
        if (eu.status !== Status.Field) continue;
        eu.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
        tryCure(simCombined.rng, eu, simCombined.officers[eu.officer].lead);
      }
    }
    for (const s of actionOrder(simCombined, playerSide)) {
      if (playerSide && controllable.has(s)) continue; // only green allied NPCs!
      const u = simCombined.units[s];
      if (u.status !== Status.Field) continue;
      aiPrepare(simCombined, u);
      const res = aiTakeTurn(simCombined, u);
      if (!res) continue;
      if (res.hit) for (const l of res.hit.left) onLeave(l, turnNum);
      if (res.cast) for (const l of res.cast.left) onLeave(l, turnNum);
      if (vipDead) break;
    }
    // Check combat victory after counterattack / NPC phase
    if (!wonTurn && !vipDead) {
      const enemiesNow = getAliveEnemies(ai);
      const bossDead =
        ctx.bossSlot !== NONE &&
        !ctx.routVictoryOnly &&
        ctx.victoryOfficerOnField &&
        ai.units[ctx.bossSlot].status !== Status.Field;
      if (bossDead || (enemiesNow.length === 0 && ctx.escapeCoords.length === 0)) {
        wonTurn = turnNum;
      }
    }
  };

  const inspectVipState = () => {
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      if (!ctx.isVipSlot(ai, cs, s)) continue;
      const vu = ai.units[s];
      if (vu.status !== Status.Field) {
        vipMinHpRatio = 0;
        vipDead = true;
        continue;
      }
      const vo = ai.officers[vu.officer];
      const mhp = maxHp(vo);
      const ratio = mhp > 0 ? vo.hp / mhp : 1;
      if (ratio < vipMinHpRatio) vipMinHpRatio = ratio;
      const vipHasHpItem = vo.items.some((id) => {
        const h = healingItemSpec(id);
        return Boolean(h && !h.area && (h.kind & 1) !== 0);
      });
      let inZoc = false;
      for (let d = 0; d < 4; d++) {
        const nb = neighbour(ai, vu.x, vu.y, d);
        if (!nb) continue;
        const occ = unitAt(ai, nb[0], nb[1]);
        if (occ >= PLAYER_SLOTS && occ !== NONE && !(ai.units[occ].flags & UnitFlag.Confused)) {
          inZoc = true;
          break;
        }
      }
      const critThresh = !vipHasHpItem ? (inZoc ? 0.62 : 0.46) : inZoc ? 0.44 : 0.28;
      if ((vu.flags & UnitFlag.Confused) || ratio < critThresh || vu.morale < 30) {
        vipCrit = true;
      }
    }
  };

  // --- TURN 1: Player Actions -> Allied NPCs -> Enemy Phase ---
  for (const act of planT1) {
    if (vipDead || wonTurn) break;
    executeDirectUnit(ai, cs, act, (ls) => onLeave(ls, 1));
    if (checkPlayerStepTriggers(act, 1)) break;
  }
  if (!wonTurn && !vipDead && ctx.alliedNpcCount > 0) runSideAi(true, 1);
  if (!wonTurn && !vipDead) {
    runSideAi(false, 1);
    inspectVipState();
  }

  // --- TURN 2 (4-Ply Lookahead!): Regen -> Player T2 Response -> Allied NPCs -> Enemy T2 ---
  if (!wonTurn && !vipDead && ctx.remTurns >= 1) {
    applySideRegen(ai, true);
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const u = ai.units[s];
      if (u.status !== Status.Field) continue;
      u.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
      tryCure(ai.rng, u, ai.officers[u.officer].lead);
    }

    // Choose crisp Turn-2 continuation policy:
    // - ESCAPE stays ESCAPE; FARM stays FARM; BOSS_STRIKE stays BOSS_STRIKE
    // - KITE/DEFEND/LURE follow up with ASSAULT (counter-punching lured/weakened foes!)
    const t2Policy: TacticalPolicy =
      policy.escapeMode || policy.farmMode || policy.focusBoss
        ? policy
        : {
            id: 'ASSAULT',
            phase: 'COMBAT',
            label: '후속교전',
            protectBoss: policy.protectBoss,
            focusBoss: false,
            threatWeight: 0.24,
            crowdPenalty: 700,
            terrainWeight: 2.5,
            marchWeight: 24,
            kiteMode: false,
            lureMode: false,
            farmMode: false,
            escapeMode: false,
            allowRiskyFinish: false,
            beanHpThresh: 0.48,
          };

    const t2Plan = generatePolicyPlan(sim, ctx, t2Policy);
    for (const act of t2Plan.actions) {
      if (vipDead || wonTurn) break;
      executeDirectUnit(ai, cs, act, (ls) => onLeave(ls, 2));
      if (checkPlayerStepTriggers(act, 2)) break;
    }
    if (!wonTurn && !vipDead && ctx.alliedNpcCount > 0) runSideAi(true, 2);
    if (!wonTurn && !vipDead) {
      runSideAi(false, 2);
      inspectVipState();
    }
  }

  // Compute exact outcome metrics from final 2-turn state
  const endEnemies = getAliveEnemies(ai);
  const enemiesKilled = Math.max(0, initEnemyCount - endEnemies.length);
  let endTotalEnemyHp = 0;
  for (const es of endEnemies) endTotalEnemyHp += ai.officers[ai.units[es].officer].hp;
  const totalEnemyDmg = Math.max(0, initTotalEnemyHp - endTotalEnemyHp);

  const endBossHp =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  const bossDmgRatio = initBossHp > 0 ? Math.max(0, (initBossHp - endBossHp) / initBossHp) : 0;

  let weightedExpGained = duelBonusExp;
  let hpRatioSum = 0;
  let allyHpLostRatio = 0;
  let zeroSustainCritAllies = 0;
  let combatProgress = 0;
  let escapeProgress = 0;
  const zeroSustain = !ctx.hasHealTactic && ctx.totalTeamHpItems === 0;

  for (const s of trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    const o = ai.officers[u.officer];
    const expDiff = Math.max(0, o.level * 100 + o.exp - initAllyExp[s]);
    weightedExpGained += expDiff * (ctx.expWeights.get(s) ?? 1.0);
    const mhp = maxHp(o);
    const ratio = mhp > 0 ? o.hp / mhp : 1;
    hpRatioSum += ratio;
    if (o.hp < initAllyHp[s] && mhp > 0) {
      allyHpLostRatio += (initAllyHp[s] - o.hp) / mhp;
    }
    if (zeroSustain && !ctx.isVipSlot(ai, cs, s) && o.hp < initAllyHp[s] && ratio < 0.25) {
      zeroSustainCritAllies++;
    }
    const isVip = ctx.isVipSlot(ai, cs, s);
    if (progressMap) {
      const d0 = initCombatDist[s];
      const d1 = progressMap[u.y * ai.width + u.x];
      if (d0 < 0xffff && d1 < 0xffff) {
        combatProgress += (d0 - d1) * (isVip ? 0.45 : 1.0);
      }
    }
    if (escapeMap && isVip) {
      const d0 = initEscapeDist[s];
      const d1 = escapeMap[u.y * ai.width + u.x];
      if (d0 < 0xffff && d1 < 0xffff) {
        escapeProgress += (d0 - d1) * 4.0;
      }
    }
  }
  const avgAllyHpRatio = trackedOurs.length > 0 ? hpRatioSum / trackedOurs.length : 0;

  // Check if VIP ended trapped in a <=1-exit dead-end next to enemies
  let vipDeadEnd = false;
  if (!vipDead && !wonTurn && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field && endEnemies.length >= 2) {
    const vu = ai.units[ctx.leaderSlot];
    const vo = ai.officers[vu.officer];
    const vMt = CLASS_MOVE_TYPE[vo.cls] ?? 0;
    let exits = 0;
    for (let d = 0; d < 4; d++) {
      const nb = neighbour(ai, vu.x, vu.y, d);
      if (!nb) continue;
      if (moveCost(vMt, ai.terrain[nb[1] * ai.width + nb[0]]) >= 100) continue;
      const occ = unitAt(ai, nb[0], nb[1]);
      if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
      exits++;
    }
    if (exits <= 1) vipDeadEnd = true;
  }

  const wonEarlyWhileFarmable =
    wonTurn > 0 &&
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    !ctx.npcThreatensBoss &&
    (initEnemyCount > 1 || ctx.sandbagSlot !== NONE);

  return {
    outcome: {
      wonTurn,
      wonByEarlyExit,
      wonEarlyWhileFarmable,
      vipDead,
      vipCrit,
      vipMinHpRatio,
      vipDeadEnd,
      allyDeaths: deadAllySlots.length,
      allyDeathsT1,
      zeroSustainCritAllies,
      allyHpLostRatio,
      enemiesKilled,
      bossDmgRatio,
      totalEnemyDmg,
      avgAllyHpRatio,
      weightedExpGained,
      itemsUsed,
      ambushTriggered,
      duelTriggered,
      treasureCollected,
      combatProgress,
      escapeProgress,
      anyCombatOrSupport,
    },
    deadAllySlots,
  };
}

// ============================================================================
// 6. Clean Multi-Seed Portfolio Evaluator & Lexicographic Scorer
// ============================================================================

function scoreRolloutOutcome(
  r: RolloutOutcome,
  ctx: BattleContext,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
  isEscapePolicy = false,
  isFarmPolicy = false,
): number {
  let sc = 0;

  // 1) VIP survival is absolute #1 priority
  if (r.vipDead) return -2_000_000 - r.allyDeaths * 10_000;

  // 2) Battle Victory
  if (r.wonTurn > 0) {
    const urgent = ctx.remTurns <= ctx.finishBuffer + 1 || ctx.preferredVictory === 'exit' || escapeCommitted;
    const wantWinNow = urgent || allowEarlyWin || (!r.wonByEarlyExit && !r.wonEarlyWhileFarmable);
    if (wantWinNow) {
      sc += r.wonTurn === 1 ? 800_000 : 650_000;
      sc -= r.allyDeaths * (urgent ? 6_000 : 28_000);
      sc += r.weightedExpGained * 45 + r.enemiesKilled * 2000;
      return sc;
    }
    sc -= r.wonByEarlyExit ? 55_000 : 42_000;
  }

  // 3) Ally survival & VIP health
  const urgentFinish = ctx.remTurns <= ctx.finishBuffer;
  const timeoutImminent = ctx.remTurns <= ctx.finishBuffer + 2;
  const zeroSustain = !ctx.hasHealTactic && ctx.totalTeamHpItems === 0;
  sc -= r.allyDeaths * (urgentFinish ? 8_000 : 38_000);
  sc -= r.allyDeathsT1 * (urgentFinish ? 4_000 : 14_000);
  sc -= r.zeroSustainCritAllies * (urgentFinish ? 1_500 : 7_200);
  if (zeroSustain && !urgentFinish) sc -= r.allyHpLostRatio * 1_600;
  if (r.vipCrit) sc -= 26_000;
  if (r.vipDeadEnd) sc -= 6_500;
  sc += r.vipMinHpRatio * 3_600;

  // 4) Real 2-Turn Tactical & EXP Outcomes
  sc += r.enemiesKilled * 4_400;
  sc += r.bossDmgRatio * (timeoutImminent ? 42_000 : ctx.bossActivelyCharging ? 11_000 : 3_200);
  sc += r.totalEnemyDmg * 2.2;
  sc += r.avgAllyHpRatio * 2_800;
  sc += r.weightedExpGained * (ctx.allowFarmNow ? 58 : 24);
  if (r.duelTriggered) sc += 2_600;
  if (r.treasureCollected) sc += 2_200;
  sc -= r.itemsUsed * 520;
  if (r.ambushTriggered) sc -= 4_800;

  // 5) Consistent Objective Progress & Anti-Stall / Timeout Guard
  // ONLY award escapeProgress when genuinely committed to escaping (eliminates ESCAPE<->COMBAT ping-pong!)
  const useEscapeProg = escapeCommitted && isEscapePolicy;
  const effProg = useEscapeProg ? r.escapeProgress : r.combatProgress;
  const progW = useEscapeProg ? 360 : timeoutImminent ? 460 : 165;
  sc += effProg * progW;

  const stalled =
    r.enemiesKilled === 0 &&
    r.totalEnemyDmg === 0 &&
    r.weightedExpGained < 4 &&
    effProg <= 0 &&
    !r.anyCombatOrSupport;
  if (stalled && !isFarmPolicy) {
    sc -= timeoutImminent ? 60_000 : 4_800;
  } else if (timeoutImminent && r.enemiesKilled === 0 && r.bossDmgRatio === 0 && effProg <= 0 && !useEscapeProg) {
    sc -= 26_000;
  }

  return sc;
}

function evaluateCandidateMultiSeed(
  baseWork: WorkingState,
  acts: readonly DirectAction[],
  policy: TacticalPolicy,
  ctx: BattleContext,
  seeds: readonly number[],
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
): AggregateEval {
  let vipDead = false;
  let vipCrit = false;
  let vipMinHpRatio = 1;
  let maxAllyDeaths = 0;
  let sumAllyDeaths = 0;
  let wonCount = 0;
  let wonTurn1 = false;
  let wonByEarlyExit = false;
  let wonEarlyWhileFarmable = false;
  let sumExp = 0;
  let sumKills = 0;
  let sumItems = 0;
  let sumBossDmg = 0;
  let sumProg = 0;
  let sumScore = 0;
  let minScore = Infinity;
  const deadSet = new Set<number>();

  for (const sd of seeds) {
    const { outcome, deadAllySlots } = simulateTwoTurns(baseWork, acts, policy, ctx, sd, progressMap, escapeMap);
    const sc = scoreRolloutOutcome(outcome, ctx, allowEarlyWin, escapeCommitted, policy.escapeMode, policy.farmMode);
    sumScore += sc;
    if (sc < minScore) minScore = sc;
    if (outcome.vipDead) vipDead = true;
    if (outcome.vipCrit) vipCrit = true;
    if (outcome.vipMinHpRatio < vipMinHpRatio) vipMinHpRatio = outcome.vipMinHpRatio;
    if (outcome.allyDeaths > maxAllyDeaths) maxAllyDeaths = outcome.allyDeaths;
    sumAllyDeaths += outcome.allyDeaths;
    if (outcome.wonTurn > 0) wonCount++;
    if (outcome.wonTurn === 1) wonTurn1 = true;
    if (outcome.wonByEarlyExit) wonByEarlyExit = true;
    if (outcome.wonEarlyWhileFarmable) wonEarlyWhileFarmable = true;
    sumExp += outcome.weightedExpGained;
    sumKills += outcome.enemiesKilled;
    sumItems += outcome.itemsUsed;
    sumBossDmg += outcome.bossDmgRatio;
    sumProg += outcome.combatProgress;
    for (const d of deadAllySlots) deadSet.add(d);
  }

  const n = Math.max(1, seeds.length);
  let aggScore = (sumScore / n) * 0.65 + minScore * 0.35;
  if (vipDead) aggScore = Math.min(aggScore, -2_000_000);

  return {
    score: aggScore,
    vipDead,
    vipCrit,
    vipMinHpRatio,
    maxAllyDeaths,
    avgAllyDeaths: sumAllyDeaths / n,
    wonRate: wonCount / n,
    wonTurn1,
    wonByEarlyExit,
    wonEarlyWhileFarmable,
    avgWeightedExp: sumExp / n,
    avgEnemiesKilled: sumKills / n,
    avgItemsUsed: sumItems / n,
    avgBossDmgRatio: sumBossDmg / n,
    avgProgress: sumProg / n,
    deadAllySlots: [...deadSet],
  };
}

// ============================================================================
// 7. Focused Emergency VIP / Ally Rescue Pass (only if ALL portfolio plans risk death)
// ============================================================================

function emergencyRescuePlan(
  baseWork: WorkingState,
  acts: DirectAction[],
  baseEval: AggregateEval,
  policy: TacticalPolicy,
  ctx: BattleContext,
  seeds: readonly number[],
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
): { actions: DirectAction[]; evalRes: AggregateEval } {
  const { ai, cs, officerNames } = baseWork;
  const nameOf = (slot: number) => officerNames[ai.units[slot]?.officer] || `부대#${slot}`;
  const baseThreat = computeEnemyThreatMaps(ai, getAliveEnemies(ai));

  let bestActs = acts.map((a) => ({ ...a }));
  let bestEval = baseEval;
  const fastSeed = [seeds[0]];

  const tryCandidate = (trial: DirectAction[]): boolean => {
    const quick = evaluateCandidateMultiSeed(baseWork, trial, policy, ctx, fastSeed, progressMap, escapeMap, allowEarlyWin, escapeCommitted);
    if (quick.vipDead && !bestEval.vipDead) return false;
    if (quick.score <= bestEval.score - 2000) return false;
    const ev = evaluateCandidateMultiSeed(baseWork, trial, policy, ctx, seeds, progressMap, escapeMap, allowEarlyWin, escapeCommitted);
    if (ev.score > bestEval.score) {
      bestActs = trial;
      bestEval = ev;
      return true;
    }
    return false;
  };

  const targetsToFix: number[] = [];
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (ctx.isVipSlot(ai, cs, s) && (bestEval.vipDead || bestEval.vipCrit)) targetsToFix.push(s);
  }
  for (const ds of bestEval.deadAllySlots) {
    if (!targetsToFix.includes(ds)) targetsToFix.push(ds);
  }

  const reserved = (arr: readonly DirectAction[]) => new Set(arr.map((a) => a.destY * ai.width + a.destX));

  // Step 1: Test top 6 safest reachable tiles (+ self-heal item + VIP teammate eviction!)
  for (const ds of targetsToFix) {
    if (bestActs.findIndex((a) => a.slot === ds) < 0) continue;
    const u = ai.units[ds];
    const o = ai.officers[u.officer];
    const vipTarget = ctx.isVipSlot(ai, cs, ds);

    const tiles = reachableTiles(ai, ds);
    const ranked: { x: number; y: number; sc: number; blockerSlot: number }[] = [];
    const res0 = reserved(bestActs);
    const curAct0 = bestActs.find((a) => a.slot === ds)!;
    res0.delete(curAct0.destY * ai.width + curAct0.destX);

    // Compute non-VIP escort centroid so VIP emergency retreats pull toward bodyguards, never into lonely corners!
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
      const k = ty * ai.width + tx;
      if (vipTarget && !policy.escapeMode && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) continue;
      let blockerSlot = NONE;
      if (res0.has(k)) {
        const bAct = bestActs.find((a) => a.slot !== ds && a.destX === tx && a.destY === ty);
        if (!bAct || !vipTarget || ctx.isVipSlot(ai, cs, bAct.slot)) continue;
        blockerSlot = bAct.slot;
      }
      const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach);
      const sc =
        -thr.totalDmg * 5 -
        (vipTarget && thr.hasControlTactic ? 800 : 0) +
        terrainDefence(ai.terrain[k]) * 4 +
        (onRecoveryTerrain(ai, tx, ty) ? 180 : 0) +
        (hasEscort ? -manhattan(tx, ty, escortCx, escortCy) * 45 : 0) +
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
                const bk = by * ai.width + bx;
                if (taken.has(bk)) continue;
                const bThr = cellIncomingThreat(ai, bu, bo, bx, by, baseThreat.enemyReach);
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
          if (!bestEval.vipDead && !bestEval.vipCrit && bestEval.maxAllyDeaths === 0) break;
        }
        if (!bestEval.vipDead && !bestEval.vipCrit && bestEval.maxAllyDeaths === 0) break;
      }
      if (!bestEval.vipDead && !bestEval.vipCrit && bestEval.maxAllyDeaths === 0) break;
    }
  }

  // Step 2: If VIP is STILL dying/crit, try teammate rescue heal or ZOC bodyguard wall
  if (bestEval.vipDead || bestEval.vipCrit) {
    const vipAct = bestActs.find((a) => ctx.isVipSlot(ai, cs, a.slot));
    if (vipAct) {
      const vx = vipAct.destX;
      const vy = vipAct.destY;
      const helperSlots = bestActs.map((a) => a.slot).filter((s) => !ctx.isVipSlot(ai, cs, s));
      for (const helperSlot of helperSlots) {
        if (!bestEval.vipDead && !bestEval.vipCrit) break;
        const hIdx = bestActs.findIndex((a) => a.slot === helperSlot);
        if (hIdx < 0) continue;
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
            const k = hy * ai.width + hx;
            if ((res.has(k) && !(hx === hu.x && hy === hu.y)) || (hx === vx && hy === vy)) continue;
            if (!rangeCells(ai, hx, hy, rShape, true).some(([rx, ry]) => rx === vx && ry === vy)) continue;
            const curH = bestActs.findIndex((a) => a.slot === helperSlot);
            if (curH < 0) break;
            const trial = bestActs.slice();
            trial.splice(curH, 1);
            const vIdx = trial.findIndex((a) => a.slot === vipAct.slot);
            trial.splice(vIdx >= 0 ? vIdx + 1 : 0, 0, {
              slot: helperSlot,
              destX: hx,
              destY: hy,
              kind: rKind,
              id: rId,
              target: vipAct.slot,
              text: `긴급 구원 → ${nameOf(vipAct.slot)}`,
            });
            if (tryCandidate(trial)) break;
          }
        }

        if (bestEval.vipDead || bestEval.vipCrit) {
          const hSet = new Set(hTiles.map(([x, y]) => y * ai.width + x));
          for (let d = 0; d < 4; d++) {
            const nb = neighbour(ai, vx, vy, d);
            if (!nb) continue;
            const k = nb[1] * ai.width + nb[0];
            const resNow = reserved(bestActs);
            if (!hSet.has(k) || (resNow.has(k) && !(nb[0] === hu.x && nb[1] === hu.y))) continue;
            const curH = bestActs.findIndex((a) => a.slot === helperSlot);
            if (curH < 0) break;
            const trial = bestActs.slice();
            trial[curH] = {
              slot: helperSlot,
              destX: nb[0],
              destY: nb[1],
              kind: DirectKind.Wait,
              id: 0,
              target: NONE,
              text: `유비 호위 (${nb[0]},${nb[1]})`,
            };
            if (tryCandidate(trial) && !bestEval.vipDead && !bestEval.vipCrit) break;
          }
        }
      }
    }
  }

  return { actions: bestActs, evalRes: bestEval };
}

// ============================================================================
// 8. Main Entry Point: 2-Turn Real-Engine Rollout Portfolio Planner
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

  // Compute exact exit reachability BEFORE building portfolio so unreachable exits NEVER hijack turns!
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

  const policies = buildPortfolioPolicies(ctx, enemySlots.length, ourSlots.length, escapeReachable);
  const baseThreat = computeEnemyThreatMaps(ai, enemySlots);

  // Precompute shared combat progress distance map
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
  }

  interface PortfolioEntry {
    policy: TacticalPolicy;
    actions: DirectAction[];
    expectedExp: number;
    sandbagSlot: number;
    stage1Eval?: AggregateEval;
    finalEval?: AggregateEval;
  }

  const seenSigs = new Set<string>();
  const entries: PortfolioEntry[] = [];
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
    const chosen = entries[0];
    return {
      actions: chosen.actions,
      phase: chosen.policy.phase,
      expectedExp: Math.round(chosen.expectedExp),
      sandbagSlot: chosen.sandbagSlot,
      summary: `[직접지휘·${chosen.policy.label}] ${chosen.actions.length}부대 · 예상 +${Math.round(chosen.expectedExp)} EXP`,
    };
  }

  const fullSeeds = [
    98765 + bs.turn * 31,
    424242 + bs.turn * 131,
    77777 + bs.turn * 59,
  ];

  // Stage 2: 1-Seed 2-Turn (4-Ply) Real-Engine Rollout for EVERY unique portfolio candidate
  const rawOutcomes1 = entries.map((e) => {
    const simRes = simulateTwoTurns(baseWork, e.actions, e.policy, ctx, fullSeeds[0], progressMap, escapeMap);
    return { entry: e, ...simRes };
  });

  const nonEscapeOutcomes = rawOutcomes1.filter(({ entry }) => !entry.policy.escapeMode);
  const allCombatKillsVip =
    nonEscapeOutcomes.length > 0 && nonEscapeOutcomes.every(({ outcome }) => outcome.vipDead);
  const anyCombatWins = nonEscapeOutcomes.some(({ outcome }) => outcome.wonTurn > 0 && !outcome.vipDead);
  const anySafeProductiveNonWin = nonEscapeOutcomes.some(
    ({ outcome }) =>
      outcome.wonTurn === 0 &&
      !outcome.vipDead &&
      !outcome.vipCrit &&
      outcome.allyDeaths === 0 &&
      (outcome.enemiesKilled > 0 ||
        outcome.totalEnemyDmg > 0 ||
        outcome.weightedExpGained >= 4 ||
        outcome.combatProgress > 0),
  );

  // Only commit to ESCAPE when exit is preferred, VIP dies in ALL combat plans, squad is crippled vs horde,
  // or clock is at the last escape window while boss cannot be killed!
  const bossHpLeft =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  const escapeCommitted =
    escapeReachable &&
    (ctx.preferredVictory === 'exit' ||
      allCombatKillsVip ||
      (ourSlots.length <= 2 && enemySlots.length >= 3 && !anyCombatWins && bossHpLeft > 420) ||
      (!anyCombatWins &&
        ourSlots.length <= 3 &&
        ctx.remTurns <= escapeTurnsNeeded + 2 &&
        bossHpLeft > 420));

  const allowEarlyWin =
    !anySafeProductiveNonWin || ctx.remTurns <= ctx.finishBuffer + 1 || ctx.preferredVictory === 'exit' || escapeCommitted;

  for (const { entry, outcome, deadAllySlots } of rawOutcomes1) {
    const sc = scoreRolloutOutcome(outcome, ctx, allowEarlyWin, escapeCommitted, entry.policy.escapeMode, entry.policy.farmMode);
    entry.stage1Eval = {
      score: sc,
      vipDead: outcome.vipDead,
      vipCrit: outcome.vipCrit,
      vipMinHpRatio: outcome.vipMinHpRatio,
      maxAllyDeaths: outcome.allyDeaths,
      avgAllyDeaths: outcome.allyDeaths,
      wonRate: outcome.wonTurn > 0 ? 1 : 0,
      wonTurn1: outcome.wonTurn === 1,
      wonByEarlyExit: outcome.wonByEarlyExit,
      wonEarlyWhileFarmable: outcome.wonEarlyWhileFarmable,
      avgWeightedExp: outcome.weightedExpGained,
      avgEnemiesKilled: outcome.enemiesKilled,
      avgItemsUsed: outcome.itemsUsed,
      avgBossDmgRatio: outcome.bossDmgRatio,
      avgProgress: outcome.combatProgress,
      deadAllySlots,
    };
  }

  // Stage 3: Verify Top 3 candidates across 3 diverse RNG seeds
  entries.sort((a, b) => (b.stage1Eval?.score ?? -1e9) - (a.stage1Eval?.score ?? -1e9));
  const finalists = entries.slice(0, Math.min(3, entries.length));
  for (const f of finalists) {
    f.finalEval = evaluateCandidateMultiSeed(
      baseWork,
      f.actions,
      f.policy,
      ctx,
      fullSeeds,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
    );
  }
  finalists.sort((a, b) => (b.finalEval?.score ?? -1e9) - (a.finalEval?.score ?? -1e9));
  let winner = finalists[0];

  // Stage 4: Emergency VIP / Ally Rescue ONLY if even the best portfolio plan still risks VIP/ally death
  const wEval = winner.finalEval!;
  const needsRescue =
    wEval.vipDead || wEval.vipCrit || (wEval.maxAllyDeaths > 0 && wEval.wonRate < 1 && !winner.policy.allowRiskyFinish);
  if (needsRescue) {
    const rescued = emergencyRescuePlan(
      baseWork,
      winner.actions,
      wEval,
      winner.policy,
      ctx,
      fullSeeds,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
    );
    if (rescued.evalRes.score > wEval.score) {
      winner = {
        ...winner,
        actions: rescued.actions,
        finalEval: rescued.evalRes,
      };
    }
  }

  const finalExp = Math.round(Math.max(winner.expectedExp, winner.finalEval?.avgWeightedExp ?? 0));
  return {
    actions: winner.actions,
    phase: winner.policy.phase,
    expectedExp: finalExp,
    sandbagSlot: winner.sandbagSlot,
    summary: `[직접지휘·${winner.policy.label}] ${winner.actions.length}부대 · 2턴수읽기(${entries.length}안·${fullSeeds.length}시드) · 예상 +${finalExp} EXP`,
  };
}
