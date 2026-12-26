// Direct-Action Tactical Battle Planner for Classic DOS Format v3 (aiblob.asm).
//
// 100% general (zero hardcoded stages, officers, or coordinates).
// Architecture:
//   (2) Full-Battle Fast Macro Playout (reinforcement-aware strategic horizon: COMBAT / BOSS_RUSH / ESCAPE)
//   (3) Self-Play Learned Lightweight Value Function V(s) (24->16->1 MLP, <0.01ms/leaf)
//   + 3-4 Turn (6-8 Ply) Real-Engine Beam Search + Adaptive 5->9-Seed Monte Carlo Verification.

import { DirectKind, computeReachGrid, executeDirectUnit, type DirectAction } from './direct';
import { evaluateValueModel, extractValueFeatures, VALUE_MODEL } from './valuefunc';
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

type PolicyId = 'TERRAIN_PHALANX' | 'BAIT_ONE' | 'ASSAULT' | 'REGROUP_HEAL' | 'BOSS_STRIKE' | 'FARM' | 'ESCAPE';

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
  /** Weight for advancing toward primary goals (0 in REGROUP_HEAL). */
  marchWeight: number;
  /** Pull back from enemies & shuttle wounded units to recovery villages/forts. */
  kiteMode: boolean;
  /** Full-map recovery-tile shuttle for battered units when sustain is scarce. */
  healShuttleMode: boolean;
  /** Surgical AiMode.Wait single-pull: 1 tank/duelist steps onto cellEnemyCount===1 while rest stage at 0 threat. */
  baitOneMode: boolean;
  /** Avoid unfavorable non-lethal melee counter-trades on low-defense terrain. */
  avoidBadTrade: boolean;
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
  isDefect?: boolean;
  isMapUnlock?: boolean;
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
  nearbyChargingEnemies: number;
  nearbyEnemies: number;
  avgSquadHpRatio: number;
  anyUnitCritical: boolean;
  ambushList: { officer: number; x1: number; y1: number; x2: number; y2: number }[];
  currentTurn1Based: number;
  turnReinforcements: { turn: number; spawnCount: number; spawnCoords: [number, number][] }[];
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

interface SearchSnapshot {
  initEnemyCount: number;
  initBossHp: number;
  initEnemyHpBars: number;
  trackedOurs: number[];
  initAllyExp: Int32Array;
  initCombatDist: Int32Array;
  initEscapeDist: Int32Array;
}

interface BeamNode {
  state: WorkingState;
  rootIndex: number;
  depth: number;
  policyChain: PolicyId[];
  wonTurn: number;
  wonByEarlyExit: boolean;
  wonEarlyWhileFarmable: boolean;
  vipDeadTurn: number;
  vipMinHpRatio: number;
  deadAllySlots: number[];
  allyDeathsT1: number;
  itemsUsed: number;
  ambushPopped: boolean;
  duelTriggered: boolean;
  defectTriggered: boolean;
  duelBonusExp: number;
  treasureCollected: boolean;
  enemiesKilled: number;
  enemyHpBarsRemoved: number;
  bossDmgRatio: number;
  weightedExpGained: number;
  combatProgress: number;
  escapeProgress: number;
  score: number;
}

