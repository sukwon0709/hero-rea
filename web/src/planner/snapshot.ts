// Battle snapshot construction, distance maps, and shared tactical helpers for the multi-turn planner.

import {
  classReach,
  decideActions,
  hasMpOverflowRisk,
  isSleepingEnemy,
  minEnemyDist,
  MODE_ATTACK,
  MODE_HOLD,
  MODE_MOVE,
  MODE_MOVE_ONLY,
  reachableCells,
  RECOVERY,
  type BattleState,
  type BattleUnit,
  type ItemAction,
  type Order,
  type PreMove,
  type Strategy,
  type TacticAction,
  type TacticalMap,
} from '../commander';
import { healUseful } from '../engine/battle/combat';
import { rangeCells, type Field } from '../engine/battle/hex';
import { attackPower, castableTactics, defencePower, healKind, maxHp, maxMp, physicalDamage, type ItemLookup } from '../engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SORCERER,
  CLASS_SUPPLY,
  moveCost,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_MP,
  TACTIC_POWER,
  terrainDefence,
  UNIT_SLOTS,
  UnitFlag,
  newUnit,
  type Officer,
  type Unit,
} from '../engine/battle/types';
import { officerUrgency } from '../level99';
import {
  hasImminentTurnAmbush,
  isBattleEndingEvent,
  type StageIntel,
} from '../stageintel';

export type BattlePhase = 'ISOLATE' | 'AMBUSH_OPEN' | 'SIEGE_HOLD' | 'FARM_DRAIN' | 'FINISH';

export const BATTLE_PHASE_LABEL: Record<BattlePhase, string> = {
  ISOLATE: '각개격파',
  AMBUSH_OPEN: '매복돌파',
  SIEGE_HOLD: '공성',
  FARM_DRAIN: '착즙육성',
  FINISH: '돌파',
};

export interface PlannerOptions {
  /** Maximum wall-clock planning time in milliseconds (default 4500, max safe ~29000 for 36s aiblob timeout). */
  budgetMs?: number;
  /** Optional deterministic evaluation-count cap (overrides wall-clock deadlines for reproducible tests/benchmarks). */
  maxEvaluations?: number;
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
  /** Fraction of rollouts ending in a *desired* victory (excludes premature boss kills / premature exits while farming). */
  desiredWinRate: number;
  /** Fraction of rollouts triggering a premature end (early boss kill/duel/exit forfeiting remaining enemies/treasures). */
  prematureEndRate: number;
  /** Fraction of rollouts recklessly springing an area ambush with a wounded/lone scout. */
  recklessAmbushRate: number;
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
  /** Explicit 5-state strategic phase classified for this turn. */
  phase?: BattlePhase;
  /** Top distinct finalists for optional cross-worker multi-seed verification shootout. */
  topCandidates?: CandidatePlan[];
}

export interface SimSnapshot {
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
  initTwoEnemySandbag: boolean;
  initIsolatedRecBoss: boolean;
  initHasRecNonBoss: boolean;
  initLurableSandbag: boolean;
  initLurable: { slot: number; rx: number; ry: number; dist: number } | null;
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
  routDistMap: Int16Array | null;
  initCmdX: number;
  initCmdY: number;
  bossDuelDist: number;
}

export const DEFAULT_FAST_SEEDS = [11, 47, 97];
export const DEFAULT_DEEP_SEEDS = [11, 29, 47, 73, 97];
export const DEFAULT_ULTRA_SEEDS = [11, 23, 29, 47, 73, 97, 131];
export const DEFAULT_VERIFY_SEEDS = [11, 19, 23, 29, 37, 47, 53, 61, 73, 83, 97, 107, 113, 131, 149, 163, 181];
export const ENEMY_COMMANDER = PLAYER_SLOTS;
export const EXIT_UNREACHABLE = 9999;

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

export function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

/**
 * Reverse-Dijkstra minimum walkable move-cost from every cell to all eligible exit zones for `cls`.
 * Eliminates Manhattan cul-de-sac traps (e.g. walls, rivers, or mountains between runner and exit).
 */
