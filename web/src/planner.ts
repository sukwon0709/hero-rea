// Real-time multi-turn risk-averse lookahead planner for hero-rea.
//
// Runs the repository's exact TypeScript battle engine (engine/battle/*) directly on the live
// battlefield state (AISTATE.BIN + HEXZMAP.R3 + live item table) with iterative deepening
// (1 -> 2 -> 3 full turns = 2 -> 4 -> 6 ply) within a configurable per-turn time budget
// (up to 5 seconds, comfortably inside aiblob.asm's 10-second timeout).
//
// Why this beats 0-ply heuristics:
//  1. Simulates actual moveCost, ZOC, physicalDamage, tacticDamage (탁류/화계/낙석 + weather),
//     counterattacks, actionOrder, and enemy AI responses across multiple RNG rollouts.
//  2. Uses risk-averse (avg + worst-case) evaluation with a catastrophic veto on any rollout
//     where 유비 dies or an intel=94 officer overflows maxMp at Lv.99.
//  3. Uses cooperative per-unit coordinate ascent + beam search so frontline units screen 유비,
//     stage on high-DEF/immune terrain, bait outside enemy range, and focus dangerous casters
//     while maximizing safe EXP/level gains.

import {
  buildTacticalMap,
  classReach,
  classTerrainBonus,
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_FARMING_PARAMS,
  DEFAULT_STRATEGY,
  EVOLVED_STRATEGY,
  findGuaranteedPhysicalKill,
  hasMpOverflowRisk,
  isSleepingEnemy,
  itemDisplayName,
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
  type TacticalMap,
} from './commander';
import { actionOrder, aiTakeTurn, createAiState, rebuildUnitMap } from './engine/battle/ai';
import { castTactic, healingItemSpec, healUseful, unitLeaves, useHealingItem, useTacticBookItem } from './engine/battle/combat';
import { rangeCells, type Field } from './engine/battle/hex';
import {
  castableTactics,
  gainExp,
  healKind,
  maxHp,
  maxMp,
  nextWeather,
  regenerate,
  Rng,
  setMorale,
  tacticTerrainOk,
  tryCure,
  type ItemLookup,
} from './engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE,
  CLASS_MOVE_TYPE,
  CLASS_SORCERER,
  CLASS_SUPPLY,
  moveCost,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  resistsTactics,
  Status,
  TACTIC_MP,
  TACTIC_POWER,
  TERRAIN_FOREST,
  terrainDefence,
  UNIT_SLOTS,
  UnitFlag,
  WEATHER_TYPE,
  newUnit,
  type Officer,
  type Unit,
} from './engine/battle/types';
import { officerUrgency, tacticBookSpec } from './level99';
import {
  hasImminentTurnAmbush,
  isBattleEndingEvent,
  isEventDeferred,
  isInAmbushZone,
  isInExitZone,
  isInTreasureZone,
  type StageIntel,
} from './stageintel';

export interface PlannerOptions {
  /** Maximum wall-clock planning time in milliseconds (default 4500, max safe ~29000 for 36s aiblob timeout). */
  budgetMs?: number;
  /** Maximum lookahead depth in full turns (1..4 => 2..8 ply; default 3, or 4 when budgetMs >= 8000). */
  maxDepth?: number;
  /** RNG seeds for fast depth-1 screening (default 3 seeds). */
  fastSeeds?: number[];
  /** RNG seeds for deep depth-2/3 verification (default 5 seeds). */
  deepSeeds?: number[];
  /** Optional item lookup fallback (e.g. from BAKDATA.R3) if AISTATE.BIN itemTable is absent. */
  items?: ItemLookup;
  /** Cooperative beam width for depth-1 coordinate ascent (default auto-scaled 2..4 by budgetMs). */
  beamWidth?: number;
  /** Live stage script intel (active duels, treasures, persuasion, ambushes, exits, team bonus EXP, VIP). */
  stageIntel?: StageIntel | null;
  /** Portfolio worker diversification ID (0 = balanced, 1 = EXP/duel/treasure, 2 = ultra-safe, 3+ = LNS exploration). */
  portfolioVariant?: number;
  /** Skip per-worker 17-seed shootout when aibridge runs a unified cross-worker 17-seed shootout afterward. */
  skipFinalShootout?: boolean;
  /** User-pinned priority officer IDs for 2099+ extreme leveling (receive boosted EXP/kill weight). */
  priorityOfficers?: number[];
}

export interface RolloutSummary {
  score: number;
  avgScore: number;
  worstScore: number;
  winRate: number;
  timeoutRate: number;
  leaderDeathRate: number;
  worstLeaderMinHpRatio: number;
  avgLeaderMinHpRatio: number;
  avgAllyDeaths: number;
  avgEnemyKills: number;
  avgAllyDmg: number;
  avgEnemyDmg: number;
  avgExp: number;
  avgLevels: number;
  totalOverflows: number;
}

export interface CandidatePlan {
  label: string;
  orders: Order[];
  actions: TacticAction[];
  itemActions: ItemAction[];
  preMoves: PreMove[];
}

export interface PlanResult {
  orders: Order[];
  actions: TacticAction[];
  itemActions: ItemAction[];
  preMoves: PreMove[];
  depthReached: number;
  evaluated: number;
  elapsedMs: number;
  best: RolloutSummary;
  baseline: RolloutSummary;
  reason: string;
  /** Top distinct finalists for optional cross-worker multi-seed verification shootout. */
  topCandidates?: CandidatePlan[];
}

interface SimSnapshot {
  width: number;
  height: number;
  terrain: Uint8Array;
  learn: Uint8Array;
  weather: number;
  closeup: boolean;
  turn: number;
  turnLimit: number;
  leader: number;
  victorySlot: number;
  vipSlot: number;
  stageIntel: StageIntel | null;
  units: Unit[];
  officers: Officer[];
  names: string[];
  officerIds: number[];
  controlledMask: number;
  items: ItemLookup;
  initLeaderHp: number;
  initPlayerHp: number;
  initPlayerMp: number;
  initEnemyHp: number;
  initCmdHp: number;
  initPlayerCount: number;
  initEnemyCount: number;
  initAvgPlayerLevel: number;
  initCmdDist: number;
  initMinCmdDist: number;
  initNearDist: number;
  staticDefenders: boolean;
  imminentReinforcement: boolean;
  mixedAggro: boolean;
  outnumbered: boolean;
  bossOnRecovery: boolean;
  bossStatic: boolean;
  initCmdHpRatio: number;
  hasAreaAmbush: boolean;
  hasFutureTurnAmbush: boolean;
  initHasBand: boolean;
  initBandCount: number;
  initFarmableMp: number;
  initFarmableBandPotential: number;
  initChipFarmReady: boolean;
  initNeedsExpCount: number;
  initFighterCount: number;
  prioritySet: ReadonlySet<number>;
  initUrgencyWeight: Map<number, number>;
  initExpTotal: Map<number, number>;
  playerSlots: number[];
  activeSlots: number[];
  exitDistMap: Int16Array | null;
  exitRunnerMove: number;
  exitTarget: { x: number; y: number } | null;
  cmdDistMap: Int16Array | null;
  initCmdX: number;
  initCmdY: number;
  bossDuelDist: number;
}

const DEFAULT_FAST_SEEDS = [11, 47, 97];
const DEFAULT_DEEP_SEEDS = [11, 29, 47, 73, 97];
const DEFAULT_ULTRA_SEEDS = [11, 23, 29, 47, 73, 97, 131];
export const DEFAULT_VERIFY_SEEDS = [11, 19, 23, 29, 37, 47, 53, 61, 73, 83, 97, 107, 113, 131, 149, 163, 181];
const ENEMY_COMMANDER = PLAYER_SLOTS;
const EXIT_UNREACHABLE = 9999;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

/**
 * Reverse-Dijkstra minimum walkable move-cost from every cell to all eligible exit zones for `cls`.
 * Eliminates Manhattan cul-de-sac traps (e.g. walls, rivers, or mountains between runner and exit).
 */
function computeExitDistMap(
  w: number,
  h: number,
  terrain: Uint8Array,
  cls: number,
  exits: { x1: number; y1: number; x2: number; y2: number }[],
): Int16Array {
  const distMap = new Int16Array(w * h).fill(EXIT_UNREACHABLE);
  const mt = CLASS_MOVE_TYPE[cls] ?? 0;
  const qx: number[] = [];
  const qy: number[] = [];
  const qc: number[] = [];
  for (const ex of exits) {
    for (let y = Math.max(0, ex.y1); y <= Math.min(h - 1, ex.y2); y++) {
      for (let x = Math.max(0, ex.x1); x <= Math.min(w - 1, ex.x2); x++) {
        const idx = y * w + x;
        if (moveCost(mt, terrain[idx]) === 0xff || distMap[idx] === 0) continue;
        distMap[idx] = 0;
        qx.push(x);
        qy.push(y);
        qc.push(0);
      }
    }
  }
  let head = 0;
  while (head < qx.length) {
    let best = head;
    for (let i = head + 1; i < qx.length; i++) {
      if (qc[i] < qc[best]) best = i;
    }
    const cx = qx[best];
    const cy = qy[best];
    const cc = qc[best];
    qx[best] = qx[head];
    qy[best] = qy[head];
    qc[best] = qc[head];
    head++;
    const cIdx = cy * w + cx;
    if (cc > distMap[cIdx]) continue;
    const enterCur = moveCost(mt, terrain[cIdx]);
    if (enterCur === 0xff) continue;
    const step = Math.max(1, enterCur);
    for (let d = 0; d < 4; d++) {
      const nx = cx + (d === 1 ? 1 : d === 3 ? -1 : 0);
      const ny = cy + (d === 2 ? 1 : d === 0 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nIdx = ny * w + nx;
      if (moveCost(mt, terrain[nIdx]) === 0xff) continue;
      const nc = cc + step;
      if (nc < distMap[nIdx]) {
        distMap[nIdx] = nc;
        qx.push(nx);
        qy.push(ny);
        qc.push(nc);
      }
    }
  }
  return distMap;
}

/** Follows downhill gradient of `distMap` from `(sx, sy)` to find the exact nearest reachable walkable exit tile. */
function pickWalkableExitGoal(
  w: number,
  h: number,
  distMap: Int16Array,
  sx: number,
  sy: number,
): { x: number; y: number } | null {
  let x = sx;
  let y = sy;
  let cur = distMap[y * w + x];
  if (cur >= EXIT_UNREACHABLE) return null;
  for (let step = 0; step < w * h && cur > 0; step++) {
    let bx = x;
    let by = y;
    let bc = cur;
    for (let d = 0; d < 4; d++) {
      const nx = x + (d === 1 ? 1 : d === 3 ? -1 : 0);
      const ny = y + (d === 2 ? 1 : d === 0 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nc = distMap[ny * w + nx];
      if (nc < bc) {
        bc = nc;
        bx = nx;
        by = ny;
      }
    }
    if (bc >= cur) break;
    x = bx;
    y = by;
    cur = bc;
  }
  return cur === 0 ? { x, y } : null;
}

function ratio(u: Pick<BattleUnit, 'troops' | 'maxTroops'>): number {
  return u.maxTroops ? u.troops / u.maxTroops : 1;
}

function needsExp(u: Pick<BattleUnit, 'level' | 'intel'>): boolean {
  return u.level < 99 && !hasMpOverflowRisk(u);
}

/** True when our squad has collapsed into an outnumbered crisis where emergency escape takes priority. */
function isCombatCrisis(allyCount: number, enemyCount: number): boolean {
  return (allyCount <= 3 && enemyCount >= allyCount + 2) || (allyCount <= 2 && enemyCount >= 2);
}

/** Shortest Manhattan distance from any healthy battle-ending duel/adjacency actor to its target (-1 if none). */
function computeBossDuelDist(s: BattleState, intel: StageIntel | null | undefined, victorySlot: number): number {
  if (!intel || intel.routVictoryOnly) return -1;
  let best = -1;
  for (const ev of [...(intel.duels ?? []), ...(intel.adjEvents ?? [])]) {
    if (!isBattleEndingEvent(ev, s, victorySlot)) continue;
    const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
    if (!rival) continue;
    for (const u of s.ours) {
      if (ev.actorOfficer !== 0x400 && ev.actorOfficer !== u.officer) continue;
      if (ratio(u) < 0.45) continue;
      const d = dist(u, rival);
      if (best < 0 || d < best) best = d;
    }
  }
  return best;
}

/** Finds the highest-priority wounded ally needing HP healing (leader/VIP < 85% first, then any ally < 70%). */
function findPriorityWoundedAlly(s: BattleState, vipSlot: number, excludeSlot = NONE): BattleUnit | null {
  const leader = s.bySlot.get(s.leader);
  const vip = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  let prio: BattleUnit | null = null;
  for (const p of [leader, vip]) {
    if (!p || p.slot === excludeSlot || ratio(p) >= 0.85) continue;
    if (!prio || ratio(p) < ratio(prio)) prio = p;
  }
  if (prio) return prio;
  let hurt: BattleUnit | null = null;
  for (const a of s.ours) {
    if (a.slot === excludeSlot || ratio(a) >= 0.7) continue;
    if (!hurt || ratio(a) < ratio(hurt)) hurt = a;
  }
  return hurt;
}

/** Computes the centroid of active combat allies (or all allies if none) so 군악대/수송대 stay with the advancing squad. */
function squadRearCentroid(s: BattleState, excludeSlot = NONE): { x: number; y: number } | null {
  const fighters = s.ours.filter((u) => u.slot !== excludeSlot && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY);
  const pool = fighters.length > 0 ? fighters : s.ours.filter((u) => u.slot !== excludeSlot);
  if (!pool.length) return null;
  let sx = 0;
  let sy = 0;
  for (const u of pool) {
    sx += u.x;
    sy += u.y;
  }
  return { x: Math.round(sx / pool.length), y: Math.round(sy / pool.length) };
}

/** True when `u` currently has enough MP to cast a single-target HP heal (#24..#29). */
function canCastHpHeal(u: Pick<BattleUnit, 'cls' | 'level' | 'mp'>, learnTable: Uint8Array): boolean {
  if (u.mp < 4) return false;
  return castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, learnTable).some(
    (t) => t >= 24 && t <= 29,
  );
}

/** Picks the safest reachable cell that moves a support unit closer to `goal` without stepping into enemy threat ranges. */
function pickSafeSupportStep(
  u: BattleUnit,
  goal: { x: number; y: number },
  s: BattleState,
  terrain: Uint8Array,
  occupied: Set<number>,
  claimed: Set<number>,
  tmap?: TacticalMap,
): { x: number; y: number; idx: number } | null {
  const cells = reachableCells(u, s, terrain, occupied, claimed);
  if (!cells.length) return null;
  const threatsAt = (x: number, y: number) => {
    if (tmap) return tmap.attackersAt(x, y);
    let cnt = 0;
    for (const e of s.enemies) {
      const mv = e.mode === MODE_HOLD ? 0 : (CLASS_MOVE[e.cls] ?? 4);
      const r = Math.max(classReach(e.cls), e.cls === CLASS_SORCERER && e.mp >= 4 ? 3 : 0);
      if (r > 0 && Math.abs(x - e.x) + Math.abs(y - e.y) <= mv + r) cnt++;
    }
    return cnt;
  };
  const curThreat = threatsAt(u.x, u.y);
  const curD = dist(u, goal);
  let best: { x: number; y: number; idx: number } | null = null;
  let bestScore = -Infinity;
  for (const c of cells) {
    const th = threatsAt(c.x, c.y);
    if (th > curThreat) continue;
    const d = dist(c, goal);
    if (d >= curD && th >= curThreat) continue;
    const def = Math.max(0, terrainDefence(terrain[c.idx]) === 0xff ? 0 : terrainDefence(terrain[c.idx]));
    const sc = -th * 120 - d * 18 + def * 0.4;
    if (sc > bestScore) {
      bestScore = sc;
      best = c;
    }
  }
  return best;
}

/**
 * Computes a boss-breakthrough order during `inFinish` that avoids MAIN.EXE's side-grunt distraction bug:
 * - In MAIN.EXE (`evaluateCell`), `MODE_MOVE` only adds +30 influence to the forward approach cell while any
 *   side grunt in range scores +60..+90 physical attack, hijacking boss rushes at the frontline!
 * - When `u` can strike `cmd` this turn -> emit `MODE_MOVE` targeting `cmd.slot` to attack immediately.
 * - When `u` CANNOT strike `cmd` this turn -> emit `MODE_MOVE_ONLY` along the walkable `cmdDistMap` downhill
 *   gradient so `u` sprints full speed straight toward `cmd` past distracting side grunts!
 * - When a corridor/gate enemy physically blocks forward progress -> target that exact blocker (`차단병 돌파 격파`).
 */
function pickBossMarchOrder(
  u: BattleUnit,
  cmd: BattleUnit,
  s: BattleState,
  terrain: Uint8Array,
  occupied: Set<number>,
  claimed: Set<number>,
  cmdDistMap: Int16Array | null,
  attackLabel: string,
): Order {
  const cells = reachableCells(u, s, terrain, occupied, claimed);
  const myReach = classReach(u.cls);
  const canCastOff =
    u.mp >= 4 &&
    castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).some((t) => t <= 14);
  const strikeReach = Math.max(myReach, canCastOff ? (u.cls === CLASS_SORCERER ? 3 : 2) : 0);
  const canStrikeCmd = strikeReach > 0 && cells.some((c) => dist(c, cmd) <= strikeReach);
  if (canStrikeCmd) {
    return {
      slot: u.slot,
      mode: MODE_MOVE,
      target: cmd.slot,
      tx: cmd.x,
      ty: cmd.y,
      text: `${u.name}: ${attackLabel} → ${cmd.name}`,
    };
  }
  const costAt = (x: number, y: number, idx: number): number => {
    if (cmdDistMap && cmdDistMap[idx] < EXIT_UNREACHABLE) return cmdDistMap[idx];
    return dist({ x, y }, cmd);
  };
  const curCost = costAt(u.x, u.y, u.y * s.width + u.x);
  const curManh = dist(u, cmd);
  let bestStep: { x: number; y: number; idx: number } | null = null;
  let bestCost = curCost;
  let bestManh = curManh;
  let bestDef = -1;
  for (const c of cells) {
    if (c.x === u.x && c.y === u.y) continue;
    const cc = costAt(c.x, c.y, c.idx);
    const cm = dist(c, cmd);
    const def = terrainDefence(terrain[c.idx]) === 0xff ? 0 : terrainDefence(terrain[c.idx]);
    const better =
      cc < bestCost ||
      (cc === bestCost && cm < bestManh) ||
      (cc === bestCost && cm === bestManh && bestStep !== null && def > bestDef);
    if (better && (cc < curCost || cm < curManh)) {
      bestStep = c;
      bestCost = cc;
      bestManh = cm;
      bestDef = def;
    }
  }
  if (bestStep) {
    claimed.add(bestStep.idx);
    return {
      slot: u.slot,
      mode: MODE_MOVE_ONLY,
      target: NONE,
      tx: bestStep.x,
      ty: bestStep.y,
      text: `${u.name}: 보스 돌파 행군 (${bestStep.x},${bestStep.y})`,
    };
  }
  // Corridor/gate is plugged: strike the enemy directly blocking the path to `cmd`!
  const movePts = CLASS_MOVE[u.cls] ?? 4;
  const gateBlocker = s.enemies
    .filter((e) => {
      if (e.slot === cmd.slot) return false;
      const ec = costAt(e.x, e.y, e.y * s.width + e.x);
      return ec < curCost && dist(u, e) <= movePts + Math.max(1, strikeReach);
    })
    .sort((a, b) => costAt(a.x, a.y, a.y * s.width + a.x) - costAt(b.x, b.y, b.y * s.width + b.x) || ratio(a) - ratio(b))[0];
  if (gateBlocker) {
    return {
      slot: u.slot,
      mode: MODE_MOVE,
      target: gateBlocker.slot,
      tx: gateBlocker.x,
      ty: gateBlocker.y,
      text: `${u.name}: 차단병 돌파 격파 → ${gateBlocker.name}`,
    };
  }
  return {
    slot: u.slot,
    mode: MODE_MOVE,
    target: cmd.slot,
    tx: cmd.x,
    ty: cmd.y,
    text: `${u.name}: ${attackLabel} → ${cmd.name}`,
  };
}

/**
 * Computes safe non-killing EXP farming potential for the current squad:
 * - `hasBand`: an alive 군악대 (CLASS_BAND) can recharge MP indefinitely in a '+' cross.
 * - `farmableMp`: total current MP across `needsExp` units that have a castable non-killing EXP tactic
 *   (area heals #30..#35, confusion #15..#17, cavalry/infantry morale-drop #18..#20 on high-morale enemies,
 *   or single heals/boosts #21..#29 when useful).
 * - `bandPotential`: count of non-band `needsExp` allies that know at least one farmable tactic
 *   and can be recharged every turn by a 군악대.
 * - `chipFarmReady`: true when a lone static enemy stands on a HP-regenerating tile (>=55% HP) and
 *   healthy `needsExp` physical fighters can safely chip-attack for EXP without killing it early.
 */