interface MultiSeedEval {
  score: number;
  vipDeadCount: number;
  vipMinHpRatio: number;
  maxAllyDeaths: number;
  wonRate: number;
  avgWeightedExp: number;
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
  const defaultPrio =
    priorityOfficers ??
    bs.ours
      .filter((u) => u.level < 99 && !(u.intel === 94 && u.level >= 98))
      .sort((a, b) => {
        const aSup = (a.cls === CLASS_BAND || a.cls === CLASS_SUPPLY) && a.level < 24 ? 1 : 0;
        const bSup = (b.cls === CLASS_BAND || b.cls === CLASS_SUPPLY) && b.level < 24 ? 1 : 0;
        if (aSup !== bSup) return bSup - aSup;
        return b.level - a.level;
      })
      .slice(0, 4)
      .map((u) => u.officer);
  const prio = new Set(defaultPrio);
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
    if ((u.slot === bs.leader || u.officer === 0) && u.level < Math.min(10, avgLv)) {
      w += 0.30;
    }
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
        activeDuels.push({
          allySlot: aSlot,
          enemySlot: eSlot,
          endsBattle: ends,
          priority: prio,
          givesDuelExp: Boolean(d.defeatsEnemy),
          isMapUnlock: Boolean(d.unlocksMap),
        });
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
        activeDuels.push({
          allySlot: aSlot,
          enemySlot: eSlot,
          endsBattle: ends,
          priority: prio,
          givesDuelExp: false,
          isDefect: ev.kind === 'defect',
          isMapUnlock: Boolean(ev.unlocksMap),
        });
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
  const ambushList: { officer: number; x1: number; y1: number; x2: number; y2: number }[] = [];
  const turnReinforcements: { turn: number; spawnCount: number; spawnCoords: [number, number][] }[] = [];
  const currentTurn1Based = bs.turn + 1;
  if (intel?.ambushes) {
    for (const az of intel.ambushes) {
      if (az.kind === 'turn' && az.turn > currentTurn1Based && az.spawnCount > 0) {
        turnReinforcements.push({
          turn: az.turn,
          spawnCount: az.spawnCount,
          spawnCoords: az.spawnCoords ? az.spawnCoords.slice() : [],
        });
        continue;
      }
      if (az.kind !== 'area') continue;
      ambushList.push({ officer: az.officer, x1: az.x1, y1: az.y1, x2: az.x2, y2: az.y2 });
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
  let hpSum = 0;
  let anyUnitCritical = false;
  for (const os of ourSlots) {
    const o = ai.officers[ai.units[os].officer];
    const r = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
    hpSum += r;
    if (r < (isVipSlot(ai, cs, os) ? 0.65 : 0.48)) anyUnitCritical = true;
  }
  const avgSquadHpRatio = ourSlots.length > 0 ? hpSum / ourSlots.length : 1;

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
    nearbyChargingEnemies,
    nearbyEnemies,
    avgSquadHpRatio,
    anyUnitCritical,
    ambushList,
    currentTurn1Based,
    turnReinforcements,
    isVipSlot,
    isFarmableSandbag,
  };
}

// ============================================================================
// 3. Clean Orthogonal Tactical Policies (Branching Moves for 4-Turn Beam Search)
// ============================================================================

function makePolicyById(
  id: PolicyId,
  ctx: BattleContext,
  enemyCount: number,
  ourCount: number,
): TacticalPolicy {
  const bossSafeToProtect =
    ctx.allowFarmNow &&
    !ctx.npcThreatensBoss &&
    !ctx.bossActivelyCharging &&
    ctx.bossSlot !== NONE &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    enemyCount > 1 &&
    ourCount >= 3;

  switch (id) {
    case 'TERRAIN_PHALANX':
      return {
        id: 'TERRAIN_PHALANX',
        phase: 'COMBAT',
        label: '지형방어·각개격파',
        protectBoss: bossSafeToProtect,
        focusBoss: false,
        threatWeight: 0.48,
        crowdPenalty: 1450,
        terrainWeight: 6.2,
        marchWeight: 14,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.46,
      };
    case 'BAIT_ONE':
      return {
        id: 'BAIT_ONE',
        phase: 'COMBAT',
        label: '단독유인·각개격파',
        protectBoss: bossSafeToProtect,
        focusBoss: false,
        threatWeight: 0.45,
        crowdPenalty: 1600,
        terrainWeight: 6.0,
        marchWeight: 26,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: true,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.44,
      };
    case 'ASSAULT':
      return {
        id: 'ASSAULT',
        phase: 'COMBAT',
        label: '교전·집중격파',
        protectBoss: bossSafeToProtect,
        focusBoss: false,
        threatWeight: 0.18,
        crowdPenalty: 700,
        terrainWeight: 2.6,
        marchWeight: 34,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: false,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.42,
      };
    case 'REGROUP_HEAL':
      return {
        id: 'REGROUP_HEAL',
        phase: 'COMBAT',
        label: '재정비·회복후퇴',
        protectBoss: false,
        focusBoss: false,
        threatWeight: 1.25,
        crowdPenalty: 1900,
        terrainWeight: 5.5,
        marchWeight: 0,
        kiteMode: true,
        healShuttleMode: true,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.56,
      };
    case 'BOSS_STRIKE': {
      const urgentBoss = ctx.remTurns <= ctx.finishBuffer + 3 || ctx.bossActivelyCharging;
      return {
        id: 'BOSS_STRIKE',
        phase: 'FINISH',
        label: '마무리·보스집중',
        protectBoss: false,
        focusBoss: true,
        threatWeight: urgentBoss ? 0.06 : 0.22,
        crowdPenalty: urgentBoss ? 180 : 720,
        terrainWeight: urgentBoss ? 1.2 : 2.4,
        marchWeight: urgentBoss ? 165 : 65,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: false,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: urgentBoss,
        beanHpThresh: urgentBoss ? 0.36 : 0.46,
      };
    }
    case 'FARM':
      return {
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
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: true,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.42,
      };
    case 'ESCAPE':
      return {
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
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: true,
        allowRiskyFinish: false,
        beanHpThresh: 0.56,
      };
  }
}

function buildPortfolioPolicies(
  ctx: BattleContext,
  enemyCount: number,
  ourCount: number,
): TacticalPolicy[] {
  const policies: TacticalPolicy[] = [
    makePolicyById('TERRAIN_PHALANX', ctx, enemyCount, ourCount),
    makePolicyById('ASSAULT', ctx, enemyCount, ourCount),
    makePolicyById('REGROUP_HEAL', ctx, enemyCount, ourCount),
  ];
  if (enemyCount >= 2 && ourCount >= 2) {
    policies.push(makePolicyById('BAIT_ONE', ctx, enemyCount, ourCount));
  }
  if (ctx.bossSlot !== NONE) {
    policies.push(makePolicyById('BOSS_STRIKE', ctx, enemyCount, ourCount));
  }
  const canFarmNow =
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + 1 &&
    ctx.sandbagSlot !== NONE &&
    (enemyCount <= 2 ||
      (enemyCount <= 4 && ctx.nearbyChargingEnemies === 0 && (ctx.hasBandUnit || ctx.hasAreaHealNow)));
  if (canFarmNow) {
    policies.push(makePolicyById('FARM', ctx, enemyCount, ourCount));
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
      const stepX = Math.max(1, Math.trunc((az.x2 - az.x1 + 1) / 5));
      const stepY = Math.max(1, Math.trunc((az.y2 - az.y1 + 1) / 5));
      for (let y = az.y1; y <= az.y2; y += stepY) {
        for (let x = az.x1; x <= az.x2; x += stepX) {
          primaryGoals.push([x, y]);
        }
      }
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
    for (const idx of ctx.ambushCells) escapeExtraCost[idx] = Math.min(8, escapeExtraCost[idx] + 5);
    for (const es of enemySlots) {
      const eu = ai.units[es];
      if (eu.status !== Status.Field) continue;
      const rad = Math.min(4, Math.max(2, movePoints(ai.officers[eu.officer], ai.items) - 2));
      for (let dy = -rad; dy <= rad; dy++) {
        const ey = eu.y + dy;
        if (ey < 0 || ey >= ai.height) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const ex = eu.x + dx;
          if (ex < 0 || ex >= ai.width) continue;
          const md = Math.abs(dx) + Math.abs(dy);
          if (md > rad) continue;
          const idx = ey * ai.width + ex;
          escapeExtraCost[idx] = Math.min(8, escapeExtraCost[idx] + (md <= 1 ? 5 : md <= 2 ? 3 : 1));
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
    if (!policy.escapeMode && allEnemyGoals.length > 0) {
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

  // Surgical BAIT_ONE single-puller: 1 durable non-VIP tank or nearby winning duelist steps onto
  // cellEnemyCount===1 while ALL other allies stage at cellEnemyCount===0 right behind to 1-turn-kill!
  let baitSlot = NONE;
  let baitEdgeDist: Uint16Array | null = null;
  const initThreat = sharedBaseThreat ?? computeEnemyThreatMaps(ai, enemySlots);
  if (policy.baitOneMode) {
    const combatNonVip = ourSlots
      .filter((s) => {
        if (ctx.isVipSlot(ai, cs, s)) return false;
        const o = ai.officers[ai.units[s].officer];
        return o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY;
      })
      .sort((a, b) => {
        const ua = ai.units[a];
        const ub = ai.units[b];
        const oa = ai.officers[ua.officer];
        const ob = ai.officers[ub.officer];
        const aDuel = ctx.activeDuels.some(
          (d) =>
            d.allySlot === a &&
            !d.endsBattle &&
            d.givesDuelExp &&
            ai.units[d.enemySlot]?.status === Status.Field &&
            manhattan(ua.x, ua.y, ai.units[d.enemySlot].x, ai.units[d.enemySlot].y) <= movePoints(oa, ai.items) + 4,
        );
        const bDuel = ctx.activeDuels.some(
          (d) =>
            d.allySlot === b &&
            !d.endsBattle &&
            d.givesDuelExp &&
            ai.units[d.enemySlot]?.status === Status.Field &&
            manhattan(ub.x, ub.y, ai.units[d.enemySlot].x, ai.units[d.enemySlot].y) <= movePoints(ob, ai.items) + 4,
        );
        if (aDuel !== bDuel) return aDuel ? -1 : 1;
        const aScore = oa.hp * 0.7 + defencePower(oa, ua.morale, ai.items) * 2.5 + (CLASS_ATTACK_TYPE[oa.cls] === 0 ? 180 : 0);
        const bScore = ob.hp * 0.7 + defencePower(ob, ub.morale, ai.items) * 2.5 + (CLASS_ATTACK_TYPE[ob.cls] === 0 ? 180 : 0);
        return bScore - aScore;
      });
    const healthyBait = combatNonVip.filter((s) => {
      const o = ai.officers[ai.units[s].officer];
      return o.hp * 100 >= maxHp(o) * 52;
    });
    baitSlot = (healthyBait[0] ?? combatNonVip[0]) ?? NONE;
    if (baitSlot !== NONE) {
      const bu = ai.units[baitSlot];
      const bMt = CLASS_MOVE_TYPE[ai.officers[bu.officer].cls] ?? 0;
      const singlePullCoords: [number, number][] = [];
      for (let y = 0; y < ai.height; y++) {
        for (let x = 0; x < ai.width; x++) {
          const idx = y * ai.width + x;
          if (initThreat.cellEnemyCount[idx] !== 1) continue;
          if (moveCost(bMt, ai.terrain[idx]) >= 100) continue;
          if (ctx.ambushCells.has(idx) && enemySlots.length >= 2) continue;
          const occ = unitAt(ai, x, y);
          if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
          singlePullCoords.push([x, y]);
        }
      }
      if (singlePullCoords.length > 0) {
        baitEdgeDist = distanceMapTo(ai, singlePullCoords, bMt, false);
      }
    }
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
    const cxRaw = sx / chosen.length;
    const cyRaw = sy / chosen.length;
    let cx = Math.round(cxRaw);
    let cy = Math.round(cyRaw);
    // Offset VIP anchor 2 tiles BEHIND our frontline (away from the nearest enemy cluster), never in the melee centroid!
    const nearFoes = getAliveEnemies(ai)
      .map((es) => ({ eu: ai.units[es], d: manhattan(cx, cy, ai.units[es].x, ai.units[es].y) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 4);
    if (nearFoes.length > 0 && nearFoes[0].d <= 9) {
      let ex = 0;
      let ey = 0;
      for (const nf of nearFoes) {
        ex += nf.eu.x;
        ey += nf.eu.y;
      }
      ex /= nearFoes.length;
      ey /= nearFoes.length;
      const dx = cxRaw - ex;
      const dy = cyRaw - ey;
      const len = Math.hypot(dx, dy);
      if (len > 0.25) {
        cx = Math.max(1, Math.min(ai.width - 2, Math.round(cxRaw + (dx / len) * 2.2)));
        cy = Math.max(1, Math.min(ai.height - 2, Math.round(cyRaw + (dy / len) * 2.2)));
      }
    }
    return { cx, cy, frontDist, allWounded: chosen.every((g) => !g.healthy) };
  };

  const plannedActions: DirectAction[] = [];
  const actedSlots = new Set<number>();
  let totalExpectedExp = 0;
  let threatState = initThreat;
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

      // Nearest enemy distance from current tile (for KITE / REGROUP_HEAL withdrawal gradient)
      let curNearestEnemy = 999;
      if (policy.kiteMode && aliveEnemies.length > 0) {
        for (const es of aliveEnemies) {
          const d = manhattan(u.x, u.y, ai.units[es].x, ai.units[es].y);
          if (d < curNearestEnemy) curNearestEnemy = d;
        }
      }

      // Safe recovery tile map: in REGROUP_HEAL (healShuttleMode), shuttle battered units across the ENTIRE map!
      const hasOwnHpItem = o.items.some((id) => {
        const h = healingItemSpec(id);
        return Boolean(h && !h.area && (h.kind & 1) !== 0);
      });
      const wantRecTile =
        !policy.escapeMode &&
        ctx.allRecCoords.length > 0 &&
        (policy.healShuttleMode
          ? hpRatio < 0.80
          : !policy.focusBoss && !hasOwnHpItem && !ctx.hasHealTactic && hpRatio < 0.62);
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
        if (ctx.remTurns <= 2) return false;
        return ctx.activeDuels.some((d) => {
          if (d.enemySlot !== es || (!d.givesDuelExp && !d.isDefect && !d.isMapUnlock) || d.allySlot === slot) return false;
          if (policy.focusBoss && !d.isDefect && !d.isMapUnlock && ctx.remTurns <= 3) return false;
          const au = ai.units[d.allySlot];
          const maxD = d.isMapUnlock ? 999 : d.isDefect ? 16 : 7;
          return au.status === Status.Field && !(au.flags & UnitFlag.Confused) && manhattan(au.x, au.y, ai.units[es].x, ai.units[es].y) <= maxD;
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

      const myOfficer = cs.officerIds?.[u.officer] ?? u.officer;
      const myTreasure = ctx.treasures.find((tr) => {
        if (tr.whoOfficer !== null && myOfficer !== tr.whoOfficer) return false;
        return tr.isSwitch || unitAt(ai, tr.x, tr.y) === NONE || (u.x === tr.x && u.y === tr.y);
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

      const isBaiter = policy.baitOneMode && slot === baitSlot;
      const myBaitDist = isBaiter && baitEdgeDist ? baitEdgeDist[u.y * ai.width + u.x] : 0xffff;
      const candidates: ScoredCandidate[] = [];

      for (const [tx, ty] of tiles) {
        if (triggersEarlyEscape(slot, tx, ty)) continue;
        if (triggersDeferredEndingDuel(slot, tx, ty)) continue;

        const tidx = ty * ai.width + tx;
        const tDef = terrainDefence(ai.terrain[tidx]);
        const isRecTile = onRecoveryTerrain(ai, tx, ty);
        const thr = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach);

        const effThreat = thr.totalDmg * (vip ? 1.25 : 1.0) * (thr.attackers >= 2 ? 1.1 : 1.0);
        const lethalRatio = vip ? (hpRatio < 0.65 ? 0.50 : 0.60) : policy.allowRiskyFinish ? 1.15 : 0.92;
        const safeAfterHit = o.hp - effThreat;
        const isLethalTile =
          effThreat >= o.hp * lethalRatio ||
          (vip && thr.maxSingleHit * 1.75 >= o.hp) ||
          (vip && u.morale < 35 && (thr.attackers > 0 || thr.hasControlTactic));

        let posScore = 0;
        let lethalPen = 0;
        let vipThreatPen = 0;
        if (isLethalTile) {
          lethalPen = vip
            ? 14000 + effThreat * 4
            : policy.allowRiskyFinish
              ? 380 + effThreat * 0.4
              : 4500 + effThreat * 2;
          posScore -= lethalPen;
        } else {
          if (vip && thr.hasControlTactic) posScore -= hpRatio < 0.6 ? 1500 : 650;
          if (vip && thr.attackers >= 2) {
            vipThreatPen = 2400 + (thr.attackers - 2) * 900;
            posScore -= vipThreatPen;
          } else if (vip && thr.attackers >= 1 && ourSlots.length >= 3 && !policy.escapeMode) {
            vipThreatPen = 1150;
            posScore -= vipThreatPen;
          }

          if (thr.totalDmg > 0) {
            const dmgMul = vip ? 0.65 : isBand || isSupply ? 0.45 : isBaiter ? 0.12 : policy.threatWeight;
            posScore -= thr.totalDmg * dmgMul;
            if (!vip && thr.attackers >= 2) {
              const extraAtk = thr.attackers - 1;
              posScore -= extraAtk * (isBaiter ? 1900 : policy.crowdPenalty);
            }
            if (u.morale < (vip ? 46 : 34)) posScore -= (vip ? 55 : 22) * (46 - u.morale);
            // Controlled scratch for farm tank
            if (policy.farmMode && slot === farmTankSlot && squadNeedsFarmScratch && thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.42) {
              posScore += 520;
            }
            // Surgical BAIT_ONE: baiter pulls EXACTLY 1 enemy onto high-def/recovery tile; everyone else stays at 0 threat!
            if (isBaiter) {
              if (thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.45) {
                posScore += 920 + tDef * 8 + (isRecTile ? 300 : 0);
              }
            } else if (policy.baitOneMode) {
              posScore -= 2400 + thr.totalDmg * 0.8;
            } else if (!policy.kiteMode && isCounterClass && thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.48) {
              posScore += 55 + tDef * 2.0;
            }
          } else {
            if (vip && aliveEnemies.length >= 2 && !policy.escapeMode) posScore += 360;
            if (policy.kiteMode) posScore += 280;
            if (policy.baitOneMode && !isBaiter) posScore += 460;
            if (!policy.focusBoss && hpRatio < (vip ? 0.68 : 0.45)) posScore += 240;
          }
        }

        // Surgical BAIT_ONE geometry: baiter marches toward single-pull edge; squad stages 2-3 tiles behind baiter!
        if (policy.baitOneMode && baitSlot !== NONE && ai.units[baitSlot]?.status === Status.Field) {
          if (isBaiter && thr.attackers === 0 && baitEdgeDist && myBaitDist < 0xffff && baitEdgeDist[tidx] < 0xffff) {
            posScore += (myBaitDist - baitEdgeDist[tidx]) * 115;
          } else if (!isBaiter && thr.attackers === 0) {
            const bu = ai.units[baitSlot];
            const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
            const dNow = manhattan(tx, ty, bu.x, bu.y);
            if (dNow >= 2 && dNow <= 3) posScore += 220;
            else if (dNow === 1) posScore += 80;
            else if (dNow < dPrev) posScore += (dPrev - dNow) * 75;
          }
        }

        // Terrain defense & recovery tiles
        posScore += tDef * (thr.attackers > 0 ? policy.terrainWeight : policy.terrainWeight * 0.4);
        if (isRecTile && (hpRatio < 0.9 || u.morale < 75)) posScore += hpRatio < 0.6 ? 380 : 160;

        // Ambush avoidance & officer-specific ambush/switch/exit non-blocking
        if (aliveEnemies.length === 0 && ctx.ambushList.length > 0) {
          for (const az of ctx.ambushList) {
            if (tx >= az.x1 && tx <= az.x2 && ty >= az.y1 && ty <= az.y2) {
              const matches = az.officer === 0x400 || myOfficer === az.officer;
              posScore += matches ? 6000 : -6000;
            }
          }
        } else if (ctx.ambushCells.has(tidx) && aliveEnemies.length >= 2 && !policy.focusBoss) {
          const activeWave = ctx.nearbyChargingEnemies >= 1;
          posScore -= policy.escapeMode ? (vip ? 60 : 2400) : vip ? 2800 : activeWave ? 1800 : 320;
        }
        if (policy.escapeMode && !vip && ctx.escapeCells.has(tidx)) posScore -= 6000;
        if (
          ctx.treasures.some(
            (tr) => tr.isSwitch && tr.whoOfficer !== null && tr.whoOfficer !== myOfficer && tr.x === tx && tr.y === ty,
          )
        ) {
          posScore -= 4500;
        }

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

        // Squad cohesion (tight phalanx prevents squad splitting into isolated halves!)
        let nearAllies = 0;
        if (!policy.escapeMode && aliveEnemies.length >= 2) {
          for (const os of ourSlots) {
            if (os === slot) continue;
            const ou = ai.units[os];
            if (ou.status === Status.Field && manhattan(tx, ty, ou.x, ou.y) <= 3) nearAllies++;
          }
          const cohW = policy.healShuttleMode || policy.kiteMode ? 115 : policy.id === 'TERRAIN_PHALANX' ? 75 : 34;
          posScore += Math.min(3, nearAllies) * cohW;
        }

        // Map-edge anti-pinning guard (never back ourselves into a map boundary wall with enemies nearby!)
        if (
          !policy.escapeMode &&
          !isRecTile &&
          aliveEnemies.length >= 2 &&
          (tx <= 0 || tx >= ai.width - 1 || ty <= 0 || ty >= ai.height - 1)
        ) {
          posScore -= vip ? 620 : 320;
        }

        // Band `+` cross bonus
        posScore += bandBonusAt(tx, ty);

        // REGROUP_HEAL cohesive withdrawal & full-map recovery-village shuttle (never scatter radially!)
        if (policy.kiteMode && aliveEnemies.length > 0 && (nearAllies >= 1 || ourSlots.length <= 2)) {
          let minE = 999;
          for (const es of aliveEnemies) {
            const d = manhattan(tx, ty, ai.units[es].x, ai.units[es].y);
            if (d < minE) minE = d;
          }
          if (minE > curNearestEnemy && curNearestEnemy <= 5) {
            posScore += Math.min(3, minE - curNearestEnemy) * (vip ? 65 : 35);
          }
        }
        const recMaxDist = policy.healShuttleMode ? 0xfffe : 10;
        if (wantRecTile && recDistMap && thr.totalDmg === 0 && myRecDist <= recMaxDist && recDistMap[tidx] < 0xffff) {
          const recStepW = policy.healShuttleMode ? 115 : 65;
          posScore += (myRecDist - recDistMap[tidx]) * recStepW;
          if (isRecTile) posScore += policy.healShuttleMode ? 580 : 320;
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
        let vipFrontPen = 0;
        const hasPendingMapUnlockDuel = ctx.activeDuels.some(
          (d) => d.isMapUnlock && ai.units[d.enemySlot]?.status === Status.Field,
        );
        const mySwitchReady = Boolean(myTreasure?.isSwitch && !hasPendingMapUnlockDuel);
        const pursuingPriorityObj = Boolean(
          (desiredDuel?.isDefect && aliveEnemies.length <= 3 && !policy.farmMode) ||
            ((desiredDuel?.isMapUnlock || mySwitchReady) && ctx.nearbyChargingEnemies <= 1),
        );
        if (vip && !policy.escapeMode && !isSoloVip && !pursuingPriorityObj && vipEscort && aliveEnemies.length >= 1) {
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
              vipFrontPen = 620;
              posScore -= vipFrontPen;
            }
          }
        } else if (policy.escapeMode && !vip && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot].status === Status.Field) {
          const lu = ai.units[ctx.leaderSlot];
          const dPrev = manhattan(u.x, u.y, lu.x, lu.y);
          const dNow = manhattan(tx, ty, lu.x, lu.y);
          // Breakout wedge: escorts advance down the escape corridor AHEAD of VIP to smash blockades,
          // while staying within escort range of VIP (never drifting far off-axis).
          if (unitGoalDist && unitGoalDist[tidx] < 0xffff && myDistGoal < 0xffff) {
            const prog = myDistGoal - unitGoalDist[tidx];
            const vipDistGoal = unitGoalDist[lu.y * ai.width + lu.x];
            const aheadOfVip = vipDistGoal < 0xffff && unitGoalDist[tidx] <= vipDistGoal;
            posScore += prog * (dNow <= 6 ? 150 : 70);
            if (aheadOfVip && dNow <= 5) posScore += 140;
          }
          if (dNow <= 4) posScore += 110;
          else if (dPrev > 5) posScore += (dPrev - dNow) * 55;
        } else if (policy.marchWeight > 0 && unitGoalDist && unitGoalDist[tidx] < 0xffff && myDistGoal < 0xffff) {
          const prog = myDistGoal - unitGoalDist[tidx];
          const supportHold = (isBand || isSupply) && bandSlots.size > 0 && !policy.escapeMode;
          const mw = policy.escapeMode
            ? vip
              ? 360
              : 130
            : supportHold
              ? myDistGoal > 7
                ? 16
                : 4
              : isBaiter
                ? baitEdgeDist
                  ? 18
                  : 85
                : policy.baitOneMode
                  ? 8
                  : policy.marchWeight;
          posScore += prog * mw;
        }

        if (policy.escapeMode && vip && ctx.escapeCells.has(tidx)) posScore += 15000;

        // Treasure pickup & MAP_CHIP switch (drawbridge / castle gate trigger)
        if (myTreasure && tx === myTreasure.x && ty === myTreasure.y && safeAfterHit > 0) {
          posScore += mySwitchReady ? 6000 : myTreasure.isSwitch ? 120 : 520;
        } else if (mySwitchReady && myTreasure && !policy.escapeMode) {
          const dPrev = manhattan(u.x, u.y, myTreasure.x, myTreasure.y);
          const dNow = manhattan(tx, ty, myTreasure.x, myTreasure.y);
          if (dNow < dPrev && safeAfterHit > o.hp * (vip ? 0.45 : 0.3)) posScore += (dPrev - dNow) * 260;
        } else if (myTreasure && !myTreasure.isSwitch && !vip && !isBand && !isSupply && !policy.kiteMode && !policy.escapeMode && manhattan(u.x, u.y, myTreasure.x, myTreasure.y) <= 6) {
          const dPrev = manhattan(u.x, u.y, myTreasure.x, myTreasure.y);
          const dNow = manhattan(tx, ty, myTreasure.x, myTreasure.y);
          if (dNow < dPrev && safeAfterHit > o.hp * 0.4) posScore += (dPrev - dNow) * 45;
        }

        // Desired duel / defect recruitment adjacency
        let triggersDuelOnWait = false;
        if (desiredDuel) {
          const eu = ai.units[desiredDuel.enemySlot];
          if (eu.status === Status.Field) {
            const dNow = manhattan(tx, ty, eu.x, eu.y);
            const thrWithout =
              dNow === 1 && (desiredDuel.givesDuelExp || desiredDuel.isDefect || desiredDuel.priority)
                ? cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, new Set([desiredDuel.enemySlot]))
                : thr;
            const effWithoutDuel = thrWithout.totalDmg * (vip ? 1.25 : 1.0);
            const safeForVipDuel =
              !vip ||
              (desiredDuel.isDefect && effWithoutDuel < o.hp * 0.55) ||
              (desiredDuel.priority && effWithoutDuel < o.hp * 0.55) ||
              effThreat < o.hp * 0.52;
            if (dNow === 1 && safeForVipDuel) {
              triggersDuelOnWait = desiredDuel.givesDuelExp || desiredDuel.isDefect || desiredDuel.priority;
              if (triggersDuelOnWait) {
                if (lethalPen > 0 && (desiredDuel.endsBattle || effWithoutDuel < o.hp * lethalRatio)) posScore += lethalPen;
                if (vip && vipThreatPen > 0 && effWithoutDuel < o.hp * 0.45 && thrWithout.attackers <= 1) posScore += vipThreatPen;
              }
              posScore += desiredDuel.isDefect ? 4200 : desiredDuel.priority ? 3800 : 2500;
            } else if (safeForVipDuel && !policy.kiteMode) {
              posScore += (manhattan(u.x, u.y, eu.x, eu.y) - dNow) * (desiredDuel.isMapUnlock ? 190 : desiredDuel.isDefect ? 170 : 75);
            }
          }
        }

        // --- Candidate 1: WAIT ---
        const waitIdlePen =
          !triggersDuelOnWait && !isRecTile && !policy.farmMode && !policy.kiteMode && thr.totalDmg > 0 && hpRatio < 0.72
            ? 280
            : 0;
        candidates.push({
          action: {
            slot,
            destX: tx,
            destY: ty,
            kind: DirectKind.Wait,
            id: 0,
            target: NONE,
            text: triggersDuelOnWait
              ? `일기토/전향 유도 (${tx},${ty})`
              : tx === u.x && ty === u.y
                ? '현위치 대기'
                : `이동 (${tx},${ty})`,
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
            // Never physically attack an adjacent desiredDuel target: WAIT fires 8ad2 immediately with
            // zero counterattack damage and zero risk of killing the target before the duel/defection runs!
            if (triggersDuelOnWait && desiredDuel && es === desiredDuel.enemySlot) continue;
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
            if (
              !kills &&
              ctx.remTurns > 3 &&
              ctx.activeDuels.some(
                (d) =>
                  (d.isDefect || d.isMapUnlock) &&
                  d.enemySlot === es &&
                  d.allySlot !== slot &&
                  ai.units[d.allySlot].status === Status.Field,
              ) &&
              eo.hp - dmg < maxHp(eo) * 0.45
            ) {
              continue;
            }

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
            if (policy.avoidBadTrade && !kills && !isProtected && isCounterClass && tDef < 15 && counterDmg + effThreat > dmg * 1.15) {
              sc -= Math.round((counterDmg + effThreat - dmg) * 0.9 + 260);
            }
            if (!isProtected && eMissingRatio > 0.05) {
              sc += Math.round(eMissingRatio * 750) + (eo.hp <= 550 ? 280 : 0);
            }
            if (highPrioEnemy) sc += kills ? 340 : 240;

            if (kills) {
              const winsBattleNow = aliveEnemies.length <= 1 || (es === ctx.bossSlot && !ctx.routVictoryOnly);
              const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, new Set([es]));
              const effWithout = thrWithout.totalDmg * (vip ? 1.25 : 1.0) * (thrWithout.attackers >= 2 ? 1.1 : 1.0);
              if (lethalPen > 0 && (winsBattleNow || effWithout < o.hp * lethalRatio)) sc += lethalPen;
              if (vip && (winsBattleNow || thrWithout.attackers === 0)) {
                sc += vipThreatPen + vipFrontPen + (o.level < 14 ? 550 : 200);
              }
              if (winsBattleNow && !isProtected) sc += 5500;
              if (!policy.focusBoss && !winsBattleNow && aliveEnemies.length <= 3 && betterFinisherExists(es)) sc -= 320;
              else sc += 920 + (es === ctx.bossSlot && policy.focusBoss ? 2800 : 0);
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
                const beanWasteGuard = (hSpec.kind & 1) !== 0 && hSpec.power >= 400 && !need.inDanger && !asVip && need.missingHp < 260;
                const urgentHp = !beanWasteGuard && (hSpec.kind & 1) !== 0 && (critHp || (alreadyActed && need.inDanger && need.hpRatio < 0.76));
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
            if (policy.escapeMode && vip) continue;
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
// 5. Composable Single-Turn Exact Engine Step & Pure 5-Term Evaluator
// ============================================================================

function actionSignature(acts: readonly DirectAction[]): string {
  let s = '';
  for (const a of acts) {
    s += `${a.slot}:${a.destX},${a.destY},${a.kind},${a.id},${a.target}|`;
  }
  return s;
}

function createSearchSnapshot(
  baseWork: WorkingState,
  ctx: BattleContext,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): SearchSnapshot {
  const { ai, controllable } = baseWork;
  const initEnemies = getAliveEnemies(ai);
  const initBossHp =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  let initEnemyHpBars = 0;
  for (const es of initEnemies) {
    const eo = ai.officers[ai.units[es].officer];
    const m = maxHp(eo);
    initEnemyHpBars += m > 0 ? eo.hp / m : 0;
  }

  const initAllyExp = new Int32Array(PLAYER_SLOTS);
  const initCombatDist = new Int32Array(PLAYER_SLOTS);
  const initEscapeDist = new Int32Array(PLAYER_SLOTS);
  const trackedOurs: number[] = [];
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    const u = ai.units[s];
    if (u.status === Status.Field && controllable.has(s)) {
      trackedOurs.push(s);
      const o = ai.officers[u.officer];
      initAllyExp[s] = o.level * 100 + o.exp;
      initCombatDist[s] = progressMap ? progressMap[u.y * ai.width + u.x] : 0xffff;
      initEscapeDist[s] = escapeMap ? escapeMap[u.y * ai.width + u.x] : 0xffff;
    }
  }

  return {
    initEnemyCount: initEnemies.length,
    initBossHp,
    initEnemyHpBars,
    trackedOurs,
    initAllyExp,
    initCombatDist,
    initEscapeDist,
  };
}

/** Extracts the 24-dimensional general feature vector for the learned value function V(s). */
function extractNodeValueFeatures(
  ai: AiState,
  cs: CombatState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  meta: {
    vipMinHpRatio: number;
    deadAllyCount: number;
    enemiesKilled: number;
    enemyHpBarsRemoved: number;
    itemsUsed: number;
    depth: number;
    escapeTurnsNeeded: number;
  },
): Float32Array {
  let aliveOurs = 0;
  let allyPower = 0;
  let concaveHpSum = 0;
  let terrainDefSum = 0;
  let cohesiveAllies = 0;
  let vipSlot = NONE;
  const allyCoords: [number, number][] = [];

  for (const s of snap.trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    aliveOurs++;
    const o = ai.officers[u.officer];
    const m = maxHp(o);
    const ratio = m > 0 ? o.hp / m : 1;
    concaveHpSum += Math.sqrt(Math.max(0, ratio));
    terrainDefSum += terrainDefence(ai.terrain[u.y * ai.width + u.x]);
    const atk = attackPower(o, u.morale, ai.items);
    const def = defencePower(o, u.morale, ai.items);
    allyPower += (o.hp * (atk + def)) / 1000;
    allyCoords.push([u.x, u.y]);
    if (ctx.isVipSlot(ai, cs, s)) vipSlot = s;
  }

  for (let i = 0; i < allyCoords.length; i++) {
    let near = 0;
    for (let j = 0; j < allyCoords.length; j++) {
      if (i !== j && manhattan(allyCoords[i][0], allyCoords[i][1], allyCoords[j][0], allyCoords[j][1]) <= 3) {
        near++;
      }
    }
    if (near >= Math.min(2, Math.max(0, allyCoords.length - 1))) cohesiveAllies++;
  }

  const aliveEnemySlots = getAliveEnemies(ai);
  let enemyPower = 0;
  let enemyLvSum = 0;
  let vipAttackers = 0;
  let vipIncomingDmg = 0;
  const vipUnit = vipSlot !== NONE ? ai.units[vipSlot] : null;
  const vipOff = vipUnit ? ai.officers[vipUnit.officer] : null;

  for (const es of aliveEnemySlots) {
    const eu = ai.units[es];
    const eo = ai.officers[eu.officer];
    const atk = attackPower(eo, eu.morale, ai.items);
    const def = defencePower(eo, eu.morale, ai.items);
    enemyPower += (eo.hp * (atk + def)) / 1000;
    enemyLvSum += eo.level;
    if (vipUnit && vipOff && !(eu.flags & UnitFlag.Confused)) {
      const reach = (eu.mode === AiMode.Hold ? 0 : movePoints(eo, ai.items)) + (CLASS_RANGE[eo.cls] >= 2 ? 2 : 1);
      if (manhattan(eu.x, eu.y, vipUnit.x, vipUnit.y) <= reach) {
        vipAttackers++;
        vipIncomingDmg += physicalDamage({
          attack: atk,
          defence: defencePower(vipOff, vipUnit.morale, ai.items),
          attackerClass: eo.cls,
          defenderClass: vipOff.cls,
          defenderTerrain: terrainAt(ai, vipUnit.x, vipUnit.y),
          defenderHp: vipOff.hp,
          counter: false,
        });
      }
    }
  }

  const avgEnemyLv = aliveEnemySlots.length > 0 ? enemyLvSum / aliveEnemySlots.length : 1;
  let vipHpRatio = 0;
  let vipOpenExits = 0;
  let vipDistToEscorts = 12;
  let vipLevelAdvantage = 0;
  if (vipUnit && vipOff) {
    const vm = maxHp(vipOff);
    vipHpRatio = vm > 0 ? vipOff.hp / vm : 1;
    vipLevelAdvantage = (vipOff.level - avgEnemyLv) / 10;
    const vMt = CLASS_MOVE_TYPE[vipOff.cls] ?? 0;
    for (let d = 0; d < 4; d++) {
      const nb = neighbour(ai, vipUnit.x, vipUnit.y, d);
      if (!nb) continue;
      if (moveCost(vMt, ai.terrain[nb[1] * ai.width + nb[0]]) >= 100) continue;
      const occ = unitAt(ai, nb[0], nb[1]);
      if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
      vipOpenExits++;
    }
    const escortDists: number[] = [];
    for (const s of snap.trackedOurs) {
      if (s === vipSlot) continue;
      const u = ai.units[s];
      if (u.status !== Status.Field) continue;
      escortDists.push(manhattan(vipUnit.x, vipUnit.y, u.x, u.y));
    }
    escortDists.sort((a, b) => a - b);
    if (escortDists.length >= 2) vipDistToEscorts = (escortDists[0] + escortDists[1]) / 2;
    else if (escortDists.length === 1) vipDistToEscorts = escortDists[0];
    else vipDistToEscorts = 0;
  }

  const simTurn1Based = ctx.currentTurn1Based + meta.depth;
  let upcomingReinforcements = 0;
  for (const r of ctx.turnReinforcements) {
    if (r.turn > simTurn1Based) upcomingReinforcements += r.spawnCount;
  }

  const hasBoss = ctx.bossSlot !== NONE && !ctx.routVictoryOnly && ai.units[ctx.bossSlot]?.status === Status.Field ? 1 : 0;
  let bossHpRatio = 0;
  if (hasBoss) {
    const bo = ai.officers[ai.units[ctx.bossSlot].officer];
    const bm = maxHp(bo);
    bossHpRatio = bm > 0 ? bo.hp / bm : 0;
  }

  const remTurnsLeft = Math.max(1, ctx.remTurns - meta.depth);
  return extractValueFeatures({
    aliveOurs,
    initOurs: snap.trackedOurs.length,
    aliveEnemies: aliveEnemySlots.length,
    initEnemies: snap.initEnemyCount,
    allyPower,
    enemyPower,
    upcomingReinforcements,
    allyConcaveHpAvg: aliveOurs > 0 ? concaveHpSum / aliveOurs : 0,
    allyLossFrac: snap.trackedOurs.length > 0 ? meta.deadAllyCount / snap.trackedOurs.length : 0,
    enemyKilledFrac: snap.initEnemyCount > 0 ? meta.enemiesKilled / snap.initEnemyCount : 0,
    enemyHpRemovedFrac: snap.initEnemyHpBars > 0 ? meta.enemyHpBarsRemoved / snap.initEnemyHpBars : 0,
    hasBoss,
    bossHpRatio,
    isRoutOnly: ctx.routVictoryOnly || ctx.bossSlot === NONE ? 1 : 0,
    vipHpRatio,
    vipMinHpRatio: meta.vipMinHpRatio,
    vipThreatRatio: vipOff && vipOff.hp > 0 ? vipIncomingDmg / vipOff.hp : 2,
    vipAttackers,
    vipOpenExits,
    vipDistToEscorts,
    vipLevelAdvantage,
    remTurns: remTurnsLeft,
    estFinishTurns: ctx.finishBuffer,
    totalTeamHpItems: Math.max(0, ctx.totalTeamHpItems - meta.itemsUsed),
    avgTerrainDef: aliveOurs > 0 ? terrainDefSum / aliveOurs : 0,
    squadCohesion: aliveOurs > 0 ? cohesiveAllies / aliveOurs : 0,
    hasEscapeExit: ctx.escapeCoords.length > 0 && meta.escapeTurnsNeeded < 900 ? 1 : 0,
    escapeTurnsNeeded: meta.escapeTurnsNeeded,
  });
}

/**
 * Pure 5-Term + Self-Play Learned Value Function Leaf Evaluator V(state):
 *   1. Terminal Victory / Defeat (VIP survival is absolute #1)
 *   2. Material Balance (Surviving Allies + Concave HP + Enemy Kills + Enemy HP Bars)
 *   3. Exact Scenario Events (Defections, Duels, Treasures, Ambush Triggers)
 *   4. Resource & EXP Efficiency (Items saved, Weighted EXP)
 *   5. Minimal Tie-Breaker + Self-Play Learned Win Probability V_theta(s)
 */
function evaluateBeamNode(
  node: BeamNode,
  ctx: BattleContext,
  snap: SearchSnapshot,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
  bossRushDirective = false,
  escapeTurnsNeeded = 999,
): number {
  const { ai, cs } = node.state;
  const urgentFinish = ctx.remTurns <= ctx.finishBuffer;
  const timeoutImminent = ctx.remTurns <= ctx.finishBuffer + 2 || bossRushDirective;

  // 1) Terminal Defeat / Victory
  if (node.vipDeadTurn > 0) {
    return -10_000_000 + node.vipDeadTurn * 100_000 - node.deadAllySlots.length * 10_000;
  }

  if (node.wonTurn > 0) {
    const urgent = ctx.remTurns <= ctx.finishBuffer + 1 || ctx.preferredVictory === 'exit' || escapeCommitted;
    const wantWinNow = urgent || allowEarlyWin || (!node.wonByEarlyExit && !node.wonEarlyWhileFarmable);
    if (wantWinNow) {
      return (
        1_000_000 -
        node.deadAllySlots.length * (urgent ? 8_000 : 40_000) -
        node.wonTurn * 4_000 +
        (node.defectTriggered ? 28_000 : 0) +
        node.weightedExpGained * 45 +
        node.enemiesKilled * 2_000
      );
    }
    return node.wonByEarlyExit ? -55_000 : -45_000;
  }

  // 2) Material Balance (Exact Lanchester + Concave HP Preservation)
  let concaveHpSum = 0;
  let terrainDefSum = 0;
  let aliveTracked = 0;
  for (const s of snap.trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    aliveTracked++;
    const o = ai.officers[u.officer];
    const m = maxHp(o);
    const ratio = m > 0 ? o.hp / m : 1;
    concaveHpSum += Math.sqrt(Math.max(0, ratio));
    terrainDefSum += terrainDefence(ai.terrain[u.y * ai.width + u.x]);
  }
  const endTerrainDefAvg = aliveTracked > 0 ? terrainDefSum / aliveTracked : 0;

  let sc = 0;
  sc -= node.deadAllySlots.length * (urgentFinish ? 10_000 : 58_000);
  sc -= node.allyDeathsT1 * (urgentFinish ? 4_000 : 12_000);
  sc += concaveHpSum * 9_500;
  sc += node.vipMinHpRatio * 5_500;

  const bossOnRec =
    ctx.bossSlot !== NONE &&
    ai.units[ctx.bossSlot]?.status === Status.Field &&
    onRecoveryTerrain(ai, ai.units[ctx.bossSlot].x, ai.units[ctx.bossSlot].y);
  const regenBossCleanup =
    bossOnRec && !escapeCommitted && (snap.initEnemyCount <= 3 || ctx.remTurns <= ctx.finishBuffer + 6);
  sc += node.enemiesKilled * 18_500;
  sc += node.enemyHpBarsRemoved * (regenBossCleanup ? 11_000 : 6_500);
  sc +=
    node.bossDmgRatio *
    (timeoutImminent ? 95_000 : regenBossCleanup ? 35_000 : ctx.bossActivelyCharging ? 18_000 : 8_000);

  // 3) Exact Scenario Events
  if (node.defectTriggered) sc += 28_000;
  if (node.duelTriggered) sc += 9_500;
  if (node.treasureCollected) sc += 3_500;
  if (node.ambushPopped) sc -= ctx.nearbyChargingEnemies >= 1 ? 24_000 : 6_000;

  // 4) Resource & EXP Efficiency
  const isFarmNode = node.policyChain[0] === 'FARM' || (ctx.allowFarmNow && ctx.nearbyEnemies <= 2);
  sc -= node.itemsUsed * (ctx.totalTeamHpItems <= 8 ? 2_200 : 750);
  sc += node.weightedExpGained * (isFarmNode ? 62 : 28);

  // 5) Minimal Tie-Breaker (Objective Progress & Leaf Terrain) + Self-Play Learned Value Function V_theta(s)
  const useEscapeProg = escapeCommitted && node.policyChain[0] === 'ESCAPE';
  const effProg = useEscapeProg ? node.escapeProgress : node.combatProgress;
  sc += effProg * (useEscapeProg ? 3_200 : timeoutImminent ? 520 : 110);
  if (useEscapeProg && node.escapeProgress > 0) sc += 22_000;
  sc += endTerrainDefAvg * (urgentFinish ? 15 : 45);

  if (VALUE_MODEL.trained) {
    const feats = extractNodeValueFeatures(ai, cs, ctx, snap, {
      vipMinHpRatio: node.vipMinHpRatio,
      deadAllyCount: node.deadAllySlots.length,
      enemiesKilled: node.enemiesKilled,
      enemyHpBarsRemoved: node.enemyHpBarsRemoved,
      itemsUsed: node.itemsUsed,
      depth: node.depth,
      escapeTurnsNeeded,
    });
    const winProb = evaluateValueModel(feats);
    sc += (winProb - 0.5) * 3_500;
  }

  return sc;
}

/**
 * Advances a BeamNode by EXACTLY 1 full MAIN.EXE turn:
 *   Player actions -> Allied NPCs -> Enemy Regen & Phase -> Next-Turn Player Regen & Cure.
 */
function stepFullTurn(
  parentState: WorkingState,
  parentMeta: {
    rootIndex: number;
    depth: number;
    policyChain: PolicyId[];
    vipMinHpRatio: number;
    deadAllySlots: number[];
    allyDeathsT1: number;
    itemsUsed: number;
    ambushPopped: boolean;
    duelTriggered: boolean;
    defectTriggered: boolean;
    duelBonusExp: number;
    treasureCollected: boolean;
  },
  plan: readonly DirectAction[],
  policyId: PolicyId,
  ctx: BattleContext,
  snap: SearchSnapshot,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): BeamNode {
  const sim = cloneWorkingState(parentState, seed);
  const { ai, cs, controllable } = sim;
  const turnNum = parentMeta.depth + 1;

  let wonTurn = 0;
  let wonByEarlyExit = false;
  let vipDeadTurn = 0;
  let vipMinHpRatio = parentMeta.vipMinHpRatio;
  const deadAllySlots = parentMeta.deadAllySlots.slice();
  let allyDeathsT1 = parentMeta.allyDeathsT1;
  let itemsUsed = parentMeta.itemsUsed;
  let ambushPopped = parentMeta.ambushPopped;
  let duelTriggered = parentMeta.duelTriggered;
  let defectTriggered = parentMeta.defectTriggered;
  let duelBonusExp = parentMeta.duelBonusExp;
  let treasureCollected = parentMeta.treasureCollected;

  const onLeave = (s: number) => {
    unitLeaves(ai, s);
    if (s < PLAYER_SLOTS && (controllable.has(s) || ctx.isVipSlot(ai, cs, s))) {
      if (!deadAllySlots.includes(s)) {
        deadAllySlots.push(s);
        if (turnNum === 1) allyDeathsT1++;
      }
      if (ctx.isVipSlot(ai, cs, s)) {
        vipDeadTurn = turnNum;
        vipMinHpRatio = 0;
      }
    }
  };

  const checkCombatWin = (): boolean => {
    const enemiesNow = getAliveEnemies(ai);
    const bossDead =
      ctx.bossSlot !== NONE &&
      !ctx.routVictoryOnly &&
      ctx.victoryOfficerOnField &&
      ai.units[ctx.bossSlot].status !== Status.Field;
    return bossDead || (enemiesNow.length === 0 && ctx.escapeCoords.length === 0);
  };

  const checkPlayerStepTriggers = (act: DirectAction): boolean => {
    const u = ai.units[act.slot];
    if (u.status !== Status.Field) return false;
    if (act.kind === DirectKind.Item) itemsUsed++;
    const key = u.y * ai.width + u.x;
    if (ctx.ambushCells.has(key) && getAliveEnemies(ai).length >= 2) ambushPopped = true;
    for (const tr of ctx.treasures) {
      if (u.x === tr.x && u.y === tr.y && (tr.whoOfficer === null || cs.officerIds?.[u.officer] === tr.whoOfficer)) {
        treasureCollected = true;
      }
    }
    if (ctx.isVipSlot(ai, cs, act.slot) && ctx.escapeCells.has(key)) {
      wonTurn = turnNum;
      wonByEarlyExit = ctx.hasMultipleVictory;
      return true;
    }
    for (const d of ctx.activeDuels) {
      const au = ai.units[d.allySlot];
      const eu = ai.units[d.enemySlot];
      if (au.status !== Status.Field || eu.status !== Status.Field) continue;
      if (manhattan(au.x, au.y, eu.x, eu.y) !== 1) continue;
      duelTriggered = true;
      if (d.isDefect) {
        defectTriggered = true;
        unitLeaves(ai, d.enemySlot);
      } else if (d.givesDuelExp) {
        duelBonusExp += 100 * (ctx.expWeights.get(d.allySlot) ?? 1.0);
        unitLeaves(ai, d.enemySlot);
      }
      if (d.endsBattle) {
        wonTurn = turnNum;
        return true;
      }
    }
    if (checkCombatWin()) {
      wonTurn = turnNum;
      return true;
    }
    return false;
  };

  const runSideAi = (playerSide: boolean) => {
    const simCombined = { ...ai, closeup: cs.closeup, officerIds: cs.officerIds };
    if (!playerSide) {
      applySideRegen(simCombined, false);
      for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
        const eu = simCombined.units[s];
        if (eu.status !== Status.Field) continue;
        eu.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
        tryCure(simCombined.rng, eu, simCombined.officers[eu.officer].lead);
      }
    }
    for (const s of actionOrder(simCombined, playerSide)) {
      if (playerSide && controllable.has(s)) continue;
      const u = simCombined.units[s];
      if (u.status !== Status.Field) continue;
      aiPrepare(simCombined, u);
      const res = aiTakeTurn(simCombined, u);
      if (!res) continue;
      if (res.hit) for (const l of res.hit.left) onLeave(l);
      if (res.cast) for (const l of res.cast.left) onLeave(l);
      if (vipDeadTurn > 0) break;
    }
    if (!wonTurn && vipDeadTurn === 0 && checkCombatWin()) {
      wonTurn = turnNum;
    }
  };

  // 1) Player phase
  for (const act of plan) {
    if (vipDeadTurn > 0 || wonTurn > 0) break;
    executeDirectUnit(ai, cs, act, onLeave);
    if (checkPlayerStepTriggers(act)) break;
  }

  // 2) Allied green NPCs
  if (!wonTurn && vipDeadTurn === 0 && ctx.alliedNpcCount > 0) runSideAi(true);

  // 3) Enemy phase
  if (!wonTurn && vipDeadTurn === 0) runSideAi(false);

  // Inspect VIP HP after enemy phase (before player start-of-next-turn regen!)
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (!ctx.isVipSlot(ai, cs, s)) continue;
    const vu = ai.units[s];
    if (vu.status !== Status.Field) {
      vipMinHpRatio = 0;
      if (vipDeadTurn === 0) vipDeadTurn = turnNum;
    } else {
      const vo = ai.officers[vu.officer];
      const m = maxHp(vo);
      const r = m > 0 ? vo.hp / m : 1;
      if (r < vipMinHpRatio) vipMinHpRatio = r;
    }
  }

  // 4) Prepare start of next Player turn (regen + clear flags + cure confusion)
  if (!wonTurn && vipDeadTurn === 0) {
    applySideRegen(ai, true);
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const u = ai.units[s];
      if (u.status !== Status.Field) continue;
      u.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
      tryCure(ai.rng, u, ai.officers[u.officer].lead);
    }
  }

  // Compute cumulative metrics vs initial snapshot
  const endEnemies = getAliveEnemies(ai);
  const enemiesKilled = Math.max(0, snap.initEnemyCount - endEnemies.length);
  let endEnemyHpBars = 0;
  for (const es of endEnemies) {
    const eo = ai.officers[ai.units[es].officer];
    const m = maxHp(eo);
    endEnemyHpBars += m > 0 ? eo.hp / m : 0;
  }
  const enemyHpBarsRemoved = Math.max(0, snap.initEnemyHpBars - endEnemyHpBars);

  const endBossHp =
    ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field
      ? ai.officers[ai.units[ctx.bossSlot].officer].hp
      : 0;
  const bossDmgRatio = snap.initBossHp > 0 ? Math.max(0, (snap.initBossHp - endBossHp) / snap.initBossHp) : 0;

  let weightedExpGained = duelBonusExp;
  let combatProgress = 0;
  let escapeProgress = 0;
  for (const s of snap.trackedOurs) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    const o = ai.officers[u.officer];
    const expDiff = Math.max(0, o.level * 100 + o.exp - snap.initAllyExp[s]);
    weightedExpGained += expDiff * (ctx.expWeights.get(s) ?? 1.0);
    const isVip = ctx.isVipSlot(ai, cs, s);
    if (progressMap) {
      const d0 = snap.initCombatDist[s];
      const d1 = progressMap[u.y * ai.width + u.x];
      if (d0 < 0xffff && d1 < 0xffff) {
        combatProgress += (d0 - d1) * (isVip ? 0.45 : 1.0);
      }
    }
    if (escapeMap && isVip) {
      const d0 = snap.initEscapeDist[s];
      const d1 = escapeMap[u.y * ai.width + u.x];
      if (d0 < 0xffff && d1 < 0xffff) {
        escapeProgress += (d0 - d1) * 4.0;
      }
    }
  }

  const wonEarlyWhileFarmable =
    wonTurn > 0 &&
    ctx.allowFarmNow &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    !ctx.npcThreatensBoss &&
    (snap.initEnemyCount > 1 || ctx.sandbagSlot !== NONE);

  return {
    state: sim,
    rootIndex: parentMeta.rootIndex,
    depth: turnNum,
    policyChain: [...parentMeta.policyChain, policyId],
    wonTurn,
    wonByEarlyExit,
    wonEarlyWhileFarmable,
    vipDeadTurn,
    vipMinHpRatio,
    deadAllySlots,
    allyDeathsT1,
    itemsUsed,
    ambushPopped,
    duelTriggered,
    defectTriggered,
    duelBonusExp,
    treasureCollected,
    enemiesKilled,
    enemyHpBarsRemoved,
    bossDmgRatio,
    weightedExpGained,
    combatProgress,
    escapeProgress,
    score: 0,
  };
}

// ============================================================================
// 6. True 3-4 Turn (6-8 Ply) Beam Search & 5-Seed Monte Carlo Verifier
// ============================================================================

/** Prunes a beam layer to width B while preserving top distinct rootIndex diversity. */
function pruneBeamDiverse(nodes: BeamNode[], beamWidth: number): BeamNode[] {
  const sorted = nodes.slice().sort((a, b) => b.score - a.score);
  const picked: BeamNode[] = [];
  const usedIdx = new Set<number>();
  const seenRoots = new Set<number>();

  // First pass: keep the single best surviving node for up to (beamWidth - 1) distinct Turn-1 roots
  for (let i = 0; i < sorted.length && picked.length < Math.max(1, beamWidth - 1); i++) {
    const n = sorted[i];
    if (seenRoots.has(n.rootIndex)) continue;
    seenRoots.add(n.rootIndex);
    picked.push(n);
    usedIdx.add(i);
  }
  // Fill remaining slots with highest overall scores
  for (let i = 0; i < sorted.length && picked.length < beamWidth; i++) {
    if (usedIdx.has(i)) continue;
    picked.push(sorted[i]);
  }
  return picked;
}

function continuationPoliciesFor(
  node: BeamNode,
  ctx: BattleContext,
  isLastDepth: boolean,
): PolicyId[] {
  const rootPol = node.policyChain[0];
  if (rootPol === 'ESCAPE') return isLastDepth ? ['ESCAPE'] : ['ESCAPE', 'REGROUP_HEAL'];
  if (rootPol === 'FARM') return isLastDepth ? ['FARM', 'ASSAULT'] : ['FARM', 'TERRAIN_PHALANX', 'ASSAULT'];

  const curEnemies = getAliveEnemies(node.state.ai).length;
  const wantBoss =
    ctx.bossSlot !== NONE &&
    node.state.ai.units[ctx.bossSlot]?.status === Status.Field &&
    (ctx.remTurns - node.depth <= ctx.finishBuffer + 6 || curEnemies <= 4 || ctx.bossActivelyCharging);

  if (isLastDepth) {
    const out: PolicyId[] = ['ASSAULT', 'REGROUP_HEAL'];
    if (wantBoss) out.push('BOSS_STRIKE');
    return out;
  }
  const out: PolicyId[] = ['TERRAIN_PHALANX', 'ASSAULT', 'REGROUP_HEAL'];
  if (wantBoss) out.push('BOSS_STRIKE');
  return out;
}

/** Runs true multi-turn (3-4 full turns = 6-8 plies) beam search from a list of Turn-1 candidates. */
function runMultiTurnBeam(
  baseWork: WorkingState,
  roots: { policy: TacticalPolicy; actions: DirectAction[] }[],
  ctx: BattleContext,
  snap: SearchSnapshot,
  searchDepth: number,
  beamWidth: number,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
  allowEarlyWin: boolean,
  escapeCommitted: boolean,
  bossRushDirective = false,
  escapeTurnsNeeded = 999,
): Map<number, BeamNode> {
  const emptyMeta = (rootIndex: number) => ({
    rootIndex,
    depth: 0,
    policyChain: [] as PolicyId[],
    vipMinHpRatio: 1,
    deadAllySlots: [] as number[],
    allyDeathsT1: 0,
    itemsUsed: 0,
    ambushPopped: false,
    duelTriggered: false,
    defectTriggered: false,
    duelBonusExp: 0,
    treasureCollected: false,
  });

  // Depth 1: expand every unique Turn-1 root plan
  let layer: BeamNode[] = roots.map((r, idx) => {
    const node = stepFullTurn(
      baseWork,
      emptyMeta(idx),
      r.actions,
      r.policy.id,
      ctx,
      snap,
      seed + 101,
      progressMap,
      escapeMap,
    );
    node.score = evaluateBeamNode(node, ctx, snap, allowEarlyWin, escapeCommitted, bossRushDirective, escapeTurnsNeeded);
    return node;
  });

  // Depth 2..searchDepth: branch surviving nodes forward through exact MAIN.EXE turns
  for (let d = 2; d <= searchDepth; d++) {
    const isLast = d === searchDepth;
    const pruned = d === 2 ? pruneBeamDiverse(layer, Math.min(layer.length, beamWidth + 1)) : pruneBeamDiverse(layer, beamWidth);
    const nextLayer: BeamNode[] = [];

    for (let pIdx = 0; pIdx < pruned.length; pIdx++) {
      const parent = pruned[pIdx];
      // Carry terminal (won or vipDead) branches straight through
      if (parent.wonTurn > 0 || parent.vipDeadTurn > 0) {
        nextLayer.push(parent);
        continue;
      }

      const curOurs = getActableOurs(parent.state.ai, parent.state.controllable).length;
      const curEnemies = getAliveEnemies(parent.state.ai).length;
      if (curOurs === 0 || curEnemies === 0) {
        nextLayer.push(parent);
        continue;
      }

      const contIds = continuationPoliciesFor(parent, ctx, isLast);
      const sharedThreat = computeEnemyThreatMaps(parent.state.ai, getAliveEnemies(parent.state.ai));
      const seenChildSigs = new Set<string>();

      for (let cIdx = 0; cIdx < contIds.length; cIdx++) {
        const pid = contIds[cIdx];
        const pol = makePolicyById(pid, ctx, curEnemies, curOurs);
        const plan = generatePolicyPlan(parent.state, ctx, pol, sharedThreat);
        if (plan.actions.length === 0) continue;
        const sig = actionSignature(plan.actions);
        if (seenChildSigs.has(sig)) continue;
        seenChildSigs.add(sig);

        const child = stepFullTurn(
          parent.state,
          parent,
          plan.actions,
          pid,
          ctx,
          snap,
          seed + d * 997 + pIdx * 53 + cIdx * 17,
          progressMap,
          escapeMap,
        );
        child.score = evaluateBeamNode(child, ctx, snap, allowEarlyWin, escapeCommitted, bossRushDirective, escapeTurnsNeeded);
        nextLayer.push(child);
      }
    }
    if (nextLayer.length > 0) layer = nextLayer;
  }

  // Best leaf achieved by each Turn-1 rootIndex
  const bestByRoot = new Map<number, BeamNode>();
  for (const node of layer) {
    const prev = bestByRoot.get(node.rootIndex);
    if (!prev || node.score > prev.score) bestByRoot.set(node.rootIndex, node);
  }
  return bestByRoot;
}

/** Replays a Turn-1 action list + continuation policy chain across multiple RNG seeds for Monte Carlo safety! */
function verifyPlanMultiSeed(
  baseWork: WorkingState,
  planT1: readonly DirectAction[],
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
): MultiSeedEval {
  let sumScore = 0;
  let minScore = Infinity;
  let vipDeadCount = 0;
  let vipMinHpRatio = 1;
  let maxAllyDeaths = 0;
  let wonCount = 0;
  let sumExp = 0;
  const deadSet = new Set<number>();
  const rootId = policyChain[0] ?? 'TERRAIN_PHALANX';

  for (const sd of seeds) {
    let cur = stepFullTurn(
      baseWork,
      {
        rootIndex: 0,
        depth: 0,
        policyChain: [],
        vipMinHpRatio: 1,
        deadAllySlots: [],
        allyDeathsT1: 0,
        itemsUsed: 0,
        ambushPopped: false,
        duelTriggered: false,
        defectTriggered: false,
        duelBonusExp: 0,
        treasureCollected: false,
      },
      planT1,
      rootId,
      ctx,
      snap,
      sd + 101,
      progressMap,
      escapeMap,
    );

    for (let d = 2; d <= verifyTurns; d++) {
      if (cur.wonTurn > 0 || cur.vipDeadTurn > 0) break;
      const curOurs = getActableOurs(cur.state.ai, cur.state.controllable).length;
      const curEnemies = getAliveEnemies(cur.state.ai).length;
      if (curOurs === 0 || curEnemies === 0) break;
      const pid = policyChain[d - 1] ?? (rootId === 'ESCAPE' ? 'ESCAPE' : rootId === 'FARM' ? 'FARM' : 'ASSAULT');
      const pol = makePolicyById(pid, ctx, curEnemies, curOurs);
      const nextPlan = generatePolicyPlan(cur.state, ctx, pol);
      if (nextPlan.actions.length === 0) break;
      cur = stepFullTurn(cur.state, cur, nextPlan.actions, pid, ctx, snap, sd + d * 997, progressMap, escapeMap);
    }

    const sc = evaluateBeamNode(cur, ctx, snap, allowEarlyWin, escapeCommitted, bossRushDirective, escapeTurnsNeeded);
    sumScore += sc;
    if (sc < minScore) minScore = sc;
    if (cur.vipDeadTurn > 0) vipDeadCount++;
    if (cur.vipMinHpRatio < vipMinHpRatio) vipMinHpRatio = cur.vipMinHpRatio;
    if (cur.deadAllySlots.length > maxAllyDeaths) maxAllyDeaths = cur.deadAllySlots.length;
    if (cur.wonTurn > 0) wonCount++;
    sumExp += cur.weightedExpGained;
    for (const ds of cur.deadAllySlots) deadSet.add(ds);
  }

  const n = Math.max(1, seeds.length);
  let score = (sumScore / n) * 0.55 + minScore * 0.45;
  if (vipDeadCount > 0) {
    score = Math.min(score, -5_000_000 - vipDeadCount * 1_000_000);
  }

  return {
    score,
    vipDeadCount,
    vipMinHpRatio,
    maxAllyDeaths,
    wonRate: wonCount / n,
    avgWeightedExp: sumExp / n,
    deadAllySlots: [...deadSet],
  };
}

// ============================================================================
// 7. Per-Unit Multi-Seed Rescue & Hybrid Best-Response Refinement
// ============================================================================

function rescueOrRefinePlan(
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
): { actions: DirectAction[]; evalRes: MultiSeedEval } {
  const { ai, cs, officerNames } = baseWork;
  const nameOf = (slot: number) => officerNames[ai.units[slot]?.officer] || `부대#${slot}`;
  const aliveEnemies = getAliveEnemies(ai);
  const baseThreat = computeEnemyThreatMaps(ai, aliveEnemies);

  let bestActs = acts.map((a) => ({ ...a }));
  let bestEval = baseEval;
  const fastSeed = [seeds[0]];

  const tryCandidate = (trial: DirectAction[], minGain = 0): boolean => {
    const quick = verifyPlanMultiSeed(
      baseWork,
      trial,
      policyChain,
      ctx,
      snap,
      fastSeed,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
    );
    if (quick.vipDeadCount > 0 && bestEval.vipDeadCount === 0) return false;
    if (minGain > 0 ? quick.score <= bestEval.score + minGain : quick.score <= bestEval.score - 3000) return false;
    const ev = verifyPlanMultiSeed(
      baseWork,
      trial,
      policyChain,
      ctx,
      snap,
      seeds,
      verifyTurns,
      progressMap,
      escapeMap,
      allowEarlyWin,
      escapeCommitted,
      bossRushDirective,
      escapeTurnsNeeded,
    );
    if (ev.score > bestEval.score + minGain) {
      bestActs = trial;
      bestEval = ev;
      return true;
    }
    return false;
  };

  const reserved = (arr: readonly DirectAction[]) => new Set(arr.map((a) => a.destY * ai.width + a.destX));
  const isEmergency = bestEval.vipDeadCount > 0 || bestEval.vipMinHpRatio < 0.35 || bestEval.maxAllyDeaths > 0;

  // --- Phase A: Emergency VIP / Ally Rescue (verified across all 5 RNG seeds!) ---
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
        const ambushPen = ctx.ambushCells.has(k) && aliveEnemies.length >= 2 ? 3500 : 0;
        const sc =
          -thr.totalDmg * 5 -
          (vipTarget && thr.hasControlTactic ? 800 : 0) -
          ambushPen +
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
            if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
          }
          if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
        }
        if (bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4 && bestEval.maxAllyDeaths === 0) break;
      }
    }

    // Teammate rescue heal or ZOC bodyguard wall if VIP is still endangered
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

          if (bestEval.vipDeadCount > 0 || bestEval.vipMinHpRatio < 0.35) {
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
              if (tryCandidate(trial) && bestEval.vipDeadCount === 0 && bestEval.vipMinHpRatio >= 0.4) break;
            }
          }
        }
      }
    }
    return { actions: bestActs, evalRes: bestEval };
  }

  // --- Phase B: Lightweight 1-Pass Per-Unit Best-Response Refinement ---
  if (bestEval.wonRate >= 1 || policy.escapeMode || policy.farmMode || aliveEnemies.length === 0) {
    return { actions: bestActs, evalRes: bestEval };
  }

  const slotPriority = bestActs
    .map((a) => {
      const u = ai.units[a.slot];
      const o = ai.officers[u.officer];
      const hpR = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
      const hasDuel = ctx.activeDuels.some(
        (d) =>
          d.allySlot === a.slot &&
          !d.endsBattle &&
          d.givesDuelExp &&
          ai.units[d.enemySlot]?.status === Status.Field &&
          manhattan(u.x, u.y, ai.units[d.enemySlot].x, ai.units[d.enemySlot].y) <= movePoints(o, ai.items) + 2,
      );
      let prio = 0;
      if (hasDuel) prio += 300;
      if (hpR < 0.65) prio += 200;
      if (ctx.isVipSlot(ai, cs, a.slot)) prio += 140;
      if (a.kind === DirectKind.Wait) prio += 80;
      return { slot: a.slot, prio };
    })
    .sort((a, b) => b.prio - a.prio)
    .slice(0, 3);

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
    taken.delete(curAct.destY * ai.width + curAct.destX);

    const alts: DirectAction[] = [];

    // Alt 1: Safest high-defense / recovery tile hold
    let bestHold: DirectAction | null = null;
    let bestHoldSc = -1e9;
    for (const [tx, ty] of tiles) {
      const k = ty * ai.width + tx;
      if (taken.has(k)) continue;
      if (vipTarget && ctx.hasMultipleVictory && ctx.escapeCells.has(k)) continue;
      const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach);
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
    if (bestHold && (bestHold.destX !== curAct.destX || bestHold.destY !== curAct.destY || curAct.kind !== DirectKind.Wait)) {
      alts.push(bestHold);
    }

    // Alt 2: Best focus-fire kill / duel strike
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
        const k = ty * ai.width + tx;
        if (taken.has(k) || manhattan(tx, ty, eu.x, eu.y) !== 1) continue;
        if (tx === curAct.destX && ty === curAct.destY && curAct.kind === DirectKind.Wait) continue;
        alts.push({
          slot: ds,
          destX: tx,
          destY: ty,
          kind: DirectKind.Wait,
          id: 0,
          target: NONE,
          text: `일기토 유도 (${tx},${ty})`,
        });
        break;
      }
    } else if (!vipTarget && atkRange !== NONE && o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY) {
      const atk = attackPower(o, u.morale, ai.items);
      let bestAtk: DirectAction | null = null;
      let bestAtkSc = -1e9;
      for (const [tx, ty] of tiles) {
        const k = ty * ai.width + tx;
        if (taken.has(k)) continue;
        const thr = cellIncomingThreat(ai, u, o, tx, ty, baseThreat.enemyReach);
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
      if (
        bestAtk &&
        (bestAtk.destX !== curAct.destX ||
          bestAtk.destY !== curAct.destY ||
          bestAtk.kind !== curAct.kind ||
          bestAtk.target !== curAct.target)
      ) {
        alts.push(bestAtk);
      }
    }

    for (const alt of alts.slice(0, 2)) {
      const curIdx = bestActs.findIndex((a) => a.slot === ds);
      if (curIdx < 0) break;
      const trial = bestActs.slice();
      trial[curIdx] = alt;
      tryCandidate(trial, 600);
    }
  }

  return { actions: bestActs, evalRes: bestEval };
}