export function computeExitDistMap(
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
export function pickWalkableExitGoal(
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

export function ratio(u: Pick<BattleUnit, 'troops' | 'maxTroops'>): number {
  return u.maxTroops ? u.troops / u.maxTroops : 1;
}

export function needsExp(u: Pick<BattleUnit, 'level' | 'intel'>): boolean {
  return u.level < 99 && !hasMpOverflowRisk(u);
}

/** True when our squad has collapsed or faces overwhelming odds where emergency escape takes priority. */
export function isCombatCrisis(allyCount: number, enemyCount: number): boolean {
  return (
    (allyCount <= 1 && enemyCount >= 2) ||
    (allyCount <= 2 && enemyCount >= 4) ||
    (allyCount <= 3 && enemyCount >= 10) ||
    (enemyCount >= 18 && enemyCount >= allyCount * 4)
  );
}

/** Shortest Manhattan distance from any healthy battle-ending duel/adjacency actor to its target (-1 if none). */
export function computeBossDuelDist(s: BattleState, intel: StageIntel | null | undefined, victorySlot: number): number {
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
export function findPriorityWoundedAlly(s: BattleState, vipSlot: number, excludeSlot = NONE): BattleUnit | null {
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
export function squadRearCentroid(s: BattleState, excludeSlot = NONE): { x: number; y: number } | null {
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
export function canCastHpHeal(u: Pick<BattleUnit, 'cls' | 'level' | 'mp'>, learnTable: Uint8Array): boolean {
  if (u.mp < 4) return false;
  return castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, learnTable).some(
    (t) => t >= 24 && t <= 29,
  );
}

/** Picks the safest reachable cell that moves a support unit closer to `goal` without stepping into enemy threat ranges. */
export function pickSafeSupportStep(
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
export function pickBossMarchOrder(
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
  // If forward progress is genuinely plugged along a wall/river detour (curCost >= curManh + 4, advancing <= 1 cost)
  // and that ahead blocker is strikeable THIS turn, strike them immediately instead of inching 1 tile passively!
  if (cmdDistMap && strikeReach > 0 && (!bestStep || (curCost - bestCost <= 1 && curCost >= curManh + 4))) {
    const reachBlocker = s.enemies
      .filter((e) => {
        if (e.slot === cmd.slot) return false;
        const ec = costAt(e.x, e.y, e.y * s.width + e.x);
        return ec < curCost && cells.some((c) => dist(c, e) <= strikeReach);
      })
      .sort((a, b) => costAt(a.x, a.y, a.y * s.width + a.x) - costAt(b.x, b.y, b.y * s.width + b.x) || ratio(a) - ratio(b))[0];
    if (reachBlocker) {
      return {
        slot: u.slot,
        mode: MODE_MOVE,
        target: reachBlocker.slot,
        tx: reachBlocker.x,
        ty: reachBlocker.y,
        text: `${u.name}: 차단병 돌파 격파 → ${reachBlocker.name}`,
      };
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
/** Exact match to MAIN.EXE `rangeCells(CLASS_RANGE[u.cls])` (`hex.ts:90-115`). */
export function inPhysicalAttackRange(u: { x: number; y: number; cls: number }, foe: { x: number; y: number }): boolean {
  const r = CLASS_RANGE[u.cls] ?? 0xff;
  if (r === 0xff) return false;
  const dx = Math.abs(u.x - foe.x);
  const dy = Math.abs(u.y - foe.y);
  const manh = dx + dy;
  const cheb = Math.max(dx, dy);
  if (r === 0) return manh === 1;
  if (r === 1) return manh >= 1 && cheb <= 1;
  if (r === 2) return manh === 2;
  if (r === 3) return (dx === 1 && dy === 1) || (cheb === 2 && manh <= 3);
  if (r === 4) return (dx === 1 && dy === 1) || (cheb === 2 && manh <= 4) || (manh === 3 && (dx === 0 || dy === 0));
  return false;
}

export interface ChipFarmTarget {
  target: BattleUnit;
  isPreDuelBoss: boolean;
  isNonBossSandbag: boolean;
  isIsolatedRecBoss?: boolean;
}

/**
 * Computes the minimum HP `target` MUST retain after chipping so an active battle-ending duel/event
 * actor can still survive its own mandatory pre-event normal attack (`ai.ts:434 -> ai.ts:488`) before
 * `MAIN.EXE` `unitEvents` (`1cb6:8ad2`) fires the +100 EXP duel. Returns 0 if no duel actor is active.
 */
export function computeDuelSafeHpFloor(
  s: BattleState,
  terrain: Uint8Array,
  target: BattleUnit,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
): number {
  if (!stageIntel) return 0;
  const tgtTerr = terrain[target.y * s.width + target.x];
  const tgtDef = defencePower(
    {
      cls: target.cls,
      level: target.level,
      force: target.force ?? 65,
      lead: target.lead ?? 65,
      intel: target.intel ?? 65,
      hp: target.troops,
      exp: 0,
      items: target.items ?? [],
    },
    target.morale,
    () => undefined,
  );
  let maxActorDmg = 0;
  let hasActor = false;
  for (const ev of [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])]) {
    if (ev.enemyOfficer !== target.officer || !isBattleEndingEvent(ev, s, victorySlot)) continue;
    for (const u of s.ours) {
      if ((ev.actorOfficer !== 0x400 && ev.actorOfficer !== u.officer) || hasMpOverflowRisk(u)) continue;
      hasActor = true;
      const d = physicalDamage({
        attack: attackPower(
          {
            cls: u.cls,
            level: u.level,
            force: u.force ?? 65,
            lead: u.lead ?? 65,
            intel: u.intel ?? 65,
            hp: u.troops,
            exp: 0,
            items: u.items ?? [],
          },
          u.morale,
          () => undefined,
        ),
        defence: tgtDef,
        attackerClass: u.cls,
        defenderClass: target.cls,
        defenderTerrain: tgtTerr,
        defenderHp: target.troops,
        counter: false,
      });
      if (d > maxActorDmg) maxActorDmg = d;
    }
  }
  if (!hasActor) return 0;
  return Math.max(Math.round(target.maxTroops * 0.44), Math.ceil(maxActorDmg * 1.45) + 45);
}

/**
 * Finds a mobile non-boss enemy that can be lured onto a nearby `RECOVERY` tile (village/fortress/barracks)
 * via `MAIN.EXE` `isWeak` (`hp <= 40%`, `+50` influence on recovery terrain) when no 군악대 exists and the
 * static boss is NOT on a recovery tile.
 * Supports:
 *  - 2 enemies (`staticBoss + 1 mobile non-boss`) within `dist <= 8` of a recovery tile (pull-back + weaken).
 *  - 3 enemies when one mobile non-boss is ALREADY weak (`<= 45% HP`) within `dist <= 3` of a recovery tile.
 */
export function findLurableSandbag(
  s: BattleState,
  terrain?: Uint8Array | null,
  victorySlot: number = ENEMY_COMMANDER,
): { enemy: BattleUnit; rx: number; ry: number; distToRec: number } | null {
  if (!terrain || s.ours.length < 2 || s.enemies.length < 1 || s.enemies.length > 3) return null;
  if (s.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0)) return null;
  const cmd = victorySlot !== NONE ? s.enemies.find((e) => e.slot === victorySlot) : undefined;
  let candidates: BattleUnit[] = [];
  let avoidCmd = false;
  if (s.enemies.length === 1) {
    const lone = s.enemies[0];
    if (lone.mode === MODE_HOLD || RECOVERY.has(terrain[lone.y * s.width + lone.x])) return null;
    candidates = [lone];
  } else {
    if (!cmd || cmd.mode !== MODE_HOLD || RECOVERY.has(terrain[cmd.y * s.width + cmd.x])) return null;
    const nonBoss = s.enemies.filter((e) => e.slot !== cmd.slot);
    if (nonBoss.some((e) => RECOVERY.has(terrain[e.y * s.width + e.x]))) return null;
    candidates =
      s.enemies.length === 2
        ? nonBoss.filter((e) => e.mode !== MODE_HOLD)
        : nonBoss.filter((e) => e.mode !== MODE_HOLD && ratio(e) <= 0.45);
    avoidCmd = true;
  }
  let best: { enemy: BattleUnit; rx: number; ry: number; distToRec: number; score: number } | null = null;
  for (const other of candidates) {
    const mt = CLASS_MOVE_TYPE[other.cls] ?? 0;
    const foeMove = CLASS_MOVE[other.cls] ?? 4;
    const baseMax = s.enemies.length === 1 ? 6 : s.enemies.length === 2 ? 10 : 3;
    // An already-weak enemy (<=42% HP) only gets MAIN.EXE isWeak (+50) recovery attraction to tiles
    // within 1 move; capping rMax prevents multi-turn stalls chasing unreachable distant villages!
    const rMax = ratio(other) <= 0.42 ? Math.min(baseMax, foeMove + 1) : baseMax;
    const noCounter = CLASS_ATTACK_TYPE[other.cls] !== 0 ? 1 : 0;
    for (let y = Math.max(0, other.y - rMax); y <= Math.min(s.height - 1, other.y + rMax); y++) {
      for (let x = Math.max(0, other.x - rMax); x <= Math.min(s.width - 1, other.x + rMax); x++) {
        const idx = y * s.width + x;
        if (!RECOVERY.has(terrain[idx]) || moveCost(mt, terrain[idx]) === 0xff) continue;
        const d = Math.abs(x - other.x) + Math.abs(y - other.y);
        if (d > rMax) continue;
        if (avoidCmd && cmd && Math.abs(x - cmd.x) + Math.abs(y - cmd.y) <= 2) continue;
        const def = terrainDefence(terrain[idx]);
        const sc = noCounter * 20 + def * 0.5 + other.level * 2 - d * 6;
        if (!best || sc > best.score) {
          best = { enemy: other, rx: x, ry: y, distToRec: d, score: sc };
        }
      }
    }
  }
  return best ? { enemy: best.enemy, rx: best.rx, ry: best.ry, distToRec: best.distToRec } : null;
}

/**
 * Identifies a general safe physical chip-farming target when turns remain:
 * 1) Lone enemy standing on a HP-regenerating tile (`RECOVERY`: village/fortress/barracks, >=25% HP).
 * 2) Two enemies remaining with NO 군악대: static `MODE_HOLD` boss (not on recovery) + 1 non-boss standing
 *    on a `RECOVERY` tile that heals +150..+250 HP every turn.
 * 3) Lone static boss with a live battle-ending duel/event actor where at least one OTHER healthy
 *    `needsExp` ally can safely chip above `computeDuelSafeHpFloor` before the duel finishes it!
 */
export function pickChipFarmTarget(
  s: BattleState,
  terrain?: Uint8Array | null,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
): ChipFarmTarget | null {
  if (!terrain || s.ours.length < 2) return null;
  const hasBand = s.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0);
  const isEndingActorOn = (u: BattleUnit, foe: BattleUnit) =>
    Boolean(
      stageIntel &&
        [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])].some(
          (ev) =>
            ev.enemyOfficer === foe.officer &&
            (ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer) &&
            isBattleEndingEvent(ev, s, victorySlot),
        ),
    );
  const hasChipperFor = (foe: BattleUnit) =>
    s.ours.some(
      (u) =>
        needsExp(u) &&
        classReach(u.cls) > 0 &&
        u.cls !== CLASS_BAND &&
        u.cls !== CLASS_SUPPLY &&
        !hasMpOverflowRisk(u) &&
        !isEndingActorOn(u, foe),
    );

  if (s.enemies.length === 1) {
    const lone = s.enemies[0];
    if (RECOVERY.has(terrain[lone.y * s.width + lone.x]) && hasChipperFor(lone)) {
      return { target: lone, isPreDuelBoss: false, isNonBossSandbag: false };
    }
    if (isSleepingEnemy(lone) && stageIntel) {
      const duelFloor = computeDuelSafeHpFloor(s, terrain, lone, stageIntel, victorySlot);
      if (duelFloor > 0 && lone.troops > duelFloor) {
        const chippers = selectSafeChippers(s, terrain, lone, NONE, stageIntel, victorySlot, undefined, true);
        if (chippers.length > 0) {
          return { target: lone, isPreDuelBoss: true, isNonBossSandbag: false };
        }
      }
    }
    return null;
  }

  if (s.enemies.length === 2 && !hasBand) {
    const cmd = victorySlot !== NONE ? s.enemies.find((e) => e.slot === victorySlot) : undefined;
    const other = cmd ? s.enemies.find((e) => e.slot !== cmd.slot) : undefined;
    if (
      cmd &&
      other &&
      cmd.mode === MODE_HOLD &&
      !RECOVERY.has(terrain[cmd.y * s.width + cmd.x]) &&
      RECOVERY.has(terrain[other.y * s.width + other.x]) &&
      hasChipperFor(other)
    ) {
      return { target: other, isPreDuelBoss: false, isNonBossSandbag: true };
    }
  }

  // General Isolated Recovery-Tile Boss Farming: when the commander stands on a RECOVERY tile right beside
  // our squad (dist <= 4) while all remaining non-bosses (<= 4) are distant sleeping garrison guards outside
  // wake reach and far from the boss (dist >= 10), chip-farming + MP-draining the regenerating boss right here
  // yields 3x+ more EXP than marching across the map!
  if (s.enemies.length >= 2 && s.enemies.length <= 5 && victorySlot !== NONE) {
    const cmd = s.enemies.find((e) => e.slot === victorySlot);
    if (
      cmd &&
      RECOVERY.has(terrain[cmd.y * s.width + cmd.x]) &&
      s.ours.some((u) => dist(u, cmd) <= 4) &&
      hasChipperFor(cmd) &&
      s.enemies.every((e) => {
        if (e.slot === cmd.slot) return true;
        if (!isSleepingEnemy(e) || dist(e, cmd) < 10) return false;
        const wakeReach = (CLASS_MOVE[e.cls] ?? 4) + Math.max(1, classReach(e.cls)) + 1;
        return s.ours.every((u) => dist(u, e) > wakeReach);
      })
    ) {
      return { target: cmd, isPreDuelBoss: false, isNonBossSandbag: false, isIsolatedRecBoss: true };
    }
  }
  return null;
}

/**
 * Selects up to 3 overkill-safe chippers for `target` using exact deterministic `MAIN.EXE` `physicalDamage`
 * math so recovery-tile sandbags (+150..+250 HP/turn) and pre-duel bosses are NEVER accidentally killed
 * (nor pushed below `computeDuelSafeHpFloor`), and `leader`/`vipSlot` never risk fatal retaliation.
 */
export function selectSafeChippers(
  s: BattleState,
  terrain: Uint8Array,
  target: BattleUnit,
  vipSlot: number = NONE,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
  inDebuffFn?: (u: BattleUnit, availNow: number[]) => boolean,
  ignoreAllyHp = false,
): BattleUnit[] {
  const hasBand = s.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0);
  const tgtTerr = terrain[target.y * s.width + target.x];
  const tgtOff = {
    cls: target.cls,
    level: target.level,
    force: target.force ?? 65,
    lead: target.lead ?? 65,
    intel: target.intel ?? 65,
    hp: target.troops,
    exp: 0,
    items: target.items ?? [],
  };
  const tgtDef = defencePower(tgtOff, target.morale, () => undefined);
  const tgtAtk = attackPower(tgtOff, target.morale, () => undefined);
  const duelFloor = computeDuelSafeHpFloor(s, terrain, target, stageIntel, victorySlot);
  const tgtOnRec = RECOVERY.has(tgtTerr);
  const tgtMoraleLow = target.morale <= 20;
  // MAIN.EXE physicalDamage is 100% deterministic (no crits!) and RECOVERY tiles heal +20% HP every turn;
  // keeping minRemain tight (5% / 28 HP when morale > 20) lets fighters safely pin mobile sandbags <= 20% HP!
  const minRemain =
    duelFloor > 0
      ? duelFloor
      : tgtOnRec
        ? tgtMoraleLow
          ? Math.max(100, Math.round(target.maxTroops * 0.2))
          : Math.max(28, Math.round(target.maxTroops * 0.05))
        : Math.max(90, Math.round(target.maxTroops * 0.22));
  let hpBudget = target.troops - minRemain;
  if (hpBudget <= 0) return [];
  const isEndingActor = (x: BattleUnit) =>
    Boolean(
      stageIntel &&
        [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])].some(
          (ev) =>
            ev.enemyOfficer === target.officer &&
            (ev.actorOfficer === 0x400 || ev.actorOfficer === x.officer) &&
            isBattleEndingEvent(ev, s, victorySlot),
        ),
    );

  const cands: { unit: BattleUnit; dmg: number }[] = [];
  for (const x of s.ours) {
    if (!needsExp(x) || x.cls === CLASS_BAND || x.cls === CLASS_SUPPLY || hasMpOverflowRisk(x)) continue;
    if ((x.flags & UnitFlag.Confused) !== 0 || classReach(x.cls) <= 0) continue;
    if (isEndingActor(x)) continue;
    const isProt = x.slot === s.leader || x.slot === vipSlot;
    const isRanged = classReach(x.cls) >= 2;
    if (hasBand && !isRanged) continue;
    const minAllyRatio = isRanged ? (isProt ? 0.55 : 0.38) : isProt ? 0.62 : 0.48;
    if (!ignoreAllyHp && ratio(x) < minAllyRatio) continue;
    const xNow = castableTactics({ cls: x.cls, level: x.level } as Parameters<typeof castableTactics>[0], x.mp, s.learnTable);
    if (xNow.some((t) => t >= 30 && t <= 35)) continue;
    if (inDebuffFn && inDebuffFn(x, xNow)) continue;

    const xOff = {
      cls: x.cls,
      level: x.level,
      force: x.force ?? 65,
      lead: x.lead ?? 65,
      intel: x.intel ?? 65,
      hp: ignoreAllyHp ? x.maxTroops : x.troops,
      exp: 0,
      items: x.items ?? [],
    };
    const dmg = physicalDamage({
      attack: attackPower(xOff, x.morale, () => undefined),
      defence: tgtDef,
      attackerClass: x.cls,
      defenderClass: target.cls,
      defenderTerrain: tgtTerr,
      defenderHp: target.troops,
      counter: false,
    });
    const meleeCounterRisk = tgtOnRec && !isRanged && classReach(target.cls) === 1 && CLASS_ATTACK_TYPE[x.cls] === 0;
    // MAIN.EXE physicalDamage is 100% deterministic (never random); extra factor only covers counterattacks!
    const worstDmg = Math.ceil(dmg * (meleeCounterRisk ? 1.45 : 1.06));
    if (worstDmg >= target.troops * 0.85 || worstDmg > hpBudget) continue;
    if (!isRanged) {
      const retal = physicalDamage({
        attack: tgtAtk,
        defence: defencePower(xOff, x.morale, () => undefined),
        attackerClass: target.cls,
        defenderClass: x.cls,
        defenderTerrain: 0,
        defenderHp: ignoreAllyHp ? x.maxTroops : x.troops,
        counter: false,
      });
      if (retal >= (ignoreAllyHp ? x.maxTroops : x.troops) * (isProt ? 0.5 : 0.85)) continue;
    }
    cands.push({ unit: x, dmg: worstDmg });
  }

  cands.sort(
    (a, b) =>
      (classReach(b.unit.cls) >= 2 ? 1 : 0) - (classReach(a.unit.cls) >= 2 ? 1 : 0) ||
      a.unit.level - b.unit.level ||
      dist(a.unit, target) - dist(b.unit, target),
  );
  const pickGreedy = (list: { unit: BattleUnit; dmg: number }[]) => {
    let rem = hpBudget;
    let total = 0;
    const out: BattleUnit[] = [];
    for (const c of list) {
      if (out.length >= 3) break;
      if (c.dmg <= rem) {
        out.push(c.unit);
        rem -= c.dmg;
        total += c.dmg;
      }
    }
    return { units: out, total };
  };
  let best = pickGreedy(cands);
  // MAIN.EXE runs runRegen (+20% = max/5) BEFORE AiMode.Wait isWeak (<=40% = 2*(max/5) or morale<40).
  // Pin mobile recovery-tile sandbags to <=20% HP before enemy turn so regen lands <=40% and keeps them glued to the tile!
  const pinThresh = Math.trunc(target.maxTroops / 5);
  if (
    tgtOnRec &&
    target.mode !== MODE_HOLD &&
    target.morale >= 40 &&
    target.troops - best.total > pinThresh &&
    cands.length > 1
  ) {
    const needPinDmg = target.troops - pinThresh;
    const byHeavy = cands.slice().sort((a, b) => b.dmg - a.dmg || a.unit.level - b.unit.level);
    const heavy = pickGreedy(byHeavy);
    if (heavy.total >= needPinDmg || heavy.total > best.total) {
      best = heavy;
    }
  }
  return best.units;
}