function computeFarmResources(
  s: BattleState,
  terrain?: Uint8Array | null,
): { hasBand: boolean; bandCount: number; farmableMp: number; bandPotential: number; chipFarmReady: boolean } {
  const bandCount = s.ours.filter((u) => u.cls === CLASS_BAND).length;
  const hasBand = bandCount > 0;
  const anyNeedyAlly = s.ours.some((a) => a.troops < a.maxTroops || a.morale < 100 || (a.flags & UnitFlag.Confused) !== 0);
  const anyEnemyHighMorale = s.enemies.some((e) => {
    if (e.morale > 45) return true;
    if (terrain) {
      const t = terrain[e.y * s.width + e.x];
      if (t === 8 || t === 13) return true; // village/fortress regenerates enemy morale
    }
    return false;
  });
  let farmableMp = 0;
  let bandPotential = 0;
  for (const u of s.ours) {
    if (!needsExp(u) || (u.flags & UnitFlag.Confused) !== 0) continue;
    const isSupp = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
    if (u.mp >= 4) {
      const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
      const canFarmNow = avail.some(
        (t) =>
          (t >= 30 && t <= 35) ||
          (t >= 15 && t <= 17) ||
          (t >= 18 && t <= 20 && anyEnemyHighMorale) ||
          (t >= 21 && t <= 29 && (anyNeedyAlly || isSupp)),
      );
      if (canFarmNow) farmableMp += u.mp;
    }
    if (hasBand && u.cls !== CLASS_BAND) {
      const potentialMp = Math.max(u.mp, maxMp({ cls: u.cls, level: u.level, intel: u.intel } as Parameters<typeof maxMp>[0]));
      if (potentialMp >= 4) {
        const learnable = castableTactics(
          { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
          potentialMp,
          s.learnTable,
        );
        if (
          learnable.some(
            (t) =>
              (t >= 30 && t <= 35) ||
              (t >= 15 && t <= 17) ||
              (t >= 18 && t <= 20 && anyEnemyHighMorale) ||
              (t >= 21 && t <= 29 && (anyNeedyAlly || isSupp)),
          )
        ) {
          bandPotential++;
        }
      }
    }
  }
  const loneFoe = s.enemies.length === 1 ? s.enemies[0] : undefined;
  const chipFarmReady = Boolean(
    loneFoe &&
      terrain &&
      loneFoe.mode === MODE_HOLD &&
      RECOVERY.has(terrain[loneFoe.y * s.width + loneFoe.x]) &&
      ratio(loneFoe) >= 0.55 &&
      s.ours.length >= 2 &&
      s.ours.some((u) => needsExp(u) && ratio(u) >= 0.72 && classReach(u.cls) > 0 && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY),
  );
  return { hasBand, bandCount, farmableMp, bandPotential, chipFarmReady };
}

/** True when the enemy in `slot` (e.g. stage boss) can strike or cast on `(x, y)` on its next turn. */
function isThreatenedBySlot(tmap: TacticalMap, slot: number, x: number, y: number, width: number): boolean {
  const th = tmap.threats.find((t) => t.unit.slot === slot);
  if (!th) return false;
  const idx = y * width + x;
  if (th.atkMask && th.atkMask[idx]) return true;
  if (th.tacMask && th.tacMask[idx]) return true;
  if (!th.atkMask && !th.tacMask) {
    const d = Math.abs(x - th.unit.x) + Math.abs(y - th.unit.y);
    const maxR = Math.max(th.atkReach > 0 ? th.move + th.atkReach : 0, th.tacReach);
    return maxR > 0 && d <= maxR;
  }
  return false;
}

function makeItemLookup(s: BattleState, fallback?: ItemLookup): ItemLookup {
  if (s.itemTable && s.itemTable.length > 0) {
    const tbl = s.itemTable;
    return (id: number) => tbl[id] ?? fallback?.(id);
  }
  return fallback ?? (() => undefined);
}

function buildSnapshot(
  s: BattleState,
  terrain: Uint8Array | null,
  fallbackItems?: ItemLookup,
  stageIntel?: StageIntel | null,
  priorityOfficers?: number[],
): SimSnapshot {
  const w = Math.max(1, s.width);
  const h = Math.max(1, s.height);
  const mapTerrain = terrain && terrain.length === w * h ? terrain.slice() : new Uint8Array(w * h);
  const units: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, i) => newUnit(i));
  const officers: Officer[] = [];
  const names: string[] = [];
  const officerIds: number[] = [];
  const initExpTotal = new Map<number, number>();
  const playerSlots: number[] = [];
  let controlledMask = 0;
  for (const u of s.ours) controlledMask |= 1 << u.slot;

  let initPlayerHp = 0;
  let initPlayerMp = 0;
  let initEnemyHp = 0;
  let initPlayerCount = 0;
  let initEnemyCount = 0;
  let initLeaderHp = 1;

  for (const bu of s.bySlot.values()) {
    const idx = officers.length;
    const o: Officer = {
      lead: bu.lead && bu.lead > 0 ? bu.lead : 65,
      force: bu.force && bu.force > 0 ? bu.force : 65,
      intel: bu.intel,
      hp: bu.troops,
      cls: bu.cls,
      level: Math.max(1, bu.level),
      exp: bu.exp,
      items: bu.items && bu.items.length === 8 ? [...bu.items] : new Array(8).fill(NONE),
    };
    officers.push(o);
    names.push(bu.name);
    officerIds.push(bu.officer);

    const u = units[bu.slot];
    u.officer = idx;
    u.x = bu.x;
    u.y = bu.y;
    u.target = bu.target;
    u.tx = bu.tx;
    u.ty = bu.ty;
    u.status = Status.Field;
    u.flags = bu.flags;
    u.mode = bu.mode;
    u.morale = bu.morale;
    u.mp = bu.mp;

    if (bu.slot < PLAYER_SLOTS) {
      playerSlots.push(bu.slot);
      initPlayerHp += o.hp;
      initPlayerMp += bu.mp;
      initPlayerCount++;
      initExpTotal.set(bu.slot, o.level * 100 + o.exp);
      if (bu.slot === s.leader) initLeaderHp = Math.max(1, maxHp(o));
    } else {
      initEnemyHp += o.hp;
      initEnemyCount++;
    }
  }

  const intel = stageIntel ?? null;
  let victorySlot: number;
  if (intel?.routVictoryOnly) {
    victorySlot = NONE;
  } else if (intel?.victoryOfficer !== null && intel?.victoryOfficer !== undefined) {
    const vicEnemy = s.enemies.find((e) => e.officer === intel.victoryOfficer);
    victorySlot = vicEnemy ? vicEnemy.slot : NONE;
  } else {
    victorySlot = ENEMY_COMMANDER;
  }
  const vipUnit =
    intel?.defeatOfficer !== null && intel?.defeatOfficer !== undefined
      ? [...s.bySlot.values()].find((u) => u.slot < PLAYER_SLOTS && u.slot !== s.leader && u.officer === intel.defeatOfficer)
      : undefined;
  const vipSlot = vipUnit ? vipUnit.slot : NONE;

  const movers = s.ours.filter((u) => !hasMpOverflowRisk(u));
  const refOurs = movers.length ? movers : s.ours;
  const cmdUnit = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  const initCmdHp = cmdUnit ? cmdUnit.troops : 0;
  let initCmdDist = 0;
  let initMinCmdDist = 0;
  let initNearDist = 0;
  if (s.enemies.length && refOurs.length) {
    initNearDist = refOurs.reduce((a, u) => a + minEnemyDist(s, u), 0) / refOurs.length;
  }
  if (cmdUnit && refOurs.length) {
    const cmdDists = refOurs.map((u) => dist(u, cmdUnit));
    initCmdDist = cmdDists.reduce((a, b) => a + b, 0) / refOurs.length;
    initMinCmdDist = Math.min(...cmdDists);
  } else if (s.enemies.length && refOurs.length) {
    // Rout-only stage (no single commander target): track nearest enemy distance instead of a fake slot 15!
    initCmdDist = initNearDist;
    initMinCmdDist = Math.min(...refOurs.map((u) => minEnemyDist(s, u)));
  }
  const allStatic = s.enemies.length > 0 && s.enemies.every((e) => isSleepingEnemy(e));
  const hasMobile = s.enemies.some((e) => !isSleepingEnemy(e));
  const hasSleeping = s.enemies.some((e) => isSleepingEnemy(e));
  const mixedAggro = hasMobile && hasSleeping;
  const outnumbered = s.enemies.length > s.ours.length;
  const hasCloseMobile = s.enemies.some(
    (e) => !isSleepingEnemy(e) && s.ours.some((u) => dist(u, e) <= 7),
  );
  // Brace when turn-based enemy reinforcements arrive within 2 turns (not 5 turns — waiting 5 full turns
  // freezes the whole army on Turns 1-5 and causes Turn 30 timeout defeats!).
  const imminentReinforcement = Boolean(hasImminentTurnAmbush(intel, s.turn, 2));
  const staticDefenders =
    !imminentReinforcement && (allStatic || (Boolean(cmdUnit && isSleepingEnemy(cmdUnit)) && !hasCloseMobile));
  const bossOnRecovery = Boolean(cmdUnit && RECOVERY.has(mapTerrain[cmdUnit.y * w + cmdUnit.x]));
  const bossStatic = Boolean(cmdUnit && cmdUnit.mode === MODE_HOLD);
  const initCmdHpRatio = cmdUnit ? ratio(cmdUnit) : 1;
  const hasAreaAmbush = Boolean(intel?.ambushes?.some((a) => a.kind === 'area'));

  let exitDistMap: Int16Array | null = null;
  let exitRunnerMove = 4;
  let exitTarget: { x: number; y: number } | null = null;
  if (intel && intel.exits.length > 0) {
    const ex = intel.exits[0];
    const runner = s.ours.find((u) => u.officer === ex.officer) ?? s.ours.find((u) => u.slot === s.leader) ?? s.ours[0];
    if (runner) {
      const eligibleExits = intel.exits.filter((e) => e.officer === runner.officer || e.officer === 0x400);
      exitDistMap = computeExitDistMap(w, h, mapTerrain, runner.cls, eligibleExits.length ? eligibleExits : intel.exits);
      exitRunnerMove = CLASS_MOVE[runner.cls] ?? 4;
      exitTarget = pickWalkableExitGoal(w, h, exitDistMap, runner.x, runner.y);
    }
  }

  let cmdDistMap: Int16Array | null = null;
  const initCmdX = cmdUnit ? cmdUnit.x : -1;
  const initCmdY = cmdUnit ? cmdUnit.y : -1;
  if (cmdUnit) {
    const rawCmdMap = computeExitDistMap(w, h, mapTerrain, 0, [
      { x1: cmdUnit.x, y1: cmdUnit.y, x2: cmdUnit.x, y2: cmdUnit.y },
    ]);
    if (rawCmdMap[cmdUnit.y * w + cmdUnit.x] < EXIT_UNREACHABLE) {
      cmdDistMap = rawCmdMap;
    }
  }

  const initAvgPlayerLevel =
    playerSlots.length > 0
      ? playerSlots.reduce((acc, slot) => acc + officers[units[slot].officer].level, 0) / playerSlots.length
      : 10;
  const initNeedsExpCount = s.ours.filter(needsExp).length;
  const initFighterCount = s.ours.filter(
    (u) => u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.55 && (u.flags & UnitFlag.Confused) === 0,
  ).length;
  const hasFutureTurnAmbush = Boolean(
    intel?.ambushes?.some((a) => a.kind === 'turn' && (a.turn === 0 || a.turn > s.turn + 1)),
  );
  const prioritySet = new Set<number>(priorityOfficers ?? []);
  const initUrgencyWeight = new Map<number, number>();
  for (const slot of playerSlots) {
    const u = units[slot];
    const o = officers[u.officer];
    const urg = officerUrgency(
      {
        slot,
        officer: officerIds[u.officer] ?? u.officer,
        cls: o.cls,
        level: o.level,
        exp: o.exp,
        intel: o.intel,
      },
      {
        leaderSlot: s.leader,
        squadAvgLevel: initAvgPlayerLevel,
        squadNeedsExpCount: initNeedsExpCount,
        learnTable: s.learnTable,
        priorityOfficers: prioritySet,
      },
    );
    initUrgencyWeight.set(slot, urg.weight);
  }
  const farmRes = computeFarmResources(s, mapTerrain);
  const bossDuelDist = computeBossDuelDist(s, intel, victorySlot);
  const activeSlots: number[] = [];
  for (let i = 0; i < UNIT_SLOTS; i++) {
    if (units[i].status === Status.Field) activeSlots.push(i);
  }

  return {
    width: w,
    height: h,
    terrain: mapTerrain,
    learn: s.learnTable,
    weather: s.weather ?? 0,
    closeup: s.closeup ?? false,
    turn: s.turn,
    turnLimit: s.turnLimit,
    leader: s.leader,
    victorySlot,
    vipSlot,
    stageIntel: intel,
    units,
    officers,
    names,
    officerIds,
    controlledMask,
    items: makeItemLookup(s, fallbackItems),
    initLeaderHp,
    initPlayerHp,
    initPlayerMp,
    initEnemyHp,
    initCmdHp,
    initPlayerCount,
    initEnemyCount,
    initAvgPlayerLevel,
    initCmdDist,
    initMinCmdDist,
    initNearDist,
    staticDefenders,
    imminentReinforcement,
    mixedAggro,
    outnumbered,
    bossOnRecovery,
    bossStatic,
    initCmdHpRatio,
    hasAreaAmbush,
    hasFutureTurnAmbush,
    initHasBand: farmRes.hasBand,
    initBandCount: farmRes.bandCount,
    initFarmableMp: farmRes.farmableMp,
    initFarmableBandPotential: farmRes.bandPotential,
    initChipFarmReady: farmRes.chipFarmReady,
    initNeedsExpCount,
    initFighterCount,
    prioritySet,
    initUrgencyWeight,
    initExpTotal,
    playerSlots,
    activeSlots,
    exitDistMap,
    exitRunnerMove,
    exitTarget,
    cmdDistMap,
    initCmdX,
    initCmdY,
    bossDuelDist,
  };
}

function snapshotToBattleState(
  units: Unit[],
  officers: Officer[],
  snap: SimSnapshot,
  turn: number,
  weather: number,
): BattleState {
  const ours: BattleUnit[] = [];
  const enemies: BattleUnit[] = [];
  const bySlot = new Map<number, BattleUnit>();
  for (const u of units) {
    if (u.status !== Status.Field) continue;
    const o = officers[u.officer];
    const bu: BattleUnit = {
      slot: u.slot,
      officer: snap.officerIds[u.officer] ?? u.officer,
      name: snap.names[u.officer] ?? `장수${u.slot}`,
      x: u.x,
      y: u.y,
      target: u.target,
      tx: u.tx,
      ty: u.ty,
      mode: u.mode,
      morale: u.morale,
      troops: o.hp,
      maxTroops: maxHp(o),
      cls: o.cls,
      level: o.level,
      exp: o.exp,
      lead: o.lead,
      force: o.force,
      intel: o.intel,
      mp: u.mp,
      flags: u.flags,
      items: o.items,
    };
    bySlot.set(u.slot, bu);
    if (u.slot < PLAYER_SLOTS) {
      if (snap.controlledMask & (1 << u.slot)) ours.push(bu);
    } else {
      enemies.push(bu);
    }
  }
  return {
    seq: 1,
    map: 0,
    turn,
    turnLimit: snap.turnLimit,
    width: snap.width,
    height: snap.height,
    ours,
    enemies,
    bySlot,
    playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
    leader: snap.leader,
    learnTable: snap.learn,
    weather,
    closeup: snap.closeup,
  };
}