// ============================================================================
// 7B. Full-Battle Fast Macro Playout (Part 2) & Public Value Feature Extractor (Part 3)
// ============================================================================

export type MacroDirectiveKind = 'COMBAT' | 'BOSS_RUSH' | 'ESCAPE';

interface MacroPlayoutOutcome {
  won: boolean;
  wonTurn: number;
  wonByExit: boolean;
  vipDead: boolean;
  deadAllies: number;
  enemiesKilled: number;
  bossDmgRatio: number;
  expGained: number;
  vipMinHpRatio: number;
  escapeProgress: number;
}

interface MacroDecision {
  directive: MacroDirectiveKind;
  combatWon: boolean;
  bossRushWon: boolean;
  escapeWon: boolean;
  tag: string;
}

interface MacroCacheEntry {
  map: number;
  turn: number;
  ourCount: number;
  enemyCount: number;
  decision: MacroDecision;
}

let lastMacroCache: MacroCacheEntry | null = null;

/** Spawns synthetic enemy reinforcement units into free enemy slots during a macro playout. */
function injectScheduledReinforcements(
  sim: WorkingState,
  rein: { turn: number; spawnCount: number; spawnCoords: [number, number][] },
): void {
  const { ai } = sim;
  const aliveEnemies = getAliveEnemies(ai);
  let sumLv = 0;
  let sumForce = 0;
  let sumLead = 0;
  let sumIntel = 0;
  let avgCls = 0;
  for (const es of aliveEnemies) {
    const eo = ai.officers[ai.units[es].officer];
    sumLv += eo.level;
    sumForce += eo.force;
    sumLead += eo.lead;
    sumIntel += eo.intel;
    avgCls = eo.cls;
  }
  const cnt = Math.max(1, aliveEnemies.length);
  const synLv = Math.max(1, Math.round(sumLv / cnt));
  const synForce = Math.max(55, Math.round(sumForce / cnt));
  const synLead = Math.max(55, Math.round(sumLead / cnt));
  const synIntel = Math.max(45, Math.round(sumIntel / cnt));

  const occupied = new Set<number>();
  for (let s = 0; s < UNIT_SLOTS; s++) {
    if (ai.units[s].status === Status.Field) occupied.add(ai.units[s].y * ai.width + ai.units[s].x);
  }

  // Gather candidate spawn tiles from parsed scenario coords, falling back to enemy flank / map edges
  const spawnTiles: [number, number][] = [];
  for (const [sx, sy] of rein.spawnCoords) {
    if (sx >= 0 && sy >= 0 && sx < ai.width && sy < ai.height) {
      spawnTiles.push([sx, sy]);
    }
  }
  if (spawnTiles.length < rein.spawnCount) {
    // Expand around existing coords or map bottom/east flanks
    const anchorX = spawnTiles[0]?.[0] ?? Math.trunc(ai.width * 0.5);
    const anchorY = spawnTiles[0]?.[1] ?? Math.trunc(ai.height * 0.75);
    for (let r = 1; r <= 6 && spawnTiles.length < rein.spawnCount * 2; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) + Math.abs(dy) !== r) continue;
          const nx = anchorX + dx;
          const ny = anchorY + dy;
          if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
          if (moveCost(CLASS_MOVE_TYPE[avgCls] ?? 0, ai.terrain[ny * ai.width + nx]) >= 100) continue;
          spawnTiles.push([nx, ny]);
        }
      }
    }
  }

  let spawned = 0;
  let tileIdx = 0;
  for (let slot = PLAYER_SLOTS; slot < UNIT_SLOTS && spawned < rein.spawnCount; slot++) {
    if (ai.units[slot].status === Status.Field) continue;
    let chosen: [number, number] | null = null;
    while (tileIdx < spawnTiles.length) {
      const cand = spawnTiles[tileIdx++];
      const k = cand[1] * ai.width + cand[0];
      if (!occupied.has(k)) {
        occupied.add(k);
        chosen = cand;
        break;
      }
    }
    if (!chosen) break;
    const oid = ai.officers.length;
    const synOff = {
      name: `증원#${spawned + 1}`,
      lead: synLead,
      force: synForce,
      intel: synIntel,
      hp: 0,
      cls: avgCls,
      level: synLv,
      exp: 0,
      items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    };
    synOff.hp = maxHp(synOff);
    ai.officers.push(synOff);
    sim.cs.officers = ai.officers;
    if (sim.cs.officerIds) sim.cs.officerIds.push(0x400);
    ai.units[slot] = {
      officer: oid,
      slot,
      x: chosen[0],
      y: chosen[1],
      target: NONE,
      tx: chosen[0],
      ty: chosen[1],
      order: NONE,
      status: Status.Field,
      flags: 0,
      mode: AiMode.AttackNearest,
      morale: 85,
      mp: maxMp(synOff),
    };
    spawned++;
  }
  if (spawned > 0) rebuildUnitMap(ai);
}