export function computeFarmResources(
  s: BattleState,
  terrain?: Uint8Array | null,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
): {
  hasBand: boolean;
  bandCount: number;
  farmableMp: number;
  bandPotential: number;
  chipFarmReady: boolean;
  twoEnemySandbag: boolean;
  isolatedRecBoss: boolean;
} {
  const bandCount = s.ours.filter((u) => u.cls === CLASS_BAND).length;
  const hasBand = bandCount > 0;
  const anyNeedyAlly = s.ours.some((a) => a.troops < a.maxTroops || a.morale < 100 || (a.flags & UnitFlag.Confused) !== 0);
  const anyEnemyHighMorale = s.enemies.some((e) => {
    if ((e.flags & UnitFlag.Confused) === 0 || e.morale > 25) return true;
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
  const chipInfo = pickChipFarmTarget(s, terrain, stageIntel, victorySlot);
  const chipFarmReady = Boolean(chipInfo);
  const twoEnemySandbag = Boolean(chipInfo?.isNonBossSandbag);
  const isolatedRecBoss = Boolean(chipInfo?.isIsolatedRecBoss);
  return { hasBand, bandCount, farmableMp, bandPotential, chipFarmReady, twoEnemySandbag, isolatedRecBoss };
}

/**
 * Picks a safe non-countering tank-sponge (`CLASS_ATTACK_TYPE[cls] !== 0`, 0% counterattack chance in MAIN.EXE)
 * to park at `dist === 1` beside `loneFoe` during `FARM_DRAIN` so `loneFoe`'s harmless melee hits create fresh
 * HP + morale deficits every turn for `군악대` `#21 격려` (4 MP, +12 EXP) and `수송대` `#24 원조` (6 MP, +12 EXP) —
 * 6x more EXP/MP than area `#30/#33`!
 *
 * Priority 0: Archers (`cls = 3,4,5`) — blind spot at `dist === 1`, NEVER physically attacks `loneFoe` even at 0 MP!
 * Priority 1: Non-countering melee (`cls = 0,1,2,6,7,8`) that can stay `Acted` via direct tactic (`#18` on morale>25
 *             or `#21..#29`) OR when `loneFoe` stands on a `RECOVERY` tile at >=48% HP.
 */
export function pickFarmTankSponge(
  s: BattleState,
  terrain: Uint8Array,
  loneFoe: BattleUnit,
  vipSlot: number = NONE,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
): BattleUnit | null {
  if (classReach(loneFoe.cls) !== 1) return null;
  if (loneFoe.cls === CLASS_SORCERER && loneFoe.mp >= 4) return null;
  const hasBand = s.ours.some((u) => u.cls === CLASS_BAND && (u.flags & UnitFlag.Confused) === 0);
  const hasSingleHealSupport = s.ours.some((u) => {
    if ((u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY) || !needsExp(u)) return false;
    if ((u.flags & UnitFlag.Confused) !== 0) return false;
    const effMp = hasBand ? Math.max(u.mp, 8) : u.mp;
    if (effMp < 4) return false;
    return castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], effMp, s.learnTable).some(
      (t) => t >= 21 && t <= 29,
    );
  });
  if (!hasSingleHealSupport) return null;

  const foeOnRec = RECOVERY.has(terrain[loneFoe.y * s.width + loneFoe.x]);
  const foeAtk = attackPower(
    {
      cls: loneFoe.cls,
      level: loneFoe.level,
      force: loneFoe.force ?? 65,
      lead: loneFoe.lead ?? 65,
      intel: loneFoe.intel ?? 65,
      hp: loneFoe.troops,
      exp: 0,
      items: loneFoe.items ?? [],
    },
    loneFoe.morale,
    () => undefined,
  );
  const isEndingActor = (u: BattleUnit) =>
    Boolean(
      stageIntel &&
        [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])].some(
          (ev) =>
            ev.enemyOfficer === loneFoe.officer &&
            (ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer) &&
            isBattleEndingEvent(ev, s, victorySlot),
        ),
    );

  let best: { unit: BattleUnit; tier: number; score: number } | null = null;
  for (const u of s.ours) {
    if (u.slot === s.leader || u.slot === vipSlot) continue;
    if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || u.cls === CLASS_SORCERER) continue;
    if (CLASS_ATTACK_TYPE[u.cls] === 0) continue; // 산적/무도가 can counterattack!
    if ((u.flags & UnitFlag.Confused) !== 0 || hasMpOverflowRisk(u)) continue;
    if (ratio(u) < 0.65 || isEndingActor(u)) continue;

    const uDef = defencePower(
      {
        cls: u.cls,
        level: u.level,
        force: u.force ?? 65,
        lead: u.lead ?? 65,
        intel: u.intel ?? 65,
        hp: u.troops,
        exp: 0,
        items: u.items ?? [],
      },
      u.morale,
      () => undefined,
    );
    const estHit = physicalDamage({
      attack: foeAtk,
      defence: uDef,
      attackerClass: loneFoe.cls,
      defenderClass: u.cls,
      defenderTerrain: 0,
      defenderHp: u.troops,
      counter: false,
    });
    if (estHit >= u.maxTroops * 0.44 || estHit >= u.troops * 0.55) continue;

    const isArcher = u.cls === 3 || u.cls === 4 || u.cls === 5;
    let tier = -1;
    if (isArcher) {
      // Blind spot at dist === 1: NEVER attacks loneFoe physically even with 0 MP!
      tier = 0;
    } else {
      const availNow = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
      const canStayActed =
        availNow.some((t) => (t >= 18 && t <= 20 && loneFoe.morale > 25) || (t >= 30 && t <= 35)) ||
        (u.morale < 100 && availNow.some((t) => t >= 21 && t <= 23)) ||
        (u.troops < u.maxTroops && availNow.some((t) => t >= 24 && t <= 29));
      const safeArrival = dist(u, loneFoe) === 1 || (foeOnRec ? ratio(loneFoe) >= 0.48 : ratio(loneFoe) >= 0.6);
      if ((canStayActed && safeArrival) || (foeOnRec && ratio(loneFoe) >= 0.48)) {
        tier = 1;
      }
    }
    if (tier < 0) continue;

    // Prefer already-adjacent sponge, higher HP/durability, and lower damage taken
    const sc = (dist(u, loneFoe) === 1 ? 100 : -dist(u, loneFoe) * 10) + u.troops * 0.02 - estHit * 0.05;
    if (!best || tier < best.tier || (tier === best.tier && sc > best.score)) {
      best = { unit: u, tier, score: sc };
    }
  }
  return best ? best.unit : null;
}