interface SingleRollout {
  score: number;
  won: boolean;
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
): Order[] {
  const base = decide(bs, terrain, strategy);
  const mobile = bs.enemies.filter((e) => !isSleepingEnemy(e));
  const sleeping = bs.enemies.filter((e) => isSleepingEnemy(e));
  const hasMixed = mobile.length > 0 && sleeping.length > 0;
  const bySlot = new Map(base.map((o) => [o.slot, { ...o }]));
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

  // 0a) Finish phase override: guarantee ply 1..3 actually sustain boss focus-fire (or emergency escape)
  //     instead of falling back to mid-battle boss-sparing or cross-map retreats on low morale!
  if (inFinish) {
    if (intel && intel.exits.length > 0 && (intel.preferredVictory === 'exit' || escapeMode)) {
      applyEscapeOrders(intel.exits[0]);
      if (intel.preferredVictory === 'exit' || victorySlot === NONE) return bs.ours.map((u) => bySlot.get(u.slot)!);
    }

    const cmd = victorySlot !== NONE ? (bs.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
    if (cmd && (intel?.hasCombatVictory ?? true)) {
      const exitRunnerSlot =
        escapeMode && intel && intel.exits.length > 0
          ? (bs.ours.find((u) => u.officer === intel.exits[0].officer) ?? bs.ours.find((u) => u.slot === bs.leader))?.slot ?? NONE
          : NONE;
      // Check if an active duel or persuasion/adjacency event can finish the enemy commander during inFinish
      let bossEventActorSlot = NONE;
      if (intel?.duels?.length) {
        for (let i = 0; i < intel.duels.length; i++) {
          if (triggeredDuels.has(i)) continue;
          const d = intel.duels[i];
          if (d.enemyOfficer !== cmd.officer) continue;
          const actor =
            d.actorOfficer === 0x400
              ? bs.ours.slice().sort((a, b) => dist(a, cmd) - dist(b, cmd))[0]
              : bs.ours.find((u) => u.officer === d.actorOfficer);
          if (actor && !hasMpOverflowRisk(actor) && ratio(actor) >= 0.45 && dist(actor, cmd) <= 8) {
            bossEventActorSlot = actor.slot;
            break;
          }
        }
      }
      if (bossEventActorSlot === NONE && intel?.adjEvents?.length) {
        for (let i = 0; i < intel.adjEvents.length; i++) {
          if (triggeredAdj.has(i)) continue;
          const ev = intel.adjEvents[i];
          if (ev.enemyOfficer !== cmd.officer) continue;
          const actor =
            ev.actorOfficer === 0x400
              ? bs.ours.slice().sort((a, b) => dist(a, cmd) - dist(b, cmd))[0]
              : bs.ours.find((u) => u.officer === ev.actorOfficer);
          if (actor && !hasMpOverflowRisk(actor) && ratio(actor) >= 0.45 && dist(actor, cmd) <= 8) {
            bossEventActorSlot = actor.slot;
            break;
          }
        }
      }
      const eventActorUnit = bossEventActorSlot !== NONE ? bs.bySlot.get(bossEventActorSlot) : null;
      const preserveForEvent = Boolean(eventActorUnit && dist(eventActorUnit, cmd) <= 4 && ratio(cmd) <= 0.45);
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
        // Keep 유비 & VIP safe when hurt, and steer frail supports to heal wounded allies / trail squad rather than melee-charging the boss!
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
    }
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }

  const nonBoss = bs.enemies.filter((e) => e.slot !== victorySlot);
  const fpRoll = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  // Safe end-of-battle EXP farming posture on ply >= 1: hold position around 군악대 / safe tiles
  // so multi-turn lookahead evaluates the full farming EXP stream without accidentally killing the last spared enemy!
  if (safeFarmEligible && strategy.farming && bs.enemies.length <= Math.max(1, fpRoll.spareEnemies) && leaderHealthy) {
    const bands = bs.ours.filter((u) => u.cls === CLASS_BAND);
    const bandSlotSet = new Set(bands.map((b) => b.slot));
    const occupiedRoll = new Set([...bs.bySlot.values()].map((u) => u.y * bs.width + u.x));
    const claimedRoll = new Set<number>();
    const foe = bs.enemies[0];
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
      foe && foeOnRec && ratio(foe) >= 0.65 && !hasBossEvent
        ? bs.ours
            .filter(
              (u) =>
                u.slot !== bs.leader &&
                u.slot !== vipSlot &&
                u.cls !== CLASS_BAND &&
                u.cls !== CLASS_SUPPLY &&
                !hasMpOverflowRisk(u) &&
                needsExp(u) &&
                ratio(u) >= 0.72 &&
                classReach(u.cls) > 0 &&
                !castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, bs.learnTable).some(
                  (t) => t >= 15 && t <= 35,
                ),
            )
            .sort((a, b) => a.level - b.level || dist(a, foe) - dist(b, foe))[0]
        : undefined;
    const anyDebuffFarmerRoll = bs.ours.some(
      (u) =>
        u.cls !== CLASS_BAND &&
        needsExp(u) &&
        !hasMpOverflowRisk(u) &&
        castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], Math.max(u.mp, 8), bs.learnTable).some(
          (t) => t >= 15 && t <= 20,
        ),
    );
    const bandAnchors: { slot: number; x: number; y: number; stepped: boolean }[] = [];
    for (let bi = 0; bi < bands.length; bi++) {
      const b = bands[bi];
      let ax = b.x;
      let ay = b.y;
      let stepped = false;
      const tooCloseToOtherBand = bandAnchors.some((prev) => Math.abs(prev.x - b.x) + Math.abs(prev.y - b.y) <= 2);
      const wantCloser = bi === 0 && Boolean(foe && isSleepingEnemy(foe) && anyDebuffFarmerRoll && dist(b, foe) > 4);
      if (wantCloser || tooCloseToOtherBand) {
        const bCells = reachableCells(b, bs, terrain, occupiedRoll, claimedRoll);
        const safeB = bCells
          .filter((c) => !foe || dist(c, foe) >= 3)
          .reduce(
            (a, c) => {
              const sc = (x: { x: number; y: number; idx: number }) => {
                const diagAlign =
                  wantCloser && foe && dist(x, foe) === 3 && Math.abs(x.x - foe.x) <= 2 && Math.abs(x.y - foe.y) <= 2 ? 20 : 0;
                const sepBonus = bandAnchors.reduce((acc, prev) => {
                  const pd = Math.abs(prev.x - x.x) + Math.abs(prev.y - x.y);
                  return acc + (pd >= 3 && pd <= 5 ? 30 : pd <= 2 ? -55 : -Math.max(0, pd - 6) * 4);
                }, 0);
                return diagAlign + sepBonus - (wantCloser && foe ? Math.abs(dist(x, foe) - 3) * 14 : 0);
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
        const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
        const spot = crossSpots
          .map(([x, y]) => uCells.find((c) => c.x === x && c.y === y))
          .filter((c): c is { x: number; y: number; idx: number } => Boolean(c && (!foe || dist(c, foe) >= 2)))
          .sort((a, b) => {
            if (!foe) return dist(a, u) - dist(b, u);
            const aDiag = Math.abs(a.x - foe.x) === 1 && Math.abs(a.y - foe.y) === 1 ? 0 : 1;
            const bDiag = Math.abs(b.x - foe.x) === 1 && Math.abs(b.y - foe.y) === 1 ? 0 : 1;
            return aDiag - bDiag || Math.abs(dist(a, foe) - 2) - Math.abs(dist(b, foe) - 2);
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
      if (foe && dist(u, foe) === 1) {
        const uCells = reachableCells(u, bs, terrain, occupiedRoll, claimedRoll);
        const stepOut = uCells
          .filter((c) => dist(c, foe) >= 2)
          .sort((a, b) => dist(b, foe) - dist(a, foe))[0];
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
      // Standing units hold in place so decideActions casts area heals / buffs / debuffs (+8/+12 EXP) without melee-killing the boss!
      bySlot.set(u.slot, { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 안전 파밍 대기` });
    }
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }
  // Steer frail non-combat supports (군악대/수송대) safely toward wounded allies / squad rear instead of freezing them 12 tiles away or charging melee!
  const hasSupport = bs.ours.some((u) => u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY);
  if (hasSupport) {
    const supOccupied = new Set([...bs.bySlot.values()].map((x) => x.y * bs.width + x.x));
    const supClaimed = new Set<number>();
    const supCentroid = squadRearCentroid(bs);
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
      if (supCentroid && dist(u, supCentroid) > 3) {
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
  if (!intel && !hasMixed && !(strategy.farming && nonBoss.length > 0)) return bs.ours.map((u) => bySlot.get(u.slot)!);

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
  //     and keep deferred battle-ending event actors away from stepping adjacent to their boss rival prematurely!
  if (strategy.farming && nonBoss.length > 0) {
    for (const u of bs.ours) {
      if (hasMpOverflowRisk(u)) continue;
      const o = bySlot.get(u.slot);
      if (!o) continue;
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
      if (o.target === victorySlot || (deferredRival && (o.mode === MODE_ATTACK || o.target === deferredRival.slot))) {
        const safeNonBoss = deferredRival ? nonBoss.filter((e) => dist(e, deferredRival) >= 3) : nonBoss;
        const pool = safeNonBoss.length > 0 ? safeNonBoss : nonBoss;
        const foe = pool.reduce((a, e) => (dist(u, e) + ratio(e) * 4 < dist(u, a) + ratio(a) * 4 ? e : a));
        o.mode = MODE_MOVE;
        o.target = foe.slot;
        o.tx = foe.x;
        o.ty = foe.y;
      }
    }
  }
  if (!intel) return bs.ours.map((u) => bySlot.get(u.slot)!);

  // 1) Escape-only stage: keep runner AND escorts retreating toward exit zone together
  if (intel.preferredVictory === 'exit' && intel.exits.length > 0) {
    applyEscapeOrders(intel.exits[0]);
    return bs.ours.map((u) => bySlot.get(u.slot)!);
  }

  // 2) Continue steering active READY duelists & special adjacency officers toward their targets
  //    (NEVER rush deferred battle-ending/commander/multi-rout duels while other enemies remain,
  //     and never dive a wounded duelist alone into a surrounded enemy pack!)
  const leaderAliveSafe = (!leader || ratio(leader) >= 0.42) && (!vip || ratio(vip) >= 0.42);
  if (leaderAliveSafe) {
    const safeDuelDive = (actor: BattleUnit, rival: BattleUnit): boolean => {
      const nearbyEnemies = bs.enemies.filter((e) => e.slot !== rival.slot && dist(e, rival) <= 3).length;
      const minHp = nearbyEnemies <= 1 ? 0.45 : nearbyEnemies >= 3 ? 0.78 : 0.55;
      if (ratio(actor) < minHp) return false;
      return true;
    };
    const readyEntries: { actor: BattleUnit; rival: BattleUnit; label: string; unlocksMap: boolean; d: number }[] = [];
    const protectedRivalSlots = new Set<number>();
    const collect = (
      ev: { actorOfficer: number; enemyOfficer: number; endsBattle?: boolean; removesCount?: number; routsOfficers?: number[]; unlocksMap?: boolean },
      label: string,
    ) => {
      const rival = bs.enemies.find((e) => e.officer === ev.enemyOfficer);
      if (!rival) return;
      protectedRivalSlots.add(rival.slot);
      if (isEventDeferred(ev, bs, victorySlot, false, Boolean(strategy.farming), hasMixed)) return;
      const actor =
        ev.actorOfficer === 0x400
          ? bs.ours.slice().sort((a, b) => dist(a, rival) - dist(b, rival))[0]
          : bs.ours.find((u) => u.officer === ev.actorOfficer);
      if (actor && !hasMpOverflowRisk(actor) && safeDuelDive(actor, rival)) {
        readyEntries.push({ actor, rival, label, unlocksMap: Boolean(ev.unlocksMap), d: dist(actor, rival) });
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
      bySlot.set(e.actor.slot, {
        slot: e.actor.slot,
        mode: MODE_MOVE,
        target: e.rival.slot,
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

  // 3) Steer nearest healthy eligible ally toward an uncollected nearby treasure tile when safe
  if (leaderHealthy && intel.treasures?.length) {
    for (let i = 0; i < intel.treasures.length; i++) {
      if (collectedTreasures.has(i)) continue;
      const tr = intel.treasures[i];
      const tx = Math.floor((tr.x1 + tr.x2) / 2);
      const ty = Math.floor((tr.y1 + tr.y2) / 2);
      const eligible = bs.ours
        .filter((u) => (tr.officer === 0x400 || u.officer === tr.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.55)
        .sort((a, b) => dist(a, { x: tx, y: ty }) - dist(b, { x: tx, y: ty }));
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

  return bs.ours.map((u) => bySlot.get(u.slot)!);
}

/**
 * Computes how many turns before turnLimit the squad must switch from EXP farming to decisive victory
 * (boss kill or emergency escape), accounting for terrain-slowed average squad march distance on large maps.
 */
function computeDynamicFinishTurns(
  initAvgCmdDist: number,
  initMinCmdDist: number,
  turnLimit: number,
  baseFinishTurns: number,
  bossOnRecovery = false,
  hasAreaAmbush = false,
  onlyBossLeft = false,
  bossHpRatio = 1,
  fighterCount = 0,
  hasFarmRes = false,
  bossDuelDist = -1,
): number {
  if (onlyBossLeft && !hasAreaAmbush) {
    if (bossDuelDist >= 0) {
      const duelSteps = Math.ceil(bossDuelDist / 2.8) + 2;
      return Math.max(3, Math.min(baseFinishTurns + 2, duelSteps));
    }
    // Safe Full-Turn Drain (2099+): when ONLY the lone boss remains, no ambushes exist, the squad still has
    // active farming resources (군악대 / MP / chipper), and 3+ healthy fighters are already staged beside the boss,
    // tighten finishTurns to exact kill window + 1 buffer so the squad drains 3..5 extra full farming turns safely!
    if (hasFarmRes && initMinCmdDist <= 3 && initAvgCmdDist <= 5 && fighterCount >= 3) {
      const killTurns = (bossOnRecovery ? 2 : 1) + (bossHpRatio > 0.7 ? 2 : bossHpRatio > 0.35 ? 1 : 0);
      return Math.max(3, Math.min(baseFinishTurns + 1, killTurns + 1));
    }
    const fastSteps = Math.ceil(initMinCmdDist / 2.4) + (bossOnRecovery ? 3 : 2);
    const avgFast = Math.ceil(initAvgCmdDist / 2.6) + (bossOnRecovery ? 2 : 1);
    const cap = turnLimit > 0 ? Math.max(baseFinishTurns + 1, Math.floor(turnLimit * 0.5)) : baseFinishTurns + 1;
    return Math.max(baseFinishTurns + 1, Math.min(12, cap, Math.max(fastSteps, avgFast)));
  }
  const avgSteps = Math.ceil(initAvgCmdDist / 2.2) + 4;
  const minSteps = Math.ceil(initMinCmdDist / 2.6) + 3;
  const extra = (bossOnRecovery ? 2 : 0) + (hasAreaAmbush ? 3 : 0);
  let travelTurns = Math.max(avgSteps, minSteps) + extra;
  // When a live duel actor can end the stage by stepping adjacent to the boss, finishing ignores boss HP
  // and fortress regeneration — keep the finish window tight so the squad sweeps all other enemies first!
  if (bossDuelDist >= 0) {
    const duelFinishTurns = Math.ceil(bossDuelDist / 2.8) + 2 + (hasAreaAmbush ? 2 : 0);
    travelTurns = Math.min(travelTurns, duelFinishTurns);
  }
  const capFrac = bossDuelDist >= 0 && turnLimit > 0 && turnLimit <= 20 ? 0.45 : 0.68;
  const cap = turnLimit > 0 ? Math.max(baseFinishTurns + 1, Math.floor(turnLimit * capFrac)) : baseFinishTurns + 1;
  return Math.max(baseFinishTurns + 1, Math.min(18, cap, travelTurns));
}

// Reusable synchronous rollout workspace (avoids allocating 45 Unit + 20 Officer + unitAt buffers per rollout!)
const SCRATCH_UNITS: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, i) => newUnit(i));
const SCRATCH_OFFICERS: Officer[] = [];
let SCRATCH_UNIT_AT = new Uint8Array(0);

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
    (snap.initPlayerCount >= 2 && snap.initFarmableMp >= 12) ||
    snap.initChipFarmReady;
  const snapDynamicFinish = computeDynamicFinishTurns(
    snap.initCmdDist,
    snap.initMinCmdDist,
    snap.turnLimit,
    fp.finishTurns,
    snap.bossOnRecovery,
    snap.hasAreaAmbush,
    snap.initEnemyCount <= 1 && !snap.hasFutureTurnAmbush,
    snap.initCmdHpRatio,
    snap.initFighterCount,
    snapHasFarmRes,
    snap.bossDuelDist,
  );
  const snapInFinish = !strategy.farming || snapRemaining <= snapDynamicFinish;

  const hasLeader = snap.leader !== NONE && snap.leader < PLAYER_SLOTS && units[snap.leader].status === Status.Field;
  const hasVip = snap.vipSlot !== NONE && snap.vipSlot < PLAYER_SLOTS && units[snap.vipSlot].status === Status.Field;
  const intel = snap.stageIntel;
  const activeDuels = intel?.duels ?? [];
  const activeAdjEvents = intel?.adjEvents ?? [];
  const activeTreasures = intel?.treasures ?? [];
  const hasFutureTurnAmbushSnap = snap.hasFutureTurnAmbush;
  const snapSafeFarmEligible =
    strategy.farming &&
    !snapInFinish &&
    snap.turnLimit > 0 &&
    snapRemaining >= snapDynamicFinish + 2 &&
    !snap.hasAreaAmbush &&
    !hasFutureTurnAmbushSnap &&
    activeTreasures.length === 0 &&
    !snap.imminentReinforcement &&
    snap.initEnemyCount <= Math.max(1, fp.spareEnemies) &&
    snap.initCmdDist < 12 &&
    snapHasFarmRes;
  const triggeredDuels = new Set<number>();
  const triggeredAdj = new Set<number>();
  const collectedTreasures = new Set<number>();
  let prematureDuelCount = 0;
  let prematureDuelMissedEnemies = 0;
  let readyFinishDuels = 0;
  let deferredFarmDuels = 0;
  let prematureAdjCount = 0;
  let prematureAdjMissedEnemies = 0;
  let readyFinishAdj = 0;
  let deferredFarmAdj = 0;
  let unlockEventsTriggered = 0;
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
          gainExp(ao, actorOffId, ao.exp + 60);
          if (d.defeatsEnemy || es === snap.victorySlot) {
            unitLeaves(state, es);
          }
          if (d.routsOfficers?.length) {
            removeRouted(d.routsOfficers);
          }
          checkFlags();
          if (d.endsBattle && !d.routsOfficers?.length && (d.removesCount ?? 0) < 2) {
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
          if (ev.endsBattle && !ev.routsOfficers?.length && (ev.removesCount ?? 0) < 2) {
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

    // 3) Area ambush / garrison wake-up warning: penalize crossing an ambush line while already engaged
    //    with mobile enemies (prevents 2-front pincer!) OR while 유비/any ally is wounded.
    if (!trippedWoundedAmbush && isInAmbushZone(intel, actorOffId, u.x, u.y)) {
      const lu = hasLeader ? units[snap.leader] : null;
      const leaderLow = lu && lu.status === Status.Field && officers[lu.officer].hp / Math.max(1, maxHp(officers[lu.officer])) < 0.72;
      const anyAllyLow = snap.playerSlots.some((ps) => {
        const pu = units[ps];
        return pu.status === Status.Field && officers[pu.officer].hp / Math.max(1, maxHp(officers[pu.officer])) < 0.52;
      });
      let engagedMobile = false;
      for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
        const eu = units[es];
        if (eu.status === Status.Field && !isSleepingEnemy(eu)) {
          engagedMobile = true;
          break;
        }
      }
      if (leaderLow || anyAllyLow || engagedMobile) trippedWoundedAmbush = true;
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

  const allyMinHp = new Map<number, number>();
  for (const slot of snap.playerSlots) {
    if (slot === snap.leader) continue;
    const u = units[slot];
    if (u.status === Status.Field) {
      const o = officers[u.officer];
      allyMinHp.set(slot, Math.max(0, o.hp / Math.max(1, maxHp(o))));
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
    for (const slot of snap.playerSlots) {
      if (slot === snap.leader) continue;
      const au = units[slot];
      const prev = allyMinHp.get(slot) ?? 1;
      if (au.status !== Status.Field) {
        allyMinHp.set(slot, 0);
      } else {
        const ao = officers[au.officer];
        const r = Math.max(0, ao.hp / Math.max(1, maxHp(ao)));
        if (r < prev) allyMinHp.set(slot, r);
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

  const itemScoreCost = (id: number): number => {
    const bSpec = tacticBookSpec(id);
    if (bSpec) return 220 + bSpec.power * 200;
    const spec = healingItemSpec(id);
    if (!spec) return 2_500;
    if (spec.area) return 4_500 + spec.power * 1_000;
    if (spec.kind === 3) return 4_200 + spec.power * 1_100;
    if (spec.kind === 1) return 2_200 + spec.power * 1_650;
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
      for (const u of units) u.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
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
      );
      actions = decideActions(bs, strategy, orders, snap.vipSlot);
      itemActions = decideItemActions(bs, orders, actions, snap.vipSlot);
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

    // Execute direct pre-moves BEFORE tactics & healing items (exact mirror of aiblob.asm!)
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
      const u = units[a.slot];
      if (u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
      const res = castTactic(state, a.slot, a.tactic, a.target);
      for (const leftSlot of res.left) unitLeaves(state, leftSlot);
      checkFlags();
      if (!won && !leaderDied && !vipDied) checkPlayerUnitEvents(a.slot);
      if (won || leaderDied || vipDied) break;
    }

    if (!won && !leaderDied && !vipDied) {
      for (const ia of itemActions) {
        const res = tacticBookSpec(ia.itemId)
          ? useTacticBookItem(state, ia.slot, ia.itemIdx, ia.target, true)
          : useHealingItem(state, ia.slot, ia.itemIdx, ia.target);
        if (res.ok) {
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
        (snapSafeFarmEligible && leaderMinHpRatio >= 0.72 && vipMinHpRatio >= 0.72) ||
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
        const minR = Math.min(endR, allyMinHp.get(slot) ?? endR);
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
  for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
    const u = units[i];
    if (u.status !== Status.Field) continue;
    endEnemyCount++;
    if (i !== snap.victorySlot) nonBossEnemiesLeft++;
    const ehp = officers[u.officer].hp;
    endEnemyHp += ehp;
    if (i === snap.victorySlot) endCmdHp = ehp;
    if (u.flags & UnitFlag.Confused) enemyConfused++;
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
    (snap.initPlayerCount >= 2 && snap.initFarmableMp >= 12) ||
    snap.initChipFarmReady;
  const dynamicFinishTurns = computeDynamicFinishTurns(
    snap.initCmdDist,
    snap.initMinCmdDist,
    snap.turnLimit,
    fp.finishTurns,
    snap.bossOnRecovery,
    snap.hasAreaAmbush,
    snap.initEnemyCount <= 1 && !snap.hasFutureTurnAmbush,
    snap.initCmdHpRatio,
    snap.initFighterCount,
    hasFarmResource,
    snap.bossDuelDist,
  );
  const inFinish = !strategy.farming || remaining <= dynamicFinishTurns || !anyNeedExp;
  const finalCrunch = inFinish && snap.turnLimit > 0 && remaining <= 5;
  const urgentPush = inFinish || (snap.turnLimit > 0 && remaining <= dynamicFinishTurns + 3);
  const hasFutureTurnAmbush = snap.hasFutureTurnAmbush;
  const safeFarmingWindow =
    strategy.farming &&
    !inFinish &&
    snap.turnLimit > 0 &&
    remaining >= dynamicFinishTurns + 2 &&
    !snap.hasAreaAmbush &&
    !hasFutureTurnAmbush &&
    activeTreasures.length === 0 &&
    !snap.imminentReinforcement &&
    hasFarmResource &&
    snap.initEnemyCount <= Math.max(1, fp.spareEnemies) &&
    snap.initCmdDist < 12 &&
    leaderMinHpRatio >= 0.72 &&
    vipMinHpRatio >= 0.72 &&
    allyDeaths === 0 &&
    allyConfused === 0;

  let missedDuels = 0;
  let missedAdj = 0;
  let missedUnlockEvents = 0;
  let untriggeredRivalDmg = 0;
  let eventApproachScore = 0;
  {
    const hasMobileEnd = units.slice(PLAYER_SLOTS).some((e) => e.status === Status.Field && !isSleepingEnemy(e));
    const hasSleepEnd = units.slice(PLAYER_SLOTS).some((e) => e.status === Status.Field && isSleepingEnemy(e));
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
        endsBattle?: boolean;
        removesCount?: number;
        routsOfficers?: number[];
        unlocksMap?: boolean;
      },
      isDuel: boolean,
    ) => {
      const actorUnit = units
        .slice(0, PLAYER_SLOTS)
        .find((u) => u.status === Status.Field && (ev.actorOfficer === 0x400 || snap.officerIds[u.officer] === ev.actorOfficer));
      const rivalUnit = units
        .slice(PLAYER_SLOTS)
        .find((u) => u.status === Status.Field && snap.officerIds[u.officer] === ev.enemyOfficer);
      const isBattleEnd = Boolean(ev.endsBattle || (rivalUnit && rivalUnit.slot === snap.victorySlot));
      const isMapUnlock = Boolean(ev.unlocksMap && !isBattleEnd);
      const isEnding = Boolean(
        isBattleEnd || (!isMapUnlock && !ev.routsOfficers?.length && (ev.removesCount ?? 0) >= 2),
      );
      const waitingOnRouted = !isMapUnlock && hasAliveRoutedEnd(ev.routsOfficers);
      if (actorUnit && !rivalUnit) {
        if (isMapUnlock) {
          missedUnlockEvents++;
          if (isDuel) missedDuels++;
          else missedAdj++;
        } else if (leaderMinHpRatio >= 0.45 && allyDeaths === 0 && (!inFinish || isEnding)) {
          if (isDuel) missedDuels++;
          else missedAdj++;
        }
      } else if (actorUnit && rivalUnit && !won) {
        // Penalize softening a protected duel/adjEvent rival so teammates don't chip them into counterattack death
        if (!damagedRivalSlots.has(rivalUnit.slot) && (!inFinish || isMapUnlock || rivalUnit.slot !== snap.victorySlot)) {
          const initRival = snap.units[rivalUnit.slot];
          if (initRival?.status === Status.Field) {
            const hpLost = Math.max(0, snap.officers[initRival.officer].hp - officers[rivalUnit.officer].hp);
            if (hpLost > 0) {
              damagedRivalSlots.add(rivalUnit.slot);
              untriggeredRivalDmg += hpLost;
            }
          }
        }
        if (isMapUnlock) {
          recordApproach(actorUnit.slot, 2, dist(actorUnit, rivalUnit), 1_400);
        } else if (isEnding) {
          // Defer commander/battle-ending duels until ALL other enemies are routed & safe farming completes (or inFinish begins)!
          if (!safeFarmingWindow && (inFinish || !strategy.farming || nonBossEnemiesLeft === 0)) {
            recordApproach(actorUnit.slot, 1, dist(actorUnit, rivalUnit), isDuel ? 1_200 : 1_100);
          }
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
        !finishFarCamp &&
        !finalCrunch &&
        RECOVERY.has(t) &&
        (ratio(u) < 0.85 || (nearFight && !inFinish) || (!endOnlyStatic && !snap.staticDefenders && !inFinish))
      ) {
        const safeWoundedLeaderRecover = (isLeader || isVip) && ratio(u) < 0.85 && ed >= 4;
        posScore += (safeWoundedLeaderRecover ? 2_200 : ratio(u) < 0.85 ? 900 : 350) * wMul;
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
          posScore -= excess * (isPrio ? 1_600 : 750);
        }
      }
      if (u.cls === CLASS_BAND && !safeFarmingWindow && endCentroid && !nearConfusedPriority) {
        const excess = Math.max(0, dist(u, endCentroid) - 3);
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
      // rain-boosted casters that can 1-turn-kill 유비/VIP beyond the horizon are penalized cleanly!
      if ((isLeader || isVip) && !finalCrunch) {
        if (atk >= 3) posScore -= (atk - 2) * 8_500;
        if (atk >= 2 && haz >= 20) posScore -= atk * 4_000;
        if (atk >= 2) {
          const inc = tmap.incomingDamageAt(u, u.x, u.y, idx);
          if (inc >= u.troops * 0.95) posScore -= 28_000;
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
    if (safeFarmingWindow && bands.length >= 2) {
      // Encourage 2-3 군악대 to spread >=3 tiles apart so their '+' crosses stay disjoint (8..12 simultaneous recharges!)
      for (let i = 0; i < bands.length; i++) {
        for (let j = i + 1; j < bands.length; j++) {
          const bDist = dist(bands[i], bands[j]);
          if (bDist <= 2) posScore -= (3 - bDist) * 1_600;
          else if (bDist <= 5) posScore += 900;
        }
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
            !((u.slot === snap.leader || u.slot === snap.vipSlot) && ratio(u) < (finalCrunch ? 0.4 : inFinish ? 0.55 : 0.65)),
        );
        const ref = movers.length ? movers : endBs.ours;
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
        const walkCmdDists = endCmd ? ref.map(cmdDistOf) : nearDists;
        const endSumNearDist = nearDists.reduce((a, b) => a + b, 0);
        const endSumCmdDist = cmdDists.reduce((a, b) => a + b, 0);
        const endSumWalkCmdDist = walkCmdDists.reduce((a, b) => a + b, 0);
        const endAvgNearDist = endSumNearDist / ref.length;
        const endAvgCmdDist = endSumCmdDist / ref.length;
        const endMinCmdDist = Math.min(...cmdDists);
        const endMinWalkCmdDist = Math.min(...walkCmdDists);
        const distShrank = Math.max(snap.initNearDist - endAvgNearDist, snap.initCmdDist - endAvgCmdDist);

        // Use PER-UNIT SUM distance (not average!) in finish & static-breach phases so large 8..15-unit armies
        // never let half the squad camp on forests while only 2 units march!
        if (inFinish && endCmd) {
          progressScore =
            -endSumWalkCmdDist * (finalCrunch ? 1_600 : 1_250) -
            endMinWalkCmdDist * 2_200 +
            (1 - ratio(endCmd)) * (finalCrunch ? 170_000 : 110_000) +
            bossDmg * (finalCrunch ? 36 : 24);
        } else if (inFinish && !endCmd) {
          // Rout-only stage (no single commander target): press nearest enemies cohesively instead of fake-charging slot 15!
          progressScore =
            -endSumNearDist * (finalCrunch ? 1_100 : 750) -
            endMinCmdDist * 1_400 +
            enemyDmg * (finalCrunch ? 24 : 16);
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
            const rawExitCost = snap.exitDistMap ? snap.exitDistMap[runner.y * snap.width + runner.x] : EXIT_UNREACHABLE;
            const reachableExit = !snap.exitDistMap || rawExitCost < EXIT_UNREACHABLE;
            if (reachableExit) {
              const exitDist = rawExitCost < EXIT_UNREACHABLE ? rawExitCost : dist(runner, { x: ecx, y: ecy });
              const effSpeed = Math.max(2, (snap.exitRunnerMove || 4) - 0.5);
              const escapeTurnsNeeded = Math.ceil(exitDist / effSpeed) + 1;
              const exitFeasible = escapeTurnsNeeded <= remaining + 4;
              const squadCollapsed = isCombatCrisis(endPlayerCount, endEnemyCount);
              const combatTooSlow = endCmd
                ? endMinWalkCmdDist > remaining * 2.5 + 1 ||
                  (remaining <= Math.max(4, escapeTurnsNeeded + 1) && ratio(endCmd) > 0.45) ||
                  (remaining <= 3 && ratio(endCmd) > 0.25) ||
                  (squadCollapsed && ratio(endCmd) > 0.35)
                : squadCollapsed ||
                  (endEnemyCount >= 4 && remaining <= Math.max(escapeTurnsNeeded + 2, 7)) ||
                  (endEnemyCount >= 2 && remaining <= escapeTurnsNeeded + 1);
              if (exitFeasible && (squadCollapsed || (inFinish && combatTooSlow))) {
                const runnerPullCancel = inFinish
                  ? endCmd
                    ? cmdDistOf(runner) * (ref.some((u) => u.slot === runner.slot) ? (finalCrunch ? 1_600 : 1_250) : 0)
                    : minEnemyDist(endBs, runner) * (ref.some((u) => u.slot === runner.slot) ? (finalCrunch ? 1_100 : 750) : 0)
                  : 0;
                progressScore += runnerPullCancel - exitDist * 4_500;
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
  const loneFinish = inFinish && endPlayerCount <= 1;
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
  if (trippedWoundedAmbush && !inFinish) score -= 45_000;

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
  const healthyTeam = leaderMinHpRatio >= 0.35 && allyDeaths === 0;
  const uncollectedTreasures = Math.max(0, activeTreasures.length - collectedTreasures.size);
  score +=
    normalDuels * 55_000 +
    readyFinishDuels * 65_000 +
    normalAdj * 45_000 +
    readyFinishAdj * 55_000 +
    unlockEventsTriggered * 35_000 +
    (!inFinish ? collectedTreasures.size * 38_000 : 0) -
    missedDuels * 45_000 -
    missedAdj * 38_000 -
    missedUnlockEvents * 40_000 -
    untriggeredRivalDmg * 9.5 -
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

  if (won) {
    const prematureBossKill =
      strategy.farming &&
      !inFinish &&
      nonBossEnemiesLeft >= 1 &&
      healthyTeam;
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
    if (wonViaExit && intel?.preferredVictory === 'combat-team-exp') {
      // Emergency escape during finish phase: beats timeout (-600k) decisively while still preferring combat win (+240k)!
      score += 175_000;
    } else if (safeFarmingWindow) {
      // Discourage ending 10+ turns early while safe band/caster EXP farming is active (victory bonus waits cleanly for inFinish!)
      score -= 18_000;
    } else if (prematureBossKill) {
      // Do NOT reward early boss kills while non-boss enemies remain to be routed for team EXP!
      score -= 45_000 + nonBossEnemiesLeft * 35_000;
    } else if (skippedTreasures || skippedImminentWave) {
      // Hold off 1-2 turns to collect reachable treasures or meet an imminent reinforcement wave before ending!
      score -= 45_000 + uncollectedTreasures * 30_000 + (skippedImminentWave ? 35_000 : 0);
    } else if (inFinish || nonBossEnemiesLeft === 0 || leaderMinHpRatio < 0.35) {
      score += 240_000;
    } else {
      score += 105_000;
    }
  } else if (safeFarmingWindow) {
    score += 26_000;
  }

  const initHasBoss = snap.victorySlot < UNIT_SLOTS && snap.units[snap.victorySlot]?.status === Status.Field;
  // Whole-team survival priority: never trade hero lives (e.g. 관우) for an early boss kill or extra damage!
  score -= allyDeaths * (finalCrunch ? 110_000 : 250_000);
  // Keep wounded heroes protected outside finalCrunch so fighters heal/retreat instead of dying to counterattacks.
  score -= woundedAllyPenalty * (finalCrunch ? (initHasBoss ? 0 : 0.25) : inFinish ? (initHasBoss ? 0.35 : 0.85) : 1.0);
  score += enemyKills * (safeFarmingWindow ? 0 : inFinish ? (initHasBoss ? (finalCrunch ? 200 : 800) : 6_500) : 7_500);
  const initNonBossCount = Math.max(0, snap.initEnemyCount - (initHasBoss ? 1 : 0));
  if (inFinish) {
    // Boss damage is already rewarded heavily in progressScore (+24..+36/HP); keep non-boss damage minimal so
    // the squad never gets distracted killing side grunts instead of marching through to finish the enemy commander!
    score += nonBossDmg * (finalCrunch ? 0.15 : 0.6) + bossDmg * 8.0 - allyDmg * (finalCrunch ? 1.5 : 3.5);
  } else if (safeFarmingWindow) {
    score -= allyDmg * 10.5;
  } else if (strategy.farming && initNonBossCount >= 1) {
    const cmdOffId = initHasBoss ? snap.officerIds[snap.units[snap.victorySlot].officer] : -1;
    const hasBossDuel = activeDuels.some((d) => d.endsBattle || d.enemyOfficer === cmdOffId);
    const nonBossW = snap.staticDefenders ? 6.5 : 5.5;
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
  // MP conservation: breaks ties cleanly in favor of 0-MP melee kills while never blocking high-value 소용돌이/heals!
  score -= mpSpent * (safeFarmingWindow ? 10 : 35);

  const expWeight = safeFarmingWindow ? 185 : strategy.farming && !inFinish ? 140 : finalCrunch ? 2 : 6;
  const lvWeight = safeFarmingWindow ? 6_000 : strategy.farming && !inFinish ? 5_200 : finalCrunch ? 80 : 250;
  score += weightedExpGained * expWeight + weightedLevelsGained * lvWeight;
  score += posScore + progressScore - stallPenalty - itemsCost;

  return {
    score: Math.round(score),
    won,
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

function evaluateCandidate(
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
      return {
        score: -1_500_000,
        avgScore: -1_500_000,
        worstScore: -1_500_000,
        winRate: 0,
        timeoutRate: 0,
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
      };
    }
    sumScore += r.score;
    if (r.score < worstScore) worstScore = r.score;
    if (r.won) wins++;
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

export function planSignature(
  orders: Order[],
  actions: TacticAction[],
  itemActions: ItemAction[] = [],
  preMoves: PreMove[] = [],
): string {
  const oKey = orders
    .slice()
    .sort((a, b) => a.slot - b.slot)
    .map((o) => `${o.slot}:${o.mode}:${o.target}:${o.tx},${o.ty}`)
    .join(';');
  const aKey = actions
    .slice()
    .sort((a, b) => a.slot - b.slot)
    .map((a) => `${a.slot}#${a.tactic}>${a.target}`)
    .join(',');
  const iKey = itemActions
    .slice()
    .sort((a, b) => a.slot - b.slot)
    .map((a) => `${a.slot}@${a.itemIdx}:${a.itemId}>${a.target}`)
    .join(',');
  const mKey = preMoves
    .slice()
    .sort((a, b) => a.slot - b.slot)
    .map((m) => `${m.slot}>${m.x},${m.y}`)
    .join(',');
  return `${oKey}|${aKey}|${iKey}|${mKey}`;
}

function clonePlan(p: CandidatePlan): CandidatePlan {
  return {
    label: p.label,
    orders: p.orders.map((o) => ({ ...o })),
    actions: p.actions.map((a) => ({ ...a })),
    itemActions: p.itemActions.map((a) => ({ ...a })),
    preMoves: p.preMoves.map((m) => ({ ...m })),
  };
}

function safeOrders(s: BattleState, base: Order[]): Order[] {
  const bySlot = new Map(base.map((o) => [o.slot, o]));
  return s.ours.map(
    (u) =>
      bySlot.get(u.slot) ?? {
        slot: u.slot,
        mode: MODE_ATTACK,
        target: NONE,
        tx: u.x,
        ty: u.y,
        text: `${u.name}: 가까운 적 교전`,
      },
  );
}

/** Builds candidate single-unit tactics (emergency heal, threat confusion, farming +12/+8). */
function unitTacticChoices(
  s: BattleState,
  u: BattleUnit,
  order: Order,
  strategy: Strategy,
  terrain: Uint8Array | null = null,
  items?: ItemLookup,
  vipSlot: number = NONE,
  suppressExpFarm: boolean = false,
): (TacticAction | null)[] {
  const out: (TacticAction | null)[] = [null];
  if (order.mode === MODE_MOVE_ONLY || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) return out;
  if (hasMpOverflowRisk(u)) return out;
  const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
  if (!avail.length) return out;

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS);
  const inShape = (shape: number, wantAllies: boolean) => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, wantAllies).map(([x, y]) => y * s.width + x));
    return (wantAllies ? allies : s.enemies).filter((t) => cells.has(t.y * s.width + t.x));
  };
  const canHeal = (t: BattleUnit, tactic: number) =>
    healUseful(
      healKind(tactic),
      { cls: t.cls, level: t.level, hp: t.troops } as Parameters<typeof healUseful>[1],
      t.morale,
      (t.flags & UnitFlag.Confused) !== 0,
    );

  const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
  const fp = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  const inActiveFight = s.enemies.length > fp.spareEnemies;
  // If this fighter can guaranteed 1-hit physical-kill an enemy right now (0 MP, 0 counterattack, full kill EXP),
  // prefer melee kill over low-value buff/debuff tactics!
  const meleeKillHere = !isSupport ? findGuaranteedPhysicalKill(s, u, u.x, u.y, terrain, items) : null;

  const seen = new Set<string>();
  const push = (a: TacticAction | null) => {
    if (!a) return;
    const k = `${a.tactic}:${a.target}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(a);
    }
  };

  // 1) HP heal on 유비, separate VIP, or lowest-HP ally
  const hpHeals = avail.filter((t) => t >= 24 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  const leader = s.bySlot.get(s.leader);
  const vip = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  for (const pUnit of [leader, vip]) {
    if (pUnit && ratio(pUnit) < 0.85) {
      for (const t of hpHeals) {
        if (inShape(TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === pUnit.slot) && canHeal(pUnit, t)) {
          const exp = isSupport ? 12 : 8;
          push({ slot: u.slot, tactic: t, target: pUnit.slot, exp, text: `${u.name}: [선견 치유] #${t} → ${pUnit.name} (+${exp} EXP)` });
          break;
        }
      }
    }
  }
  const hurt = allies.filter((a) => ratio(a) < 0.75).sort((a, b) => ratio(a) - ratio(b))[0];
  if (hurt) {
    for (const t of hpHeals) {
      if (inShape(TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === hurt.slot) && canHeal(hurt, t)) {
        const exp = isSupport ? 12 : 8;
        push({ slot: u.slot, tactic: t, target: hurt.slot, exp, text: `${u.name}: [선견 치유] #${t} → ${hurt.name} (+${exp} EXP)` });
        break;
      }
    }
  }

  // 1b) Confusion cure in ALL modes (prioritize confused 유비/VIP first, then any confused ally!)
  const confusedTargets = allies
    .filter((a) => (a.flags & UnitFlag.Confused) !== 0)
    .sort(
      (a, b) =>
        (b.slot === s.leader || b.slot === vipSlot ? 1 : 0) - (a.slot === s.leader || a.slot === vipSlot ? 1 : 0) ||
        ratio(a) - ratio(b),
    );
  if (confusedTargets.length) {
    const singleCures = avail
      .filter((t) => t >= 21 && t <= 29 && (healKind(t) & 2) !== 0)
      .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    for (const ct of confusedTargets) {
      for (const t of singleCures) {
        if (inShape(TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === ct.slot) && canHeal(ct, t)) {
          const exp = isSupport ? 12 : 8;
          push({ slot: u.slot, tactic: t, target: ct.slot, exp, text: `${u.name}: [선견 혼란 해제] #${t} → ${ct.name} (+${exp} EXP)` });
          break;
        }
      }
    }
    const areaCures = avail
      .filter((t) => t >= 30 && t <= 35 && (healKind(t) & 2) !== 0)
      .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    for (const t of areaCures) {
      if (inShape(((t - 30) % 3) | 0x80, true).some((a) => (a.flags & UnitFlag.Confused) !== 0)) {
        push({ slot: u.slot, tactic: t, target: u.slot, exp: 8, text: `${u.name}: [선견 광역 혼란 해제] #${t} (+8 EXP)` });
        break;
      }
    }
  }

  // 2) Confusion on closest/most dangerous unconfused enemy (skip confusing an enemy we can already 1-hit melee-kill!)
  const confs = avail.filter((t) => t >= 15 && t <= 17).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  for (const t of confs) {
    const targets = inShape(TACTIC_POWER[t] | 0x80, false)
      .filter((e) => (e.flags & UnitFlag.Confused) === 0 && (!meleeKillHere || e.slot !== meleeKillHere.slot))
      .sort((a, b) => (b.cls === CLASS_SORCERER ? 1 : 0) - (a.cls === CLASS_SORCERER ? 1 : 0) || (leader ? dist(a, leader) - dist(b, leader) : 0));
    if (targets.length) {
      push({ slot: u.slot, tactic: t, target: targets[0].slot, exp: 8, text: `${u.name}: [선견 혼란] #${t} → ${targets[0].name} (+8 EXP)` });
      break;
    }
  }

  // 2b) Morale-drop tactics (#18 견제 / #19 도발 / #20 위압) — used by cavalry, infantry, bandits & casters:
  //     Always grants +8 EXP, drops enemy morale (can rout low-morale foes cleanly in active combat),
  //     and during late-battle safe farming guards e.morale > 45 so we never accidentally rout the last spared enemy!
  //     When suppressExpFarm (inFinish) is active, combat units ONLY cast morale-drop when it instantly routs a target!
  const moraleDrops = avail.filter((t) => t >= 18 && t <= 20).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  if (moraleDrops.length && !meleeKillHere) {
    const myReach = classReach(u.cls);
    for (const t of moraleDrops) {
      const routThresh = t === 18 ? 20 : t === 19 ? 40 : 75;
      const targets = inShape(TACTIC_POWER[t] | 0x80, false)
        .filter((e) => (inActiveFight ? e.morale > 0 : e.morale > 45))
        .sort((a, b) => {
          if (inActiveFight) {
            const aRout = a.morale <= routThresh ? 1 : 0;
            const bRout = b.morale <= routThresh ? 1 : 0;
            if (aRout !== bRout) return bRout - aRout;
            const aRanged = dist(u, a) > myReach ? 1 : 0;
            const bRanged = dist(u, b) > myReach ? 1 : 0;
            if (aRanged !== bRanged) return bRanged - aRanged;
          }
          return (
            (b.cls === CLASS_SORCERER ? 1 : 0) - (a.cls === CLASS_SORCERER ? 1 : 0) ||
            b.morale - a.morale ||
            dist(u, a) - dist(u, b)
          );
        });
      if (targets.length) {
        const tgt = targets[0];
        if (suppressExpFarm && !isSupport && tgt.morale > routThresh) continue;
        // During active combat, only offer morale drop if it can rout cleanly, targets an out-of-melee-reach enemy,
        // or the caster is a support/caster or farming (avoid cluttering frontline melee turn when standing adjacent)
        if (!inActiveFight || tgt.morale <= routThresh || dist(u, tgt) > myReach || strategy.farming) {
          push({
            slot: u.slot,
            tactic: t,
            target: tgt.slot,
            exp: 8,
            text: `${u.name}: [선견 견제] #${t} → ${tgt.name} (+8 EXP)`,
          });
          break;
        }
      }
    }
  }

  // 3) Guaranteed +8 EXP area heal / +12 support heal when farming:
  //    During active combat (or inFinish/suppressExpFarm), never let frontline melee heroes (관우/장비) skip marching/attacking to cast +8 EXP 격려!
  const allowFrontlineMoraleFarm =
    isSupport ||
    (!suppressExpFarm && (!inActiveFight || (!meleeKillHere && (u.cls === CLASS_SORCERER || minEnemyDist(s, u) > 2))));
  if (strategy.farming && needsExp(u)) {
    const areaHeals = avail.filter((t) => t >= 30 && t <= 35).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    if (areaHeals.length && allowFrontlineMoraleFarm) {
      push({ slot: u.slot, tactic: areaHeals[0], target: u.slot, exp: 8, text: `${u.name}: [선견 광역] #${areaHeals[0]} (+8 EXP)` });
    }
    const moraleHeals = avail.filter((t) => t >= 21 && t <= 23).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    for (const t of moraleHeals) {
      const candidates = inShape(TACTIC_POWER[t] | 0x80, true).filter((a) => canHeal(a, t));
      const needy = allowFrontlineMoraleFarm
        ? candidates[0]
        : candidates.find((a) => (a.flags & UnitFlag.Confused) !== 0);
      if (needy) {
        const exp = isSupport ? 12 : 8;
        push({ slot: u.slot, tactic: t, target: needy.slot, exp, text: `${u.name}: [선견 격려] #${t} → ${needy.name} (+${exp} EXP)` });
        break;
      }
    }
  }

  return out;
}

/** Builds candidate healing & non-lethal tactic-book item uses for a single unit during coordinate ascent (always includes null = conserve). */
function unitItemChoices(
  s: BattleState,
  u: BattleUnit,
  vipSlot: number = NONE,
  tmap?: TacticalMap,
  terrain?: Uint8Array | null,
  farming: boolean = false,
  inFinish: boolean = false,
): (ItemAction | null)[] {
  const out: (ItemAction | null)[] = [null];
  if ((u.flags & (UnitFlag.Confused | UnitFlag.Acted)) !== 0) return out;
  const inv = u.items;
  if (
    !inv ||
    !inv.some(
      (id) => id !== NONE && (healingItemSpec(id) !== null || (farming && !inFinish && tacticBookSpec(id) !== null)),
    )
  ) {
    return out;
  }

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS);
  const leader = s.bySlot.get(s.leader);
  const vip = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const inShape = (shape: number) => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, true).map(([x, y]) => y * s.width + x));
    return allies.filter((a) => cells.has(a.y * s.width + a.x));
  };
  const usefulOn = (t: BattleUnit, kind: number) =>
    healUseful(
      kind,
      { cls: t.cls, level: t.level, hp: t.troops } as Parameters<typeof healUseful>[1],
      t.morale,
      (t.flags & UnitFlag.Confused) !== 0,
    );
  const needsProactiveHpHeal = (a: BattleUnit) => {
    if (ratio(a) < 0.72) return true;
    if (!tmap || a.troops >= a.maxTroops * 0.92) return false;
    const inc = tmap.incomingDamageAt(a, a.x, a.y, a.y * s.width + a.x);
    return inc >= a.troops * 0.75;
  };

  // Deduplicate by itemId + target so multiple identical 콩 only generate one choice.
  const seen = new Set<string>();
  const push = (a: ItemAction) => {
    const k = `${a.itemId}:${a.target}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(a);
    }
  };

  for (let idx = 0; idx < inv.length; idx++) {
    const id = inv[idx];
    const spec = healingItemSpec(id);
    if (!spec) continue;
    const name = itemDisplayName(s, id);
    const inRange = inShape(spec.rangeShape);
    if (!inRange.length) continue;

    if (spec.area) {
      const hurt = inRange.filter((a) => (spec.kind === 1 ? needsProactiveHpHeal(a) : (a.flags & UnitFlag.Confused) !== 0 || a.morale < 50));
      const pHurt = [leader, vip].some((p) => p && hurt.some((a) => a.slot === p.slot && ratio(p) < 0.74));
      if (hurt.length >= 2 || pHurt) {
        push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: u.slot,
          text: `${u.name}: [선견 광역 도구] ${name} (${hurt.length}부대)`,
        });
      }
      continue;
    }

    // 1) 유비 & separate VIP HP/confusion recovery if in range and needed
    for (const pUnit of [leader, vip]) {
      if (pUnit && inRange.some((a) => a.slot === pUnit.slot) && usefulOn(pUnit, spec.kind)) {
        const needHp = (spec.kind & 1) !== 0 && (ratio(pUnit) < 0.78 || needsProactiveHpHeal(pUnit));
        const needCure = (spec.kind & 2) !== 0 && ((pUnit.flags & UnitFlag.Confused) !== 0 || pUnit.morale < 55);
        if (needHp || needCure) {
          const missing = Math.max(0, pUnit.maxTroops - pUnit.troops);
          const eff = needHp ? `+${Math.min(spec.baseHp, missing)} HP` : '사기·혼란 회복';
          const tag = pUnit.slot === s.leader ? '선견 유비 도구' : '선견 VIP 도구';
          push({
            slot: u.slot,
            itemIdx: idx,
            itemId: id,
            target: pUnit.slot,
            text: `${u.name}: [${tag}] ${name} → ${pUnit.name} (${eff})`,
          });
        }
      }
    }

    // 2) Lowest-HP or lethally-exposed ally (or self) — rollout decides whether spending the item beats conserving it
    if (spec.kind & 1) {
      const hurt = inRange
        .filter((a) => needsProactiveHpHeal(a) && usefulOn(a, spec.kind))
        .sort((a, b) => ratio(a) - ratio(b))[0];
      if (hurt) {
        const missing = Math.max(0, hurt.maxTroops - hurt.troops);
        push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: hurt.slot,
          text: `${u.name}: [선견 회복 도구] ${name} → ${hurt.name} (+${Math.min(spec.baseHp, missing)} HP)`,
        });
      }
    }

    // 3) Confused ally in range
    if (spec.kind & 2) {
      const conf = inRange.find((a) => (a.flags & UnitFlag.Confused) !== 0 && usefulOn(a, spec.kind));
      if (conf) {
        push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: conf.slot,
          text: `${u.name}: [선견 혼란 도구] ${name} → ${conf.name}`,
        });
      }
    }
  }

  // 4) Non-lethal offensive tactic book chip farming (0x22..0x2a: 초열서/소용돌이서/낙석서, +4..+16 EXP on idle turns)
  if (farming && !inFinish && needsExp(u) && !hasMpOverflowRisk(u) && s.enemies.length > 0) {
    const rain = WEATHER_TYPE[s.weather ?? 0] === RAIN;
    const bookEntries: { idx: number; id: number; element: 0 | 1 | 2; power: 0 | 1 | 2; rangeShape: number }[] = [];
    for (let idx = 0; idx < inv.length; idx++) {
      const id = inv[idx];
      const bSpec = tacticBookSpec(id);
      if (!bSpec) continue;
      if (bSpec.element === 0 && rain) continue;
      bookEntries.push({ idx, id, element: bSpec.element, power: bSpec.power, rangeShape: bSpec.rangeShape });
    }
    // Prefer cheapest book tier first (초열서/소용돌이서/낙석서) so rare high-tier books are conserved
    bookEntries.sort((a, b) => a.power - b.power);
    let addedBook = false;
    for (const b of bookEntries) {
      if (addedBook) break;
      const cells = new Set(rangeCells(gridField, u.x, u.y, b.rangeShape, false).map(([x, y]) => y * s.width + x));
      const validFoes = s.enemies
        .filter((e) => {
          if (e.troops <= 2) return false;
          if (s.enemies.length === 1 && ratio(e) < 0.35) return false;
          const eIdx = e.y * s.width + e.x;
          if (!cells.has(eIdx)) return false;
          const eTerr = terrain ? (terrain[eIdx] ?? 0) : 0;
          return tacticTerrainOk(b.element, eTerr);
        })
        .sort((a, b2) => b2.level - a.level || b2.troops - a.troops);
      const tgt = validFoes[0];
      if (!tgt) continue;
      const name = itemDisplayName(s, b.id);
      push({
        slot: u.slot,
        itemIdx: b.idx,
        itemId: b.id,
        target: tgt.slot,
        text: `${u.name}: [선견 병법서] ${name} → ${tgt.name}`,
      });
      addedBook = true;
    }
  }

  return out;
}

interface MoveTacticChoice {
  preMove: PreMove;
  action: TacticAction;
}

interface MoveItemChoice {
  preMove: PreMove;
  item: ItemAction;
}

/**
 * Generates Move-then-Tactic candidates (walk to a safe reachable unoccupied tile, THEN cast HP heal
 * or cure on a wounded 유비 / critical ally who was previously out of range!).
 */
function unitMoveTacticChoices(
  s: BattleState,
  u: BattleUnit,
  terrain: Uint8Array,
  tmap: TacticalMap,
  occupied: Set<number>,
): MoveTacticChoice[] {
  const out: MoveTacticChoice[] = [];
  if ((u.flags & (UnitFlag.Confused | UnitFlag.Acted)) !== 0 || hasMpOverflowRisk(u)) return out;
  const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
  const hpHeals = avail.filter((t) => t >= 24 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  if (!hpHeals.length) return out;

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS);
  const leader = s.bySlot.get(s.leader);
  const targets: BattleUnit[] = [];
  if (leader && ratio(leader) < 0.78) targets.push(leader);
  const hurtAlly = allies
    .filter((a) => a.slot !== s.leader && ratio(a) < 0.62)
    .sort((a, b) => ratio(a) - ratio(b))[0];
  if (hurtAlly) targets.push(hurtAlly);
  if (!targets.length) return out;

  const cells = reachableCells(u, s, terrain, occupied, new Set()).filter((c) => c.x !== u.x || c.y !== u.y);
  if (!cells.length) return out;

  const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
  const exp = isSupport ? 12 : 8;
  const bestHeal = hpHeals[0];
  const shape = TACTIC_POWER[bestHeal] | 0x80;

  for (const tgt of targets) {
    if (!healUseful(healKind(bestHeal), { cls: tgt.cls, level: tgt.level, hp: tgt.troops } as Parameters<typeof healUseful>[1], tgt.morale, (tgt.flags & UnitFlag.Confused) !== 0)) {
      continue;
    }
    // Skip if already in range from current cell (unitTacticChoices already covers standing cast)
    const curCells = rangeCells(gridField, u.x, u.y, shape, true);
    if (curCells.some(([x, y]) => x === tgt.x && y === tgt.y)) continue;

    let bestCell: { x: number; y: number; idx: number; score: number } | null = null;
    for (const c of cells) {
      const reach = rangeCells(gridField, c.x, c.y, shape, true);
      if (!reach.some(([x, y]) => x === tgt.x && y === tgt.y)) continue;
      const sc =
        Math.max(0, tmap.defAt(c.idx)) -
        tmap.attackersAt(c.x, c.y) * 18 -
        tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) * 1.4 +
        (RECOVERY.has(terrain[c.idx]) ? 20 : 0);
      if (!bestCell || sc > bestCell.score) bestCell = { ...c, score: sc };
    }
    if (bestCell) {
      out.push({
        preMove: { slot: u.slot, x: bestCell.x, y: bestCell.y, text: `${u.name}: 치유 위치 이동 (${bestCell.x},${bestCell.y})` },
        action: {
          slot: u.slot,
          tactic: bestHeal,
          target: tgt.slot,
          exp,
          text: `${u.name}: [이동 후 치유] (${bestCell.x},${bestCell.y}) #${bestHeal} → ${tgt.name} (+${exp} EXP)`,
        },
      });
    }
  }
  return out.slice(0, 2);
}