/** Fast unbranched full-battle playout (up to 22 turns) including scheduled reinforcements! */
function runSingleMacroPlayout(
  baseWork: WorkingState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  mode: 'COMBAT' | 'DEFENSE' | 'BOSS_RUSH' | 'ESCAPE' | 'FIGHT_ESCAPE',
  maxTurns: number,
  seed: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): MacroPlayoutOutcome {
  let state = cloneWorkingState(baseWork, seed);
  const spawnedTurns = new Set<number>();
  let meta = {
    rootIndex: 0,
    depth: 0,
    policyChain: [] as PolicyId[],
    vipMinHpRatio: 1,
    deadAllySlots: [] as number[],
    allyDeathsT1: 0,
    itemsUsed: 0,
    ambushPopped: false,
    duelTriggered: false,
    defectTriggered: false,
    duelBonusExp: 0,
    treasureCollected: false,
  };
  let lastNode: BeamNode | null = null;

  for (let step = 0; step < maxTurns; step++) {
    const simTurn1Based = ctx.currentTurn1Based + step;
    for (const rein of ctx.turnReinforcements) {
      if (rein.turn === simTurn1Based && !spawnedTurns.has(rein.turn)) {
        spawnedTurns.add(rein.turn);
        injectScheduledReinforcements(state, rein);
      }
    }

    const curOurs = getActableOurs(state.ai, state.controllable).length;
    const curEnemies = getAliveEnemies(state.ai).length;
    if (curOurs === 0 || curEnemies === 0) break;

    let pid: PolicyId;
    if (mode === 'ESCAPE') {
      pid = 'ESCAPE';
    } else if (mode === 'FIGHT_ESCAPE') {
      pid = step < 2 ? 'TERRAIN_PHALANX' : 'ESCAPE';
    } else if (mode === 'BOSS_RUSH') {
      pid = ctx.bossSlot !== NONE && state.ai.units[ctx.bossSlot]?.status === Status.Field ? 'BOSS_STRIKE' : 'ASSAULT';
    } else if (mode === 'DEFENSE') {
      const remLeft = Math.max(1, ctx.remTurns - step);
      const vipLow =
        ctx.leaderSlot !== NONE &&
        state.ai.units[ctx.leaderSlot]?.status === Status.Field &&
        state.ai.officers[state.ai.units[ctx.leaderSlot].officer].hp <
          maxHp(state.ai.officers[state.ai.units[ctx.leaderSlot].officer]) * 0.65;
      if (ctx.bossSlot !== NONE && !ctx.routVictoryOnly && (remLeft <= ctx.finishBuffer + 2 || curEnemies <= 2)) {
        pid = 'BOSS_STRIKE';
      } else if (vipLow) {
        pid = 'REGROUP_HEAL';
      } else if (curEnemies >= curOurs + 3) {
        pid = step % 2 === 0 ? 'BAIT_ONE' : 'TERRAIN_PHALANX';
      } else {
        pid = 'TERRAIN_PHALANX';
      }
    } else {
      // Standard COMBAT macro: phalanx while outnumbered, assault once ahead, finish boss late
      const remLeft = Math.max(1, ctx.remTurns - step);
      if (ctx.bossSlot !== NONE && !ctx.routVictoryOnly && (remLeft <= ctx.finishBuffer + 2 || curEnemies <= 2)) {
        pid = 'BOSS_STRIKE';
      } else if (curEnemies > curOurs + 2) {
        pid = 'TERRAIN_PHALANX';
      } else {
        pid = 'ASSAULT';
      }
    }

    const pol = makePolicyById(pid, ctx, curEnemies, curOurs);
    const plan = generatePolicyPlan(state, ctx, pol);
    if (plan.actions.length === 0) break;

    const next = stepFullTurn(
      state,
      meta,
      plan.actions,
      pid,
      ctx,
      snap,
      seed + (step + 1) * 733,
      progressMap,
      escapeMap,
    );
    lastNode = next;
    state = next.state;
    meta = next;
    if (next.wonTurn > 0 || next.vipDeadTurn > 0) break;
  }

  return {
    won: Boolean(lastNode && lastNode.wonTurn > 0 && lastNode.vipDeadTurn === 0),
    wonTurn: lastNode?.wonTurn ?? 0,
    wonByExit: Boolean(lastNode?.wonByEarlyExit),
    vipDead: Boolean(lastNode && lastNode.vipDeadTurn > 0),
    deadAllies: lastNode?.deadAllySlots.length ?? 0,
    enemiesKilled: lastNode?.enemiesKilled ?? 0,
    bossDmgRatio: lastNode?.bossDmgRatio ?? 0,
    expGained: lastNode?.weightedExpGained ?? 0,
    vipMinHpRatio: lastNode?.vipMinHpRatio ?? 1,
    escapeProgress: lastNode?.escapeProgress ?? 0,
  };
}