/** True when the enemy in `slot` (e.g. stage boss) can strike or cast on `(x, y)` on its next turn. */
export function isThreatenedBySlot(tmap: TacticalMap, slot: number, x: number, y: number, width: number): boolean {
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

export function makeItemLookup(s: BattleState, fallback?: ItemLookup): ItemLookup {
  if (s.itemTable && s.itemTable.length > 0) {
    const tbl = s.itemTable;
    return (id: number) => tbl[id] ?? fallback?.(id);
  }
  return fallback ?? (() => undefined);
}

export function buildSnapshot(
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
      const isControlled = controlledMask === 0 || (controlledMask & (1 << bu.slot)) !== 0;
      if (isControlled) {
        playerSlots.push(bu.slot);
        initPlayerHp += o.hp;
        initPlayerMp += bu.mp;
        initPlayerCount++;
        initExpTotal.set(bu.slot, o.level * 100 + o.exp);
      }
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
  const immAmb = hasImminentTurnAmbush(intel, s.turn, 2);
  const imminentReinforcement = Boolean(immAmb && (immAmb.spawnCount ?? 2) >= 2);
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
  let routDistMap: Int16Array | null = null;
  const initCmdX = cmdUnit ? cmdUnit.x : -1;
  const initCmdY = cmdUnit ? cmdUnit.y : -1;
  if (cmdUnit) {
    const rawCmdMap = computeExitDistMap(w, h, mapTerrain, 0, [
      { x1: cmdUnit.x, y1: cmdUnit.y, x2: cmdUnit.x, y2: cmdUnit.y },
    ]);
    if (rawCmdMap[cmdUnit.y * w + cmdUnit.x] < EXIT_UNREACHABLE) {
      cmdDistMap = rawCmdMap;
    }
  } else if (s.enemies.length > 0) {
    routDistMap = computeExitDistMap(
      w,
      h,
      mapTerrain,
      0,
      s.enemies.map((e) => ({ x1: e.x, y1: e.y, x2: e.x, y2: e.y })),
    );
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
    intel?.ambushes?.some((a) => a.kind === 'turn' && (a.spawnCount ?? 2) >= 2 && (a.turn === 0 || a.turn > s.turn + 1)),
  );
  const initHasRecNonBoss = Boolean(
    cmdUnit &&
      cmdUnit.mode === MODE_HOLD &&
      !bossOnRecovery &&
      s.enemies.some((e) => e.slot !== victorySlot && RECOVERY.has(mapTerrain[e.y * w + e.x])),
  );
  const lurableInfo = findLurableSandbag(s, mapTerrain, victorySlot);
  const initLurableSandbag = Boolean(lurableInfo);
  const initLurable = lurableInfo
    ? { slot: lurableInfo.enemy.slot, rx: lurableInfo.rx, ry: lurableInfo.ry, dist: lurableInfo.distToRec }
    : null;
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
    const earlySnowballMul =
      (slot === s.leader && o.level < 40) || ((o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) && o.level < 24)
        ? 1.2
        : 1.0;
    initUrgencyWeight.set(slot, urg.weight * earlySnowballMul);
  }
  const farmRes = computeFarmResources(s, mapTerrain, intel, victorySlot);
  const bossDuelDist = computeBossDuelDist(s, intel, victorySlot);
  const activeSlots: number[] = [];
  for (let i = 0; i < UNIT_SLOTS; i++) {
    if (units[i].status === Status.Field) activeSlots.push(i);
  }

  const effectiveTurnLimit =
    intel?.scriptDeadline && intel.scriptDeadline > 1
      ? s.turnLimit > 0
        ? Math.min(s.turnLimit, intel.scriptDeadline - 1)
        : intel.scriptDeadline - 1
      : s.turnLimit;

  return {
    width: w,
    height: h,
    terrain: mapTerrain,
    learn: s.learnTable,
    weather: s.weather ?? 0,
    closeup: s.closeup ?? false,
    turn: s.turn,
    turnLimit: effectiveTurnLimit,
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
    initTwoEnemySandbag: farmRes.twoEnemySandbag,
    initIsolatedRecBoss: farmRes.isolatedRecBoss,
    initHasRecNonBoss,
    initLurableSandbag,
    initLurable,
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
    routDistMap,
    initCmdX,
    initCmdY,
    bossDuelDist,
  };
}

const EMPTY_PLAYER_RECORDS = new Uint8Array(PLAYER_SLOTS * 14);

export function snapshotToBattleState(
  units: Unit[],
  officers: Officer[],
  snap: SimSnapshot,
  turn: number,
  weather: number,
): BattleState {
  const ours: BattleUnit[] = [];
  const enemies: BattleUnit[] = [];
  const bySlot = new Map<number, BattleUnit>();
  const active = snap.activeSlots;
  for (let k = 0; k < active.length; k++) {
    const u = units[active[k]];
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
    playerRecords: EMPTY_PLAYER_RECORDS,
    leader: snap.leader,
    learnTable: snap.learn,
    weather,
    closeup: snap.closeup,
  };
}

/**
 * Planner-only full-squad tactic augmentation (leaves commander.ts `decideActions` untouched for evolver parity):
 * starts with `decideActions` (emergency heals/cures + late-battle farming) and layers on safe +8/+12 EXP standing
 * tactics for every unacted `needsExp` unit that is NOT `MODE_MOVE_ONLY` during `strategy.farming && !inFinish`.
 * Non-combat supports (군악대/수송대) cast every turn they hold; casters/backliners/holding units cast when they
 * aren't skipping an adjacent attack. Classic DOS `aiblob.asm` executes these cleanly in DGROUP.
 */