/**
 * Generates Move-then-Item candidates (walk to a reachable tile next to a critically wounded 유비 or
 * dying ally and feed them 콩/보리/쌀/상약!).
 */
function unitMoveItemChoices(
  s: BattleState,
  u: BattleUnit,
  terrain: Uint8Array,
  tmap: TacticalMap,
  occupied: Set<number>,
): MoveItemChoice[] {
  const out: MoveItemChoice[] = [];
  if ((u.flags & (UnitFlag.Confused | UnitFlag.Acted)) !== 0) return out;
  const inv = u.items;
  if (!inv) return out;

  let chosenIdx = -1;
  let chosenId = -1;
  let chosenSpec: ReturnType<typeof healingItemSpec> = null;
  for (let idx = 0; idx < inv.length; idx++) {
    const id = inv[idx];
    const spec = healingItemSpec(id);
    if (!spec || spec.area || (spec.kind & 1) === 0) continue;
    // Prefer pure HP cheapest tier (콩 -> 보리 -> 쌀) over rare multi-stat
    if (!chosenSpec || (spec.kind === 1 && chosenSpec.kind !== 1) || (spec.kind === chosenSpec.kind && spec.power < chosenSpec.power)) {
      chosenIdx = idx;
      chosenId = id;
      chosenSpec = spec;
    }
  }
  if (!chosenSpec || chosenIdx < 0) return out;

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS && a.slot !== u.slot);
  const leader = s.bySlot.get(s.leader);
  const targets: BattleUnit[] = [];
  if (leader && leader.slot !== u.slot && ratio(leader) < 0.7) targets.push(leader);
  const hurt = allies.filter((a) => a.slot !== s.leader && ratio(a) < 0.55).sort((a, b) => ratio(a) - ratio(b))[0];
  if (hurt) targets.push(hurt);
  if (!targets.length) return out;

  const cells = reachableCells(u, s, terrain, occupied, new Set()).filter((c) => c.x !== u.x || c.y !== u.y);
  if (!cells.length) return out;
  const name = itemDisplayName(s, chosenId);

  for (const tgt of targets) {
    if (!healUseful(chosenSpec.kind, { cls: tgt.cls, level: tgt.level, hp: tgt.troops } as Parameters<typeof healUseful>[1], tgt.morale, (tgt.flags & UnitFlag.Confused) !== 0)) {
      continue;
    }
    const curCells = rangeCells(gridField, u.x, u.y, chosenSpec.rangeShape, true);
    if (curCells.some(([x, y]) => x === tgt.x && y === tgt.y)) continue;

    let bestCell: { x: number; y: number; idx: number; score: number } | null = null;
    for (const c of cells) {
      const reach = rangeCells(gridField, c.x, c.y, chosenSpec.rangeShape, true);
      if (!reach.some(([x, y]) => x === tgt.x && y === tgt.y)) continue;
      const sc = Math.max(0, tmap.defAt(c.idx)) - tmap.attackersAt(c.x, c.y) * 18 - tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) * 1.4;
      if (!bestCell || sc > bestCell.score) bestCell = { ...c, score: sc };
    }
    if (bestCell) {
      out.push({
        preMove: { slot: u.slot, x: bestCell.x, y: bestCell.y, text: `${u.name}: 도구 전달 이동 (${bestCell.x},${bestCell.y})` },
        item: {
          slot: u.slot,
          itemIdx: chosenIdx,
          itemId: chosenId,
          target: tgt.slot,
          text: `${u.name}: [이동 후 도구] (${bestCell.x},${bestCell.y}) ${name} → ${tgt.name}`,
        },
      });
    }
  }
  return out.slice(0, 2);
}