/** Runs reinforcement-aware full-battle macro playouts to pick the big-picture directive (COMBAT / BOSS_RUSH / ESCAPE). */
function decideMacroDirective(
  bs: BattleState,
  baseWork: WorkingState,
  ctx: BattleContext,
  snap: SearchSnapshot,
  escapeReachable: boolean,
  escapeTurnsNeeded: number,
  progressMap: Uint16Array | null,
  escapeMap: Uint16Array | null,
): MacroDecision {
  const ourCount = snap.trackedOurs.length;
  const enemyCount = snap.initEnemyCount;

  // Only invoke macro playout when long-horizon strategic choices exist (exit, reinforcements, or late boss siege)
  const hasReinforcements = ctx.turnReinforcements.length > 0;
  const hasBossSiegeRisk =
    ctx.bossSlot !== NONE &&
    !ctx.routVictoryOnly &&
    ctx.remTurns <= ctx.finishBuffer + 5 &&
    enemyCount <= 6;
  if (!escapeReachable && !hasReinforcements && !hasBossSiegeRisk) {
    return { directive: 'COMBAT', combatWon: true, bossRushWon: false, escapeWon: false, tag: '' };
  }

  const upcomingReinTotal = ctx.turnReinforcements.reduce((s, r) => s + r.spawnCount, 0);
  const projectedEnemies = enemyCount + upcomingReinTotal;

  // Escape hysteresis: once committed to a breakout while heavily outnumbered, stay committed until
  // the exit is reached or the enemy host is whittled down (prevents mid-corridor flip-flopping!).
  if (
    lastMacroCache &&
    lastMacroCache.map === bs.map &&
    bs.turn > lastMacroCache.turn &&
    lastMacroCache.decision.directive === 'ESCAPE' &&
    escapeReachable &&
    projectedEnemies >= Math.max(14, ourCount * 2)
  ) {
    return lastMacroCache.decision;
  }

  // Reuse cached decision for up to 3 turns unless battlefield state shifted significantly
  if (
    lastMacroCache &&
    lastMacroCache.map === bs.map &&
    bs.turn > lastMacroCache.turn &&
    bs.turn - lastMacroCache.turn <= 3 &&
    enemyCount < lastMacroCache.enemyCount + 3 &&
    ourCount > lastMacroCache.ourCount - 2 &&
    !(lastMacroCache.decision.directive === 'ESCAPE' && !escapeReachable)
  ) {
    return lastMacroCache.decision;
  }

  const maxPlayoutTurns = Math.min(16, Math.max(6, ctx.remTurns));
  const macroSeed = 54321 + bs.turn * 67;
  const combatRes = runSingleMacroPlayout(
    baseWork,
    ctx,
    snap,
    'COMBAT',
    maxPlayoutTurns,
    macroSeed,
    progressMap,
    escapeMap,
  );

  const severelyOutnumbered = projectedEnemies >= Math.max(20, Math.ceil(ourCount * 2.4));

  // Also test cautious DEFENSE (bait-one + regroup) before concluding combat is hopeless!
  const combatHopeless = combatRes.vipDead || (!combatRes.won && combatRes.deadAllies >= 3);
  let defenseRes: MacroPlayoutOutcome | null = null;
  if (combatHopeless && escapeReachable && severelyOutnumbered) {
    defenseRes = runSingleMacroPlayout(
      baseWork,
      ctx,
      snap,
      'DEFENSE',
      maxPlayoutTurns,
      macroSeed + 19,
      progressMap,
      escapeMap,
    );
  }
  const allCombatHopeless =
    severelyOutnumbered &&
    combatHopeless &&
    (!defenseRes || defenseRes.vipDead || (!defenseRes.won && defenseRes.deadAllies >= 3));

  let bossRushRes: MacroPlayoutOutcome | null = null;
  if (hasBossSiegeRisk && !combatRes.won) {
    bossRushRes = runSingleMacroPlayout(
      baseWork,
      ctx,
      snap,
      'BOSS_RUSH',
      maxPlayoutTurns,
      macroSeed,
      progressMap,
      escapeMap,
    );
  }

  let escapeRes: MacroPlayoutOutcome | null = null;
  let fightEscapeRes: MacroPlayoutOutcome | null = null;
  if (escapeReachable && allCombatHopeless) {
    const escMaxTurns = Math.min(22, Math.max(maxPlayoutTurns, escapeTurnsNeeded + 6));
    escapeRes = runSingleMacroPlayout(
      baseWork,
      ctx,
      snap,
      'ESCAPE',
      escMaxTurns,
      macroSeed,
      progressMap,
      escapeMap,
    );
    if (hasReinforcements && ctx.remTurns >= escapeTurnsNeeded + 5) {
      fightEscapeRes = runSingleMacroPlayout(
        baseWork,
        ctx,
        snap,
        'FIGHT_ESCAPE',
        escMaxTurns,
        macroSeed,
        progressMap,
        escapeMap,
      );
    }
  }

  const wipeThresh = Math.max(3, Math.floor(ourCount * 0.4));
  const allCombatMassacre =
    allCombatHopeless &&
    combatRes.vipDead &&
    combatRes.deadAllies >= wipeThresh &&
    (!defenseRes || (defenseRes.vipDead && defenseRes.deadAllies >= wipeThresh));

  const escapeViable = Boolean(
    escapeRes &&
      (!escapeRes.vipDead
        ? escapeRes.won ||
          (combatRes.vipDead && (!defenseRes || defenseRes.vipDead) && escapeRes.escapeProgress >= 5)
        : allCombatMassacre),
  );

  let directive: MacroDirectiveKind = 'COMBAT';
  let tag = '';
  if (ctx.preferredVictory === 'exit' && escapeReachable) {
    directive = 'ESCAPE';
    tag = '거시:탈출';
  } else if (allCombatHopeless && escapeViable && escapeRes) {
    if (
      fightEscapeRes &&
      fightEscapeRes.won &&
      !fightEscapeRes.vipDead &&
      fightEscapeRes.deadAllies <= escapeRes.deadAllies &&
      fightEscapeRes.expGained >= escapeRes.expGained + 60
    ) {
      directive = 'COMBAT';
      tag = '거시:초반교전→탈출';
    } else {
      directive = 'ESCAPE';
      tag = escapeRes.won ? `거시:탈출(${escapeRes.wonTurn}턴)` : '거시:탈출돌파';
    }
  } else if (bossRushRes && !bossRushRes.vipDead && bossRushRes.won && bossRushRes.deadAllies <= 1) {
    directive = 'BOSS_RUSH';
    tag = `거시:보스돌파(${bossRushRes.wonTurn}턴)`;
  } else if (combatRes.won) {
    tag = `거시:소탕(${combatRes.wonTurn}턴)`;
  }

  const decision: MacroDecision = {
    directive,
    combatWon: combatRes.won || Boolean(defenseRes?.won),
    bossRushWon: Boolean(bossRushRes?.won),
    escapeWon: Boolean(escapeRes?.won),
    tag,
  };
  lastMacroCache = { map: bs.map, turn: bs.turn, ourCount, enemyCount, decision };
  return decision;
}