export function augmentPlannerActions(
  s: BattleState,
  strategy: Strategy,
  orders: Order[],
  vipSlot: number = NONE,
  inFinish = false,
): TacticAction[] {
  const canHelpPriorityHurt = (u: BattleUnit, hurt: BattleUnit): boolean =>
    ((hurt.flags & UnitFlag.Confused) !== 0) || (hurt.troops < hurt.maxTroops && canCastHpHeal(u, s.learnTable));
  const actions = decideActions(s, strategy, orders, vipSlot).filter((a) => {
    const u = s.bySlot.get(a.slot);
    if (!u) return true;
    if (hasMpOverflowRisk(u)) return false;
    const isHealerOrSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || canCastHpHeal(u, s.learnTable);
    if (!isHealerOrSupport) return true;
    const tgt = s.bySlot.get(a.target);
    if (tgt && (tgt.slot !== u.slot || minEnemyDist(s, u) <= 3) && (ratio(tgt) < 0.72 || (tgt.flags & UnitFlag.Confused) !== 0)) return true;
    const hurtPrio = findPriorityWoundedAlly(s, vipSlot, u.slot);
    return !(hurtPrio && canHelpPriorityHurt(u, hurtPrio) && dist(u, hurtPrio) > 4);
  });
  if (!strategy.farming || inFinish || !s.enemies.length || actions.length >= 15) return actions;

  const orderBySlot = new Map(orders.map((o) => [o.slot, o]));
  const used = new Set(actions.map((a) => a.slot));
  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((u) => u.slot < PLAYER_SLOTS);
  const lateSpared =
    s.enemies.length <= 2 ||
    (s.enemies.length <= 5 &&
      s.enemies.filter((e) => !isSleepingEnemy(e) || s.ours.some((u) => dist(u, e) < 12)).length <= 1);

  const unitsInShape = (u: BattleUnit, shape: number, wantAllies: boolean): BattleUnit[] => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, wantAllies).map(([x, y]) => y * s.width + x));
    const pool = wantAllies ? allies : s.enemies;
    return pool.filter((t) => cells.has(t.y * s.width + t.x));
  };

  const simHp = new Map<number, number>();
  const simMorale = new Map<number, number>();
  const simConfused = new Map<number, boolean>();
  for (const a of allies) {
    simHp.set(a.slot, a.troops);
    simMorale.set(a.slot, a.morale);
    simConfused.set(a.slot, (a.flags & UnitFlag.Confused) !== 0);
  }
  const applySimHeal = (caster: BattleUnit, tactic: number, targetSlot: number) => {
    if (tactic < 21 || tactic > 35) return;
    const k = healKind(tactic);
    const p = tactic >= 30 ? (tactic - 30) % 3 : TACTIC_POWER[tactic];
    const hpGain = (k & 1) ? (p + 1) * 600 + Math.trunc(((caster.level * (caster.intel ?? 65)) & 0xffff) / 20) : 0;
    const moraleGain = (k & 2) ? (p + 3) * 10 + Math.trunc(caster.level / 10) : 0;
    const targets =
      tactic >= 30
        ? unitsInShape(caster, p | 0x80, true)
        : (() => {
            const t = s.bySlot.get(targetSlot);
            return t ? [t] : [];
          })();
    for (const t of targets) {
      if (hpGain > 0) simHp.set(t.slot, Math.min(t.maxTroops, (simHp.get(t.slot) ?? t.troops) + hpGain));
      if (moraleGain > 0) {
        const nm = Math.min(100, (simMorale.get(t.slot) ?? t.morale) + moraleGain);
        simMorale.set(t.slot, nm);
        if (nm >= 80) simConfused.set(t.slot, false);
      }
    }
  };
  for (const a of actions) {
    const cu = s.bySlot.get(a.slot);
    if (cu) applySimHeal(cu, a.tactic, a.target);
  }

  const canHeal = (t: BattleUnit, tactic: number) =>
    healUseful(
      healKind(tactic),
      { cls: t.cls, level: t.level, hp: simHp.get(t.slot) ?? t.troops } as Parameters<typeof healUseful>[1],
      simMorale.get(t.slot) ?? t.morale,
      simConfused.get(t.slot) ?? (t.flags & UnitFlag.Confused) !== 0,
    );

  // Detect active tank-sponge loop on a lone unconfused melee foe: prefer #18..#20 (morale drop) over #15..#17
  // (confusion) so the foe keeps hitting our non-countering tank to feed #21/#24 (+12 EXP/turn)!
  const loneEnemy = s.enemies.length === 1 ? s.enemies[0] : null;
  const activeSpongeLoop = Boolean(
    loneEnemy &&
      classReach(loneEnemy.cls) === 1 &&
      (loneEnemy.cls !== CLASS_SORCERER || loneEnemy.mp < 4) &&
      (loneEnemy.flags & UnitFlag.Confused) === 0 &&
      s.ours.some(
        (u) =>
          u.slot !== s.leader &&
          u.slot !== vipSlot &&
          CLASS_ATTACK_TYPE[u.cls] !== 0 &&
          ratio(u) >= 0.65 &&
          dist(u, loneEnemy) === 1,
      ) &&
      s.ours.some(
        (u) =>
          (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) &&
          needsExp(u) &&
          u.mp >= 4 &&
          castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).some(
            (t) => t >= 21 && t <= 29,
          ),
      ),
  );

  // Supports (군악대/수송대, +12 EXP for #21..#29) claim single-target heals BEFORE +8 EXP non-supports!
  const casterOrder = s.ours
    .slice()
    .sort((a, b) => {
      const aSup = a.cls === CLASS_BAND || a.cls === CLASS_SUPPLY ? 0 : 1;
      const bSup = b.cls === CLASS_BAND || b.cls === CLASS_SUPPLY ? 0 : 1;
      return aSup - bSup || a.slot - b.slot;
    });

  for (const u of casterOrder) {
    if (actions.length >= 15) break;
    if (used.has(u.slot) || !needsExp(u) || u.mp < 4) continue;
    if (u.flags & (UnitFlag.Confused | UnitFlag.Acted)) continue;
    const ord = orderBySlot.get(u.slot);
    if (ord && ord.mode === MODE_MOVE_ONLY) continue;

    const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
    const isHealerOrSupport = isSupport || canCastHpHeal(u, s.learnTable);
    const isCaster = u.cls === CLASS_SORCERER;
    const holding = !ord || ord.mode === MODE_HOLD;
    const reach = classReach(u.cls);
    const foeInAtkReach = reach > 0 && s.enemies.some((e) => dist(u, e) <= reach);

    // Never reward a stranded HP healer (far from squad or wounded 유비/VIP) for idling in place to cast filler heals,
    // without blocking non-HP-healer 군악대 from firing #30 대격려!
    if (isHealerOrSupport) {
      const hurtLeaderOrVip = findPriorityWoundedAlly(s, vipSlot, u.slot);
      if (hurtLeaderOrVip && canHelpPriorityHurt(u, hurtLeaderOrVip) && dist(u, hurtLeaderOrVip) > 4) continue;
      if (isSupport && !lateSpared) {
        const canAreaNow = castableTactics(
          { cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0],
          u.mp,
          s.learnTable,
        ).some((t) => t >= 30 && t <= 35);
        const rear = squadRearCentroid(s, u.slot);
        if (!canAreaNow && rear && dist(u, rear) > 5) continue;
      }
    }

    // During active combat (>2 foes), never override a fighter's physical attack/kill when an enemy is in reach,
    // and never interrupt an advancing/attacking fighter unless it is holding!
    if (!isSupport && !lateSpared) {
      if (!isCaster && foeInAtkReach) continue;
      if (!holding) {
        if (foeInAtkReach) continue;
        if (!isCaster && u.slot !== s.leader) continue;
      }
    }

    const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
    if (!avail.length) continue;

    const singleHeals = avail.filter((t) => t >= 21 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    const hpHealsOnly = singleHeals.filter((t) => t >= 24);
    const areaHeals = avail.filter((t) => t >= 30 && t <= 35).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    const debuffs = avail
      .filter((t) => t >= 15 && t <= 20)
      .sort((a, b) => {
        if (activeSpongeLoop) {
          return (a >= 18 ? 0 : 1) - (b >= 18 ? 0 : 1) || TACTIC_MP[a] - TACTIC_MP[b];
        }
        return (a <= 17 ? 0 : 1) - (b <= 17 ? 0 : 1) || TACTIC_MP[a] - TACTIC_MP[b];
      });

    let pick: TacticAction | null = null;
    const expSup = isSupport ? 12 : 8;
    const anySimHurt = allies.some((a) => (simHp.get(a.slot) ?? a.troops) < a.maxTroops * 0.72);

    // 1) Support single heals (+12 EXP for 군악대/수송대, +8 EXP for 유비/others)
    if (isSupport || anySimHurt || holding || u.slot === s.leader) {
      if (anySimHurt) {
        for (const t of hpHealsOnly) {
          const needy = unitsInShape(u, TACTIC_POWER[t] | 0x80, true)
            .filter((a) => (simHp.get(a.slot) ?? a.troops) < a.maxTroops * 0.82 && canHeal(a, t))
            .sort(
              (a, b) =>
                (a.slot === s.leader || a.slot === vipSlot ? -1 : 0) - (b.slot === s.leader || b.slot === vipSlot ? -1 : 0) ||
                (simHp.get(a.slot) ?? a.troops) / Math.max(1, a.maxTroops) -
                  (simHp.get(b.slot) ?? b.troops) / Math.max(1, b.maxTroops),
            )[0];
          if (needy) {
            pick = { slot: u.slot, tactic: t, target: needy.slot, exp: expSup, text: `${u.name}: [육성 치유] #${t} → ${needy.name} (+${expSup} EXP)` };
            break;
          }
        }
      }
      if (!pick) {
        for (const t of singleHeals) {
          const needy = unitsInShape(u, TACTIC_POWER[t] | 0x80, true).find((a) => canHeal(a, t));
          if (needy) {
            pick = { slot: u.slot, tactic: t, target: needy.slot, exp: expSup, text: `${u.name}: [육성 보조] #${t} → ${needy.name} (+${expSup} EXP)` };
            break;
          }
        }
      }
    }

    // 2) Guaranteed +8 EXP area heals (#30..#35 — always succeed even at 100% HP/morale!)
    if (!pick && areaHeals.length) {
      const t = areaHeals[0];
      pick = { slot: u.slot, tactic: t, target: u.slot, exp: 8, text: `${u.name}: [육성 광역] #${t} (+8 EXP)` };
    }

    // 3) Guaranteed +8 EXP debuffs (#15..#17 confusion first, or #18..#20 morale drop first during active tank-sponge loop)
    if (!pick && debuffs.length) {
      for (const t of debuffs) {
        if (activeSpongeLoop && t <= 17) continue; // keep lone melee foe awake to feed #21/#24 tank-sponge!
        const foes = unitsInShape(u, TACTIC_POWER[t] | 0x80, false);
        const foe =
          t <= 17
            ? foes.find((e) => (e.flags & UnitFlag.Confused) === 0) ?? (lateSpared ? foes[0] : undefined)
            : foes.find((e) => !lateSpared || (e.flags & UnitFlag.Confused) === 0 || e.morale > 25);
        if (foe) {
          pick = { slot: u.slot, tactic: t, target: foe.slot, exp: 8, text: `${u.name}: [육성 방해] #${t} → ${foe.name} (+8 EXP)` };
          break;
        }
      }
    }

    if (pick) {
      actions.push(pick);
      used.add(u.slot);
      applySimHeal(u, pick.tactic, pick.target);
    }
  }
  return actions;
}