/**
 * Picks the best single enemy to focus-kill piecemeal (각개격파):
 * - Prefers mobile enemies first when mixed with sleeping WAIT/HOLD garrison.
 * - Prefers enemies isolated far from the rest of the enemy pack and reachable by our squad.
 */
function pickIsolatedVanguard(s: BattleState, victorySlot: number, avoidBoss: boolean): BattleUnit | null {
  if (!s.enemies.length || !s.ours.length) return null;
  const mobile = s.enemies.filter((e) => !isSleepingEnemy(e));
  let pool = mobile.length > 0 ? mobile : s.enemies;
  if (avoidBoss) {
    const nonBoss = pool.filter((e) => e.slot !== victorySlot);
    if (nonBoss.length > 0) pool = nonBoss;
  }
  const cx = s.ours.reduce((a, u) => a + u.x, 0) / s.ours.length;
  const cy = s.ours.reduce((a, u) => a + u.y, 0) / s.ours.length;
  const ourCenter = { x: cx, y: cy };

  let best: BattleUnit | null = null;
  let bestScore = -Infinity;
  for (const e of pool) {
    let minOtherEnemy = 10;
    let closeBuddies = 0;
    for (const o of s.enemies) {
      if (o.slot === e.slot) continue;
      const d = dist(e, o);
      if (d < minOtherEnemy) minOtherEnemy = d;
      if (d <= 3) closeBuddies++;
    }
    const ourDist = dist(ourCenter, e);
    const casterBonus = e.cls === CLASS_SORCERER && e.mp >= 4 ? 14 : 0;
    const score =
      Math.min(minOtherEnemy, 6) * 8 -
      closeBuddies * 7 -
      ourDist * 4.5 +
      (1 - ratio(e)) * 24 +
      casterBonus;
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return best;
}

/** Builds 6..16 diverse individual order choices for a single unit during coordinate ascent. */
function unitOrderChoices(
  s: BattleState,
  u: BattleUnit,
  terrain: Uint8Array,
  tmap: TacticalMap,
  current: Order,
  occupied: Set<number>,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
  inFinish: boolean = false,
  farming: boolean = true,
  vipSlot: number = NONE,
  exitDistMap: Int16Array | null = null,
  exitTarget: { x: number; y: number } | null = null,
  cmdDistMap: Int16Array | null = null,
): Order[] {
  const choices: Order[] = [];
  const seen = new Set<string>();
  const add = (o: Order) => {
    const k = `${o.mode}:${o.target}:${o.tx},${o.ty}`;
    if (!seen.has(k)) {
      seen.add(k);
      choices.push(o);
    }
  };

  add(current);
  if (hasMpOverflowRisk(u)) return choices;

  const emptyClaimed = new Set<number>();
  const cells = reachableCells(u, s, terrain, occupied, emptyClaimed);

  const combatCrisis = isCombatCrisis(s.ours.length, s.enemies.length);

  // 0) Exit objective choices (always on escape-only stages, AND as emergency fallback in inFinish or squad crisis on dual-victory stages!)
  if ((stageIntel?.preferredVictory === 'exit' || inFinish || combatCrisis) && stageIntel && stageIntel.exits.length > 0) {
    const ex = stageIntel.exits[0];
    const isRunner = ex.officer === u.officer || (ex.officer === 0x400 && u.slot === s.leader);
    const cx = exitTarget ? exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const cy = exitTarget ? exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const exitCostAt = (x: number, y: number, idx: number) => {
      if (exitDistMap && exitDistMap[idx] < EXIT_UNREACHABLE) return exitDistMap[idx];
      return dist({ x, y }, { x: cx, y: cy });
    };
    const runnerUnreachable = Boolean(exitDistMap && exitDistMap[u.y * s.width + u.x] >= EXIT_UNREACHABLE);
    if (isRunner && cells.length && !runnerUnreachable) {
      const exitBest = cells
        .slice()
        .sort(
          (a, b) =>
            (isInExitZone(stageIntel, u.officer, b.x, b.y) ? 1 : 0) -
              (isInExitZone(stageIntel, u.officer, a.x, a.y) ? 1 : 0) ||
            exitCostAt(a.x, a.y, a.idx) - exitCostAt(b.x, b.y, b.idx) ||
            tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y),
        )[0];
      if (exitBest) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: exitBest.x,
          ty: exitBest.y,
          text: `${u.name}: ${stageIntel.preferredVictory !== 'exit' ? '비상 탈출 이동' : '탈출 지점 신속 이동'} (${exitBest.x},${exitBest.y})`,
        });
        add({
          slot: u.slot,
          mode: MODE_MOVE,
          target: NONE,
          tx: exitBest.x,
          ty: exitBest.y,
          text: `${u.name}: 탈출 지점 교전 이동 (${exitBest.x},${exitBest.y})`,
        });
      }
      // Also emit direct native pathfinding toward (cx, cy) so MAIN.EXE floodMove routes cleanly around obstacles.
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: cx,
        ty: cy,
        text: `${u.name}: ${stageIntel.preferredVictory !== 'exit' ? '비상 탈출 직행' : '탈출 지점 직행'} (${cx},${cy})`,
      });
    } else if (stageIntel.preferredVictory === 'exit' && cells.length) {
      const escortRetreat = cells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          -exitCostAt(x.x, x.y, x.idx) * 12 -
          tmap.attackersAt(x.x, x.y) * 20 +
          Math.max(0, tmap.defAt(x.idx)) * 1.4;
        return sc(c) > sc(best) ? c : best;
      });
      if (escortRetreat.x !== u.x || escortRetreat.y !== u.y) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: escortRetreat.x,
          ty: escortRetreat.y,
          text: `${u.name}: 탈출 동반 철수 (${escortRetreat.x},${escortRetreat.y})`,
        });
      }
    }
  }

  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
  const isProtected = u.slot === s.leader || u.slot === vipSlot;
  const mixedAggro = tmap.hasMobileEnemies && tmap.hasSleepingEnemies;
  const imminentReinforce = Boolean(hasImminentTurnAmbush(stageIntel, s.turn, 5));
  const isolateSleeping = !inFinish && (mixedAggro || imminentReinforce);

  const commander = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  const finishFighterCrunch =
    inFinish &&
    !isProtected &&
    !isSupport &&
    (remaining <= 6 || Boolean(commander && dist(u, commander) > Math.max(1, classReach(u.cls))));
  const nonBossAll = s.enemies.filter((e) => e.slot !== victorySlot);
  const sweepFirst = farming && !inFinish && nonBossAll.length >= 1;

  // Duel & Special Adjacency Event (persuasion/defection) awareness:
  // - If `u` is the actor for a READY duel/adjEvent, offer an explicit adjacent trigger candidate
  //   (sorted by survival/incoming damage — never dive a wounded duelist into a lethal 4-enemy pack!).
  // - If `u` is the actor for a DEFERRED duel/adjEvent (boss/ending event while other enemies remain),
  //   avoid stepping orthogonally adjacent prematurely!
  // - If `u` is NOT the actor for an active duel/adjEvent, avoid killing/focusing that rival!
  const deferredRivalsForMe: BattleUnit[] = [];
  const protectedDuelRivals = new Set<number>();
  let hasProtectedUnlockRival = false;
  const registerEvent = (
    ev: { actorOfficer: number; enemyOfficer: number; endsBattle?: boolean; removesCount?: number; routsOfficers?: number[]; unlocksMap?: boolean },
    label: string,
  ) => {
    const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
    if (!rival) return;
    const isMe = ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer;
    const deferred = isEventDeferred(ev, s, victorySlot, inFinish, farming, isolateSleeping);
    if (isMe && !deferred) {
      const endsNow = isBattleEndingEvent(ev, s, victorySlot);
      const safeAdjPool = cells.filter(
        (c) =>
          dist(c, rival) === 1 &&
          (inFinish || ev.unlocksMap || endsNow || tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.85),
      );
      const adj = safeAdjPool.sort(
        (a, b) =>
          tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx) ||
          Math.max(0, tmap.defAt(b.idx)) - Math.max(0, tmap.defAt(a.idx)),
      )[0];
      if (adj) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: adj.x,
          ty: adj.y,
          text: `${u.name}: ${label} 인접 돌입 (${adj.x},${adj.y})`,
        });
      } else {
        const enemiesNearRival = s.enemies.filter((e) => e.slot !== rival.slot && dist(e, rival) <= 3).length;
        const unsafeSoloDive =
          !inFinish && !ev.unlocksMap && (ratio(u) < 0.62 || (enemiesNearRival >= 3 && ratio(u) < 0.85));
        if (!unsafeSoloDive) {
          // Side-grunt-immune MODE_MOVE_ONLY sprint toward the duel rival so MAIN.EXE doesn't get distracted!
          const curDist = dist(u, rival);
          const closerCells = cells.filter((c) => dist(c, rival) < curDist);
          const safeCloser =
            inFinish || ev.unlocksMap
              ? closerCells
              : closerCells.filter(
                  (c) =>
                    tmap.attackersAt(c.x, c.y) <= 2 &&
                    tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
                );
          const marchStep = (safeCloser.length ? safeCloser : inFinish || ev.unlocksMap ? closerCells : []).sort(
            (a, b) =>
              dist(a, rival) - dist(b, rival) ||
              tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx),
          )[0];
          if (marchStep) {
            add({
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: marchStep.x,
              ty: marchStep.y,
              text: `${u.name}: ${label} 돌파 이동 (${marchStep.x},${marchStep.y})`,
            });
          }
          add({
            slot: u.slot,
            mode: MODE_MOVE,
            target: rival.slot,
            tx: rival.x,
            ty: rival.y,
            text: `${u.name}: ${label} 접근 → ${rival.name}`,
          });
        }
      }
    } else if (isMe && deferred) {
      deferredRivalsForMe.push(rival);
    } else if (!isMe) {
      protectedDuelRivals.add(rival.slot);
      if (ev.unlocksMap) hasProtectedUnlockRival = true;
    }
  };
  for (const d of stageIntel?.duels ?? []) registerEvent(d, '일기토');
  for (const ev of stageIntel?.adjEvents ?? []) registerEvent(ev, '특수 인접');
  const avoidDeferredDuel = (x: number, y: number) =>
    deferredRivalsForMe.some((r) => Math.abs(x - r.x) + Math.abs(y - r.y) === 1);

  // Treasure pickup candidate for eligible units when turns remain
  if (!inFinish && stageIntel?.treasures?.length && ratio(u) >= 0.55) {
    for (const tr of stageIntel.treasures) {
      if (tr.officer !== 0x400 && tr.officer !== u.officer) continue;
      const tcx = Math.floor((tr.x1 + tr.x2) / 2);
      const tcy = Math.floor((tr.y1 + tr.y2) / 2);
      if (dist(u, { x: tcx, y: tcy }) > 14) continue;
      const bestStep = cells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          (isInTreasureZone(stageIntel, u.officer, x.x, x.y) ? 400 : 0) -
          dist(x, { x: tcx, y: tcy }) * 14 -
          tmap.attackersAt(x.x, x.y) * 8;
        return sc(c) > sc(best) ? c : best;
      });
      if (bestStep.x !== u.x || bestStep.y !== u.y) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: bestStep.x,
          ty: bestStep.y,
          text: `${u.name}: 보물 회수 이동 (${bestStep.x},${bestStep.y})`,
        });
      }
    }
  }

  // If sweeping non-boss enemies and standing in range of a wounded enemy commander, offer a MODE_MOVE_ONLY
  // disengage toward remaining non-boss enemies so we don't accidentally kill the boss via counterattack/tactic!
  if (sweepFirst && commander && ratio(commander) < 0.55 && dist(u, commander) <= Math.max(2, classReach(u.cls))) {
    const nbTarget = nonBossAll.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
    const stepAway = cells
      .filter((c) => dist(c, commander) > Math.max(2, classReach(u.cls)) && !avoidDeferredDuel(c.x, c.y))
      .sort((a, b) => dist(a, nbTarget) - dist(b, nbTarget) + (tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y)) * 2)[0];
    if (stepAway) {
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: stepAway.x,
        ty: stepAway.y,
        text: `${u.name}: 보스 보존 이동 (${stepAway.x},${stepAway.y})`,
      });
    }
  }

  // During inFinish, emit a side-grunt-immune breakthrough march (MODE_MOVE_ONLY along walkable cmdDistMap)
  // or direct corridor-blocker strike so MAIN.EXE's evaluateCell (+70 side grunt phys > +30 approach) never stalls the boss rush!
  if (inFinish && commander && !isSupport && (!isProtected || ratio(u) >= 0.45)) {
    const march = pickBossMarchOrder(u, commander, s, terrain, occupied, new Set<number>(), cmdDistMap, '보스 집중 돌파');
    add(march);
  }

  // Active healer & band escort movement candidates:
  // Prevents 수송대/군악대 from camping 12 tiles away while 유비 or fighters are wounded or advancing!
  if ((u.cls === CLASS_SUPPLY || (u.cls !== CLASS_BAND && canCastHpHeal(u, s.learnTable))) && u.mp >= 4) {
    const hurtTgt = findPriorityWoundedAlly(s, vipSlot, u.slot);
    if (hurtTgt && dist(u, hurtTgt) > 2) {
      const healStep = pickSafeSupportStep(u, hurtTgt, s, terrain, occupied, emptyClaimed, tmap);
      if (healStep) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: healStep.x,
          ty: healStep.y,
          text: `${u.name}: 치유 합류 이동 (${healStep.x},${healStep.y})`,
        });
      }
    }
  }
  if (u.cls === CLASS_BAND) {
    const centroid = squadRearCentroid(s, u.slot);
    if (centroid && dist(u, centroid) > 3) {
      const bandStep = pickSafeSupportStep(u, centroid, s, terrain, occupied, emptyClaimed, tmap);
      if (bandStep) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: bandStep.x,
          ty: bandStep.y,
          text: `${u.name}: 군악대 합류 이동 (${bandStep.x},${bandStep.y})`,
        });
      }
    }
  }

  if (!finishFighterCrunch) {
    add({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 현위치 사수 대기` });
    if (!isProtected) {
      add({ slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 사정거리 진입 대기` });
    }
  }
  const bossCloserThanNonBoss =
    sweepFirst &&
    Boolean(commander) &&
    nonBossAll.length > 0 &&
    dist(u, commander!) <= Math.min(...nonBossAll.map((e) => dist(u, e)));
  const nearestFoe = s.enemies.length
    ? s.enemies.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a))
    : undefined;
  const nearestIsProtectedDuelRival =
    Boolean(nearestFoe && protectedDuelRivals.has(nearestFoe.slot)) &&
    (!inFinish || hasProtectedUnlockRival);
  const blockNearestAttack =
    deferredRivalsForMe.length > 0 ||
    bossCloserThanNonBoss ||
    nearestIsProtectedDuelRival ||
    (isProtected && ratio(u) < 0.72);
  if ((!isSupport || inFinish) && !blockNearestAttack) {
    add({ slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 가까운 적 교전` });
  }

  const mobilePool = s.enemies.filter((e) => !isSleepingEnemy(e));
  const basePool = isolateSleeping && mobilePool.length > 0 ? mobilePool : s.enemies;
  const nonBossBase = basePool.filter((e) => e.slot !== victorySlot);
  const activePool = sweepFirst && nonBossBase.length > 0 ? nonBossBase : basePool;
  const isolatedVanguard = pickIsolatedVanguard(s, victorySlot, sweepFirst || !inFinish);
  const sortedByDanger = activePool
    .slice()
    .sort(
      (a, b) =>
        (b.cls === CLASS_SORCERER && b.mp >= 4 ? 1 : 0) - (a.cls === CLASS_SORCERER && a.mp >= 4 ? 1 : 0) ||
        dist(u, a) - dist(u, b),
    );
  const weakest = activePool.reduce((a, e) => (ratio(e) + dist(u, e) * 0.08 < ratio(a) + dist(u, a) * 0.08 ? e : a));
  const nonBossWeakest = activePool
    .filter((e) => e.slot !== victorySlot)
    .sort((a, b) => ratio(a) + dist(u, a) * 0.08 - (ratio(b) + dist(u, b) * 0.08))[0];
  const bossBlocker = commander
    ? s.enemies
        .filter((e) => e.slot !== commander.slot && dist(e, commander) <= 2)
        .sort((a, b) => dist(u, a) - dist(u, b) || ratio(a) - ratio(b))[0]
    : undefined;
  const crisisBossKill = Boolean(commander && !protectedDuelRivals.has(commander.slot) && ratio(commander) <= 0.15);
  const focusList =
    isSupport && !inFinish
      ? []
      : inFinish
        ? [commander, bossBlocker, weakest, sortedByDanger[0]]
        : sweepFirst || isolateSleeping
          ? crisisBossKill
            ? [isolatedVanguard, sortedByDanger[0], nonBossWeakest, weakest, commander]
            : [isolatedVanguard, sortedByDanger[0], nonBossWeakest, weakest]
          : [isolatedVanguard, sortedByDanger[0], weakest, nonBossWeakest, commander];
  for (const foe of focusList) {
    if (!foe) continue;
    if (sweepFirst && foe.slot === victorySlot && !crisisBossKill) continue;
    if (protectedDuelRivals.has(foe.slot) && !finishFighterCrunch) continue;
    add({
      slot: u.slot,
      mode: MODE_MOVE,
      target: foe.slot,
      tx: foe.x,
      ty: foe.y,
      text: `${u.name}: ${foe.name} 집중 공격`,
    });
  }

  const avoidExitTrap =
    !inFinish && stageIntel?.preferredVictory === 'combat-team-exp' && stageIntel.exits.length > 0
      ? (x: number, y: number) => isInExitZone(stageIntel, u.officer, x, y)
      : () => false;
  const leader = s.bySlot.get(s.leader);
  const hasNonProtectedAlly = s.ours.some((a) => a.slot !== s.leader && a.slot !== vipSlot);
  const avoidAmbush =
    stageIntel?.ambushes?.length &&
    ((isProtected && hasNonProtectedAlly) || (!inFinish && ((leader && ratio(leader) < 0.75) || tmap.hasMobileEnemies)))
      ? (x: number, y: number) => isInAmbushZone(stageIntel, u.officer, x, y)
      : () => false;

  const myReach = classReach(u.cls);
  const closest = activePool.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
  const curDist = dist(u, closest);

  // 1) Guaranteed 1-hit physical kill candidate (0 MP, zero counterattack, full kill EXP — prefer over wasting tactics!)
  if (!isSupport && myReach > 0) {
    let bestKill: { c: { x: number; y: number; idx: number }; foe: BattleUnit; score: number } | null = null;
    for (const c of cells) {
      if (avoidExitTrap(c.x, c.y) || avoidAmbush(c.x, c.y) || avoidDeferredDuel(c.x, c.y)) continue;
      if (isolateSleeping && tmap.sleepingAttackersAt(c.x, c.y) > 0) continue;
      const foe = findGuaranteedPhysicalKill(s, u, c.x, c.y, terrain);
      if (!foe) continue;
      if (sweepFirst && foe.slot === victorySlot) continue;
      if (protectedDuelRivals.has(foe.slot)) continue;
      if (isolateSleeping && isSleepingEnemy(foe)) continue;
      const def = Math.max(0, tmap.defAt(c.idx));
      const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
      const atk = tmap.attackersAt(c.x, c.y);
      const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
      const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
      const sc =
        (foe.slot === victorySlot && inFinish ? 120 : 0) +
        (foe.cls === CLASS_SORCERER ? 65 : 0) +
        foe.level * 2 +
        def * 0.8 +
        clsAff * 0.6 -
        atk * 14 -
        haz * 1.2 -
        (inc >= u.troops ? 90 : inc * 0.04);
      if (!bestKill || sc > bestKill.score) bestKill = { c, foe, score: sc };
    }
    if (bestKill) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: bestKill.foe.slot,
        tx: bestKill.c.x,
        ty: bestKill.c.y,
        text: `${u.name}: 근접 마무리 처치 (${bestKill.c.x},${bestKill.c.y}) → ${bestKill.foe.name}`,
      });
    }
  }

  // 2) Offensive tactic firing positions (element-agnostic: 화계/수계/낙석 + native AoE multi-hit '+' cluster!)
  //    Positions the caster on high-DEF/safe ground within tactic range of an enemy standing on matching terrain!
  if (!isSupport && (u.flags & (UnitFlag.Confused | UnitFlag.Acted)) === 0) {
    const availOff = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).filter(
      (t) => t <= 14,
    );
    if (availOff.length > 0) {
      const gridField = { width: s.width, height: s.height } as Field;
      const rain = WEATHER_TYPE[s.weather ?? 0] === RAIN;
      let bestTac: { c: { x: number; y: number; idx: number }; foe: BattleUnit; elem: number; score: number } | null = null;
      let secondTac: { c: { x: number; y: number; idx: number }; foe: BattleUnit; elem: number; score: number } | null = null;
      let bestAoe: { c: { x: number; y: number; idx: number }; foe: BattleUnit; elem: number; hits: number; score: number } | null = null;
      for (const c of cells) {
        if (avoidExitTrap(c.x, c.y) || avoidAmbush(c.x, c.y) || avoidDeferredDuel(c.x, c.y)) continue;
        const sleepAtk = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) : 0;
        if (sleepAtk > 0) continue;
        // Skip recommending tactic firing from a cell where we already have a guaranteed 0-MP physical kill
        const physKill = findGuaranteedPhysicalKill(s, u, c.x, c.y, terrain);
        const def = Math.max(0, tmap.defAt(c.idx));
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const atk = tmap.attackersAt(c.x, c.y);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        let cellBestFoe: BattleUnit | null = null;
        let cellBestElem = 0;
        let cellBestVal = 0;
        let cellAoeFoe: BattleUnit | null = null;
        let cellAoeElem = 0;
        let cellAoeHits = 0;
        let cellAoeVal = 0;
        for (const t of availOff) {
          const elem = Math.trunc(t / 5);
          if (elem === 0 && rain) continue;
          const isAoe = t % 5 >= 3;
          const pw = TACTIC_POWER[t];
          const reachSet = new Set(rangeCells(gridField, c.x, c.y, pw | 0x80, false).map(([rx, ry]) => ry * s.width + rx));
          for (const foe of activePool) {
            if (physKill && foe.slot === physKill.slot && !isAoe) continue;
            if (sweepFirst && foe.slot === victorySlot) continue;
            if (protectedDuelRivals.has(foe.slot)) continue;
            const fIdx = foe.y * s.width + foe.x;
            if (!reachSet.has(fIdx)) continue;
            const fTerr = terrain[fIdx];
            if (!tacticTerrainOk(elem, fTerr)) continue;
            let est = (pw * 4 + elem + 2) * 100 + u.intel * 2 - foe.intel;
            if (resistsTactics(foe.cls)) est = Math.trunc(est / 2);
            if ((elem === 0 && fTerr === TERRAIN_FOREST) || (elem === 1 && rain)) est = Math.trunc(est * 1.25);
            const effDmg = Math.min(Math.max(40, est), foe.troops);
            // Count native '+' cross splash targets when tactic is AoE (대초열/대화룡/대탁류/대해일/대산사태/대산붕)
            let splashCount = 0;
            let unsafeSplash = false;
            if (isAoe) {
              for (const other of s.enemies) {
                if (other.slot === foe.slot || dist(other, foe) !== 1) continue;
                const oTerr = terrain[other.y * s.width + other.x];
                if (!tacticTerrainOk(elem, oTerr)) continue;
                if (protectedDuelRivals.has(other.slot) || (sweepFirst && other.slot === victorySlot)) {
                  unsafeSplash = true;
                  break;
                }
                splashCount++;
              }
              if (unsafeSplash) continue;
            }
            // Element-agnostic tactical value: damage + multi-hit EXP + kill bonus + ranged no-counter + DEF-bypass - MP cost
            const rangedNoCounter = dist(c, foe) > myReach ? 16 : 0;
            const defBypass = tmap.defAt(fIdx) >= 20 ? 12 : 0;
            const tacKill = effDmg >= foe.troops ? 26 : 0;
            const multiHitBonus = splashCount > 0 ? splashCount * 55 : 0;
            const val =
              effDmg * 0.22 * (1 + splashCount * 0.8) +
              multiHitBonus +
              rangedNoCounter +
              defBypass +
              tacKill +
              (foe.slot === victorySlot && inFinish ? 60 : 0) -
              TACTIC_MP[t] * 0.8;
            if (val > cellBestVal) {
              cellBestVal = val;
              cellBestFoe = foe;
              cellBestElem = elem;
            }
            if (isAoe && splashCount >= 1 && val > cellAoeVal) {
              cellAoeVal = val;
              cellAoeFoe = foe;
              cellAoeElem = elem;
              cellAoeHits = 1 + splashCount;
            }
          }
        }
        if (cellBestFoe) {
          const sc = cellBestVal + def * 1.1 + clsAff * 0.8 - atk * 14 - haz * 1.5;
          if (!bestTac || sc > bestTac.score) {
            secondTac = bestTac;
            bestTac = { c, foe: cellBestFoe, elem: cellBestElem, score: sc };
          } else if (!secondTac || sc > secondTac.score) {
            secondTac = { c, foe: cellBestFoe, elem: cellBestElem, score: sc };
          }
        }
        if (cellAoeFoe) {
          const scAoe = cellAoeVal + def * 1.1 + clsAff * 0.8 - atk * 14 - haz * 1.5;
          if (!bestAoe || scAoe > bestAoe.score) {
            bestAoe = { c, foe: cellAoeFoe, elem: cellAoeElem, hits: cellAoeHits, score: scAoe };
          }
        }
      }
      if (bestAoe) {
        const elemTag = bestAoe.elem === 1 ? '수계' : bestAoe.elem === 0 ? '화계' : '낙석';
        add({
          slot: u.slot,
          mode: MODE_MOVE,
          target: bestAoe.foe.slot,
          tx: bestAoe.c.x,
          ty: bestAoe.c.y,
          text: `${u.name}: ${elemTag} 광역 다중 책략 (${bestAoe.hits}부대) → ${bestAoe.foe.name}`,
        });
      }
      for (const pick of [bestTac, secondTac]) {
        if (!pick) continue;
        const elemTag = pick.elem === 1 ? '수계' : pick.elem === 0 ? '화계' : '낙석';
        add({
          slot: u.slot,
          mode: MODE_MOVE,
          target: pick.foe.slot,
          tx: pick.c.x,
          ty: pick.c.y,
          text: `${u.name}: ${elemTag} 책략 사격 (${pick.c.x},${pick.c.y}) → ${pick.foe.name}`,
        });
      }
    }
  }

  // 3) Class-exclusive terrain stronghold positioning:
  //    - MoveType 3 (산적·무도가·맹수계): claim +30% mountain ridge (impassable to all other move types)
  //    - MoveType 0 (보병·궁병·책사계) vs enemy cavalry (MoveType 1): claim +20% forest (impassable to cavalry)
  const myMt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  if (!inFinish && myMt === 3) {
    const mtnCells = cells
      .filter((c) => terrain[c.idx] === 2 && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y))
      .map((c) => {
        const dFront = dist(c, closest);
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 65 : 0;
        const atk = tmap.attackersAt(c.x, c.y);
        const canHit = myReach > 0 && minEnemyDist(s, c) <= myReach;
        const sc = (canHit ? 42 : 0) + (curDist - dFront) * 6 + 38 - atk * 6 - sleepPen;
        return { c, sc };
      })
      .sort((a, b) => b.sc - a.sc);
    if (mtnCells[0]) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: NONE,
        tx: mtnCells[0].c.x,
        ty: mtnCells[0].c.y,
        text: `${u.name}: 산지 거점 교전 (${mtnCells[0].c.x},${mtnCells[0].c.y}, 방어+30%)`,
      });
    }
  } else if (!inFinish && myMt === 0 && !isSupport && activePool.some((e) => (CLASS_MOVE_TYPE[e.cls] ?? 0) === 1)) {
    const forestCells = cells
      .filter((c) => terrain[c.idx] === TERRAIN_FOREST && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y))
      .map((c) => {
        const dFront = dist(c, closest);
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 65 : 0;
        const atk = tmap.attackersAt(c.x, c.y);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const canHit = myReach > 0 && minEnemyDist(s, c) <= myReach;
        const sc = (canHit ? 34 : 0) + (curDist - dFront) * 5 + 24 - atk * 8 - haz * 1.4 - sleepPen;
        return { c, sc };
      })
      .sort((a, b) => b.sc - a.sc);
    if (forestCells[0]) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: NONE,
        tx: forestCells[0].c.x,
        ty: forestCells[0].c.y,
        text: `${u.name}: 숲 거점 교전 (${forestCells[0].c.x},${forestCells[0].c.y}, 방어+20%)`,
      });
    }
  }

  // 3b) Counterattack EXP stronghold (CLASS_ATTACK_TYPE === 0 melee counter-capable fighters during safe farming):
  //     Hold a high-DEF tile in range of 1..2 melee foes so enemy-phase counterattacks generate +4..+8 extra EXP safely!
  if (
    farming &&
    !inFinish &&
    !isSupport &&
    !isProtected &&
    CLASS_ATTACK_TYPE[u.cls] === 0 &&
    needsExp(u) &&
    ratio(u) >= 0.72
  ) {
    const counterCell = cells
      .filter((c) => {
        if (avoidExitTrap(c.x, c.y) || avoidAmbush(c.x, c.y) || avoidDeferredDuel(c.x, c.y)) return false;
        if (isolateSleeping && tmap.sleepingAttackersAt(c.x, c.y) > 0) return false;
        const atk = tmap.attackersAt(c.x, c.y);
        if (atk < 1 || atk > 2) return false;
        if (tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) > 0) return false;
        if (tmap.incomingDamageAt(u, c.x, c.y, c.idx) >= u.troops * 0.42) return false;
        const def = Math.max(0, tmap.defAt(c.idx));
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        if (def < 15 && clsAff < 10) return false;
        return activePool.some(
          (e) =>
            !protectedDuelRivals.has(e.slot) &&
            !(sweepFirst && e.slot === victorySlot) &&
            classReach(e.cls) === 1 &&
            dist(c, e) <= (CLASS_MOVE[e.cls] ?? 4) + 1,
        );
      })
      .sort(
        (a, b) =>
          Math.max(0, tmap.defAt(b.idx)) +
          classTerrainBonus(u.cls, terrain[b.idx]) -
          (Math.max(0, tmap.defAt(a.idx)) + classTerrainBonus(u.cls, terrain[a.idx])) ||
          tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx),
      )[0];
    if (counterCell) {
      const def = Math.max(0, tmap.defAt(counterCell.idx));
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: counterCell.x,
        ty: counterCell.y,
        text: `${u.name}: 반격 거점 선점 (${counterCell.x},${counterCell.y}, 방어+${def}%)`,
      });
    }
  }

  // During inFinish, always offer top boss-closing attack positions so fighters surround and strike the boss directly!
  if (inFinish && commander && (!isSupport || ratio(u) >= 0.6)) {
    const curCmdDist = dist(u, commander);
    const bossCells = cells
      .filter((c) => (c.x !== u.x || c.y !== u.y) && !avoidAmbush(c.x, c.y) && dist(c, commander) <= curCmdDist)
      .map((c) => {
        const dCmd = dist(c, commander);
        const canHitBoss = myReach > 0 && dCmd <= myReach;
        const def = Math.max(0, tmap.defAt(c.idx));
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const atk = tmap.attackersAt(c.x, c.y);
        const score = (canHitBoss ? 48 : 0) + (curCmdDist - dCmd) * 14 + def * 0.6 + clsAff * 0.4 - haz * 0.8 - atk * 4;
        return { c, score, def };
      })
      .sort((a, b) => b.score - a.score);
    for (const pick of bossCells.slice(0, 2)) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: commander.slot,
        tx: pick.c.x,
        ty: pick.c.y,
        text: `${u.name}: 보스 포위 교전 (${pick.c.x},${pick.c.y}, 방어+${pick.def}%)`,
      });
    }
  }

  if (!isSupport || inFinish) {
    const attackScored = cells
      .filter((c) => (c.x !== u.x || c.y !== u.y) && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y) && !avoidDeferredDuel(c.x, c.y))
      .map((c) => {
        const def = Math.max(0, tmap.defAt(c.idx));
        const tAdv = tmap.terrainAdvantageAt(c.x, c.y, c.idx);
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const atk = tmap.attackersAt(c.x, c.y);
        const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
        const lethalPen = inc >= u.troops ? 85 : inc >= u.troops * 0.72 ? 32 : 0;
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 65 : 0;
        const ed = minEnemyDist(s, c);
        const canHit = myReach > 0 && ed <= myReach;
        const score =
          tAdv * 1.15 +
          clsAff * 0.9 +
          (canHit ? 14 : 0) +
          (curDist - dist(c, closest)) * 3.0 -
          haz * 1.3 -
          atk * 9 -
          lethalPen -
          sleepPen;
        return { c, score, def, haz, atk };
      })
      .sort((a, b) => b.score - a.score);

    for (const pick of attackScored.slice(0, finishFighterCrunch ? 1 : 2)) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: NONE,
        tx: pick.c.x,
        ty: pick.c.y,
        text: `${u.name}: 선견 지형 교전 (${pick.c.x},${pick.c.y}, 방어+${pick.def}%)`,
      });
    }
  }

  if (!finishFighterCrunch) {
    const otherAllies = s.ours.filter((a) => a.slot !== u.slot);
    const curInc = tmap.incomingDamageAt(u, u.x, u.y, u.y * s.width + u.x);
    const needsRetreat = isProtected || isSupport || ratio(u) < 0.65 || curInc >= u.troops * 0.72;
    const healers = otherAllies.filter(
      (a) =>
        a.cls === CLASS_SUPPLY ||
        a.cls === CLASS_BAND ||
        a.cls === CLASS_SORCERER ||
        (a.items?.some((id) => id !== NONE && healingItemSpec(id) !== null) ?? false),
    );
    const exitZoneSafe = stageIntel?.exits.length ? stageIntel.exits[0] : null;
    const isExitRunnerSafe = Boolean(
      exitZoneSafe && (exitZoneSafe.officer === u.officer || (exitZoneSafe.officer === 0x400 && u.slot === s.leader)),
    );
    const curExitCostSafe =
      isExitRunnerSafe && exitDistMap && exitDistMap[u.y * s.width + u.x] < EXIT_UNREACHABLE
        ? exitDistMap[u.y * s.width + u.x]
        : null;
    const safeScored = cells
      .filter((c) => (c.x !== u.x || c.y !== u.y) && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y) && !avoidDeferredDuel(c.x, c.y))
      .map((c) => {
        const def = Math.max(0, tmap.defAt(c.idx));
        const tAdv = tmap.terrainAdvantageAt(c.x, c.y, c.idx);
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const atk = tmap.attackersAt(c.x, c.y);
        const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 70 : 0;
        const ed = minEnemyDist(s, c);
        // Prevent leader/VIP from trapping themselves in a map corner with zero escape paths,
        // and keep retreating fighters cohesive with allies/healers instead of scattering to opposite corners!
        const isEdgeX = c.x === 0 || c.x === s.width - 1;
        const isEdgeY = c.y === 0 || c.y === s.height - 1;
        const cornerPen = isProtected && ed <= 6 ? (isEdgeX && isEdgeY ? 26 : isEdgeX || isEdgeY ? 10 : 0) : 0;
        const nearestAllyD = otherAllies.length ? Math.min(...otherAllies.map((a) => dist(c, a))) : 0;
        const cohesion = otherAllies.length ? (nearestAllyD <= 3 ? 12 : -(nearestAllyD - 3) * 5) : 0;
        const healerBonus =
          needsRetreat && healers.length
            ? Math.max(0, 16 - Math.min(...healers.map((h) => dist(c, h))) * 4)
            : 0;
        const exitBias =
          curExitCostSafe !== null && exitDistMap && exitDistMap[c.idx] < EXIT_UNREACHABLE
            ? (curExitCostSafe - exitDistMap[c.idx]) * 4.5
            : 0;
        const incPen = inc >= u.troops ? 95 : (inc / Math.max(1, u.troops)) * 55;
        const score =
          (atk === 0 ? 36 : -atk * 22) +
          (haz === 0 ? 18 : -haz * 1.6) -
          incPen +
          tAdv * 1.05 +
          clsAff * 0.7 +
          (RECOVERY.has(terrain[c.idx]) && needsRetreat ? 28 : 0) +
          healerBonus +
          exitBias -
          sleepPen -
          cornerPen +
          cohesion +
          (needsRetreat ? Math.min(ed, 7) * 5.5 : (curDist - dist(c, closest)) * 2.0);
        return { c, score, def, atk, haz, inc };
      })
      .sort((a, b) => b.score - a.score);

    for (const pick of safeScored.slice(0, 2)) {
      const tag =
        needsRetreat && !isProtected && !isSupport
          ? pick.atk === 0
            ? '선봉 안전 후퇴'
            : RECOVERY.has(terrain[pick.c.idx])
              ? '회복 지형 후퇴'
              : '위험 이탈 후퇴'
          : pick.atk === 0
            ? '사정거리 밖 선점'
            : RECOVERY.has(terrain[pick.c.idx])
              ? '안전 회복 이동'
              : '지형 길목 선점';
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: pick.c.x,
        ty: pick.c.y,
        text: `${u.name}: ${tag} (${pick.c.x},${pick.c.y})`,
      });
    }
  }

  // Controlled single-enemy bait/pull cell ONLY when no mobile enemies are active & no imminent reinforcements!
  if (!inFinish && !isolateSleeping && tmap.hasSleepingEnemies && !isProtected && !isSupport && ratio(u) >= 0.72) {
    const baitCell = cells
      .filter(
        (c) =>
          !avoidExitTrap(c.x, c.y) &&
          !avoidAmbush(c.x, c.y) &&
          !avoidDeferredDuel(c.x, c.y) &&
          (!sweepFirst || !isThreatenedBySlot(tmap, victorySlot, c.x, c.y, s.width)) &&
          tmap.attackersAt(c.x, c.y) === 1 &&
          tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) === 0,
      )
      .sort((a, b) => tmap.terrainAdvantageAt(b.x, b.y, b.idx) - tmap.terrainAdvantageAt(a.x, a.y, a.idx))[0];
    if (baitCell) {
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: baitCell.x,
        ty: baitCell.y,
        text: `${u.name}: 1기 유인 낚시 (${baitCell.x},${baitCell.y})`,
      });
    }
  }

  return choices;
}

/** Generates a diverse set of macro team plans for Stage A screening. */
function buildMacroPlans(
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
  const push = (
    label: string,
    rawOrders: Order[],
    actions?: TacticAction[],
    itemActions?: ItemAction[],
    preMoves: PreMove[] = [],
  ) => {
    const orders = safeOrders(s, rawOrders);
    const acts = actions ?? decideActions(s, strategy, orders, vipSlot);
    const items = itemActions ?? decideItemActions(s, orders, acts, vipSlot);
    const sig = planSignature(orders, acts, items, preMoves);
    if (!seen.has(sig)) {
      seen.add(sig);
      plans.push({ label, orders, actions: acts, itemActions: items, preMoves });
    }
  };

  const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
  const leader = s.bySlot.get(s.leader);
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const mixedAggroEarly = tmap.hasMobileEnemies && tmap.hasSleepingEnemies;
  const imminentReinforceEarly = Boolean(hasImminentTurnAmbush(stageIntel, s.turn, 2));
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
    const risky =
      proposed.mode === MODE_ATTACK ||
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
    const uCells = reachableCells(u, s, terrain, occupied, claimed);
    const safe = uCells.reduce((a, c) => {
      const sc = (x: { x: number; y: number; idx: number }) => {
        const atk = tmap.attackersAt(x.x, x.y);
        const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
        const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
        const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
        return (
          (atk === 0 ? 55 : -atk * 24) -
          (inc >= u.troops ? 120 : (inc / Math.max(1, u.troops)) * 65) -
          haz * 1.8 +
          tmap.terrainAdvantageAt(x.x, x.y, x.idx) +
          (RECOVERY.has(terrain[x.idx]) ? 32 : 0) +
          Math.min(minEnemyDist(s, x), 7) * 4 -
          sleepPen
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

  // 1) Current strategy baseline (+ deferred-duel-safe & conserve-items variants)
  const baseOrders = decide(s, terrain, strategy);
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
  const evolvedOrders = guardAllDeferred(decide(s, terrain, EVOLVED_STRATEGY));
  push('진화 챔피언', evolvedOrders, decideActions(s, EVOLVED_STRATEGY, evolvedOrders, vipSlot));

  // 3) Terrain-cautious variant (skip during urgent finish push)
  if (!inFinish) {
    const cautiousSt: Strategy = {
      ...strategy,
      farming: true,
      farmingParams: { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}), terrainSense: 'cautious', leaderRole: 'safe-rear' },
    };
    const cautOrders = guardAllDeferred(decide(s, terrain, cautiousSt));
    push('신중 지형 선점', cautOrders, decideActions(s, cautiousSt, cautOrders));
  }

  // 4) All-Wait / Bait outside range (skip when enemies are static Hold/Wait defenders or in finish phase)
  if (!staticDefenders && !inFinish) {
    const baitOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      const atk = tmap.attackersAt(u.x, u.y);
      const haz = tmap.elemHazardAt(u.x, u.y, u.y * s.width + u.x, u.intel);
      if (atk === 0 && haz === 0) {
        return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 사정거리 밖 유인 대기` };
      }
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 진형 사수 대기` };
    });
    push('전원 유인 대기', baitOrders);
  }

  const combatCrisisMacro = isCombatCrisis(s.ours.length, s.enemies.length);

  // 5) Leader safe retreat + frontline attack nearest
  if (leader && s.ours.some((u) => u.slot === leader.slot)) {
    const avoidLeaderExit =
      !inFinish && !combatCrisisMacro && stageIntel?.preferredVictory === 'combat-team-exp' && stageIntel.exits.length > 0
        ? (x: number, y: number) => isInExitZone(stageIntel, leader.officer, x, y)
        : () => false;
    const hasEnemyElem = tmap.threats.some((th) => th.elems.length > 0);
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
      const best = pool.reduce((b, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const ed = minEnemyDist(s, x);
          const isEdgeX = x.x === 0 || x.x === s.width - 1;
          const isEdgeY = x.y === 0 || x.y === s.height - 1;
          const cornerPen = ed <= 6 ? (isEdgeX && isEdgeY ? 30 : isEdgeX || isEdgeY ? 12 : 0) : 0;
          const immuneBonus = hasEnemyElem && resistsTactics(terrain[x.idx]) ? 24 : 0;
          const exitBias =
            curExitCost !== null && exitDistMap && exitDistMap[x.idx] < EXIT_UNREACHABLE
              ? (curExitCost - exitDistMap[x.idx]) * 4.5
              : 0;
          return (
            (tmap.attackersAt(x.x, x.y) === 0 ? 40 : -tmap.attackersAt(x.x, x.y) * 20) -
            tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 2.2 +
            immuneBonus +
            Math.max(0, tmap.defAt(x.idx)) +
            (RECOVERY.has(terrain[x.idx]) ? 25 : 0) +
            exitBias +
            Math.min(ed, 6) * 4 -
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
      if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
        const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable) ? findPriorityWoundedAlly(s, vipSlot, u.slot) : null;
        if (hurt && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, evadeClaimed, tmap);
          if (step) {
            evadeClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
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
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      if (!inFinish && ratio(u) < 0.48) return baseOrders.find((o) => o.slot === u.slot)!;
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
      return guardDeferredActor(u, { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 전선 교전 (유비 엄호)` });
    });
    push('유비 대피 + 전선 교전', evadeOrders);
  }

  const fpMacro = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  const farmResMacro = computeFarmResources(s, terrain);
  const hasAreaAmbushMacro = Boolean(stageIntel?.ambushes?.some((a) => a.kind === 'area'));
  const hasUncollectedTreasure = !inFinish && Boolean(stageIntel?.treasures?.length);
  const cmd = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  const hasFutureTurnAmbushMacro = Boolean(
    stageIntel?.ambushes?.some((a) => a.kind === 'turn' && (a.turn === 0 || a.turn > s.turn + 1)),
  );
  const fighterCountMacro = s.ours.filter(
    (u) => u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.55 && (u.flags & UnitFlag.Confused) === 0,
  ).length;
  const hasFarmResMacro =
    (farmResMacro.hasBand && farmResMacro.bandPotential > 0) ||
    (s.ours.length >= 2 && farmResMacro.farmableMp >= 12) ||
    farmResMacro.chipFarmReady;
  const bossDuelDistMacro = computeBossDuelDist(s, stageIntel, victorySlot);
  const dynFinishMacro = computeDynamicFinishTurns(
    cmd && s.ours.length ? s.ours.reduce((acc, u) => acc + dist(u, cmd), 0) / s.ours.length : 0,
    cmd && s.ours.length ? Math.min(...s.ours.map((u) => dist(u, cmd))) : 0,
    s.turnLimit,
    fpMacro.finishTurns,
    Boolean(cmd && RECOVERY.has(terrain[cmd.y * s.width + cmd.x])),
    hasAreaAmbushMacro,
    s.enemies.length <= 1 && !hasFutureTurnAmbushMacro,
    cmd ? ratio(cmd) : 1,
    fighterCountMacro,
    hasFarmResMacro,
    bossDuelDistMacro,
  );
  const vipUnitMacro = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const squadHealthyForFarm =
    (!leader || (ratio(leader) >= 0.72 && (leader.flags & UnitFlag.Confused) === 0)) &&
    (!vipUnitMacro || (ratio(vipUnitMacro) >= 0.72 && (vipUnitMacro.flags & UnitFlag.Confused) === 0)) &&
    !s.ours.some((u) => (u.flags & UnitFlag.Confused) !== 0 || ratio(u) < 0.55);
  const safeFarmAtTurn0 =
    strategy.farming &&
    !inFinish &&
    squadHealthyForFarm &&
    s.turnLimit > 0 &&
    remaining >= dynFinishMacro + 2 &&
    !hasAreaAmbushMacro &&
    !hasFutureTurnAmbushMacro &&
    !hasUncollectedTreasure &&
    !imminentReinforceEarly &&
    hasFarmResMacro &&
    s.enemies.length <= Math.max(1, fpMacro.spareEnemies);

  // 5b) Safe End-of-Battle EXP Farm Formation (supports 1..3 군악대 disjoint '+' crosses at safe dist-3
  //     so 4..12 allies fire #18/#15/#21/#24/#30 (+8/+12 EXP) simultaneously, plus safe fortress chipper!)
  if (safeFarmAtTurn0) {
    const bandUnits = s.ours.filter((u) => u.cls === CLASS_BAND);
    const bandSlotSet = new Set(bandUnits.map((b) => b.slot));
    const foe = s.enemies[0];
    const farmClaimed = new Set<number>();
    const foeIdx = foe ? foe.y * s.width + foe.x : -1;
    const foeOnRec = Boolean(foe && foe.mode === MODE_HOLD && foeIdx >= 0 && RECOVERY.has(terrain[foeIdx]));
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
    const chipper =
      farmResMacro.chipFarmReady && foe && foeOnRec && ratio(foe) >= 0.65 && !hasBossEvent
        ? s.ours
            .filter(
              (u) =>
                u.slot !== s.leader &&
                u.slot !== vipSlot &&
                u.cls !== CLASS_BAND &&
                u.cls !== CLASS_SUPPLY &&
                !hasMpOverflowRisk(u) &&
                needsExp(u) &&
                ratio(u) >= 0.72 &&
                classReach(u.cls) > 0 &&
                !castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).some(
                  (t) => t >= 15 && t <= 35,
                ),
            )
            .sort((a, b) => a.level - b.level || dist(a, foe) - dist(b, foe))[0]
        : undefined;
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
      if (chipper && foe && u.slot === chipper.slot) {
        return {
          slot: u.slot,
          mode: MODE_MOVE,
          target: foe.slot,
          tx: foe.x,
          ty: foe.y,
          text: `${u.name}: 안전 요새 견제 파밍 → ${foe.name}`,
        };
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
              const cornerPen = isProt && ed <= 6 ? (isEdgeX && isEdgeY ? 30 : isEdgeX || isEdgeY ? 12 : 0) : 0;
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
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 회복 지원 대기` };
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

  // 5f) Piecemeal Focus-Kill Isolated Vanguard (promoted early for multi-front isolation!)
  if (!inFinish && s.enemies.length >= 2) {
    const vanguard = pickIsolatedVanguard(s, victorySlot, Boolean(strategy.farming));
    if (vanguard) {
      const vgClaimed = new Set<number>();
      const vgOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, vgClaimed);
        if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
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
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, focusClaimed);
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
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
    }
    if (!inFinish && (u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, atkClaimed);
    if (!inFinish && ratio(u) < 0.48) return retreatWounded(u, atkClaimed);
    return guardDeferredActor(u, { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 가까운 적 교전` });
  });
  push('전원 근접 교전', attackAll);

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
      if (!inFinish || ev.unlocksMap || evEnds) {
        allProtectedRivalSlots.add(rival.slot);
        rivalSlots.add(rival.slot);
      }
      if (isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      if (safeFarmAtTurn0 && evEnds) continue;
      // During inFinish, steer battle-ending / commander duels AND map-unlock (drawbridge/gate) events
      if (inFinish && !ev.unlocksMap && !evEnds) continue;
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
          const curDist = dist(u, rival);
          const closerCells = cells.filter((c) => dist(c, rival) < curDist);
          const safeCloser =
            inFinish || unlocksMap
              ? closerCells
              : closerCells.filter(
                  (c) =>
                    tmap.attackersAt(c.x, c.y) <= 2 &&
                    tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
                );
          const marchStep = (safeCloser.length ? safeCloser : inFinish || unlocksMap ? closerCells : []).sort(
            (a, b) =>
              dist(a, rival) - dist(b, rival) ||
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
        return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 마무리 이벤트 대기` };
      });
      push(inFinish ? '마무리 일기토·인접 유도' : '일기토·인접 유도', duelOrders);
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
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, sweepClaimed);
        if (ratio(u) < 0.48) return retreatWounded(u, sweepClaimed);
        const target = nonBoss.reduce((a, e) => (ratio(e) + dist(u, e) * 0.08 < ratio(a) + dist(u, a) * 0.08 ? e : a));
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

  // 12) Escape-only stage escort plan OR emergency escape fallback during inFinish / squad crisis on dual-victory stages
  if ((stageIntel?.preferredVictory === 'exit' || inFinish || combatCrisisMacro) && stageIntel && stageIntel.exits.length > 0) {
    const ex = stageIntel.exits[0];
    const cx = exitTarget ? exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const cy = exitTarget ? exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const runner =
      s.ours.find((u) => u.officer === ex.officer) ??
      s.ours.find((u) => u.slot === s.leader) ??
      s.ours[0];
    if (runner && (!exitDistMap || exitDistMap[runner.y * s.width + runner.x] < EXIT_UNREACHABLE)) {
      const exitCostAt = (x: number, y: number, idx: number) => {
        if (exitDistMap && exitDistMap[idx] < EXIT_UNREACHABLE) return exitDistMap[idx];
        return dist({ x, y }, { x: cx, y: cy });
      };
      const rCells = reachableCells(runner, s, terrain, occupied, new Set());
      const bestCell = rCells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          (isInExitZone(stageIntel, runner.officer, x.x, x.y) ? 500 : 0) -
          exitCostAt(x.x, x.y, x.idx) * 25 -
          tmap.attackersAt(x.x, x.y) * 14 +
          Math.max(0, tmap.defAt(x.idx));
        return sc(c) > sc(best) ? c : best;
      });
      const exitOnly = stageIntel.preferredVictory === 'exit';
      const screenExitPath = exitOnly || !cmd;
      const runnerExitDist = exitCostAt(runner.x, runner.y, runner.y * s.width + runner.x);
      const aheadBlocker = screenExitPath
        ? s.enemies.find((e) => exitCostAt(e.x, e.y, e.y * s.width + e.x) < runnerExitDist && dist(e, runner) <= 6)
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
          // On escape-only or rout-only emergency-exit stages, escorts clear blockers ahead of the runner
          // and withdraw/screen WITH the runner toward the exit instead of diving into pursuers!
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
    }
  }

  // 12b) All-out boss convergence during inFinish (ensures ALL fighters sprint to the boss while protecting frail support!)
  if (inFinish && cmd && !hasHealthyBossEventActor) {
    const remMacro = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
    const allOutLeaderMinHp = remMacro <= 4 ? 0.42 : 0.55;
    const allOutClaimed = new Set<number>();
    const allOutCentroid = squadRearCentroid(s);
    const allOutOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < allOutLeaderMinHp) return baseOrders.find((o) => o.slot === u.slot)!;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      if (isSupport) {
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
      return pickBossMarchOrder(u, cmd, s, terrain, occupied, allOutClaimed, cmdDistMap, '마무리 총돌격');
    });
    push('전원 보스 총돌격', allOutOrders);
  }

  // 13) Native rescue-escort macro: move out-of-range healers/item-carriers next to wounded 유비/allies
  //     using MAIN.EXE's native path-walk (NEVER silent RAM teleports, which desync VRAM sprite layers!)
  const anyWounded = (leader && ratio(leader) < 0.72) || s.ours.some((u) => u.slot !== s.leader && ratio(u) < 0.55);
  if (anyWounded) {
    const escortOrders = baseOrders.map((o) => ({ ...o }));
    const claimedCells = new Set<number>(occupied);
    let changed = false;
    for (const u of s.ours) {
      if (hasMpOverflowRisk(u)) continue;
      const mt = unitMoveTacticChoices(s, u, terrain, tmap, claimedCells)[0];
      const mi = mt ? null : unitMoveItemChoices(s, u, terrain, tmap, claimedCells)[0];
      const dest = mt?.preMove ?? mi?.preMove ?? null;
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
      push('긴급 치유·도구 지원 접근', escortOrders, baseActs, baseItems, []);
    }
  }

  // 14) Treasure & Ready Special Adjacency Event pickup macro
  if (!inFinish && ((stageIntel?.treasures?.length ?? 0) > 0 || (stageIntel?.adjEvents?.length ?? 0) > 0)) {
    const evOrders = baseOrders.map((o) => ({ ...o }));
    let changed = false;
    for (const tr of stageIntel?.treasures ?? []) {
      const cx = Math.floor((tr.x1 + tr.x2) / 2);
      const cy = Math.floor((tr.y1 + tr.y2) / 2);
      const collector = s.ours
        .filter((u) => (tr.officer === 0x400 || u.officer === tr.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.55)
        .sort((a, b) => dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }))[0];
      if (collector) {
        const idx = evOrders.findIndex((o) => o.slot === collector.slot);
        if (idx >= 0) {
          evOrders[idx] = {
            slot: collector.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: cx,
            ty: cy,
            text: `${collector.name}: 보물 회수 (${cx},${cy})`,
          };
          changed = true;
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

  // 15) Multi-Band (1..3 군악대) Disjoint '+' Cross MP-battery formation during safe farming
  const allBands = s.ours.filter((u) => u.cls === CLASS_BAND);
  if (strategy.farming && !inFinish && allBands.length > 0 && s.ours.length >= 3) {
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

  // 16) Single-Tank Controlled Pull / Bait (lure 1..2 sleeping NON-BOSS enemies with tankiest unit while squad stages behind!)
  if (!inFinish && tmap.hasSleepingEnemies && s.ours.length >= 2) {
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

  // 17) Area Ambush Stage -> 1-Tank Trigger -> Counter-Surround:
  //     Send ONLY the single tankiest healthy frontliner onto high-DEF ground inside the ambush zone to spring the trap,
  //     while fellow fighters stage 1-2 tiles OUTSIDE on high-DEF cover ready to counter-surround, and leader/VIP/support stay 4-5 tiles back!
  const areaAmbushes = (stageIntel?.ambushes ?? []).filter((a) => a.kind === 'area');
  if (!inFinish && (staticDefenders || !tmap.hasMobileEnemies) && areaAmbushes.length > 0 && s.ours.length >= 2) {
    const amb = areaAmbushes[0];
    const ax = Math.floor((amb.x1 + amb.x2) / 2);
    const ay = Math.floor((amb.y1 + amb.y2) / 2);
    const ambTarget = { x: ax, y: ay };
    const inAmbZone = (x: number, y: number) => x >= amb.x1 && x <= amb.x2 && y >= amb.y1 && y <= amb.y2;
    const scoutTank = s.ours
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
      const ambClaimed = new Set<number>();
      const scoutCells = reachableCells(scoutTank, s, terrain, occupied, ambClaimed);
      const scoutBest = scoutCells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const inZ = inAmbZone(x.x, x.y);
          const def = Math.max(0, tmap.defAt(x.idx));
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, scoutTank.intel);
          const atk = tmap.attackersAt(x.x, x.y);
          return (inZ ? 55 : 0) - dist(x, ambTarget) * 9 + def * 1.3 + classTerrainBonus(scoutTank.cls, terrain[x.idx]) * 0.8 - haz * 1.6 - atk * 14;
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
            text: `${u.name}: 매복 1기 선봉 유인 (${scoutBest.x},${scoutBest.y})`,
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
      push(`매복 1기 유인·역포위(${scoutTank.name})`, ambOrders);
    }
  }

  return plans;
}

/**
 * Real-time multi-turn lookahead planner.
 * Runs iterative deepening (1 -> 2 -> 3 -> 4 full turns = 2 -> 4 -> 6 -> 8 ply) within `budgetMs`
 * using the exact battle engine, Move-then-Action pre-moves, 2-unit joint pair coordination,
 * Anytime multi-unit Large Neighborhood Search (LNS), and up to 17-seed risk-averse verification.
 */
export function planTurn(
  s: BattleState,
  terrain: Uint8Array | null,
  baseStrategy: Strategy = DEFAULT_STRATEGY,
  opts: PlannerOptions = {},
): PlanResult {
  const t0 = nowMs();
  const budgetMs = Math.max(20, Math.min(opts.budgetMs ?? 4500, 30000));
  const deadline = t0 + budgetMs;
  const maxDepth = Math.max(1, Math.min(4, opts.maxDepth ?? (budgetMs >= 8000 ? 4 : 3)));
  const fastSeeds = opts.fastSeeds ?? DEFAULT_FAST_SEEDS;
  const deepSeeds = opts.deepSeeds ?? DEFAULT_DEEP_SEEDS;
  const ultraSeeds = opts.deepSeeds ?? (budgetMs >= 8000 ? DEFAULT_ULTRA_SEEDS : deepSeeds);
  const beamWidth = Math.max(1, Math.min(4, opts.beamWidth ?? (budgetMs >= 12000 ? 4 : budgetMs >= 4000 ? 3 : 2)));
  const variant = Math.max(0, Math.floor(opts.portfolioVariant ?? 0));

  const st = resolveStrategy(s, baseStrategy).strategy;
  const baseOrders = decide(s, terrain, baseStrategy);
  const baseActions = decideActions(s, baseStrategy, baseOrders);
  const baseItemActions = decideItemActions(s, baseOrders, baseActions);

  if (!s.ours.length || !s.enemies.length) {
    const empty: RolloutSummary = {
      score: 0,
      avgScore: 0,
      worstScore: 0,
      winRate: 0,
      timeoutRate: 0,
      leaderDeathRate: 0,
      worstLeaderMinHpRatio: 1,
      avgLeaderMinHpRatio: 1,
      avgAllyDeaths: 0,
      avgEnemyKills: 0,
      avgAllyDmg: 0,
      avgEnemyDmg: 0,
      avgExp: 0,
      avgLevels: 0,
      totalOverflows: 0,
    };
    return {
      orders: baseOrders,
      actions: baseActions,
      itemActions: baseItemActions,
      preMoves: [],
      depthReached: 0,
      evaluated: 0,
      elapsedMs: 0,
      best: empty,
      baseline: empty,
      reason: '전투 종료 또는 대상 없음',
    };
  }

  const snap = buildSnapshot(s, terrain, opts.items, opts.stageIntel ?? null, opts.priorityOfficers);
  const tmap = buildTacticalMap(s, snap.terrain, { exactReach: true, items: snap.items });
  const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
  const fp = { ...DEFAULT_FARMING_PARAMS, ...(st.farmingParams ?? {}) };
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const hasFarmResPlan =
    (snap.initHasBand && snap.initFarmableBandPotential > 0) ||
    (snap.initPlayerCount >= 2 && snap.initFarmableMp >= 12) ||
    snap.initChipFarmReady;
  const dynFinish = computeDynamicFinishTurns(
    snap.initCmdDist,
    snap.initMinCmdDist,
    s.turnLimit,
    fp.finishTurns,
    snap.bossOnRecovery,
    snap.hasAreaAmbush,
    snap.initEnemyCount <= 1 && !snap.hasFutureTurnAmbush,
    snap.initCmdHpRatio,
    snap.initFighterCount,
    hasFarmResPlan,
    snap.bossDuelDist,
  );
  const inFinish = !st.farming || remaining <= dynFinish || !s.ours.some(needsExp);

  const cacheByKey = new Map<number, Map<string, RolloutSummary>>();
  const lethalByKey = new Map<number, Set<string>>();
  let evaluated = 0;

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
    const sig = planSignature(plan.orders, plan.actions, plan.itemActions, plan.preMoves);
    const hit = m.get(sig);
    if (hit) return hit;
    if (abortOnLeaderDeath && lethalByKey.get(key)?.has(sig)) {
      return {
        score: -1_500_000,
        avgScore: -1_500_000,
        worstScore: -1_500_000,
        winRate: 0,
        timeoutRate: 0,
        leaderDeathRate: 1,
        worstLeaderMinHpRatio: 0,
        avgLeaderMinHpRatio: 0,
        avgAllyDeaths: 0,
        avgEnemyKills: 0,
        avgAllyDmg: 0,
        avgEnemyDmg: 0,
        avgExp: 0,
        avgLevels: 0,
        totalOverflows: 0,
      };
    }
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
    orders: safeOrders(s, baseOrders),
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
    snap.cmdDistMap,
  );
  const scored: { plan: CandidatePlan; eval: RolloutSummary; sig: string }[] = [];
  const seenSig = new Set<string>();

  const record = (plan: CandidatePlan, ev: RolloutSummary) => {
    const sig = planSignature(plan.orders, plan.actions, plan.itemActions, plan.preMoves);
    if (!seenSig.has(sig)) {
      seenSig.add(sig);
      scored.push({ plan: clonePlan(plan), eval: ev, sig });
    }
  };
  record(basePlan, baseEval1);

  const stageADeadline = t0 + Math.max(45, budgetMs * 0.55);
  const seenMacroSig = new Set<string>([
    planSignature(basePlan.orders, basePlan.actions, basePlan.itemActions, basePlan.preMoves),
  ]);
  let evaluatedMacros = 0;
  for (let mi = 0; mi < macros.length; mi++) {
    const p = macros[mi];
    const mSig = planSignature(p.orders, p.actions, p.itemActions, p.preMoves);
    if (seenMacroSig.has(mSig)) continue;
    seenMacroSig.add(mSig);
    if (nowMs() >= deadline || (evaluatedMacros >= 8 && nowMs() >= stageADeadline)) break;
    const ev = evalMemo(p, 1, fastSeeds);
    record(p, ev);
    evaluatedMacros++;
  }
  scored.sort((a, b) => b.eval.score - a.eval.score);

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
        snap.cmdDistMap,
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
      const sig = planSignature(item.plan.orders, item.plan.actions, item.plan.itemActions, item.plan.preMoves);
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
        const sig = planSignature(item.plan.orders, item.plan.actions, item.plan.itemActions, item.plan.preMoves);
        if (used.has(sig)) continue;
        // When leader is at risk, prioritize leader survival first; otherwise promote the best low-damage defensive plan
        // so Depth-1-myopic aggressive plans cannot crowd out high-DEF positional plays before Depth 2!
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
  ): { plan: CandidatePlan; eval: RolloutSummary } => {
    let curPlan = clonePlan(start.plan);
    let curEval = start.eval;

    for (let sweep = 0; sweep < maxSweeps; sweep++) {
      let improved = false;
      for (const u of units) {
        if (nowMs() >= untilMs) return { plan: curPlan, eval: curEval };
        const idx = curPlan.orders.findIndex((o) => o.slot === u.slot);
        if (idx < 0) continue;

        const choices = getOrderChoices(u, curPlan.orders[idx]);
        for (const ch of choices) {
          if (nowMs() >= untilMs) return { plan: curPlan, eval: curEval };
          const trial = clonePlan(curPlan);
          trial.orders[idx] = ch;
          if (ch.mode === MODE_MOVE_ONLY) {
            trial.actions = trial.actions.filter((a) => a.slot !== u.slot);
            trial.preMoves = trial.preMoves.filter((m) => m.slot !== u.slot);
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
            ev.score >= curEval.score;
          if (ev.score > curEval.score + 5 || passiveToActiveTie) {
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
            if (nowMs() >= untilMs) return { plan: curPlan, eval: curEval };
            const trial = clonePlan(curPlan);
            trial.actions = trial.actions.filter((a) => a.slot !== u.slot);
            trial.preMoves = trial.preMoves.filter((m) => m.slot !== u.slot);
            if (tac) {
              if (trial.orders[idx].mode === MODE_MOVE_ONLY) trial.orders[idx] = standOrder;
              trial.actions.push(tac);
              trial.itemActions = trial.itemActions.filter((ia) => ia.slot !== u.slot);
            }
            const ev = evalMemo(trial, depth, seeds, curEval.leaderDeathRate === 0);
            if (ev.score > curEval.score + 5) {
              curPlan = trial;
              curEval = ev;
              improved = true;
            }
          }
        }

        // Standing healing & non-lethal tactic-book item choices (never emit RAM-teleport preMoves that desync VRAM sprite layers!)
        const itemChoices = getItemChoices(u);
        if (itemChoices.length > 1) {
          for (const ia of itemChoices) {
            if (nowMs() >= untilMs) return { plan: curPlan, eval: curEval };
            const trial = clonePlan(curPlan);
            trial.itemActions = trial.itemActions.filter((x) => x.slot !== u.slot);
            trial.preMoves = [];
            if (ia) {
              trial.itemActions.push(ia);
              trial.actions = trial.actions.filter((a) => a.slot !== u.slot);
            }
            const ev = evalMemo(trial, depth, seeds, curEval.leaderDeathRate === 0);
            if (ev.score > curEval.score + 5) {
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
  type UnitMove = { order: Order; tactic: TacticAction | null; item: ItemAction | null; preMove: PreMove | null };
  const topUnitMoves = (plan: CandidatePlan, u: BattleUnit, maxMoves: number): UnitMove[] => {
    const idx = plan.orders.findIndex((o) => o.slot === u.slot);
    if (idx < 0) return [];
    const curOrder = plan.orders[idx];
    const curTac = plan.actions.find((a) => a.slot === u.slot) ?? null;
    const curItem = plan.itemActions.find((ia) => ia.slot === u.slot) ?? null;
    const moves: UnitMove[] = [{ order: curOrder, tactic: curTac, item: curItem, preMove: null }];
    const orderChoices = getOrderChoices(u, curOrder);
    for (const o of orderChoices.slice(1, maxMoves)) {
      moves.push({ order: o, tactic: o.mode === MODE_MOVE_ONLY ? null : curTac, item: curItem, preMove: null });
    }
    const tacChoices = unitTacticChoices(s, u, curOrder, st, snap.terrain, snap.items, snap.vipSlot, inFinish);
    for (const t of tacChoices.slice(1, 3)) {
      if (t) moves.push({ order: curOrder, tactic: t, item: null, preMove: null });
    }
    const itemChoices = getItemChoices(u);
    for (const ia of itemChoices.slice(1, 2)) {
      if (ia) moves.push({ order: curOrder, tactic: null, item: ia, preMove: null });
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
    trial.preMoves = trial.preMoves.filter((x) => x.slot !== u.slot);
    if (m.preMove) {
      // Prevent pre-move collisions with other units' pre-moves
      if (trial.preMoves.some((other) => other.x === m.preMove!.x && other.y === m.preMove!.y)) return false;
      trial.preMoves.push(m.preMove);
    }
    return true;
  };

  const refinePairs = (
    start: { plan: CandidatePlan; eval: RolloutSummary },
    depth: number,
    screenSeeds: number[],
    verifySeeds: number[],
    units: BattleUnit[],
    untilMs: number,
  ): { plan: CandidatePlan; eval: RolloutSummary } => {
    let curPlan = clonePlan(start.plan);
    let curEval = start.eval;
    const pairCap = budgetMs >= 4000 ? 5 : 3;
    const picked = units.slice(0, Math.min(pairCap, units.length));
    const moveCap = picked.length >= 4 ? 4 : 5;
    for (let i = 0; i < picked.length; i++) {
      for (let j = i + 1; j < picked.length; j++) {
        if (nowMs() >= untilMs) return { plan: curPlan, eval: curEval };
        const u1 = picked[i];
        const u2 = picked[j];
        const m1s = topUnitMoves(curPlan, u1, moveCap);
        const m2s = topUnitMoves(curPlan, u2, moveCap);
        const baseScreen = evalMemo(curPlan, depth, screenSeeds).score;
        let bestPairPlan: CandidatePlan | null = null;
        let bestPairScreen = baseScreen;

        for (let a = 1; a < m1s.length; a++) {
          for (let b = 1; b < m2s.length; b++) {
            if (nowMs() >= untilMs) break;
            const trial = clonePlan(curPlan);
            if (!applyUnitMove(trial, u1, m1s[a])) continue;
            if (!applyUnitMove(trial, u2, m2s[b])) continue;
            const sc = evalMemo(trial, depth, screenSeeds, curEval.leaderDeathRate === 0).score;
            if (sc > bestPairScreen + 20) {
              bestPairScreen = sc;
              bestPairPlan = trial;
            }
          }
        }

        if (bestPairPlan && nowMs() < untilMs) {
          const verified = evalMemo(bestPairPlan, depth, verifySeeds, curEval.leaderDeathRate === 0);
          if (verified.score > curEval.score + 5) {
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
    let curScreen = evalMemo(curPlan, screenDepth, fastSeeds).score;
    const maxIters = 180;
    const maxStaleIters = 45;
    let staleIters = 0;

    for (let iter = 0; iter < maxIters && staleIters < maxStaleIters && nowMs() < untilMs; iter++) {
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

      const sc = evalMemo(trial, screenDepth, fastSeeds, curEval.leaderDeathRate === 0).score;
      // Only promote to full-depth verification if it beats or closely challenges current screen score
      if (sc > curScreen - 1500 && nowMs() < untilMs) {
        const verified = evalMemo(trial, depth, verifySeeds, curEval.leaderDeathRate === 0);
        if (verified.score > curEval.score + 5) {
          curPlan = trial;
          curEval = verified;
          curScreen = Math.max(curScreen, sc);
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
  // Diversify initial beam ordering across portfolio workers (0 = best score, 1 = EXP/event bias, 2 = safety bias, 3+ = rotated)
  const orderedForBeam = scored.slice();
  if (variant === 1) {
    orderedForBeam.sort((a, b) => (b.eval.avgExp * 120 + b.eval.score) - (a.eval.avgExp * 120 + a.eval.score));
  } else if (variant === 2) {
    orderedForBeam.sort(
      (a, b) =>
        (b.eval.worstLeaderMinHpRatio * 40_000 - b.eval.avgAllyDeaths * 60_000 + b.eval.score) -
        (a.eval.worstLeaderMinHpRatio * 40_000 - a.eval.avgAllyDeaths * 60_000 + a.eval.score),
    );
  } else if (variant >= 3 && orderedForBeam.length > 2) {
    const shift = variant % Math.min(orderedForBeam.length, 6);
    const rotated = orderedForBeam.splice(0, shift);
    orderedForBeam.push(...rotated);
  }
  const beam = orderedForBeam.slice(0, beamWidth);
  for (const entry of beam) {
    if (nowMs() >= stageBDeadline) break;
    const refined = refinePlan(entry, 1, fastSeeds, unitPriority, stageBDeadline, 2);
    record(refined.plan, refined.eval);
  }
  scored.sort((a, b) => b.eval.score - a.eval.score);

  let depthReached = 1;
  let bestPlan = scored[0].plan;
  let bestEval = scored[0].eval;
  let baselineEval = baseEval1;
  const finalists: { plan: CandidatePlan; eval: RolloutSummary }[] = [{ plan: clonePlan(bestPlan), eval: bestEval }];

  const pushFinalist = (plan: CandidatePlan, ev: RolloutSummary) => {
    const sig = planSignature(plan.orders, plan.actions, plan.itemActions, plan.preMoves);
    const existing = finalists.find((f) => planSignature(f.plan.orders, f.plan.actions, f.plan.itemActions, f.plan.preMoves) === sig);
    if (existing) {
      existing.eval = ev;
    } else {
      finalists.push({ plan: clonePlan(plan), eval: ev });
    }
  };

  // Stage C: Iterative Deepening -> Depth 2 (4 ply = 2 full turns)
  if (maxDepth >= 2 && nowMs() < deadline - 25) {
    const topK = selectDiverseTopK(scored, budgetMs >= 8000 ? 8 : 6);
    const baseSig = planSignature(basePlan.orders, basePlan.actions, basePlan.itemActions, basePlan.preMoves);
    if (!topK.some((e) => e.sig === baseSig)) {
      topK.push({ plan: basePlan, eval: baseEval1, sig: baseSig });
    }
    const d2Results: { plan: CandidatePlan; eval: RolloutSummary }[] = [];
    for (const item of topK) {
      if (nowMs() >= deadline) break;
      const ev2 = evalMemo(item.plan, 2, deepSeeds);
      d2Results.push({ plan: item.plan, eval: ev2 });
    }
    if (d2Results.length > 0) {
      d2Results.sort((a, b) => b.eval.score - a.eval.score);
      depthReached = 2;
      bestPlan = d2Results[0].plan;
      bestEval = d2Results[0].eval;
      baselineEval = evalMemo(basePlan, 2, deepSeeds);
      finalists.length = 0;
      for (const r of selectDiverseTopK(d2Results, 4)) pushFinalist(r.plan, r.eval);

      const stageD2Share = maxDepth >= 4 ? 0.48 : 0.72;
      const stageD2Deadline = t0 + budgetMs * stageD2Share;
      if (nowMs() < stageD2Deadline) {
        const refined2 = refinePlan(
          { plan: bestPlan, eval: bestEval },
          2,
          deepSeeds,
          unitPriority.slice(0, Math.min(budgetMs >= 8000 ? 6 : 5, unitPriority.length)),
          budgetMs >= 5000 ? t0 + budgetMs * (stageD2Share - 0.08) : stageD2Deadline,
          1,
        );
        if (
          refined2.eval.score > bestEval.score ||
          (refined2.eval.score === bestEval.score &&
            planSignature(refined2.plan.orders, refined2.plan.actions, refined2.plan.itemActions, refined2.plan.preMoves) !==
              planSignature(bestPlan.orders, bestPlan.actions, bestPlan.itemActions, bestPlan.preMoves))
        ) {
          bestPlan = refined2.plan;
          bestEval = refined2.eval;
          d2Results.unshift(refined2);
          pushFinalist(refined2.plan, refined2.eval);
        }
      }
      if (budgetMs >= 5000 && unitPriority.length >= 2 && nowMs() < stageD2Deadline) {
        const paired2 = refinePairs(
          { plan: bestPlan, eval: bestEval },
          2,
          fastSeeds,
          deepSeeds,
          unitPriority,
          stageD2Deadline,
        );
        if (paired2.eval.score > bestEval.score) {
          bestPlan = paired2.plan;
          bestEval = paired2.eval;
          d2Results.unshift(paired2);
          pushFinalist(paired2.plan, paired2.eval);
        }
      }

      // Stage D: Iterative Deepening -> Depth 3 (6 ply = 3 full turns)
      if (maxDepth >= 3 && nowMs() < deadline - 40) {
        const topD3 = selectDiverseTopK(d2Results, budgetMs >= 8000 ? 5 : 4);
        const d3Results: { plan: CandidatePlan; eval: RolloutSummary }[] = [];
        for (const item of topD3) {
          if (nowMs() >= deadline) break;
          const ev3 = evalMemo(item.plan, 3, deepSeeds);
          d3Results.push({ plan: item.plan, eval: ev3 });
        }
        if (d3Results.length === topD3.length && d3Results.length > 0) {
          d3Results.sort((a, b) => b.eval.score - a.eval.score);
          depthReached = 3;
          bestPlan = d3Results[0].plan;
          bestEval = d3Results[0].eval;
          finalists.length = 0;
          for (const r of selectDiverseTopK(d3Results, 4)) pushFinalist(r.plan, r.eval);
          const stageD3Deadline = maxDepth >= 4 ? t0 + budgetMs * 0.68 : deadline - 35;
          if (nowMs() < stageD3Deadline) {
            const refined3 = refinePlan(
              { plan: bestPlan, eval: bestEval },
              3,
              deepSeeds,
              budgetMs >= 8000 ? unitPriority : unitPriority.slice(0, Math.min(4, unitPriority.length)),
              stageD3Deadline,
              budgetMs >= 8000 ? 2 : 1,
            );
            if (refined3.eval.score > bestEval.score) {
              bestPlan = refined3.plan;
              bestEval = refined3.eval;
              d3Results.unshift(refined3);
              pushFinalist(refined3.plan, refined3.eval);
            }
          }
          if (nowMs() < deadline - 20) {
            baselineEval = evalMemo(basePlan, 3, deepSeeds);
          }

          // Stage E: Iterative Deepening -> Depth 4 (8 ply = 4 full turns, up to 7-seed ultra verification)
          if (maxDepth >= 4 && nowMs() < deadline - 80) {
            const topD4 = selectDiverseTopK(d3Results, budgetMs >= 12000 ? 5 : 4);
            const d4Results: { plan: CandidatePlan; eval: RolloutSummary }[] = [];
            for (const item of topD4) {
              if (nowMs() >= deadline - 25) break;
              const ev4 = evalMemo(item.plan, 4, ultraSeeds);
              d4Results.push({ plan: item.plan, eval: ev4 });
            }
            if (d4Results.length === topD4.length && d4Results.length > 0) {
              d4Results.sort((a, b) => b.eval.score - a.eval.score);
              depthReached = 4;
              bestPlan = d4Results[0].plan;
              bestEval = d4Results[0].eval;
              finalists.length = 0;
              for (const r of selectDiverseTopK(d4Results, 4)) pushFinalist(r.plan, r.eval);

              const stageD4AscentEnd = budgetMs >= 8000 ? t0 + budgetMs * 0.8 : deadline - 45;
              if (nowMs() < stageD4AscentEnd) {
                const refined4 = refinePlan(
                  { plan: bestPlan, eval: bestEval },
                  4,
                  ultraSeeds,
                  budgetMs >= 8000 ? unitPriority : unitPriority.slice(0, Math.min(4, unitPriority.length)),
                  stageD4AscentEnd,
                  budgetMs >= 8000 ? 2 : 1,
                );
                if (refined4.eval.score > bestEval.score) {
                  bestPlan = refined4.plan;
                  bestEval = refined4.eval;
                  pushFinalist(refined4.plan, refined4.eval);
                }
              }
              if (budgetMs >= 10000 && unitPriority.length >= 2 && nowMs() < t0 + budgetMs * 0.86) {
                const paired4 = refinePairs(
                  { plan: bestPlan, eval: bestEval },
                  4,
                  fastSeeds,
                  ultraSeeds,
                  unitPriority,
                  t0 + budgetMs * 0.86,
                );
                if (paired4.eval.score > bestEval.score) {
                  bestPlan = paired4.plan;
                  bestEval = paired4.eval;
                  pushFinalist(paired4.plan, paired4.eval);
                }
              }
              if (nowMs() < deadline - 25) {
                baselineEval = evalMemo(basePlan, 4, ultraSeeds);
              }
            }
          }
        }
      }
    }
  }

  // Stage F: Anytime Multi-Unit LNS (uses remaining budget to escape local optima via 2..4 unit joint moves!)
  if (budgetMs >= 4000 && depthReached >= 2 && nowMs() < deadline - 220) {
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
    );
    if (lnsRes.eval.score > bestEval.score) {
      bestPlan = lnsRes.plan;
      bestEval = lnsRes.eval;
      pushFinalist(lnsRes.plan, lnsRes.eval);
    }
  }

  // Final 17-Seed Ultra Verification Shootout on top 3 finalists (skipped when aibridge runs a unified cross-worker shootout!)
  let verified17 = false;
  if (!opts.skipFinalShootout && budgetMs >= 6000 && finalists.length >= 2 && nowMs() < deadline - 140) {
    finalists.sort((a, b) => b.eval.score - a.eval.score);
    const shoot = finalists.slice(0, 3);
    const shootRes: { plan: CandidatePlan; eval: RolloutSummary }[] = [];
    for (const f of shoot) {
      if (nowMs() >= deadline - 25) break;
      shootRes.push({ plan: f.plan, eval: evalMemo(f.plan, depthReached, DEFAULT_VERIFY_SEEDS) });
    }
    if (shootRes.length === shoot.length && shootRes.length > 0) {
      shootRes.sort((a, b) => b.eval.score - a.eval.score);
      bestPlan = shootRes[0].plan;
      bestEval = shootRes[0].eval;
      verified17 = true;
    }
  }

  finalists.sort((a, b) => b.eval.score - a.eval.score);
  const topCandidates = finalists.slice(0, 3).map((f) => clonePlan(f.plan));

  const elapsedMs = Math.round(nowMs() - t0);
  const deltaHp = Math.round((bestEval.worstLeaderMinHpRatio - baselineEval.worstLeaderMinHpRatio) * 100);
  const tags: string[] = [];
  if (snap.stageIntel?.duels.length) {
    const hasReadyDuel = snap.stageIntel.duels.some(
      (d) => !isEventDeferred(d, s, snap.victorySlot, inFinish, Boolean(st.farming), snap.mixedAggro || snap.imminentReinforcement),
    );
    if (hasReadyDuel) tags.push('[일기토]');
    else if (!inFinish) tags.push('[일기토 예약]');
  }
  if ((snap.stageIntel?.treasures?.length ?? 0) > 0 && !inFinish) tags.push('[보물]');
  if (bestPlan.preMoves.length > 0) tags.push('[이동행동]');
  if (snap.stageIntel?.preferredVictory === 'exit') tags.push('[탈출]');
  if (inFinish) tags.push('[돌파]');
  else if (snap.mixedAggro) tags.push('[각개격파]');
  else if (snap.outnumbered) tags.push('[지형방어]');
  else if (snap.staticDefenders) tags.push('[공성]');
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
    topCandidates,
  };
}