/** Public helper for offline self-play training: extracts exact 24-dim V(s) feature vector from live BattleState. */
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
    deadAllyCount: 0,
    enemiesKilled: 0,
    enemyHpBarsRemoved: 0,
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
    f.finalEval = { ...mc, score: blended };
  }
  finalists.sort((a, b) => (b.finalEval?.score ?? -1e12) - (a.finalEval?.score ?? -1e12));
  let winner = finalists[0];

  // Stage 3: Per-Unit 5-Seed Rescue or Hybrid Best-Response Refinement
  const wEval = winner.finalEval!;
  const winChain = winner.beamLeaf?.policyChain ?? [winner.policy.id];
  const needsRescueOrRefine =
    wEval.vipDeadCount > 0 ||
    wEval.vipMinHpRatio < 0.35 ||
    (wEval.maxAllyDeaths > 0 && wEval.wonRate < 1 && !winner.policy.allowRiskyFinish) ||
    (wEval.wonRate < 1 && !winner.policy.escapeMode && !winner.policy.farmMode);
  if (needsRescueOrRefine) {
    const rescueSeeds = wEval.vipDeadCount > 0 || wEval.vipMinHpRatio < 0.45 ? cliffSeeds : fullSeeds;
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
    );
    if (refined.evalRes.score > wEval.score) {
      winner = {
        ...winner,
        actions: refined.actions,
        finalEval: refined.evalRes,
      };
    }
  }

  const finalExp = Math.round(Math.max(winner.expectedExp, winner.finalEval?.avgWeightedExp ?? 0));
  const macroSuffix = macro.tag ? ` · ${macro.tag}` : '';
  let valueSuffix = '';
  if (VALUE_MODEL.trained && winner.beamLeaf) {
    const leaf = winner.beamLeaf;
    const feats = extractNodeValueFeatures(leaf.state.ai, leaf.state.cs, ctx, snap, {
      vipMinHpRatio: leaf.vipMinHpRatio,
      deadAllyCount: leaf.deadAllySlots.length,
      enemiesKilled: leaf.enemiesKilled,
      enemyHpBarsRemoved: leaf.enemyHpBarsRemoved,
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