/**
 * Computes how many turns before turnLimit the squad must switch from EXP farming to decisive victory
 * (boss kill or emergency escape), accounting for terrain-slowed average squad march distance on large maps.
 */
export function computeDynamicFinishTurns(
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
  routEnemyCount = 0,
  routStaticOnly = false,
): number {
  if (onlyBossLeft && !hasAreaAmbush) {
    if (bossDuelDist >= 0) {
      const duelSteps = Math.ceil(bossDuelDist / 2.8) + 2;
      return Math.max(3, Math.min(baseFinishTurns + 2, duelSteps));
    }
    // Safe Full-Turn Drain (2099+): when ONLY the lone boss remains, no ambushes exist, the squad still has
    // active farming resources (군악대 / MP / chipper), and 3+ healthy fighters are already staged beside the boss,
    // tighten finishTurns to exact kill window + safety buffer (extra buffer for fortress-regenerating bosses!).
    if (hasFarmRes && initMinCmdDist <= 4 && initAvgCmdDist <= 10 && fighterCount >= 3) {
      const killTurns = bossOnRecovery
        ? bossHpRatio > 0.7
          ? 5
          : bossHpRatio > 0.35
            ? 4
            : 3
        : 1 + (bossHpRatio > 0.7 ? 2 : bossHpRatio > 0.35 ? 1 : 0);
      const buf = bossOnRecovery ? (fighterCount >= 4 ? 1 : 2) : 1;
      const floor = bossOnRecovery ? (fighterCount >= 4 ? 5 : 6) : 3;
      return Math.max(floor, Math.min(Math.max(floor, baseFinishTurns + (bossOnRecovery ? 4 : 2)), killTurns + buf));
    }
    const regenExtra = bossOnRecovery ? (fighterCount < 4 ? 6 : 4) : 2;
    const fastSteps = Math.ceil(initMinCmdDist / 2.4) + regenExtra;
    const avgFast = Math.ceil(Math.min(initAvgCmdDist, initMinCmdDist + 8) / 2.6) + (bossOnRecovery ? 4 : 1);
    const cap = turnLimit > 0 ? Math.max(baseFinishTurns + 1, Math.floor(turnLimit * 0.5)) : baseFinishTurns + 1;
    return Math.max(baseFinishTurns + 1, Math.min(13, cap, Math.max(fastSteps, avgFast)));
  }
  const effAvgDist = Math.min(initAvgCmdDist, initMinCmdDist + 8);
  const avgSteps = Math.ceil(effAvgDist / 2.6) + 3;
  const minSteps = Math.ceil(initMinCmdDist / 2.8) + 2;
  const extra = (bossOnRecovery ? 2 : 0) + (hasAreaAmbush && initMinCmdDist > 6 ? 2 : 0);
  let travelTurns = Math.max(avgSteps, minSteps) + extra;
  if (routEnemyCount >= 4) {
    const bigRout = routEnemyCount >= 6;
    const capMax = routStaticOnly ? (bigRout ? 14 : 12) : bigRout ? 11 : 9;
    const capFracRout = routStaticOnly ? (bigRout ? 0.46 : 0.40) : bigRout ? 0.38 : 0.32;
    const routCap = turnLimit > 0 ? Math.min(capMax, Math.max(baseFinishTurns + 2, Math.floor(turnLimit * capFracRout))) : capMax;
    const routTurns = routStaticOnly
      ? Math.min(routCap, Math.ceil(routEnemyCount * 0.95) + Math.ceil(initAvgCmdDist / 5) + 1)
      : Math.min(routCap, Math.ceil(routEnemyCount * 0.65) + Math.ceil(initMinCmdDist / 4) + 1);
    travelTurns = Math.max(travelTurns, routTurns);
  }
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

export function planKey(p: Pick<CandidatePlan, 'orders' | 'actions' | 'itemActions' | 'preMoves'>): string {
  return planSignature(p.orders, p.actions, p.itemActions, p.preMoves);
}

export function makeRolloutSummary(overrides: Partial<RolloutSummary> = {}): RolloutSummary {
  return {
    score: 0,
    avgScore: 0,
    worstScore: 0,
    winRate: 0,
    desiredWinRate: 0,
    prematureEndRate: 0,
    recklessAmbushRate: 0,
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
    ...overrides,
  };
}

export function clonePlan(p: CandidatePlan): CandidatePlan {
  return {
    label: p.label,
    orders: p.orders.map((o) => ({ ...o })),
    actions: p.actions.map((a) => ({ ...a })),
    itemActions: p.itemActions.map((a) => ({ ...a })),
    preMoves: p.preMoves.length ? p.preMoves.map((m) => ({ ...m })) : [],
  };
}

/**
 * Returns a guaranteed-passive `MODE_MOVE_ONLY` order for an `intel=94 Lv.98` MP-overflow-risk unit.
 * MAIN.EXE (`ai.ts:434`) flips `MoveNoAttack -> Wait` (enabling auto-heal/attack!) if a unit arrives
 * at `(tx, ty)` on the same turn, and falls back to `planAttackNearest` (`ai.ts:402`) if `(tx, ty)`
 * is unreachable. Picking a connected, unoccupied passable cell strictly beyond 1-turn movement cost
 * keeps `u.mode === MoveNoAttack` after `applyMove`, guaranteeing +0 EXP.
 */
export function pickMpOverflowSafeOrder(u: BattleUnit, s: BattleState, terrain: Uint8Array): Order {
  const w = s.width;
  const h = s.height;
  const mt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  const maxStep = (CLASS_MOVE[u.cls] ?? 4) + 2;
  const occupied = new Set<number>();
  const enemyCells = new Set<number>();
  for (const unit of s.bySlot.values()) occupied.add(unit.y * w + unit.x);
  for (const e of s.enemies) enemyCells.add(e.y * w + e.x);
  const cost = new Int16Array(w * h).fill(-1);
  const startIdx = u.y * w + u.x;
  cost[startIdx] = 0;
  const qx: number[] = [u.x];
  const qy: number[] = [u.y];
  let head = 0;
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  while (head < qx.length) {
    const cx = qx[head];
    const cy = qy[head];
    head++;
    const cc = cost[cy * w + cx];
    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const ni = ny * w + nx;
      if (enemyCells.has(ni)) continue;
      const mc = moveCost(mt, terrain[ni]);
      if (mc === 0xff) continue;
      const nc = cc + Math.max(1, mc);
      if (cost[ni] === -1 || nc < cost[ni]) {
        cost[ni] = nc;
        qx.push(nx);
        qy.push(ny);
      }
    }
  }
  let bestX = u.x;
  let bestY = u.y;
  let bestScore = -1e9;
  let foundFar = false;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const c = cost[idx];
      if (c <= 0 || occupied.has(idx)) continue;
      const isFar = c > maxStep;
      if (foundFar && !isFar) continue;
      let ed = 99;
      for (const e of s.enemies) {
        const d = Math.abs(x - e.x) + Math.abs(y - e.y);
        if (d < ed) ed = d;
      }
      let minAlly = 8;
      for (const a of s.ours) {
        if (a.slot === u.slot) continue;
        const ad = Math.abs(x - a.x) + Math.abs(y - a.y);
        if (ad < minAlly) minAlly = ad;
      }
      const sc = ed * 10 + minAlly * 2 + Math.min(c, 16) * 0.1;
      if ((!foundFar && isFar) || sc > bestScore) {
        if (isFar) foundFar = true;
        bestScore = sc;
        bestX = x;
        bestY = y;
      }
    }
  }
  if (bestX === u.x && bestY === u.y) {
    return {
      slot: u.slot,
      mode: MODE_HOLD,
      target: NONE,
      tx: u.x,
      ty: u.y,
      text: `${u.name}: MP오버플로 방지 대기`,
    };
  }
  return {
    slot: u.slot,
    mode: MODE_MOVE_ONLY,
    target: NONE,
    tx: bestX,
    ty: bestY,
    text: `${u.name}: MP오버플로 방지 원거리 안전 이탈 (${bestX},${bestY})`,
  };
}

let FLOOD_GRID_SCRATCH = new Uint8Array(0);
let DIJKSTRA_COST_SCRATCH = new Int16Array(0);
const FLOOD_DX = [0, 1, 0, -1];
const FLOOD_DY = [-1, 0, 1, 0];

function buildEnemyOccupancy(s: BattleState): Uint8Array {
  const n = s.width * s.height;
  const occ = new Uint8Array(n);
  for (const e of s.enemies) {
    occ[e.y * s.width + e.x] = 1;
  }
  return occ;
}

/**
 * Mirrors MAIN.EXE's exact `floodMove` (1cb6:c9bc) pass-skipping loop (setting `d = min(costs set in current pass)`).
 * Returns true if `goal` is reached (when `goal !== null`) or if any cell within attack reach of any enemy is reached
 * (when `goal === null`, matching `BFS_FIND_FOE`).
 */
function mainExeFloodCheck(
  u: BattleUnit,
  startX: number,
  startY: number,
  s: BattleState,
  terrain: Uint8Array,
  enemyOcc: Uint8Array,
  maxCost: number,
  goalX: number,
  goalY: number,
  respectZoc: boolean,
): boolean {
  const w = s.width;
  const h = s.height;
  const n = w * h;
  if (FLOOD_GRID_SCRATCH.length < n) FLOOD_GRID_SCRATCH = new Uint8Array(n);
  const grid = FLOOD_GRID_SCRATCH;
  grid.fill(NONE, 0, n);
  const mt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  if (moveCost(mt, terrain[startY * w + startX]) === 0xff) return false;
  grid[startY * w + startX] = 0;

  const isEnemyAdj = (x: number, y: number): boolean => {
    for (let dir = 0; dir < 4; dir++) {
      const nx = x + FLOOD_DX[dir];
      const ny = y + FLOOD_DY[dir];
      if (nx >= 0 && ny >= 0 && nx < w && ny < h && enemyOcc[ny * w + nx]) return true;
    }
    return false;
  };
  const canHitAnyFoe = (x: number, y: number): boolean => {
    const probe = { x, y, cls: u.cls };
    for (const e of s.enemies) {
      if (inPhysicalAttackRange(probe, e)) return true;
      if (u.cls === CLASS_SORCERER && u.mp >= 4 && Math.abs(x - e.x) + Math.abs(y - e.y) <= 3) return true;
    }
    return false;
  };

  let d = 0;
  for (;;) {
    if (d >= maxCost) return false;
    let changed = false;
    let next = 0xff;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = grid[y * w + x];
        if (v !== d) continue;
        const isStart = x === startX && y === startY;
        if (respectZoc && !isStart && isEnemyAdj(x, y)) continue;
        for (let dir = 0; dir < 4; dir++) {
          const nx = x + FLOOD_DX[dir];
          const ny = y + FLOOD_DY[dir];
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = ny * w + nx;
          if (grid[ni] !== NONE) continue;
          const c = moveCost(mt, terrain[ni]);
          if (c === 0xff || c + v > maxCost) continue;
          if (enemyOcc[ni] && !(goalX === nx && goalY === ny)) continue;
          grid[ni] = c + v;
          changed = true;
          if (grid[ni] < next) next = grid[ni];
          if (goalX >= 0) {
            if (nx === goalX && ny === goalY) return true;
          } else if (canHitAnyFoe(nx, ny)) {
            return true;
          }
        }
      }
    }
    d = next;
    if (!changed) return false;
  }
}

/** True Dijkstra from `(u.x, u.y)` to find the genuinely closest walkable enemy across cliffs/rivers/mixed terrain. */
function findNearestWalkableEnemy(u: BattleUnit, s: BattleState, terrain: Uint8Array): BattleUnit | null {
  const w = s.width;
  const h = s.height;
  const n = w * h;
  if (DIJKSTRA_COST_SCRATCH.length < n) DIJKSTRA_COST_SCRATCH = new Int16Array(n);
  const cost = DIJKSTRA_COST_SCRATCH;
  cost.fill(EXIT_UNREACHABLE, 0, n);
  const mt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  const startIdx = u.y * w + u.x;
  if (moveCost(mt, terrain[startIdx]) === 0xff) return null;
  cost[startIdx] = 0;
  const q: number[] = [startIdx];
  for (let head = 0; head < q.length; head++) {
    const idx = q[head];
    const d = cost[idx];
    const x = idx % w;
    const y = (idx - x) / w;
    for (let dir = 0; dir < 4; dir++) {
      const nx = x + FLOOD_DX[dir];
      const ny = y + FLOOD_DY[dir];
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const ni = ny * w + nx;
      const mc = moveCost(mt, terrain[ni]);
      if (mc === 0xff) continue;
      const nd = d + mc;
      if (nd < cost[ni]) {
        cost[ni] = nd;
        q.push(ni);
      }
    }
  }
  let bestFoe: BattleUnit | null = null;
  let bestDist = EXIT_UNREACHABLE;
  for (const e of s.enemies) {
    // Check lowest walkable cost to any cell adjacent to `e` (or `e`'s own tile)
    let fd = cost[e.y * w + e.x];
    for (let dir = 0; dir < 4; dir++) {
      const nx = e.x + FLOOD_DX[dir];
      const ny = e.y + FLOOD_DY[dir];
      if (nx >= 0 && ny >= 0 && nx < w && ny < h) {
        const c = cost[ny * w + nx];
        if (c < fd) fd = c;
      }
    }
    if (fd < bestDist) {
      bestDist = fd;
      bestFoe = e;
    }
  }
  return bestFoe;
}

/**
 * Prevents MAIN.EXE's `floodMove` pass-skipping quirk (1cb6:c9bc) from freezing a unit ordered
 * `MODE_ATTACK` or distant `MODE_MOVE` on mixed-cost terrain (e.g. cost-2 wasteland adjacent to cost-1 plain).
 * Upgrades stalled orders to an explicit `MODE_MOVE` targeting the Dijkstra-nearest reachable enemy
 * (or a verified 1-turn reachable waypoint along true Dijkstra when even reverse `floodMove` stalls).
 */
export function unstickFloodOrder(
  u: BattleUnit,
  o: Order,
  s: BattleState,
  terrain: Uint8Array,
  enemyOcc?: Uint8Array,
  occupied?: Set<number>,
): Order {
  if (!s.enemies.length || hasMpOverflowRisk(u) || (u.flags & UnitFlag.Confused) !== 0) return o;
  if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) return o;
  if (o.mode !== MODE_ATTACK && !(o.mode === MODE_MOVE && o.target !== NONE)) return o;
  // Already able to strike an enemy from current tile -> never stalls
  for (const e of s.enemies) {
    if (inPhysicalAttackRange(u, e)) return o;
    if (u.cls === CLASS_SORCERER && u.mp >= 4 && dist(u, e) <= 3) return o;
  }
  const occ = enemyOcc ?? buildEnemyOccupancy(s);
  const mp = CLASS_MOVE[u.cls] ?? 4;

  const pickVerifiedWaypoint = (foe: BattleUnit): Order | null => {
    const dMap = computeExitDistMap(s.width, s.height, terrain, u.cls, [{ x1: foe.x, y1: foe.y, x2: foe.x, y2: foe.y }]);
    const curCost = dMap[u.y * s.width + u.x];
    if (curCost >= EXIT_UNREACHABLE) return null;
    const occSet = occupied ?? new Set([...s.bySlot.values()].map((x) => x.y * s.width + x.x));
    const cells = reachableCells(u, s, terrain, occSet, new Set<number>());
    const step = cells
      .filter(
        (c) =>
          (c.x !== u.x || c.y !== u.y) &&
          dMap[c.idx] < curCost &&
          mainExeFloodCheck(u, u.x, u.y, s, terrain, occ, mp, c.x, c.y, true) &&
          mainExeFloodCheck(u, c.x, c.y, s, terrain, occ, 0xff, u.x, u.y, false),
      )
      .sort((a, b) => dMap[a.idx] - dMap[b.idx])[0];
    if (!step) return null;
    return {
      slot: u.slot,
      mode: MODE_MOVE,
      target: NONE,
      tx: step.x,
      ty: step.y,
      text: o.text,
    };
  };

  if (o.mode === MODE_ATTACK) {
    if (mainExeFloodCheck(u, u.x, u.y, s, terrain, occ, 0xff, -1, -1, true)) return o;
    const foe = findNearestWalkableEnemy(u, s, terrain);
    if (!foe) return o;
    // Prefer a verified 1-turn waypoint evaluated by MAIN.EXE's own floodMove(u, mp) so even immediate d=2 skips advance!
    const wp = pickVerifiedWaypoint(foe);
    if (wp) return wp;
    if (mainExeFloodCheck(u, foe.x, foe.y, s, terrain, occ, 0xff, u.x, u.y, false)) {
      return {
        slot: u.slot,
        mode: MODE_MOVE,
        target: foe.slot,
        tx: foe.x,
        ty: foe.y,
        text: o.text,
      };
    }
    return o;
  }

  // MODE_MOVE with an explicit enemy target: guard against reverse floodMove stalling and falling back to stalled AttackNearest
  const foe = s.bySlot.get(o.target);
  if (!foe) return o;
  if (mainExeFloodCheck(u, foe.x, foe.y, s, terrain, occ, 0xff, u.x, u.y, false)) return o;
  if (mainExeFloodCheck(u, u.x, u.y, s, terrain, occ, 0xff, -1, -1, true)) return o;
  return pickVerifiedWaypoint(foe) ?? o;
}

export function safeOrders(s: BattleState, base: Order[], terrain?: Uint8Array): Order[] {
  const bySlot = new Map(base.map((o) => [o.slot, o]));
  const enemyOcc = terrain && s.enemies.length > 0 ? buildEnemyOccupancy(s) : undefined;
  let occSet: Set<number> | undefined;
  return s.ours.map((u) => {
    if (terrain && hasMpOverflowRisk(u)) return pickMpOverflowSafeOrder(u, s, terrain);
    const raw =
      bySlot.get(u.slot) ?? {
        slot: u.slot,
        mode: MODE_ATTACK,
        target: NONE,
        tx: u.x,
        ty: u.y,
        text: `${u.name}: 가까운 적 교전`,
      };
    if (!terrain || !enemyOcc) return raw;
    if (raw.mode === MODE_ATTACK || (raw.mode === MODE_MOVE && raw.target !== NONE)) {
      if (!occSet) occSet = new Set([...s.bySlot.values()].map((x) => x.y * s.width + x.x));
      return unstickFloodOrder(u, raw, s, terrain, enemyOcc, occSet);
    }
    return raw;
  });
}

/**
 * Prevents standing self-heal items (which set `UnitFlag.Acted` and cancel movement) from freezing a wounded
 * unit inside enemy threat range when its order is an explicit `MODE_MOVE_ONLY` retreat to a 0-attacker tile.
 * Retreating to safety first avoids eating an immediate counter-turn of damage and saves healing beans!
 */
export function filterSafeItemActions(
  s: BattleState,
  orders: Order[],
  items: ItemAction[],
  vipSlot: number = NONE,
  tmap?: TacticalMap,
): ItemAction[] {
  if (!items.length) return items;
  const orderBySlot = new Map(orders.map((o) => [o.slot, o]));
  const threatsAt = (x: number, y: number): number => {
    if (tmap) return tmap.attackersAt(x, y);
    let cnt = 0;
    for (const e of s.enemies) {
      const mv = e.mode === MODE_HOLD ? 0 : (CLASS_MOVE[e.cls] ?? 4);
      const r = Math.max(classReach(e.cls), e.cls === CLASS_SORCERER && e.mp >= 4 ? 3 : 0);
      if (r > 0 && Math.abs(x - e.x) + Math.abs(y - e.y) <= mv + r) cnt++;
    }
    return cnt;
  };
  return items.filter((ia) => {
    // Keep heals given TO another ally and keep offensive tactic books (itemId >= 0x20)
    if (ia.slot !== ia.target) return true;
    const o = orderBySlot.get(ia.slot);
    if (!o || o.mode !== MODE_MOVE_ONLY) return true;
    const u = s.bySlot.get(ia.slot);
    if (!u || (o.tx === u.x && o.ty === u.y)) return true;
    const curAtk = threatsAt(u.x, u.y);
    if (curAtk <= 0) return true;
    const destAtk = threatsAt(o.tx, o.ty);
    const clearlySafer = destAtk === 0 || (curAtk >= 2 && destAtk < curAtk && (destAtk <= 1 || curAtk - destAtk >= 2));
    if (!clearlySafer) return true;
    // Stepping out of a killbox (curAtk >= 2) to a strictly safer tile beats standing in place to eat a bean and take another full volley!
    const isProt = u.slot === s.leader || u.slot === vipSlot;
    return isProt && (destAtk > 0 ? curAtk <= 1 && ratio(u) < 0.25 : ratio(u) < 0.12);
  });
}

/**
 * Finds the nearest safe passable `RECOVERY` tile (`t7/t8/t12/t13`, +20% HP/turn for free) within `maxDist`
 * of unit `u` so wounded heroes actively march to villages/fortresses to heal instead of idling at 40% HP.
 */
export function findNearestSafeRecovery(
  u: BattleUnit,
  s: BattleState,
  terrain: Uint8Array,
  tmap: TacticalMap,
  occupied?: Set<number>,
  maxDist = 10,
): { x: number; y: number; d: number } | null {
  const mt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  const mp = CLASS_MOVE[u.cls] ?? 4;
  const w = s.width;
  const h = s.height;
  const uIdx = u.y * w + u.x;
  let best: { x: number; y: number; d: number } | null = null;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!RECOVERY.has(terrain[idx])) continue;
      if (moveCost(mt, terrain[idx]) === 0xff) continue;
      const d = Math.abs(x - u.x) + Math.abs(y - u.y);
      if (d > maxDist) continue;
      if (occupied && idx !== uIdx && occupied.has(idx)) continue;
      if (tmap.attackersAt(x, y) > 0) continue;
      if (d > 0 && minEnemyDist(s, { x, y }) < 3) continue;
      // For multi-turn recovery marches, skip tiles located behind active enemy packs (midpoint blocked by enemies)
      if (d > mp) {
        const mx = (u.x + x) * 0.5;
        const my = (u.y + y) * 0.5;
        const blocked = s.enemies.some((e) => {
          const dMid = Math.abs(e.x - mx) + Math.abs(e.y - my);
          return dMid <= Math.min(5, d * 0.55);
        });
        if (blocked) continue;
      }
      if (!best || d < best.d) best = { x, y, d };
    }
  }
  return best;
}

/**
 * Explicit 5-state battlefield strategic phase classifier.
 * Unifies scattered boolean flags into one transparent strategic mode shown in Classic DOS turn logs.
 */
export function classifyBattlePhase(
  snap: SimSnapshot,
  strategy: Strategy,
  inFinish: boolean,
  safeFarmingWindow: boolean,
): BattlePhase {
  if (inFinish || snap.stageIntel?.preferredVictory === 'exit') return 'FINISH';
  if (strategy.farming && safeFarmingWindow) return 'FARM_DRAIN';
  if (snap.hasAreaAmbush && !snap.imminentReinforcement) return 'AMBUSH_OPEN';
  if (snap.staticDefenders && !snap.mixedAggro && !snap.imminentReinforcement && !snap.outnumbered) return 'SIEGE_HOLD';
  return 'ISOLATE';
}

/**
 * Lexicographic Tiers 1–3 comparison between two RolloutSummaries.
 * Returns > 0 if `a` strictly beats `b`, < 0 if `b` strictly beats `a`, 0 if tied across Tiers 1–3.
 *
 *  Tier 1 (Hard Game-Over & Validity Invariants — NEVER traded off for EXP/damage/kills):
 *    - leaderDeathRate (includes VIP deaths)
 *    - timeoutRate
 *    - totalOverflows (intel=94 Lv.99 maxMp=0 bug)
 *  Tier 2 (Desired Victory):
 *    - desiredWinRate (excludes premature farming wins)
 *  Tier 3 (Scenario Event Discipline):
 *    - prematureEndRate >= 0.5 (premature boss kill / premature duel / premature exit)
 *    - recklessAmbushRate >= 0.5 (wounded/lone scout tripping area ambush)
 *
 *  Note: Leader HP margin vs non-leader ally death risk are traded smoothly in Tier 4 (`score`),
 *  avoiding step-function cliffs that would sacrifice 유비's HP into burst range to save a 1-seed ally death.
 */
export function compareRolloutTiers(a: RolloutSummary, b: RolloutSummary): number {
  // Tier 1: Hard Game-Over & Validity
  if (a.leaderDeathRate !== b.leaderDeathRate) return b.leaderDeathRate - a.leaderDeathRate;
  if (a.timeoutRate !== b.timeoutRate) return b.timeoutRate - a.timeoutRate;
  if (a.totalOverflows !== b.totalOverflows) return b.totalOverflows - a.totalOverflows;

  // Tier 2: Guaranteed Clean Victory (100% desiredWinRate with zero ally deaths & safe leader HP).
  // Partial-seed lucky wins or bloody rushes never bypass Tier 4 survival/ally-life penalties
  // (timeout avoidance is already strictly enforced in Tier 1!).
  const aCleanWin =
    (a.desiredWinRate ?? a.winRate) >= 1 - 1e-6 && a.avgAllyDeaths === 0 && a.worstLeaderMinHpRatio >= 0.35 ? 1 : 0;
  const bCleanWin =
    (b.desiredWinRate ?? b.winRate) >= 1 - 1e-6 && b.avgAllyDeaths === 0 && b.worstLeaderMinHpRatio >= 0.35 ? 1 : 0;
  if (aCleanWin !== bCleanWin) return aCleanWin - bCleanWin;

  // Tier 3: Scenario Event Discipline
  const aPrem = (a.prematureEndRate ?? 0) >= 0.5 ? 1 : 0;
  const bPrem = (b.prematureEndRate ?? 0) >= 0.5 ? 1 : 0;
  if (aPrem !== bPrem) return bPrem - aPrem;
  const aAmb = (a.recklessAmbushRate ?? 0) >= 0.5 ? 1 : 0;
  const bAmb = (b.recklessAmbushRate ?? 0) >= 0.5 ? 1 : 0;
  if (aAmb !== bAmb) return bAmb - aAmb;

  return 0;
}

/**
 * Full 5-tier lexicographic RolloutSummary comparator (`> 0` means `a` is better than `b`).
 * Tiers 1–3 enforce hard safety/survival/discipline invariants; Tier 4 compares continuous tactical/EXP/event/horizon
 * score; Tier 5 breaks exact ties by EXP, leader min HP, and net combat damage.
 */
export function compareRollout(a: RolloutSummary, b: RolloutSummary): number {
  const tierDiff = compareRolloutTiers(a, b);
  if (tierDiff !== 0) return tierDiff;
  // Tier 4: Continuous Growth + Event + Tactical + End-of-Horizon Value
  if (a.score !== b.score) return a.score - b.score;
  // Tier 5: Clean deterministic tie-breaker
  if (a.avgExp !== b.avgExp) return a.avgExp - b.avgExp;
  if (a.worstLeaderMinHpRatio !== b.worstLeaderMinHpRatio) return a.worstLeaderMinHpRatio - b.worstLeaderMinHpRatio;
  return (a.avgEnemyDmg - a.avgAllyDmg) - (b.avgEnemyDmg - b.avgAllyDmg);
}

/**
 * Returns true if `candidate` meaningfully beats `current` under the 5-tier lexicographic ordering.
 * Any strict improvement in Tiers 1–3 is accepted immediately; within equal Tiers 1–3, requires `+scoreMargin`.
 */
export function isBetterRollout(candidate: RolloutSummary, current: RolloutSummary, scoreMargin = 5): boolean {
  const tierDiff = compareRolloutTiers(candidate, current);
  if (tierDiff !== 0) return tierDiff > 0;
  return candidate.score > current.score + scoreMargin;
}
