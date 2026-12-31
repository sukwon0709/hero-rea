// 50ms Exact Deterministic Tactical Solver for Hierarchical LLM Strategic Directives.
//
// 100% General (ZERO battle/map/officer/coordinate hardcoding):
// Takes a high-level StrategicDirective issued by the LLM Strategic Commander and solves
// each turn in ~15-60ms by generating 5-6 mathematically distinct, directive-compliant
// full-turn candidates (Kill-Funnel, Setup-Funnel, Max-EXP, Safe-Defense, Herd/Farm Shuttle,
// Closeout Finish, Directive-Sanitized Rust) and running an exact 5-seed Rust WASM tournament.
//
// Only if NO candidate passes 0-death + directive hard gates (or on a true strategic event)
// does the commander wake up the LLM!

import type { BattleState } from '../commander';
import { DirectKind, type DirectAction } from '../direct';
import { onRecoveryTerrain, type AiState } from '../engine/battle/ai';
import { terrainAt } from '../engine/battle/hex';
import { attackPower, defencePower, maxHp, movePoints, physicalDamage } from '../engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_MOVE_TYPE,
  DIRS,
  moveCost,
  NONE,
  PLAYER_SLOTS,
  Status,
  terrainDefence,
  UNIT_SLOTS,
} from '../engine/battle/types';
import type { StageIntel } from '../stageintel';

export type BattlePhaseMode = 'CLEAR_THREATS' | 'HERD_SANDBAG' | 'FARM_CLOCK' | 'CLOSEOUT';

export interface StrategicDirective {
  phase: BattlePhaseMode;
  summary: string;
  focusTargets: number[];
  keepAliveSlots: number[];
  sandbagSlot: number | null;
  sandbagRecTile: [number, number] | null;
  killPrioritySlots: number[];
  forbidEarlyEnd: boolean;
  allowAmbush: boolean;
  collectTreasures: boolean;
  saveConsumables: boolean;
  winMethod: 'exit' | 'duel' | 'boss' | 'rout';
  closeoutTurn: number;
  duelActorSlot: number | null;
  duelTargetSlot: number | null;
  advanceAnchor: [number, number] | null;
}

export interface SolverMenuEntry {
  id: string;
  action: DirectAction;
  desc: string;
  tags: string[];
  scoreHint: number;
}

export interface SolverVerifySummary {
  valid: boolean;
  errors: string[];
  warnings: string[];
  vipDeaths: number;
  vipWorstHp: number;
  vipWorstHpPct: number;
  allyDeaths: { slot: number; name: string; deaths: number }[];
  totalAllyDeaths: number;
  expAvg: number;
  killsAvg: number;
  itemsUsed: number;
  bossKilledInSim: boolean;
  triggeredEndingDuel: boolean;
  triggeredExit: boolean;
  triggeredAmbush: boolean;
  npcBossStealRisk: boolean;
  killedEnemySlots: number[];
  allyWorstHpBySlot: Record<number, number>;
  postAllySummary: string;
  postBossSummary: string;
}

export interface TwoPlyMetrics {
  sandbagDistBefore: number;
  sandbagDistAfter: number;
  sandbagOnRecAfter: boolean;
  sandbagMoved: boolean;
  wokeProtectedBoss: boolean;
  nextTurnSetupKills: number;
  nextTurnAllyTrapped: number;
  nextTurnVipTrapped?: boolean;
}

export interface FiveTurnRolloutMetrics {
  vipDeadPct: number;
  wonPct: number;
  wonByExitPct: number;
  duelPct: number;
  vipMinHpPct: number;
  allyHpPct: number;
  finalEscapeDist: number;
  allyDeathsAvg: number;
  expGainAvg: number;
  killsAvg: number;
  enemyHpRatioAvg: number;
  wonTurnAvg?: number;
}

export interface TacticalSolveContext {
  bs: BattleState;
  ai: AiState;
  menus: Map<number, SolverMenuEntry[]>;
  activeSlots: number[];
  directive: StrategicDirective;
  intel: StageIntel | null;
  rustActions: readonly DirectAction[];
  /** Directive-steered Rust WASM Coordinate Ascent + 50-turn playout plan (magic 0x564C). */
  rustDirectiveActions?: readonly DirectAction[];
  bossSlot: number;
  vipSlot: number;
  exitCoords: [number, number][];
  exitBonus: number;
  combatBonus: number;
  exitDeadlineUrgent: boolean;
  unvisitedTreasures: [number, number][];
  priorityOfficers?: readonly number[];
  autoOrder: (ai: AiState, actions: readonly DirectAction[]) => DirectAction[];
  verifyFn: (actions: readonly DirectAction[]) => SolverVerifySummary;
  computeExitMp: (ai: AiState, fromX: number, fromY: number, cls: number, exits: [number, number][]) => number;
  eval2PlyFn?: (actions: readonly DirectAction[]) => TwoPlyMetrics | null;
  evalRolloutBatchFn?: (
    candidates: readonly (readonly DirectAction[])[],
    modeHint: 0 | 1 | 2 | 3,
  ) => FiveTurnRolloutMetrics[] | null;
}

export interface TacticalSolveResult {
  solved: boolean;
  actions: DirectAction[];
  ver: SolverVerifySummary | null;
  candidateName: string;
  reasoning: string;
  evalCount: number;
  ms: number;
  stuckReason?: string;
  bestSurvivalFallback?: {
    actions: DirectAction[];
    ver: SolverVerifySummary;
    candidateName: string;
    rollout?: FiveTurnRolloutMetrics;
  };
}

export interface DirectiveTransitionResult {
  directive: StrategicDirective;
  remainingQueue: StrategicDirective[];
  autoAdvancedNote?: string;
  needsLlmRefresh?: string;
}

function manhattan(x1: number, y1: number, x2: number, y2: number): number {
  return Math.abs(x1 - x2) + Math.abs(y1 - y2);
}

/**
 * Exact terrain-weighted Dijkstra distance field from a set of goal coordinates for a unit class.
 * Runs in <0.3ms on typical 24x24–32x32 battle maps and respects bridges, rivers, walls, and mountains.
 */
export function computeTerrainBfsDist(
  ai: AiState,
  goals: readonly [number, number][],
  cls: number,
  blockedTiles?: ReadonlySet<number>,
): Int32Array {
  const w = ai.width;
  const h = ai.height;
  const INF = 0x3fffffff;
  const dist = new Int32Array(w * h);
  dist.fill(INF);
  if (goals.length === 0) return dist;

  const moveType = CLASS_MOVE_TYPE[cls] ?? 0;
  // Simple bucketed / linear priority queue (tiny map <= 1024 cells)
  const queue: number[] = [];
  for (const [gx, gy] of goals) {
    if (gx < 0 || gy < 0 || gx >= w || gy >= h) continue;
    const idx = gy * w + gx;
    dist[idx] = 0;
    queue.push(idx);
  }

  let head = 0;
  while (head < queue.length) {
    // Find minimum in remaining small frontier (fast & exact Dijkstra for <1024 tiles)
    let bestPos = head;
    let bestD = dist[queue[head]];
    for (let i = head + 1; i < queue.length; i++) {
      const d = dist[queue[i]];
      if (d < bestD) {
        bestD = d;
        bestPos = i;
      }
    }
    const cur = queue[bestPos];
    queue[bestPos] = queue[head];
    head++;

    if (bestD > dist[cur]) continue;
    const cx = cur % w;
    const cy = Math.trunc(cur / w);

    const rawCurCost = moveCost(moveType, terrainAt(ai, cx, cy));
    // Cost of stepping FROM neighbor (nx,ny) INTO (cx,cy) is moveCost(moveType, terrain(cx,cy)).
    // If a goal tile itself is impassable (e.g. enemy on mountain/wall), allow stepping out of it at cost 1.
    const stepCost = Math.max(1, rawCurCost < 99 ? rawCurCost : 1);

    for (const [dx, dy] of DIRS) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const nIdx = ny * w + nx;
      if (blockedTiles?.has(nIdx)) continue;
      const nCost = moveCost(moveType, terrainAt(ai, nx, ny));
      if (nCost >= 99) continue;
      const nd = bestD + stepCost;
      if (nd < dist[nIdx]) {
        dist[nIdx] = nd;
        queue.push(nIdx);
      }
    }
  }
  return dist;
}

export interface DuelClockInfo {
  actorSlot: number;
  targetSlot: number;
  adjCoords: [number, number][];
  distMap: Int32Array;
  curMp: number;
  mov: number;
  pureTurns: number;
  safeTurns: number;
  shouldEnterCloseout: boolean;
  urgent: boolean;
}

/**
 * Returns passable 4-neighbor tiles adjacent to `(tx, ty)` for unit class `cls`.
 * Prefers neighbors not occupied by enemy units so pathfinding aims for actual trigger/attack tiles.
 */
export function passableAdjTiles(ai: AiState, tx: number, ty: number, cls: number): [number, number][] {
  const moveType = CLASS_MOVE_TYPE[cls] ?? 0;
  const freeAdj: [number, number][] = [];
  const anyAdj: [number, number][] = [];
  for (const [dx, dy] of DIRS) {
    const nx = tx + dx;
    const ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
    if (moveCost(moveType, terrainAt(ai, nx, ny)) >= 99) continue;
    anyAdj.push([nx, ny]);
    const occ = ai.unitAt[ny * ai.width + nx];
    if (occ === NONE || occ < PLAYER_SLOTS) freeAdj.push([nx, ny]);
  }
  if (freeAdj.length > 0) return freeAdj;
  if (anyAdj.length > 0) return anyAdj;
  return [[tx, ty]];
}

/**
 * Exact terrain-MP closeout clock for `winMethod === 'duel'`.
 * Computes remaining MP and safe turn budget (including terrain-remainder cushion) from `duelActorSlot`
 * to passable tiles adjacent to `duelTargetSlot`, preventing timeouts when the duelist wanders away to heal.
 */
export function computeDuelClock(
  ai: AiState,
  directive: StrategicDirective,
  remTurns: number,
): DuelClockInfo | null {
  if (
    directive.winMethod !== 'duel' ||
    directive.duelActorSlot === null ||
    directive.duelTargetSlot === null
  ) {
    return null;
  }
  const daU = ai.units[directive.duelActorSlot];
  const dtU = ai.units[directive.duelTargetSlot];
  if (!daU || daU.status !== Status.Field || !dtU || dtU.status !== Status.Field) {
    return null;
  }
  const daO = ai.officers[daU.officer];
  const mov = Math.max(2, movePoints(daO, ai.items));
  const adjCoords = passableAdjTiles(ai, dtU.x, dtU.y, daO.cls);
  const distMap = computeTerrainBfsDist(ai, adjCoords, daO.cls);
  const curMp = distMap[daU.y * ai.width + daU.x];
  if (curMp >= 0x3fffffff) {
    return {
      actorSlot: directive.duelActorSlot,
      targetSlot: directive.duelTargetSlot,
      adjCoords,
      distMap,
      curMp,
      mov,
      pureTurns: 99,
      safeTurns: 99,
      shouldEnterCloseout: false,
      urgent: false,
    };
  }
  const pureTurns = curMp === 0 ? 1 : Math.ceil(curMp / mov);
  const safeTurns = curMp === 0 ? 1 : pureTurns + Math.min(2, Math.floor(curMp / Math.max(6, mov * 2)));
  const shouldEnterCloseout = remTurns <= safeTurns + 1;
  const urgent =
    remTurns <= safeTurns + 1 ||
    (directive.phase === 'CLOSEOUT' && curMp > 0 && remTurns <= safeTurns + 2);
  return {
    actorSlot: directive.duelActorSlot,
    targetSlot: directive.duelTargetSlot,
    adjCoords,
    distMap,
    curMp,
    mov,
    pureTurns,
    safeTurns,
    shouldEnterCloseout,
    urgent,
  };
}

/** Collect all map recovery tiles (Village/Fort/Barracks) not excluded. */
export function findOpenRecoveryTiles(
  ai: AiState,
  excludeTile: [number, number] | null,
  excludeOccupiedEnemies = true,
): [number, number][] {
  const res: [number, number][] = [];
  const enemyPos = new Set<number>();
  if (excludeOccupiedEnemies) {
    for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
      const u = ai.units[s];
      if (u && u.status === Status.Field) enemyPos.add(u.y * ai.width + u.x);
    }
  }
  for (let y = 0; y < ai.height; y++) {
    for (let x = 0; x < ai.width; x++) {
      if (!onRecoveryTerrain(ai, x, y)) continue;
      if (excludeTile && excludeTile[0] === x && excludeTile[1] === y) continue;
      if (enemyPos.has(y * ai.width + x)) continue;
      res.push([x, y]);
    }
  }
  return res;
}

function parseSlotNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string') {
    const m = v.trim().match(/^s?(\d+)$/i);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseCoordPair(v: unknown, width: number, height: number): [number, number] | null {
  if (Array.isArray(v) && v.length >= 2) {
    const x = Number(v[0]);
    const y = Number(v[1]);
    if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height) {
      return [x, y];
    }
  } else if (v && typeof v === 'object') {
    const r = v as Record<string, unknown>;
    const x = Number(r.x);
    const y = Number(r.y);
    if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height) {
      return [x, y];
    }
  }
  return null;
}

/**
 * Returns true when a battle-ending boss is ACTIVELY CHARGING (`MoveTo`/`AttackNearest`, NOT passive `HOLD`/`Wait`)
 * during a heavy multi-enemy rush or within combat approach range, so locking it in `keepAliveSlots`/`forbidEarlyEnd`
 * would force our army to absorb lethal boss hits while refusing to counter-kill it (e.g. Guangling Yuan Shu).
 */
export function isChargingBossDangerous(
  bs: BattleState,
  ai: AiState,
  intel: StageIntel | null,
  bossSlot: number,
  winMethod: StrategicDirective['winMethod'],
): boolean {
  if (bossSlot === NONE || intel?.routVictoryOnly || winMethod === 'exit') return false;
  const bu = ai.units[bossSlot];
  if (!bu || bu.status !== Status.Field) return false;
  // Only actively charging bosses (AiMode.MoveTo=0 or AiMode.AttackNearest=1; NEVER passive HOLD=2 or Wait=3!)
  if (bu.mode !== 0 && bu.mode !== 1) return false;
  const bo = ai.officers[bu.officer];
  const bossMov = movePoints(bo, ai.items);
  let minDist = 999;
  for (const u of bs.ours) {
    const d = manhattan(u.x, u.y, bu.x, bu.y);
    if (d < minDist) minDist = d;
  }
  const chargingFoes = bs.enemies.filter((e) => {
    const eu = ai.units[e.slot];
    return eu && eu.status === Status.Field && (eu.mode === 0 || eu.mode === 1);
  }).length;
  return minDist <= bossMov + 6 || (chargingFoes >= 8 && minDist <= bossMov + 14);
}

/**
 * Builds a clean, 100%-general fallback StrategicDirective when LLM omits fields or fails parsing.
 */
export function buildDefaultDirective(
  bs: BattleState,
  ai: AiState,
  intel: StageIntel | null,
  bossSlot: number,
  vipSlot: number,
  exitBonus: number,
  combatBonus: number,
  priorityOfficers?: readonly number[],
): StrategicDirective {
  const prioSet = new Set(priorityOfficers ?? []);
  const killPrioritySlots = [...bs.ours]
    .sort((a, b) => {
      const pa = prioSet.has(a.officer) ? 0 : 1;
      const pb = prioSet.has(b.officer) ? 0 : 1;
      if (pa !== pb) return pa - pb;
      return a.level * 100 + a.exp - (b.level * 100 + b.exp);
    })
    .map((u) => u.slot);

  const endingDuel = (intel?.duels ?? []).find((d) => {
    const eSlot = bs.enemies.find((e) => e.officer === d.enemyOfficer)?.slot ?? NONE;
    return Boolean(d.endsBattle || (d.defeatsEnemy && eSlot === bossSlot && !intel?.routVictoryOnly));
  });
  const duelActorSlot = endingDuel
    ? endingDuel.actorOfficer === 0x400
      ? vipSlot
      : (bs.ours.find((u) => u.officer === endingDuel.actorOfficer)?.slot ?? null)
    : null;
  const duelTargetSlot = endingDuel
    ? (bs.enemies.find((e) => e.officer === endingDuel.enemyOfficer)?.slot ?? null)
    : null;

  const hasExits = (intel?.exits?.length ?? 0) > 0 || exitBonus > combatBonus;
  const winMethod: StrategicDirective['winMethod'] =
    exitBonus > combatBonus && hasExits
      ? 'exit'
      : endingDuel && duelActorSlot !== null && duelTargetSlot !== null
        ? 'duel'
        : intel?.routVictoryOnly
          ? 'rout'
          : 'boss';

  const chargingBossThreat = isChargingBossDangerous(bs, ai, intel, bossSlot, winMethod);
  // Pick a non-boss mobile enemy as fallback sandbag only if recovery tiles exist and >= 2 enemies exist
  const mobileFoes = bs.enemies.filter((e) => e.slot !== bossSlot);
  const focusTargets =
    intel?.routVictoryOnly || chargingBossThreat ? bs.enemies.map((e) => e.slot) : mobileFoes.map((e) => e.slot);
  const keepAliveSlots =
    bossSlot !== NONE && !intel?.routVictoryOnly && !chargingBossThreat ? [bossSlot] : [];

  return {
    phase: focusTargets.length > 0 ? 'CLEAR_THREATS' : 'CLOSEOUT',
    summary: 'Default two-phase clear & maximize Lv.99 EXP directive',
    focusTargets,
    keepAliveSlots,
    sandbagSlot: null,
    sandbagRecTile: null,
    killPrioritySlots,
    forbidEarlyEnd:
      (hasExits && bs.turnLimit - bs.turn >= 5) ||
      (!intel?.routVictoryOnly && !chargingBossThreat && (winMethod === 'exit' || bs.turnLimit - bs.turn >= 5)),
    allowAmbush: false,
    collectTreasures: true,
    saveConsumables: true,
    winMethod,
    closeoutTurn: Math.max(2, bs.turnLimit - (winMethod === 'exit' ? 3 : 1)),
    duelActorSlot,
    duelTargetSlot,
    advanceAnchor: null,
  };
}

/**
 * Parses and validates a raw LLM JSON directive object against live battlefield slots & bounds.
 */
export function parseStrategicDirective(
  raw: unknown,
  bs: BattleState,
  ai: AiState,
  intel: StageIntel | null,
  bossSlot: number,
  vipSlot: number,
  exitBonus: number,
  combatBonus: number,
  priorityOfficers?: readonly number[],
): StrategicDirective | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const def = buildDefaultDirective(bs, ai, intel, bossSlot, vipSlot, exitBonus, combatBonus, priorityOfficers);

  const enemySet = new Set(bs.enemies.map((e) => e.slot));
  const allySet = new Set(bs.ours.map((u) => u.slot));
  const hasExits = (intel?.exits?.length ?? 0) > 0 || exitBonus > combatBonus;

  const validPhases = new Set<BattlePhaseMode>(['CLEAR_THREATS', 'HERD_SANDBAG', 'FARM_CLOCK', 'CLOSEOUT']);
  const phaseRaw = String(obj.phase ?? '').toUpperCase() as BattlePhaseMode;
  let phase: BattlePhaseMode = validPhases.has(phaseRaw) ? phaseRaw : def.phase;

  const parseSlotArr = (val: unknown, allowed: Set<number>): number[] => {
    if (!Array.isArray(val)) return [];
    const out: number[] = [];
    for (const x of val) {
      const n = parseSlotNumber(x);
      if (n !== null && allowed.has(n) && !out.includes(n)) out.push(n);
    }
    return out;
  };

  let focusTargets = parseSlotArr(obj.focus_targets ?? obj.focusTargets, enemySet);
  const keepAliveSlots = parseSlotArr(obj.keep_alive_slots ?? obj.keepAliveSlots, enemySet);
  const sandbagRaw = parseSlotNumber(obj.sandbag_slot ?? obj.sandbagSlot);
  const sandbagSlot = sandbagRaw !== null && enemySet.has(sandbagRaw) ? sandbagRaw : null;
  const sandbagRecTile = parseCoordPair(obj.sandbag_rec_tile ?? obj.sandbagRecTile, ai.width, ai.height);

  const parsedKillPrio = parseSlotArr(obj.kill_priority_slots ?? obj.killPrioritySlots, allySet);
  // Append any omitted alive allies in ascending level order
  const killPrioritySlots = [...parsedKillPrio];
  for (const s of def.killPrioritySlots) {
    if (!killPrioritySlots.includes(s)) killPrioritySlots.push(s);
  }

  const wmRaw = String(obj.win_method ?? obj.winMethod ?? def.winMethod).toLowerCase();
  let winMethod: StrategicDirective['winMethod'] =
    wmRaw === 'exit' || wmRaw === 'duel' || wmRaw === 'boss' || wmRaw === 'rout' ? wmRaw : def.winMethod;
  // Enforce exit bonus invariant if exitBonus > combatBonus (even on routVictoryOnly exit maps)!
  if (exitBonus > combatBonus && hasExits) winMethod = 'exit';

  const closeRaw = Number(obj.closeout_turn ?? obj.closeoutTurn ?? obj.target_end_turn);
  let closeoutTurn =
    Number.isFinite(closeRaw) && closeRaw >= 2
      ? Math.max(2, Math.min(bs.turnLimit, Math.round(closeRaw)))
      : def.closeoutTurn;

  // Guard against overly-timid Turn 1-2 LLM Master Plans rushing VIP straight into a castle/exit
  // while our squad is healthy and plenty of killable enemies & turns remain!
  const earlyExitClampEligible =
    hasExits &&
    bs.turn <= 1 &&
    bs.ours.length >= 3 &&
    bs.enemies.length >= 3 &&
    bs.turnLimit - bs.turn >= 10;
  if (earlyExitClampEligible && winMethod === 'exit') {
    if (phase === 'CLOSEOUT') {
      phase = 'CLEAR_THREATS';
      if (focusTargets.length === 0) focusTargets = def.focusTargets;
    }
    const minExitCloseout = Math.max(4, Math.min(bs.turnLimit - 2, Math.floor(bs.turnLimit * 0.65)));
    if (closeoutTurn < minExitCloseout) closeoutTurn = minExitCloseout;
  }

  const duelActorRaw = parseSlotNumber(obj.duel_actor_slot ?? obj.duelActorSlot);
  const duelTargetRaw = parseSlotNumber(obj.duel_target_slot ?? obj.duelTargetSlot);
  const duelActorSlot = duelActorRaw !== null && allySet.has(duelActorRaw) ? duelActorRaw : def.duelActorSlot;
  const duelTargetSlot = duelTargetRaw !== null && enemySet.has(duelTargetRaw) ? duelTargetRaw : def.duelTargetSlot;

  const chargingBossThreat = isChargingBossDangerous(bs, ai, intel, bossSlot, winMethod);
  let forbidEarlyEnd =
    obj.forbid_early_end !== undefined
      ? Boolean(obj.forbid_early_end)
      : obj.forbidEarlyEnd !== undefined
        ? Boolean(obj.forbidEarlyEnd)
        : phase !== 'CLOSEOUT' && def.forbidEarlyEnd;

  // Never force keeping an actively charging boss alive during an overwhelming rush (except exit-bonus maps),
  // but keep forbidEarlyEnd enabled on exit-capable maps so VIP still defers early castle escape!
  if (chargingBossThreat) {
    if (!hasExits) forbidEarlyEnd = false;
    const bIdx = keepAliveSlots.indexOf(bossSlot);
    if (bIdx >= 0) keepAliveSlots.splice(bIdx, 1);
  } else if (
    bossSlot !== NONE &&
    enemySet.has(bossSlot) &&
    !intel?.routVictoryOnly &&
    (winMethod === 'exit' || (phase !== 'CLOSEOUT' && forbidEarlyEnd)) &&
    !keepAliveSlots.includes(bossSlot)
  ) {
    keepAliveSlots.push(bossSlot);
  }
  if (earlyExitClampEligible && phase !== 'CLOSEOUT') {
    forbidEarlyEnd = true;
  }
  if (sandbagSlot !== null && phase !== 'CLOSEOUT' && !keepAliveSlots.includes(sandbagSlot)) {
    keepAliveSlots.push(sandbagSlot);
  }

  // Never put a protected keepAlive slot inside focusTargets during CLEAR_THREATS!
  const cleanFocus =
    phase === 'CLEAR_THREATS'
      ? focusTargets.filter((s) => !keepAliveSlots.includes(s))
      : focusTargets;

  return {
    phase,
    summary: typeof obj.summary === 'string' && obj.summary.trim() ? obj.summary.trim().slice(0, 180) : def.summary,
    focusTargets: cleanFocus,
    keepAliveSlots,
    sandbagSlot,
    sandbagRecTile: sandbagRecTile && onRecoveryTerrain(ai, sandbagRecTile[0], sandbagRecTile[1]) ? sandbagRecTile : null,
    killPrioritySlots,
    forbidEarlyEnd,
    allowAmbush: Boolean(obj.allow_ambush ?? obj.allowAmbush ?? false),
    collectTreasures: obj.collect_treasures !== undefined ? Boolean(obj.collect_treasures) : true,
    saveConsumables: obj.save_consumables !== undefined ? Boolean(obj.save_consumables) : true,
    winMethod,
    closeoutTurn,
    duelActorSlot,
    duelTargetSlot,
    advanceAnchor: parseCoordPair(obj.advance_anchor ?? obj.advanceAnchor, ai.width, ai.height),
  };
}

/**
 * Checks whether the current StrategicDirective can cleanly advance to the next pre-planned phase
 * in 0ms, auto-transition into FARM_CLOCK / CLOSEOUT, or requires waking up the LLM strategist.
 */
export function evaluateDirectiveTransition(
  cur: StrategicDirective,
  queue: readonly StrategicDirective[],
  bs: BattleState,
  ai: AiState,
  intel: StageIntel | null,
  bossSlot: number,
  exitBonus: number,
  combatBonus: number,
  exitDeadlineUrgent: boolean,
): DirectiveTransitionResult {
  const aliveEnemies = new Set(bs.enemies.map((e) => e.slot));
  const remTurns = Math.max(1, bs.turnLimit - bs.turn);
  const nextTurnNum = bs.turn + 1;

  // Prune dead slots from active directive
  let dir: StrategicDirective = {
    ...cur,
    focusTargets: cur.focusTargets.filter((s) => aliveEnemies.has(s)),
    keepAliveSlots: cur.keepAliveSlots.filter((s) => aliveEnemies.has(s)),
    sandbagSlot: cur.sandbagSlot !== null && aliveEnemies.has(cur.sandbagSlot) ? cur.sandbagSlot : null,
  };
  const remQueue = queue.map((q) => ({
    ...q,
    focusTargets: q.focusTargets.filter((s) => aliveEnemies.has(s)),
    keepAliveSlots: q.keepAliveSlots.filter((s) => aliveEnemies.has(s)),
    sandbagSlot: q.sandbagSlot !== null && aliveEnemies.has(q.sandbagSlot) ? q.sandbagSlot : null,
  }));

  const hasExits = (intel?.exits?.length ?? 0) > 0;

  // 0) Auto-release charging boss protection: if an actively charging boss approaches our army during a rush,
  // lift `keepAliveSlots` in 0ms so our army can kill it instead of getting slaughtered (while keeping early-exit deferral on exit maps!).
  let releasedChargingBossNote: string | undefined;
  if (
    dir.phase !== 'CLOSEOUT' &&
    isChargingBossDangerous(bs, ai, intel, bossSlot, dir.winMethod) &&
    (dir.keepAliveSlots.includes(bossSlot) || (!hasExits && dir.forbidEarlyEnd))
  ) {
    dir = {
      ...dir,
      keepAliveSlots: dir.keepAliveSlots.filter((s) => s !== bossSlot),
      focusTargets: dir.focusTargets.includes(bossSlot) ? dir.focusTargets : [...dir.focusTargets, bossSlot],
      forbidEarlyEnd: hasExits ? dir.forbidEarlyEnd : false,
    };
    releasedChargingBossNote = `charging boss s${bossSlot} entered combat -> released boss protection`;
  }

  // 0B) On routVictoryOnly exit-bonus maps (e.g. rout-all OR castle exit with +50/ally bonus),
  // once all enemies except the final 1 are dead, protect that last enemy and enter exit CLOSEOUT
  // so VIP claims the +50xN exit bonus instead of accidentally routing the last foe for +0!
  if (
    intel?.routVictoryOnly &&
    hasExits &&
    exitBonus > combatBonus &&
    dir.winMethod === 'exit' &&
    bs.enemies.length === 1 &&
    remTurns >= 3 &&
    (dir.phase !== 'CLOSEOUT' || !dir.keepAliveSlots.includes(bs.enemies[0].slot))
  ) {
    const lastSlot = bs.enemies[0].slot;
    return {
      directive: {
        ...dir,
        phase: 'CLOSEOUT',
        winMethod: 'exit',
        focusTargets: [],
        keepAliveSlots: [lastSlot],
        forbidEarlyEnd: false,
        summary: `Auto-Closeout: preserve final foe s${lastSlot} and exit for +${exitBonus}xN team bonus`,
      },
      remainingQueue: [],
      autoAdvancedNote: `1 foe left on rout+exit-bonus map -> preserve s${lastSlot} & exit`,
    };
  }

  // 1) Mandatory Closeout Window (0ms auto-transition!)
  // Also auto-trigger CLOSEOUT duel if a lethal non-HOLD duel boss (e.g. charging Lv6 boss!) wakes up right next to our army,
  // OR when exact terrain-MP distance from duelist/army to duel/boss target requires starting the march NOW!
  let awakeLethalDuelBoss = false;
  if (
    dir.phase !== 'CLOSEOUT' &&
    dir.winMethod === 'duel' &&
    dir.duelTargetSlot !== null &&
    dir.duelActorSlot !== null &&
    aliveEnemies.has(dir.duelTargetSlot) &&
    ai.units[dir.duelActorSlot]?.status === Status.Field
  ) {
    const dtU = ai.units[dir.duelTargetSlot];
    const dtO = ai.officers[dtU.officer];
    const dtAtk = attackPower(dtO, dtU.morale, ai.items);
    const dtMov = movePoints(dtO, ai.items);
    // Actively charging boss (AiMode.MoveTo=0 or AiMode.AttackNearest=1; NOT Hold=2 or Wait=3!) with lethal ATK!
    if ((dtU.mode === 0 || dtU.mode === 1) && dtAtk >= 450) {
      const nearAlly = bs.ours.some((u) => manhattan(u.x, u.y, dtU.x, dtU.y) <= dtMov + 1);
      if (nearAlly) awakeLethalDuelBoss = true;
    }
  }

  const duelClock = dir.phase !== 'CLOSEOUT' ? computeDuelClock(ai, dir, remTurns) : null;
  const duelDeadlineUrgent = Boolean(duelClock?.shouldEnterCloseout);

  let bossDeadlineUrgent = false;
  let bossApproachTurns = 0;
  if (
    dir.phase !== 'CLOSEOUT' &&
    dir.winMethod === 'boss' &&
    bossSlot !== NONE &&
    aliveEnemies.has(bossSlot) &&
    bs.ours.length > 0
  ) {
    const bu = ai.units[bossSlot];
    const turnsList: number[] = [];
    for (const ally of bs.ours) {
      const au = ai.units[ally.slot];
      const ao = ai.officers[au.officer];
      const bAdj = passableAdjTiles(ai, bu.x, bu.y, ao.cls);
      const bDist = computeTerrainBfsDist(ai, bAdj, ao.cls);
      const bMp = bDist[au.y * ai.width + au.x];
      if (bMp < 0x3fffffff) {
        const mov = Math.max(2, movePoints(ao, ai.items));
        const pure = bMp === 0 ? 0 : Math.ceil(bMp / mov);
        turnsList.push(pure + Math.min(2, Math.floor(bMp / Math.max(6, mov * 2))));
      }
    }
    if (turnsList.length > 0) {
      turnsList.sort((a, b) => a - b);
      bossApproachTurns = turnsList.length >= 2 ? turnsList[1] : turnsList[0];
      const inFarmOrEndgame =
        dir.phase === 'FARM_CLOCK' || dir.phase === 'HERD_SANDBAG' || bs.enemies.length <= 2;
      if ((inFarmOrEndgame && remTurns <= bossApproachTurns + 3) || remTurns <= Math.max(2, bossApproachTurns + 2)) {
        bossDeadlineUrgent = true;
      }
    }
  }

  const depletedExitPivot =
    hasExits &&
    ((bs.ours.length === 1 && bs.enemies.length >= 2) ||
      (dir.winMethod === 'exit' && bs.ours.length <= 2 && bs.enemies.length >= 2) ||
      (dir.winMethod === 'rout' &&
        ((bs.ours.length <= 2 && bs.enemies.length >= 4) ||
          (bs.enemies.length >= bs.ours.length * 2 + 2 && (remTurns <= 10 || bs.ours.length <= 3)))));

  // If a massive new reinforcement wave spawned after an earlier boss CLOSEOUT (e.g. phase-2 ambush wave),
  // exit stale CLOSEOUT when our squad is healthy and clock is ample (unless exit survival pivot demands escaping).
  if (
    dir.phase === 'CLOSEOUT' &&
    !exitDeadlineUrgent &&
    !depletedExitPivot &&
    bs.enemies.length >= 5 &&
    bs.ours.length >= 4 &&
    remTurns >= 12 &&
    nextTurnNum < dir.closeoutTurn &&
    dir.focusTargets.length === 0
  ) {
    const newFocus = bs.enemies.map((e) => e.slot).filter((s) => !dir.keepAliveSlots.includes(s));
    return {
      directive: {
        ...dir,
        phase: 'CLEAR_THREATS',
        focusTargets: newFocus,
        forbidEarlyEnd: hasExits || !intel?.routVictoryOnly,
        summary: `Reinforcement wave (${bs.enemies.length} foes) -> resume CLEAR_THREATS`,
      },
      remainingQueue: remQueue,
      autoAdvancedNote: `stale CLOSEOUT reset for ${bs.enemies.length} foes -> CLEAR_THREATS`,
    };
  }

  const enterCloseout =
    (dir.phase !== 'CLOSEOUT' &&
      (exitDeadlineUrgent ||
        duelDeadlineUrgent ||
        bossDeadlineUrgent ||
        awakeLethalDuelBoss ||
        depletedExitPivot ||
        nextTurnNum >= dir.closeoutTurn ||
        remTurns <= (dir.winMethod === 'exit' ? 2 : 1) ||
        (bs.enemies.length === 1 && bs.enemies[0].slot === bossSlot && remTurns <= 3))) ||
    (dir.phase === 'CLOSEOUT' && dir.winMethod !== 'exit' && depletedExitPivot);

  if (enterCloseout) {
    const effWinMethod: StrategicDirective['winMethod'] = depletedExitPivot ? 'exit' : dir.winMethod;
    const keepForCloseout =
      effWinMethod === 'exit' && !intel?.routVictoryOnly && bossSlot !== NONE && aliveEnemies.has(bossSlot)
        ? [bossSlot]
        : effWinMethod === 'exit' && intel?.routVictoryOnly && bs.enemies.length === 1
          ? [bs.enemies[0].slot]
          : [];
    const closeFocus = bs.enemies.map((e) => e.slot).filter((s) => !keepForCloseout.includes(s));
    const closeSummary = depletedExitPivot
      ? `Auto-Closeout (exit survival pivot: ${bs.ours.length} vs ${bs.enemies.length}, T${nextTurnNum}/${bs.turnLimit})`
      : awakeLethalDuelBoss
        ? `Emergency Closeout: lethal duel boss s${dir.duelTargetSlot} charging!`
        : duelDeadlineUrgent && duelClock
          ? `Auto-Closeout (duel clock: ${duelClock.curMp}MP/~${duelClock.safeTurns}t needed, T${nextTurnNum}/${bs.turnLimit})`
          : bossDeadlineUrgent
            ? `Auto-Closeout (boss clock: ~${bossApproachTurns}t approach, T${nextTurnNum}/${bs.turnLimit})`
            : `Auto-Closeout (${effWinMethod}, T${nextTurnNum}/${bs.turnLimit})`;
    const closeNote = depletedExitPivot
      ? `squad depleted (${bs.ours.length} vs ${bs.enemies.length}) on exit-capable map -> auto CLOSEOUT exit`
      : awakeLethalDuelBoss
        ? `lethal duel boss s${dir.duelTargetSlot} charging -> emergency CLOSEOUT duel`
        : duelDeadlineUrgent && duelClock
          ? `duel clock (${duelClock.curMp}MP/~${duelClock.safeTurns}t needed, ${remTurns}t left) -> auto CLOSEOUT`
          : bossDeadlineUrgent
            ? `boss clock (~${bossApproachTurns}t approach, ${remTurns}t left) -> auto CLOSEOUT`
            : `auto-switched to CLOSEOUT (${effWinMethod}) at T${nextTurnNum}/${bs.turnLimit}`;
    return {
      directive: {
        ...dir,
        phase: 'CLOSEOUT',
        winMethod: effWinMethod,
        summary: closeSummary,
        focusTargets: closeFocus,
        keepAliveSlots: keepForCloseout,
        forbidEarlyEnd: effWinMethod === 'exit' && !intel?.routVictoryOnly && !depletedExitPivot,
      },
      remainingQueue: [],
      autoAdvancedNote: closeNote,
    };
  }

  // 2) CLEAR_THREATS completed: all focus targets eliminated!
  if (dir.phase === 'CLEAR_THREATS' && dir.focusTargets.length === 0) {
    // Check if there's a next pre-planned phase directive in the queue!
    while (remQueue.length > 0) {
      const next = remQueue.shift()!;
      if (next.phase === 'CLEAR_THREATS' && next.focusTargets.length === 0) continue;
      if ((next.phase === 'HERD_SANDBAG' || next.phase === 'FARM_CLOCK') && next.sandbagSlot === null) {
        // Sandbag already died; check if only boss remains for shuttle farm or next phase
        if (bs.enemies.length === 1 && bs.enemies[0].slot === bossSlot && remTurns >= 6) {
          return {
            directive: {
              ...next,
              phase: 'FARM_CLOCK',
              sandbagSlot: null,
              keepAliveSlots: !intel?.routVictoryOnly ? [bossSlot] : [],
              forbidEarlyEnd: hasExits || !intel?.routVictoryOnly,
              summary: `Auto-pivot to HOLD-boss shuttle farm (${remTurns} turns left)`,
            },
            remainingQueue: remQueue,
            autoAdvancedNote: `auto-pivoted to boss shuttle farm (${remTurns}t left)`,
          };
        }
        continue;
      }
      return {
        directive: next,
        remainingQueue: remQueue,
        autoAdvancedNote: `auto-advanced to queued phase ${next.phase}: ${next.summary}`,
      };
    }

    // No queued next phase: check if remaining non-boss enemies exist -> wake LLM or auto-farm!
    const nonBossAlive = bs.enemies.filter((e) => e.slot !== bossSlot);
    if (nonBossAlive.length === 1 && dir.sandbagSlot === nonBossAlive[0].slot && remTurns >= 5) {
      const sbU = ai.units[dir.sandbagSlot];
      const onRec = onRecoveryTerrain(ai, sbU.x, sbU.y);
      const nextPhase: BattlePhaseMode = onRec ? 'FARM_CLOCK' : 'HERD_SANDBAG';
      return {
        directive: {
          ...dir,
          phase: nextPhase,
          summary: onRec ? `Auto-farm sandbag s${dir.sandbagSlot} on recovery tile` : `Auto-herd sandbag s${dir.sandbagSlot} to recovery tile`,
        },
        remainingQueue: [],
        autoAdvancedNote: `all threats cleared -> auto ${nextPhase} on s${dir.sandbagSlot}`,
      };
    }
    if (nonBossAlive.length === 0 && bs.enemies.length === 1 && bs.enemies[0].slot === bossSlot) {
      if (remTurns >= 6 && (dir.winMethod === 'exit' || dir.winMethod === 'duel')) {
        return {
          directive: {
            ...dir,
            phase: 'FARM_CLOCK',
            sandbagSlot: null,
            keepAliveSlots: !intel?.routVictoryOnly ? [bossSlot] : [],
            forbidEarlyEnd: hasExits || !intel?.routVictoryOnly,
            summary: `Auto-farm remaining boss s${bossSlot} with recovery shuttle until T${dir.closeoutTurn}`,
          },
          remainingQueue: [],
          autoAdvancedNote: `only boss remains -> auto FARM_CLOCK until T${dir.closeoutTurn}`,
        };
      }
      return {
        directive: {
          ...dir,
          phase: 'CLOSEOUT',
          focusTargets: dir.winMethod === 'exit' ? [] : [bossSlot],
          keepAliveSlots: dir.winMethod === 'exit' && !intel?.routVictoryOnly ? [bossSlot] : [],
          forbidEarlyEnd: dir.winMethod === 'exit' && !intel?.routVictoryOnly,
          summary: `Auto-closeout remaining boss (${dir.winMethod})`,
        },
        remainingQueue: [],
        autoAdvancedNote: `only boss remains -> auto CLOSEOUT`,
      };
    }
    // Other non-boss enemies still alive -> wake LLM for next wave directive!
    return {
      directive: dir,
      remainingQueue: [],
      needsLlmRefresh: `focus targets cleared with ${bs.enemies.length} foes still alive`,
    };
  }

  // 3) HERD_SANDBAG -> FARM_CLOCK auto-upgrade once sandbag reaches a recovery tile!
  if (dir.phase === 'HERD_SANDBAG') {
    if (dir.sandbagSlot !== null && aliveEnemies.has(dir.sandbagSlot)) {
      const sbU = ai.units[dir.sandbagSlot];
      if (onRecoveryTerrain(ai, sbU.x, sbU.y)) {
        return {
          directive: {
            ...dir,
            phase: 'FARM_CLOCK',
            sandbagRecTile: [sbU.x, sbU.y],
            summary: `Sandbag s${dir.sandbagSlot} reached recovery tile (${sbU.x},${sbU.y}) -> full-clock farm`,
          },
          remainingQueue: remQueue,
          autoAdvancedNote: `sandbag s${dir.sandbagSlot} arrived at (${sbU.x},${sbU.y}) -> FARM_CLOCK`,
        };
      }
    } else if (bs.enemies.length === 1 && bs.enemies[0].slot === bossSlot && remTurns >= 6) {
      return {
        directive: {
          ...dir,
          phase: 'FARM_CLOCK',
          sandbagSlot: null,
          keepAliveSlots: !intel?.routVictoryOnly ? [bossSlot] : [],
          forbidEarlyEnd: !intel?.routVictoryOnly,
          summary: `Sandbag lost -> shuttle-farm boss s${bossSlot} until T${dir.closeoutTurn}`,
        },
        remainingQueue: remQueue,
        autoAdvancedNote: `sandbag lost -> auto boss shuttle farm`,
      };
    } else {
      return {
        directive: dir,
        remainingQueue: remQueue,
        needsLlmRefresh: `sandbag lost with ${bs.enemies.length} foes remaining`,
      };
    }
  }

  // 4) FARM_CLOCK sanity: if sandbag died while other non-boss mobile foes exist, wake LLM
  if (dir.phase === 'FARM_CLOCK' && dir.sandbagSlot === null) {
    const nonBossAlive = bs.enemies.filter((e) => e.slot !== bossSlot);
    if (nonBossAlive.length > 0 && exitBonus <= combatBonus) {
      return {
        directive: dir,
        remainingQueue: remQueue,
        needsLlmRefresh: `no active sandbag in FARM_CLOCK with ${nonBossAlive.length} non-boss foes`,
      };
    }
  }

  return { directive: dir, remainingQueue: remQueue, autoAdvancedNote: releasedChargingBossNote };
}

interface CandidatePlan {
  name: string;
  actions: DirectAction[];
  note: string;
}

function actionSignature(actions: readonly DirectAction[]): string {
  return actions.map((a) => `${a.slot}@${a.destX},${a.destY}:${a.kind}:${a.id}:${a.target}`).join('|');
}

function estimateActionDmg(ai: AiState, slot: number, act: DirectAction, targetHp: number): number {
  if (act.target === NONE || act.target < PLAYER_SLOTS) return 0;
  const u = ai.units[slot];
  const eu = ai.units[act.target];
  if (!u || !eu || eu.status !== Status.Field) return 0;
  const o = ai.officers[u.officer];
  const eo = ai.officers[eu.officer];
  if (act.kind === DirectKind.Attack) {
    return physicalDamage({
      attack: attackPower(o, u.morale, ai.items),
      defence: defencePower(eo, eu.morale, ai.items),
      attackerClass: o.cls,
      defenderClass: eo.cls,
      defenderTerrain: terrainAt(ai, eu.x, eu.y),
      defenderHp: targetHp,
      counter: false,
    });
  }
  // Rough conservative estimate for offense tactic/book so cumulative tracking won't kill protected targets
  if (act.kind === DirectKind.Tactic || act.kind === DirectKind.Item) {
    return Math.min(targetHp, 260);
  }
  return 0;
}

function isOffenseAction(m: SolverMenuEntry): boolean {
  if (m.action.kind === DirectKind.Attack) return true;
  if (m.action.kind === DirectKind.Tactic) {
    return !m.tags.includes('HEAL') && !m.tags.includes('SUPPORT') && m.action.target >= PLAYER_SLOTS;
  }
  if (m.action.kind === DirectKind.Item) {
    return !m.tags.includes('ITEM-HEAL') && m.action.target >= PLAYER_SLOTS;
  }
  return false;
}

function isHealAction(m: SolverMenuEntry): boolean {
  return m.tags.includes('HEAL') || m.tags.includes('ITEM-HEAL') || m.tags.includes('SUPPORT');
}

function parseThreatFromDesc(desc: string): number {
  const m = desc.match(/thr=(\d+)/);
  return m ? Number(m[1]) : 0;
}

function parseExpFromDesc(desc: string): number {
  const m = desc.match(/exp=\+(\d+)/);
  return m ? Number(m[1]) : 0;
}

function parseCounterFromDesc(desc: string): number {
  const m = desc.match(/cnt=(\d+)/);
  return m ? Number(m[1]) : 0;
}

function parseDmgFromDesc(desc: string): number {
  const m = desc.match(/dmg=(\d+)/);
  return m ? Number(m[1]) : 0;
}

/**
 * Exact 50ms Tactical Solver for a single turn under an active StrategicDirective.
 * Generates 5-7 diverse full-turn candidates, verifies 1-turn hard safety gates on 5 seeds,
 * and evaluates passing candidates 5 full turns ahead via compiled Rust/WASM playouts!
 */
export function solveDirectiveTurn(ctx: TacticalSolveContext): TacticalSolveResult {
  const t0 = Date.now();
  const {
    bs,
    ai,
    menus,
    activeSlots,
    directive,
    intel,
    rustActions,
    rustDirectiveActions,
    bossSlot,
    vipSlot,
    exitCoords,
    exitBonus,
    combatBonus,
    exitDeadlineUrgent,
    unvisitedTreasures,
    priorityOfficers,
    autoOrder,
    verifyFn,
    computeExitMp,
    eval2PlyFn,
    evalRolloutBatchFn,
  } = ctx;

  const remTurns = Math.max(1, bs.turnLimit - bs.turn);
  const duelClock = computeDuelClock(ai, directive, remTurns);
  const duelDeadlineUrgent = Boolean(duelClock?.urgent);
  const isCloseout = directive.phase === 'CLOSEOUT' || remTurns <= 2 || exitDeadlineUrgent || duelDeadlineUrgent;
  const chargingBossNow = isChargingBossDangerous(bs, ai, intel, bossSlot, directive.winMethod);
  const protectedSet = new Set<number>(directive.keepAliveSlots);
  if (directive.sandbagSlot !== null && !isCloseout) protectedSet.add(directive.sandbagSlot);
  if (
    bossSlot !== NONE &&
    !intel?.routVictoryOnly &&
    !chargingBossNow &&
    (directive.winMethod === 'exit' || directive.forbidEarlyEnd)
  ) {
    protectedSet.add(bossSlot);
  }

  const focusSet = new Set<number>(directive.focusTargets);
  const prioOffSet = new Set<number>(priorityOfficers ?? []);
  const treasureSet = new Set<number>(unvisitedTreasures.map(([x, y]) => y * ai.width + x));
  const exitSet = new Set<number>(exitCoords.map(([x, y]) => y * ai.width + x));

  // Count actively charging enemies & compute cohesive squad anchor around VIP / army centroid
  const activeChargingFoes = bs.enemies.filter((e) => {
    const eu = ai.units[e.slot];
    return eu && eu.status === Status.Field && (eu.mode === 0 || eu.mode === 1);
  }).length;
  const vipUnit = ai.units[vipSlot]?.status === Status.Field ? ai.units[vipSlot] : null;
  let sumX = 0;
  let sumY = 0;
  for (const u of bs.ours) {
    sumX += u.x;
    sumY += u.y;
  }
  const squadCx = bs.ours.length > 0 ? Math.round(sumX / bs.ours.length) : 0;
  const squadCy = bs.ours.length > 0 ? Math.round(sumY / bs.ours.length) : 0;
  const squadAnchorX = vipUnit ? Math.round(vipUnit.x * 0.65 + squadCx * 0.35) : squadCx;
  const squadAnchorY = vipUnit ? Math.round(vipUnit.y * 0.65 + squadCy * 0.35) : squadCy;

  // Non-ending instant-kill duel intercept map (e.g. 장비↔기영 in Guangling, 관우↔우금 in Seozhou):
  // maps duel actor slot -> { eSlot, distMap, curMp } so duelist actively intercepts & insta-kills strong vanguards!
  const nonEndingDuelMap = new Map<number, { eSlot: number; distMap: Int32Array; curMp: number }>();
  for (const d of intel?.duels ?? []) {
    const eUnitBs = bs.enemies.find((e) => e.officer === d.enemyOfficer);
    if (!eUnitBs) continue;
    const eSlot = eUnitBs.slot;
    const isEnding = Boolean(d.endsBattle || (d.defeatsEnemy && eSlot === bossSlot && !intel?.routVictoryOnly));
    if (isEnding || protectedSet.has(eSlot) || !d.defeatsEnemy) continue;
    const aUnitBs =
      d.actorOfficer === 0x400 ? bs.ours.find((u) => u.slot === vipSlot) : bs.ours.find((u) => u.officer === d.actorOfficer);
    if (!aUnitBs || nonEndingDuelMap.has(aUnitBs.slot)) continue;
    const au = ai.units[aUnitBs.slot];
    const eu = ai.units[eSlot];
    if (!au || au.status !== Status.Field || !eu || eu.status !== Status.Field) continue;
    if (manhattan(au.x, au.y, eu.x, eu.y) > 12) continue;
    const ao = ai.officers[au.officer];
    const adj = passableAdjTiles(ai, eu.x, eu.y, ao.cls);
    const distMap = computeTerrainBfsDist(ai, adj, ao.cls);
    const curMp = distMap[au.y * ai.width + au.x];
    if (curMp < 0x3fffffff) {
      nonEndingDuelMap.set(aUnitBs.slot, { eSlot, distMap, curMp });
    }
  }

  // Exit corridor pre-clearing: during CLOSEOUT/urgent exit, promote enemies blocking VIP's exit path into focusSet!
  if ((isCloseout || exitDeadlineUrgent) && directive.winMethod === 'exit' && exitCoords.length > 0 && vipUnit) {
    const vipCls = ai.officers[vipUnit.officer].cls;
    const vipExDist = computeExitMp(ai, vipUnit.x, vipUnit.y, vipCls, exitCoords);
    for (const e of bs.enemies) {
      if (protectedSet.has(e.slot)) continue;
      const eExDist = computeExitMp(ai, e.x, e.y, vipCls, exitCoords);
      if (eExDist <= vipExDist + 3 && manhattan(e.x, e.y, vipUnit.x, vipUnit.y) <= 10) {
        focusSet.add(e.slot);
      }
    }
  }

  // Ally kill/EXP priority weight (higher = more desirable to receive +32/+48 kill & high-delta EXP!)
  const allyPriorityWeight = new Map<number, number>();
  for (const u of bs.ours) {
    const idx = directive.killPrioritySlots.indexOf(u.slot);
    const rankScore = idx >= 0 ? (directive.killPrioritySlots.length - idx) * 45 : 0;
    const prioBonus = prioOffSet.has(u.officer) ? 35 : 0;
    // Lower level earns 2x-4x more EXP!
    const lowLvBonus = Math.max(0, 20 - u.level) * 14;
    // Lv X.88..X.98 threshold discipline: huge value to crossing boundary cleanly with a kill!
    const threshBonus = u.exp >= 88 ? 40 : 0;
    allyPriorityWeight.set(u.slot, rankScore + prioBonus + lowLvBonus + threshBonus);
  }

  // Exact +250 HP sandbag recovery-tile wakeup check (MAIN.EXE rules.ts:358 heals +150..+250 HP!)
  const sbSlot = directive.sandbagSlot;
  const sbUnit = sbSlot !== null && ai.units[sbSlot]?.status === Status.Field ? ai.units[sbSlot] : null;
  const sbOff = sbUnit ? ai.officers[sbUnit.officer] : null;
  const sbRetreatHp = sbOff ? Math.trunc(maxHp(sbOff) / 5) * 2 : 0;
  const sbOnRec = sbUnit ? onRecoveryTerrain(ai, sbUnit.x, sbUnit.y) : false;
  const sbCouldWake = Boolean(sbUnit && sbOff && sbOnRec && sbOff.hp + 250 > sbRetreatHp);
  const sbMaxMove = sbOff ? movePoints(sbOff, ai.items) : 0;
  const sbRng = sbOff ? (CLASS_ATTACK_TYPE[sbOff.cls] === 1 ? 2 : 1) : 1;

  const sbWakeThreatAt = (slot: number, x: number, y: number): number => {
    if (!sbCouldWake || !sbUnit || !sbOff) return 0;
    const d = manhattan(x, y, sbUnit.x, sbUnit.y);
    if (d > sbMaxMove + sbRng) return 0;
    const o = ai.officers[ai.units[slot].officer];
    const u = ai.units[slot];
    return physicalDamage({
      attack: attackPower(sbOff, sbUnit.morale, ai.items),
      defence: defencePower(o, u.morale, ai.items),
      attackerClass: sbOff.cls,
      defenderClass: o.cls,
      defenderTerrain: terrainAt(ai, x, y),
      defenderHp: o.hp,
      counter: false,
    });
  };

  // Reserved sandbag recovery tile (never step on it while sandbag is alive & not closeout!)
  let reservedSandbagTile: [number, number] | null = !isCloseout && sbUnit ? directive.sandbagRecTile : null;
  if (!isCloseout && sbUnit && !reservedSandbagTile && sbOnRec) {
    reservedSandbagTile = [sbUnit.x, sbUnit.y];
  }
  const openRecTiles = findOpenRecoveryTiles(ai, reservedSandbagTile, true);

  // Sandbag Retreat Corridor Path-Clearing: when a weak sandbag (HP <= 40%) is retreating toward a recovery tile,
  // mark tiles between the sandbag and its recovery goal so allies NEVER block it for 4+ wasted 0-EXP turns!
  const sandbagCorridorSet = new Set<number>();
  if (!isCloseout && sbUnit && sbOff && !sbOnRec && (sbOff.hp <= sbRetreatHp || sbUnit.morale < 40)) {
    const sbRecGoals: [number, number][] = reservedSandbagTile
      ? [reservedSandbagTile]
      : findOpenRecoveryTiles(ai, null, false);
    if (sbRecGoals.length > 0) {
      const sbDistMap = computeTerrainBfsDist(ai, sbRecGoals, sbOff.cls);
      const sbCurDist = sbDistMap[sbUnit.y * ai.width + sbUnit.x];
      if (sbCurDist > 0 && sbCurDist < 0x3fffffff) {
        for (let y = Math.max(0, sbUnit.y - 2); y <= Math.min(ai.height - 1, sbUnit.y + 2); y++) {
          for (let x = Math.max(0, sbUnit.x - 2); x <= Math.min(ai.width - 1, sbUnit.x + 2); x++) {
            const d = sbDistMap[y * ai.width + x];
            if (d < sbCurDist && manhattan(x, y, sbUnit.x, sbUnit.y) <= 2) {
              sandbagCorridorSet.add(y * ai.width + x);
            }
          }
        }
      }
    }
  }

  // Precompute exact terrain-BFS distance maps per distinct unit class (<1ms total!)
  const focusCoords: [number, number][] = [];
  if (directive.phase === 'HERD_SANDBAG' || directive.phase === 'FARM_CLOCK') {
    if (sbUnit) focusCoords.push([sbUnit.x, sbUnit.y]);
    else if (bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field) {
      focusCoords.push([ai.units[bossSlot].x, ai.units[bossSlot].y]);
    }
  } else {
    for (const e of bs.enemies) {
      if (focusSet.has(e.slot)) focusCoords.push([e.x, e.y]);
    }
  }
  if (focusCoords.length === 0 && directive.advanceAnchor) {
    focusCoords.push(directive.advanceAnchor);
  }
  if (focusCoords.length === 0) {
    for (const e of bs.enemies) {
      if (!protectedSet.has(e.slot)) focusCoords.push([e.x, e.y]);
    }
  }
  if (focusCoords.length === 0 && bs.enemies.length > 0) {
    focusCoords.push([bs.enemies[0].x, bs.enemies[0].y]);
  }

  const distCacheFocus = new Map<number, Int32Array>();
  const distCacheRec = new Map<number, Int32Array>();
  const distCacheExit = new Map<number, Int32Array>();
  const distCacheTreas = new Map<number, Int32Array>();
  const getBfs = (cache: Map<number, Int32Array>, goals: readonly [number, number][], cls: number): Int32Array => {
    let arr = cache.get(cls);
    if (!arr) {
      arr = computeTerrainBfsDist(ai, goals, cls);
      cache.set(cls, arr);
    }
    return arr;
  };
  const bfsDist = (cache: Map<number, Int32Array>, goals: readonly [number, number][], cls: number, x: number, y: number): number => {
    if (goals.length === 0) return 999;
    const arr = getBfs(cache, goals, cls);
    const d = arr[y * ai.width + x];
    return d >= 0x3fffffff ? 999 : d;
  };

  // Helper: check if an action list has any sequential destination-blocks requiring topological reordering
  const hasBlockingOrder = (acts: readonly DirectAction[]): boolean => {
    const pos = new Map<number, number>();
    for (const a of acts) {
      const u = ai.units[a.slot];
      if (u && u.status === Status.Field) pos.set(a.slot, u.y * ai.width + u.x);
    }
    for (const a of acts) {
      const dk = a.destY * ai.width + a.destX;
      for (const [os, ok] of pos) {
        if (os !== a.slot && ok === dk) return true;
      }
      pos.set(a.slot, dk);
    }
    return false;
  };

  // Hard directive legality filter for individual MenuEntry choices
  const isEntryAllowed = (
    slot: number,
    m: SolverMenuEntry,
    usedDest: ReadonlySet<number>,
    simFoeHp: ReadonlyMap<number, number>,
    opts: { allowExitNow?: boolean; allowDuelNow?: boolean; allowLethalRisk?: boolean } = {},
  ): boolean => {
    const dk = m.action.destY * ai.width + m.action.destX;
    if (usedDest.has(dk)) return false;
    if (!directive.allowAmbush && !isCloseout && !exitDeadlineUrgent && m.tags.includes('AMBUSH!')) return false;
    if (!opts.allowLethalRisk && m.tags.includes('LETHAL-RISK!')) return false;

    // Never step on reserved sandbag recovery tile before closeout!
    if (reservedSandbagTile && m.action.destX === reservedSandbagTile[0] && m.action.destY === reservedSandbagTile[1]) {
      return false;
    }

    // Exit gate (also never let non-exit allies stand on a sole exit tile when VIP is nearby!)
    if (m.tags.includes('TRIGGERS-EXIT!') && !opts.allowExitNow) return false;
    if (
      slot !== vipSlot &&
      exitSet.has(dk) &&
      exitCoords.length <= 2 &&
      !intel?.exits?.some((e) => e.officer === 0x400) &&
      vipUnit &&
      manhattan(vipUnit.x, vipUnit.y, m.action.destX, m.action.destY) <= 6
    ) {
      return false;
    }

    // Early end / ending duel / boss kill gate
    const forbidEndNow = directive.forbidEarlyEnd && !isCloseout;
    if (directive.winMethod === 'exit' && !intel?.routVictoryOnly) {
      if (
        m.tags.includes('BOSS-KILL-LOSES-EXIT-BONUS!') ||
        m.tags.includes('ENDS-BATTLE-BOSS-WIN') ||
        m.tags.includes('TRIGGERS-ENDING-DUEL!') ||
        m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!')
      ) {
        return false;
      }
    } else if (forbidEndNow && !opts.allowDuelNow) {
      if (
        m.tags.includes('TRIGGERS-ENDING-DUEL!') ||
        m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') ||
        m.tags.includes('BOSS-KILL-LOSES-EXIT-BONUS!') ||
        m.tags.includes('ENDS-BATTLE-BOSS-WIN')
      ) {
        return false;
      }
    }

    // Protected / keepAlive / sandbag kill prevention (exact cumulative HP check!)
    if (isOffenseAction(m) && protectedSet.has(m.action.target)) {
      if (m.tags.includes('KILLS') || m.tags.includes('KILLS-SANDBAG!')) return false;
      const curHp = simFoeHp.get(m.action.target) ?? 0;
      const dmg = m.action.kind === DirectKind.Attack ? estimateActionDmg(ai, slot, m.action, curHp) : parseDmgFromDesc(m.desc) || 240;
      // Keep >= 42 HP safety buffer on protected sandbags/bosses!
      if (curHp - dmg < 42) return false;
    }

    // Sandbag wakeup survival check when unit is already low HP
    if (sbCouldWake) {
      const u = ai.units[slot];
      const o = ai.officers[u.officer];
      const wakeDmg = sbWakeThreatAt(slot, m.action.destX, m.action.destY);
      const cnt = parseCounterFromDesc(m.desc);
      if (wakeDmg > 0 && o.hp - cnt - wakeDmg <= 25 && !isHealAction(m)) {
        return false;
      }
    }

    return true;
  };

  // Helper: pick best fallback / utility action for an unassigned unit
  const pickUtilityAction = (
    slot: number,
    usedDest: ReadonlySet<number>,
    simFoeHp: ReadonlyMap<number, number>,
    mode: 'aggressive' | 'defensive' | 'evade' | 'farm' | 'closeout' | 'phalanx',
  ): DirectAction => {
    const u = ai.units[slot];
    const o = ai.officers[u.officer];
    const mhp = maxHp(o);
    const hpPct = (o.hp * 100) / Math.max(1, mhp);
    const list = menus.get(slot) ?? [];

    const allowExitNow =
      (mode === 'closeout' || exitDeadlineUrgent) &&
      directive.winMethod === 'exit' &&
      (remTurns <= 1 || exitDeadlineUrgent || bs.enemies.length === 0 || (bs.enemies.length === 1 && bs.enemies[0].slot === bossSlot && remTurns <= 2));
    const allowDuelNow =
      (mode === 'closeout' || isCloseout || duelDeadlineUrgent) &&
      directive.winMethod === 'duel' &&
      (remTurns <= 2 || bs.turn + 1 >= directive.closeoutTurn || duelDeadlineUrgent || directive.phase === 'CLOSEOUT');

    // 0) Urgent Exit Deadline: VIP sprints along exact terrain-MP to exit in ALL modes ONLY when the step is safe (or wins immediately!)
    // so wounded non-VIP allies can heal/evade simultaneously without suiciding VIP into an unblocked ambush/guard!
    if (exitDeadlineUrgent && directive.winMethod === 'exit' && exitCoords.length > 0 && slot === vipSlot) {
      const curExMp = computeExitMp(ai, u.x, u.y, o.cls, exitCoords);
      const exitMoves = list.filter(
        (m) =>
          isEntryAllowed(slot, m, usedDest, simFoeHp, { allowExitNow: true }) &&
          m.action.kind === DirectKind.Wait &&
          (exitSet.has(m.action.destY * ai.width + m.action.destX) ||
            (computeExitMp(ai, m.action.destX, m.action.destY, o.cls, exitCoords) < curExMp &&
              parseThreatFromDesc(m.desc) < o.hp * 0.55)),
      );
      if (exitMoves.length > 0) {
        exitMoves.sort((a, b) => {
          const aEx = exitSet.has(a.action.destY * ai.width + a.action.destX) ? 0 : 1;
          const bEx = exitSet.has(b.action.destY * ai.width + b.action.destX) ? 0 : 1;
          if (aEx !== bEx) return aEx - bEx;
          const da = computeExitMp(ai, a.action.destX, a.action.destY, o.cls, exitCoords);
          const db = computeExitMp(ai, b.action.destX, b.action.destY, o.cls, exitCoords);
          if (da !== db) return da - db;
          return parseThreatFromDesc(a.desc) - parseThreatFromDesc(b.desc);
        });
        return exitMoves[0].action;
      }
    }

    // 0A) Closeout / Urgent Duel Deadline: duelist triggers ending duel immediately when allowed,
    // or sprints along exact terrain-MP toward passable tiles adjacent to duelTargetSlot in ALL modes!
    if (
      (isCloseout || duelDeadlineUrgent) &&
      directive.winMethod === 'duel' &&
      duelClock &&
      slot === directive.duelActorSlot
    ) {
      if (allowDuelNow) {
        const duelHit = list.find(
          (m) =>
            isEntryAllowed(slot, m, usedDest, simFoeHp, { allowDuelNow: true }) &&
            (m.tags.includes('TRIGGERS-ENDING-DUEL!') ||
              m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') ||
              m.tags.includes('DUEL!')),
        );
        if (duelHit) return duelHit.action;
      }
      if (duelClock.curMp > 0 && duelClock.curMp < 0x3fffffff) {
        const maxSafeThr = duelDeadlineUrgent ? o.hp * 0.85 : o.hp * 0.6;
        const duelMoves = list.filter(
          (m) =>
            isEntryAllowed(slot, m, usedDest, simFoeHp, { allowDuelNow }) &&
            m.action.kind === DirectKind.Wait &&
            duelClock.distMap[m.action.destY * ai.width + m.action.destX] < duelClock.curMp &&
            parseThreatFromDesc(m.desc) < maxSafeThr,
        );
        if (duelMoves.length > 0) {
          duelMoves.sort((a, b) => {
            const da = duelClock.distMap[a.action.destY * ai.width + a.action.destX];
            const db = duelClock.distMap[b.action.destY * ai.width + b.action.destX];
            if (da !== db) return da - db;
            return parseThreatFromDesc(a.desc) - parseThreatFromDesc(b.desc);
          });
          return duelMoves[0].action;
        }
      }
    }

    // 0B) Non-Ending Instant-Kill Duel Hunter (100% general: 0-damage instant removal + huge EXP against non-protected blockers!)
    if (mode !== 'evade') {
      const nonEndDuel = list.find(
        (m) =>
          isEntryAllowed(slot, m, usedDest, simFoeHp, { allowLethalRisk: true }) &&
          (m.tags.includes('DUEL!') || m.tags.includes('TRIGGERS-DUEL!')) &&
          !m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') &&
          !m.tags.includes('TRIGGERS-ENDING-DUEL!') &&
          !protectedSet.has(m.action.target) &&
          parseThreatFromDesc(m.desc) < o.hp * 0.85,
      );
      if (nonEndDuel) {
        const ndTarget = nonEndDuel.action.target !== NONE ? nonEndDuel.action.target : nonEndingDuelMap.get(slot)?.eSlot;
        if (ndTarget !== undefined && ndTarget !== NONE) {
          (simFoeHp as Map<number, number>).set(ndTarget, 0);
        }
        return nonEndDuel.action;
      }
    }

    // 1) Injured unit survival / free recovery shuttle!
    // During closeout, still keep non-VIP wounded allies (or VIP with >=2 turns left & not exiting right now) alive!
    const needsHeal =
      (slot === vipSlot && hpPct < 58) ||
      hpPct < (mode === 'defensive' ? 68 : mode === 'farm' ? 62 : mode === 'closeout' ? 50 : 48);
    const skipHealInCloseout =
      (mode === 'closeout' || isCloseout) &&
      (remTurns <= 1 ||
        (slot === vipSlot && (allowExitNow || exitDeadlineUrgent)) ||
        (slot === directive.duelActorSlot && (allowDuelNow || duelDeadlineUrgent)));
    const tileFitsDuelClock = (tx: number, ty: number): boolean => {
      if (!duelClock || slot !== directive.duelActorSlot || duelClock.curMp >= 0x3fffffff) return true;
      const d = duelClock.distMap[ty * ai.width + tx];
      if (d >= 0x3fffffff) return false;
      const pure = d === 0 ? 1 : Math.ceil(d / duelClock.mov);
      const safe = d === 0 ? 1 : pure + Math.min(2, Math.floor(d / Math.max(6, duelClock.mov * 2)));
      // After spending this turn reaching (tx,ty), remTurns - 1 remain; ensure enough turns to still reach duel target!
      return safe + 1 <= remTurns - 1;
    };
    if (needsHeal && !skipHealInCloseout) {
      // A) If already ON a safe recovery tile and low HP, stay & heal for free!
      const stayRec = list.find(
        (m) =>
          isEntryAllowed(slot, m, usedDest, simFoeHp) &&
          m.action.kind === DirectKind.Wait &&
          onRecoveryTerrain(ai, m.action.destX, m.action.destY) &&
          parseThreatFromDesc(m.desc) < o.hp * 0.55 &&
          tileFitsDuelClock(m.action.destX, m.action.destY),
      );
      if (stayRec && hpPct < 82) return stayRec.action;

      // B) Can reach a safe open recovery tile this turn? (Free +150..+250 HP!)
      const recStep = list
        .filter(
          (m) =>
            isEntryAllowed(slot, m, usedDest, simFoeHp) &&
            m.action.kind === DirectKind.Wait &&
            onRecoveryTerrain(ai, m.action.destX, m.action.destY) &&
            parseThreatFromDesc(m.desc) < o.hp * 0.6 &&
            tileFitsDuelClock(m.action.destX, m.action.destY),
        )
        .sort((a, b) => parseThreatFromDesc(a.desc) - parseThreatFromDesc(b.desc))[0];
      if (recStep) return recStep.action;

      // C) If facing real threat right now, heal self with tactic/item OR retreat toward nearest open recovery tile!
      const curThr = list.find((m) => m.action.kind === DirectKind.Wait && m.action.destX === u.x && m.action.destY === u.y);
      const inRealDanger = (curThr ? parseThreatFromDesc(curThr.desc) : 0) >= o.hp * 0.45;
      if (inRealDanger || !directive.saveConsumables || openRecTiles.length === 0) {
        const selfHeal = list
          .filter((m) => isEntryAllowed(slot, m, usedDest, simFoeHp) && isHealAction(m) && (m.action.target === slot || m.action.target === NONE))
          .sort((a, b) => {
            // Prefer MP tactic over consumable bean!
            const aItem = a.action.kind === DirectKind.Item ? 1 : 0;
            const bItem = b.action.kind === DirectKind.Item ? 1 : 0;
            if (aItem !== bItem) return aItem - bItem;
            return parseThreatFromDesc(a.desc) - parseThreatFromDesc(b.desc);
          })[0];
        if (selfHeal) return selfHeal.action;
      }

      // D) Zero-LLM Free Recovery Shuttle: move along exact terrain-BFS to nearest open recovery tile with minimal threat!
      const eligibleRecTiles =
        duelClock && slot === directive.duelActorSlot
          ? openRecTiles.filter(([rx, ry]) => tileFitsDuelClock(rx, ry))
          : openRecTiles;
      if (eligibleRecTiles.length > 0) {
        const safeMoves = list.filter(
          (m) =>
            isEntryAllowed(slot, m, usedDest, simFoeHp) &&
            m.action.kind === DirectKind.Wait &&
            tileFitsDuelClock(m.action.destX, m.action.destY),
        );
        if (safeMoves.length > 0) {
          const recGoals = eligibleRecTiles.length === openRecTiles.length ? openRecTiles : eligibleRecTiles;
          const customRecDist = recGoals === openRecTiles ? null : computeTerrainBfsDist(ai, recGoals, o.cls);
          safeMoves.sort((a, b) => {
            const ta = parseThreatFromDesc(a.desc) + sbWakeThreatAt(slot, a.action.destX, a.action.destY);
            const tb = parseThreatFromDesc(b.desc) + sbWakeThreatAt(slot, b.action.destX, b.action.destY);
            const da = customRecDist
              ? Math.min(999, customRecDist[a.action.destY * ai.width + a.action.destX])
              : bfsDist(distCacheRec, openRecTiles, o.cls, a.action.destX, a.action.destY);
            const db = customRecDist
              ? Math.min(999, customRecDist[b.action.destY * ai.width + b.action.destX])
              : bfsDist(distCacheRec, openRecTiles, o.cls, b.action.destX, b.action.destY);
            return da * 20 + ta * 2 - (db * 20 + tb * 2);
          });
          return safeMoves[0].action;
        }
      }
    }

    // 2) Heal a critically injured ally (especially VIP < 52% or ally in fatal danger -> +8 EXP + saves life!)
    const needyAllies = bs.ours
      .filter((ally) => {
        const pct = (ally.troops * 100) / Math.max(1, ally.maxTroops);
        return pct < (ally.slot === vipSlot ? 55 : mode === 'defensive' ? 60 : 42);
      })
      .sort((a, b) => (a.slot === vipSlot ? -1 : b.slot === vipSlot ? 1 : a.troops - b.troops));
    for (const needy of needyAllies) {
      // Only burn consumable bean if needy is in real danger OR cannot heal for free on a recovery tile!
      const needyOnRec = onRecoveryTerrain(ai, needy.x, needy.y);
      const healCand = list
        .filter((m) => {
          if (!isEntryAllowed(slot, m, usedDest, simFoeHp)) return false;
          if (!isHealAction(m)) return false;
          if (m.action.target !== needy.slot && m.action.target !== NONE) return false;
          if (directive.saveConsumables && m.action.kind === DirectKind.Item && needyOnRec && needy.troops > needy.maxTroops * 0.35) {
            return false;
          }
          return true;
        })
        .sort((a, b) => {
          const aItem = a.action.kind === DirectKind.Item ? 1 : 0;
          const bItem = b.action.kind === DirectKind.Item ? 1 : 0;
          if (aItem !== bItem) return aItem - bItem;
          return parseThreatFromDesc(a.desc) - parseThreatFromDesc(b.desc);
        })[0];
      if (healCand) return healCand.action;
    }

    // 3) Closeout specific actions (Exit / Duel)
    if (mode === 'closeout') {
      if (directive.winMethod === 'duel' && slot === directive.duelActorSlot) {
        if (allowDuelNow) {
          const duelMove = list.find(
            (m) =>
              isEntryAllowed(slot, m, usedDest, simFoeHp, { allowDuelNow: true }) &&
              (m.tags.includes('TRIGGERS-ENDING-DUEL!') || m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') || m.tags.includes('DUEL!')),
          );
          if (duelMove) return duelMove.action;
        }
        // Not adjacent yet -> march via exact terrain-MP toward passable tiles adjacent to duelTargetSlot!
        if (duelClock && duelClock.curMp < 0x3fffffff) {
          const waits = list.filter((m) => isEntryAllowed(slot, m, usedDest, simFoeHp, { allowDuelNow }) && m.action.kind === DirectKind.Wait);
          if (waits.length > 0) {
            waits.sort((a, b) => {
              const da = duelClock.distMap[a.action.destY * ai.width + a.action.destX];
              const db = duelClock.distMap[b.action.destY * ai.width + b.action.destX];
              if (da !== db) return da - db;
              return parseThreatFromDesc(a.desc) - parseThreatFromDesc(b.desc);
            });
            return waits[0].action;
          }
        }
      }
      if (directive.winMethod === 'exit' && exitCoords.length > 0 && slot === vipSlot) {
        const exitMoves = list.filter(
          (m) => isEntryAllowed(slot, m, usedDest, simFoeHp, { allowExitNow }) && m.action.kind === DirectKind.Wait,
        );
        if (exitMoves.length > 0) {
          exitMoves.sort((a, b) => {
            const aEx = exitSet.has(a.action.destY * ai.width + a.action.destX) ? 0 : 1;
            const bEx = exitSet.has(b.action.destY * ai.width + b.action.destX) ? 0 : 1;
            if (allowExitNow && aEx !== bEx) return aEx - bEx;
            const da = computeExitMp(ai, a.action.destX, a.action.destY, o.cls, exitCoords);
            const db = computeExitMp(ai, b.action.destX, b.action.destY, o.cls, exitCoords);
            return da - db;
          });
          return exitMoves[0].action;
        }
      }
    }

    // 4) Grab unvisited treasure if safely reachable!
    if (directive.collectTreasures && unvisitedTreasures.length > 0 && mode !== 'closeout') {
      const treasHit = list.find(
        (m) =>
          isEntryAllowed(slot, m, usedDest, simFoeHp) &&
          m.action.kind === DirectKind.Wait &&
          treasureSet.has(m.action.destY * ai.width + m.action.destX) &&
          parseThreatFromDesc(m.desc) < o.hp * 0.55,
      );
      if (treasHit) return treasHit.action;
    }

    // 5) Best safe offensive hit (focus targets first, or safe non-lethal poke in farm mode!)
    const skipAttackForEvade = mode === 'evade' && (hpPct < 65 || (slot === vipSlot && hpPct < 75));
    const attacks = skipAttackForEvade
      ? []
      : list.filter((m) => {
          if (!isEntryAllowed(slot, m, usedDest, simFoeHp, { allowDuelNow })) return false;
          if (!isOffenseAction(m)) return false;
          const tHp = simFoeHp.get(m.action.target) ?? 0;
          if (tHp <= 0) return false;
          if (mode === 'evade' && parseThreatFromDesc(m.desc) + parseCounterFromDesc(m.desc) > o.hp * 0.3) {
            return false;
          }
          if (mode === 'defensive' && parseThreatFromDesc(m.desc) + parseCounterFromDesc(m.desc) > o.hp * 0.55) {
            return false;
          }
          // In FARM_CLOCK on a HOLD boss, only poke if ally is healthy enough (>=78% HP) to retreat safely next turn!
          if (mode === 'farm' && m.action.target === bossSlot && hpPct < 78) return false;
          return true;
        });
    if (attacks.length > 0) {
      attacks.sort((a, b) => {
        const aFocus = focusSet.has(a.action.target) ? 200 : 0;
        const bFocus = focusSet.has(b.action.target) ? 200 : 0;
        const aExp = parseExpFromDesc(a.desc) * 18;
        const bExp = parseExpFromDesc(b.desc) * 18;
        const aSafe = -(parseThreatFromDesc(a.desc) + parseCounterFromDesc(a.desc)) * (mode === 'defensive' || mode === 'evade' ? 2.8 : 1.1);
        const bSafe = -(parseThreatFromDesc(b.desc) + parseCounterFromDesc(b.desc)) * (mode === 'defensive' || mode === 'evade' ? 2.8 : 1.1);
        const aTerr = terrainDefence(terrainAt(ai, a.action.destX, a.action.destY)) * 3;
        const bTerr = terrainDefence(terrainAt(ai, b.action.destX, b.action.destY)) * 3;
        const aCorr = sandbagCorridorSet.has(a.action.destY * ai.width + a.action.destX) ? -500 : 0;
        const bCorr = sandbagCorridorSet.has(b.action.destY * ai.width + b.action.destX) ? -500 : 0;
        return bFocus + bExp + bSafe + bTerr + bCorr - (aFocus + aExp + aSafe + aTerr + aCorr);
      });
      const chosen = attacks[0];
      const curHp = simFoeHp.get(chosen.action.target) ?? 0;
      const dmg = estimateActionDmg(ai, slot, chosen.action, curHp);
      (simFoeHp as Map<number, number>).set(chosen.action.target, Math.max(0, curHp - dmg));
      return chosen.action;
    }

    // 5B) ZERO EMPTY-TURN EXP: Before falling through to 0-EXP Wait/Move, cast any safe FREE MP support/heal tactic (+8/+12 EXP!),
    // or burn a spare healing bean on final closeout turns for +8 EXP!
    const freeSupport = list
      .filter((m) => {
        if (!isEntryAllowed(slot, m, usedDest, simFoeHp, { allowExitNow, allowDuelNow })) return false;
        if (!isHealAction(m)) return false;
        if (sandbagCorridorSet.has(m.action.destY * ai.width + m.action.destX)) return false;
        const thr = parseThreatFromDesc(m.desc) + sbWakeThreatAt(slot, m.action.destX, m.action.destY);
        if (thr >= o.hp * (mode === 'evade' ? 0.25 : 0.5)) return false;
        if (m.action.kind === DirectKind.Tactic) return true; // 0-gold MP tactic (+8/+12 EXP every turn!)
        if (mode === 'closeout' && remTurns <= 2 && m.action.kind === DirectKind.Item) return true; // Last-turn spare bean +8 EXP!
        return false;
      })
      .sort((a, b) => {
        const da = bfsDist(distCacheFocus, focusCoords, o.cls, a.action.destX, a.action.destY);
        const db = bfsDist(distCacheFocus, focusCoords, o.cls, b.action.destX, b.action.destY);
        const ta = parseThreatFromDesc(a.desc);
        const tb = parseThreatFromDesc(b.desc);
        return ta * 3 + da * 10 - (tb * 3 + db * 10);
      })[0];
    if (freeSupport) return freeSupport.action;

    // 6) Advance along exact terrain-BFS toward goal (duel intercept / treasure / focus target / sandbag / exit) with squad cohesion!
    let waits = list.filter((m) => isEntryAllowed(slot, m, usedDest, simFoeHp, { allowExitNow, allowDuelNow }) && m.action.kind === DirectKind.Wait);
    // If all tiles were marked LETHAL-RISK! (e.g. unit at critical HP), relax LETHAL-RISK! to pick the safest non-colliding escape tile!
    if (waits.length === 0) {
      waits = list.filter((m) => isEntryAllowed(slot, m, usedDest, simFoeHp, { allowExitNow, allowDuelNow, allowLethalRisk: true }) && m.action.kind === DirectKind.Wait);
      if (waits.length > 0) {
        waits.sort((a, b) => {
          const ta = parseThreatFromDesc(a.desc) + sbWakeThreatAt(slot, a.action.destX, a.action.destY);
          const tb = parseThreatFromDesc(b.desc) + sbWakeThreatAt(slot, b.action.destX, b.action.destY);
          if (ta !== tb) return ta - tb;
          return terrainDefence(terrainAt(ai, b.action.destX, b.action.destY)) - terrainDefence(terrainAt(ai, a.action.destX, a.action.destY));
        });
        return waits[0].action;
      }
    }
    if (waits.length > 0) {
      // 6A) Cohesive Evade: keep strict low-threat safety while staying grouped near VIP/squad anchor
      // AND never back VIP into a dead-end map corner away from the squad or exit corridor!
      if (mode === 'evade') {
        const isHealerUnit = list.some((m) => isHealAction(m) && m.action.kind === DirectKind.Tactic);
        const anchorX = slot === vipSlot ? squadAnchorX : vipUnit ? vipUnit.x : squadAnchorX;
        const anchorY = slot === vipSlot ? squadAnchorY : vipUnit ? vipUnit.y : squadAnchorY;
        const cohW = slot === vipSlot ? 10 : isHealerUnit ? 26 : 18;
        const vipExitPull =
          slot === vipSlot && exitCoords.length > 0 && activeChargingFoes >= 3;
        const cornerTrapPen = (x: number, y: number): number => {
          if (slot !== vipSlot || exitSet.has(y * ai.width + x)) return 0;
          let openDeg = 0;
          for (const [dx, dy] of DIRS) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
            if (moveCost(CLASS_MOVE_TYPE[o.cls] ?? 0, terrainAt(ai, nx, ny)) >= 255) continue;
            const occ = ai.unitAt[ny * ai.width + nx];
            if (occ !== NONE && occ >= PLAYER_SLOTS) continue;
            openDeg++;
          }
          const isMapCorner = (x === 0 || x === ai.width - 1) && (y === 0 || y === ai.height - 1);
          const isMapEdge = x === 0 || x === ai.width - 1 || y === 0 || y === ai.height - 1;
          let pen = 0;
          if (isMapCorner) pen += 950;
          else if (isMapEdge && openDeg <= 2) pen += 420;
          else if (openDeg <= 1) pen += 700;
          else if (openDeg === 2) pen += 160;
          return pen;
        };
        waits.sort((a, b) => {
          const ta = parseThreatFromDesc(a.desc) + sbWakeThreatAt(slot, a.action.destX, a.action.destY);
          const tb = parseThreatFromDesc(b.desc) + sbWakeThreatAt(slot, b.action.destX, b.action.destY);
          // Safety dominates for lethal threats, while non-lethal threat never justifies walking VIP into a dead-end corner!
          const recA = onRecoveryTerrain(ai, a.action.destX, a.action.destY) ? -45 : 0;
          const recB = onRecoveryTerrain(ai, b.action.destX, b.action.destY) ? -45 : 0;
          const defA = terrainDefence(terrainAt(ai, a.action.destX, a.action.destY));
          const defB = terrainDefence(terrainAt(ai, b.action.destX, b.action.destY));
          const da = manhattan(a.action.destX, a.action.destY, anchorX, anchorY);
          const db = manhattan(b.action.destX, b.action.destY, anchorX, anchorY);
          const exA = vipExitPull ? Math.min(80, computeExitMp(ai, a.action.destX, a.action.destY, o.cls, exitCoords)) * 14 : 0;
          const exB = vipExitPull ? Math.min(80, computeExitMp(ai, b.action.destX, b.action.destY, o.cls, exitCoords)) * 14 : 0;
          const scoreA = ta * 6 + recA - defA * 2 + da * cohW + exA + cornerTrapPen(a.action.destX, a.action.destY);
          const scoreB = tb * 6 + recB - defB * 2 + db * cohW + exB + cornerTrapPen(b.action.destX, b.action.destY);
          return scoreA - scoreB;
        });
        return waits[0].action;
      }

      // 6B) Non-Ending Instant-Kill Duel Intercept (e.g. 장비↔기영, 관우↔우금): safely close distance to trigger 0-damage instant kill!
      const nonEndDuel = nonEndingDuelMap.get(slot);
      if (nonEndDuel && (mode === 'aggressive' || mode === 'defensive' || mode === 'phalanx') && hpPct >= 55 && nonEndDuel.curMp > 0) {
        const duelSteps = waits.filter(
          (m) =>
            nonEndDuel.distMap[m.action.destY * ai.width + m.action.destX] < nonEndDuel.curMp &&
            parseThreatFromDesc(m.desc) < o.hp * (mode === 'aggressive' ? 0.65 : 0.45),
        );
        if (duelSteps.length > 0) {
          duelSteps.sort((a, b) => {
            const da = nonEndDuel.distMap[a.action.destY * ai.width + a.action.destX];
            const db = nonEndDuel.distMap[b.action.destY * ai.width + b.action.destX];
            const ta = parseThreatFromDesc(a.desc);
            const tb = parseThreatFromDesc(b.desc);
            return da * 30 + ta * 1.4 - (db * 30 + tb * 1.4);
          });
          return duelSteps[0].action;
        }
      }

      const targetCache =
        mode === 'closeout' && directive.winMethod === 'exit' && exitCoords.length > 0 && slot === vipSlot
          ? distCacheExit
          : directive.collectTreasures && mode === 'farm' && unvisitedTreasures.length > 0
            ? distCacheTreas
            : distCacheFocus;
      const targetGoals =
        mode === 'closeout' && directive.winMethod === 'exit' && exitCoords.length > 0 && slot === vipSlot
          ? exitCoords
          : directive.collectTreasures && mode === 'farm' && unvisitedTreasures.length > 0
            ? unvisitedTreasures
            : focusCoords;

      const isFragileOrSupport =
        slot === vipSlot ||
        CLASS_ATTACK_TYPE[o.cls] === 1 ||
        list.some((m) => isHealAction(m) && m.action.kind === DirectKind.Tactic);
      const useCohesion = mode === 'phalanx' || (activeChargingFoes >= 4 && (mode === 'defensive' || isFragileOrSupport));

      waits.sort((a, b) => {
        const da = bfsDist(targetCache, targetGoals, o.cls, a.action.destX, a.action.destY);
        const db = bfsDist(targetCache, targetGoals, o.cls, b.action.destX, b.action.destY);
        const ta = parseThreatFromDesc(a.desc) + sbWakeThreatAt(slot, a.action.destX, a.action.destY);
        const tb = parseThreatFromDesc(b.desc) + sbWakeThreatAt(slot, b.action.destX, b.action.destY);
        const defA = terrainDefence(terrainAt(ai, a.action.destX, a.action.destY));
        const defB = terrainDefence(terrainAt(ai, b.action.destX, b.action.destY));
        const recA = onRecoveryTerrain(ai, a.action.destX, a.action.destY) && hpPct < 92 ? -40 : 0;
        const recB = onRecoveryTerrain(ai, b.action.destX, b.action.destY) && hpPct < 92 ? -40 : 0;
        const corrA = sandbagCorridorSet.has(a.action.destY * ai.width + a.action.destX) ? 900 : 0;
        const corrB = sandbagCorridorSet.has(b.action.destY * ai.width + b.action.destX) ? 900 : 0;
        const cohA = useCohesion ? Math.max(0, manhattan(a.action.destX, a.action.destY, squadAnchorX, squadAnchorY) - 2) * (mode === 'phalanx' ? 28 : 16) : 0;
        const cohB = useCohesion ? Math.max(0, manhattan(b.action.destX, b.action.destY, squadAnchorX, squadAnchorY) - 2) * (mode === 'phalanx' ? 28 : 16) : 0;
        const threatW = mode === 'phalanx' ? (isFragileOrSupport ? 4.2 : 2.1) : mode === 'defensive' ? 2.8 : mode === 'farm' ? 2.2 : 1.0;
        const distW = mode === 'phalanx' ? (isFragileOrSupport ? 4 : 14) : 18;
        const scoreA = da * distW + ta * threatW - defA * (mode === 'phalanx' ? 5 : 2) + recA + corrA + cohA;
        const scoreB = db * distW + tb * threatW - defB * (mode === 'phalanx' ? 5 : 2) + recB + corrB + cohB;
        return scoreA - scoreB;
      });
      return waits[0].action;
    }

    // 7) Collision-free absolute fallback: never collide with usedDest if ANY non-colliding legal menu entry exists!
    const stayKey = u.y * ai.width + u.x;
    if (usedDest.has(stayKey)) {
      const anyFree = list.find((m) => !usedDest.has(m.action.destY * ai.width + m.action.destX));
      if (anyFree) return anyFree.action;
    }
    return { slot, destX: u.x, destY: u.y, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' };
  };

  // --- CANDIDATE 1: EXACT MULTI-UNIT KILL-FUNNEL (Soften -> Highest-Priority Lv.99 Finisher!) ---
  const buildKillFunnelPlan = (preferSetupForTopPrio: boolean): CandidatePlan => {
    const usedDest = new Set<number>();
    const usedSlots = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const ordered: DirectAction[] = [];
    const notes: string[] = [];

    // Candidate targets to focus-fire (non-protected focusTargets first, then other non-protected threats)
    const targetOrder = bs.enemies
      .filter((e) => !protectedSet.has(e.slot))
      .sort((a, b) => {
        const af = focusSet.has(a.slot) ? 0 : 1;
        const bf = focusSet.has(b.slot) ? 0 : 1;
        if (af !== bf) return af - bf;
        const aFi = directive.focusTargets.indexOf(a.slot);
        const bFi = directive.focusTargets.indexOf(b.slot);
        if (aFi >= 0 && bFi >= 0 && aFi !== bFi) return aFi - bFi;
        return a.troops - b.troops;
      });

    // Step 0: Claim safe non-ending instant-kill duels FIRST (0-damage removal + huge EXP) so no ally wastes a turn on that enemy!
    for (const [dSlot, nd] of nonEndingDuelMap) {
      if (usedSlots.has(dSlot) || protectedSet.has(nd.eSlot)) continue;
      if ((simFoeHp.get(nd.eSlot) ?? 0) <= 0) continue;
      const dUnit = ai.units[dSlot];
      const dOff = dUnit ? ai.officers[dUnit.officer] : null;
      if (!dOff) continue;
      const list = menus.get(dSlot) ?? [];
      const duelHit = list.find(
        (m) =>
          isEntryAllowed(dSlot, m, usedDest, simFoeHp, { allowLethalRisk: true }) &&
          (m.tags.includes('DUEL!') || m.tags.includes('TRIGGERS-DUEL!')) &&
          !m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') &&
          !m.tags.includes('TRIGGERS-ENDING-DUEL!') &&
          (m.action.target === NONE || m.action.target === nd.eSlot) &&
          parseThreatFromDesc(m.desc) < dOff.hp * 0.85,
      );
      if (duelHit) {
        usedDest.add(duelHit.action.destY * ai.width + duelHit.action.destX);
        usedSlots.add(dSlot);
        simFoeHp.set(nd.eSlot, 0);
        ordered.push(duelHit.action);
        notes.push(`duel s${nd.eSlot}->s${dSlot}`);
      }
    }

    // Step A: Find exact 1-, 2-, or 3-unit kill combos with optimal finisher priority!
    for (const foe of targetOrder) {
      const fHp = simFoeHp.get(foe.slot) ?? 0;
      if (fHp <= 0) continue;

      // Gather best legal offense action per unassigned ally against this foe
      const hitters: { slot: number; entry: SolverMenuEntry; dmg: number; prio: number }[] = [];
      for (const slot of activeSlots) {
        if (usedSlots.has(slot)) continue;
        if (exitDeadlineUrgent && directive.winMethod === 'exit' && slot === vipSlot) continue;
        if (duelDeadlineUrgent && directive.winMethod === 'duel' && slot === directive.duelActorSlot) continue;
        const list = menus.get(slot) ?? [];
        const cands = list
          .filter((m) => isEntryAllowed(slot, m, usedDest, simFoeHp) && isOffenseAction(m) && m.action.target === foe.slot)
          .sort((a, b) => {
            // Prefer attack over consumable book unless book gives kill or avoids heavy counter
            const aItem = a.action.kind === DirectKind.Item ? 1 : 0;
            const bItem = b.action.kind === DirectKind.Item ? 1 : 0;
            if (directive.saveConsumables && aItem !== bItem) return aItem - bItem;
            return b.scoreHint - a.scoreHint;
          });
        if (cands.length > 0) {
          const best = cands[0];
          const dmg = best.action.kind === DirectKind.Attack ? estimateActionDmg(ai, slot, best.action, fHp) : parseDmgFromDesc(best.desc) || 200;
          hitters.push({ slot, entry: best, dmg, prio: allyPriorityWeight.get(slot) ?? 0 });
        }
      }
      if (hitters.length === 0) continue;

      // Find best 1-unit, 2-unit, or 3-unit combo that kills `foe` on distinct tiles!
      let bestCombo: { seq: typeof hitters; score: number } | null = null;
      const topH = hitters.slice(0, 6);

      const evalCombo = (seq: typeof hitters) => {
        const dests = new Set<number>(usedDest);
        let rem = fHp;
        for (let i = 0; i < seq.length; i++) {
          const h = seq[i];
          const dk = h.entry.action.destY * ai.width + h.entry.action.destX;
          if (dests.has(dk)) return;
          dests.add(dk);
          const actualDmg = h.entry.action.kind === DirectKind.Attack ? estimateActionDmg(ai, h.slot, h.entry.action, rem) : h.dmg;
          // Softeners (i < seq.length - 1) must NOT kill early!
          if (i < seq.length - 1 && actualDmg >= rem) return;
          rem -= actualDmg;
        }
        if (rem > 0) return; // Must finish!
        const finisher = seq[seq.length - 1];
        const totalExp = seq.reduce((s, h) => s + parseExpFromDesc(h.entry.desc), 0);
        const totalThr = seq.reduce((s, h) => s + parseThreatFromDesc(h.entry.desc), 0);
        const itemPen = seq.filter((h) => h.entry.action.kind === DirectKind.Item).length * (directive.saveConsumables ? 90 : 15);
        // Prefer fewer attackers needed + highest finisher Lv.99 priority + higher team EXP!
        const sc = finisher.prio * 3.2 + totalExp * 12 - (seq.length - 1) * 18 - totalThr * 0.4 - itemPen;
        if (!bestCombo || sc > bestCombo.score) bestCombo = { seq, score: sc };
      };

      // 1-unit kills
      for (const a of topH) evalCombo([a]);
      // 2-unit kills (all ordered pairs: softener -> finisher)
      for (let i = 0; i < topH.length; i++) {
        for (let j = 0; j < topH.length; j++) {
          if (i !== j) evalCombo([topH[i], topH[j]]);
        }
      }
      // 3-unit kills (only if no 1- or 2-unit kill found)
      if (!bestCombo && topH.length >= 3) {
        for (let i = 0; i < topH.length; i++) {
          for (let j = i + 1; j < topH.length; j++) {
            for (let k = 0; k < topH.length; k++) {
              if (k === i || k === j) continue;
              evalCombo([topH[i], topH[j], topH[k]]);
            }
          }
        }
      }

      if (bestCombo !== null) {
        const chosenSeq = (bestCombo as { seq: typeof hitters; score: number }).seq;
        // If `preferSetupForTopPrio` is true, check if top-priority ally is NOT the finisher and is nearby:
        // try leaving foe at low HP (soften-only) if safe so top-priority claims +32 next turn!
        const topPrioSlot = directive.killPrioritySlots[0];
        const finisherSlot = chosenSeq[chosenSeq.length - 1].slot;
        if (
          preferSetupForTopPrio &&
          chosenSeq.length >= 2 &&
          topPrioSlot !== undefined &&
          finisherSlot !== topPrioSlot &&
          !usedSlots.has(topPrioSlot) &&
          remTurns >= 6
        ) {
          const softener = chosenSeq[0];
          usedDest.add(softener.entry.action.destY * ai.width + softener.entry.action.destX);
          usedSlots.add(softener.slot);
          ordered.push(softener.entry.action);
          simFoeHp.set(foe.slot, Math.max(1, fHp - softener.dmg));
          notes.push(`soften s${foe.slot} for s${topPrioSlot}`);
        } else {
          for (const h of chosenSeq) {
            usedDest.add(h.entry.action.destY * ai.width + h.entry.action.destX);
            usedSlots.add(h.slot);
            ordered.push(h.entry.action);
          }
          simFoeHp.set(foe.slot, 0);
          notes.push(`kill s${foe.slot}->s${finisherSlot}`);
        }
      }
    }

    // Step B: Assign all remaining active slots
    for (const slot of activeSlots) {
      if (usedSlots.has(slot)) continue;
      const act = pickUtilityAction(slot, usedDest, simFoeHp, isCloseout ? 'closeout' : 'aggressive');
      usedDest.add(act.destY * ai.width + act.destX);
      usedSlots.add(slot);
      ordered.push(act);
    }

    return {
      name: preferSetupForTopPrio ? 'SETUP-FUNNEL' : 'KILL-FUNNEL',
      actions: hasBlockingOrder(ordered) ? autoOrder(ai, ordered) : ordered,
      note: notes.length > 0 ? notes.join(', ') : `${directive.phase} advance`,
    };
  };

  // --- CANDIDATE 2: SAFE-DEFENSE (Heal-first / Terrain-first / Low-risk) ---
  const buildSafeDefensePlan = (): CandidatePlan => {
    const usedDest = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const chosen: DirectAction[] = [];
    // Act with VIP and injured allies FIRST so they secure safe recovery/terrain tiles!
    const order = [...activeSlots].sort((a, b) => {
      if (a === vipSlot) return -1;
      if (b === vipSlot) return 1;
      const ha = ai.officers[ai.units[a].officer].hp / Math.max(1, maxHp(ai.officers[ai.units[a].officer]));
      const hb = ai.officers[ai.units[b].officer].hp / Math.max(1, maxHp(ai.officers[ai.units[b].officer]));
      return ha - hb;
    });
    for (const slot of order) {
      const act = pickUtilityAction(slot, usedDest, simFoeHp, 'defensive');
      usedDest.add(act.destY * ai.width + act.destX);
      chosen.push(act);
    }
    return { name: 'SAFE-DEFENSE', actions: autoOrder(ai, chosen), note: 'terrain-defense & heal-first' };
  };

  // --- CANDIDATE 3: HERD-AND-FARM (Phase 2 Sandbag Herding / Recovery-Tile Farming / Boss Shuttle) ---
  const buildHerdAndFarmPlan = (): CandidatePlan => {
    const usedDest = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const chosen: DirectAction[] = [];
    const notes: string[] = [];

    // Order: lowest-HP injured allies pick open recovery tiles first, then priority Lv.99 farmers!
    const order = [...activeSlots].sort((a, b) => {
      const oa = ai.officers[ai.units[a].officer];
      const ob = ai.officers[ai.units[b].officer];
      const injA = oa.hp < maxHp(oa) * 0.62 ? 0 : 1;
      const injB = ob.hp < maxHp(ob) * 0.62 ? 0 : 1;
      if (injA !== injB) return injA - injB;
      return (allyPriorityWeight.get(b) ?? 0) - (allyPriorityWeight.get(a) ?? 0);
    });

    for (const slot of order) {
      const u = ai.units[slot];
      const o = ai.officers[u.officer];
      const mhp = maxHp(o);
      const hpPct = (o.hp * 100) / Math.max(1, mhp);
      const list = menus.get(slot) ?? [];

      // Special HERD_SANDBAG logic: if sandbag is alive & HP > retreatHp, chip it safely into [50..retreatHp]!
      if (directive.phase === 'HERD_SANDBAG' && sbSlot !== null && sbUnit && sbOff) {
        const curSbHp = simFoeHp.get(sbSlot) ?? 0;
        if (curSbHp > sbRetreatHp && hpPct >= 55) {
          const pokes = list
            .filter((m) => {
              if (!isEntryAllowed(slot, m, usedDest, simFoeHp)) return false;
              if (!isOffenseAction(m) || m.action.target !== sbSlot) return false;
              const dmg = m.action.kind === DirectKind.Attack ? estimateActionDmg(ai, slot, m.action, curSbHp) : parseDmgFromDesc(m.desc) || 180;
              return curSbHp - dmg >= 55;
            })
            .sort((a, b) => {
              const dA = Math.abs(curSbHp - (parseDmgFromDesc(a.desc) || 150) - sbRetreatHp * 0.8);
              const dB = Math.abs(curSbHp - (parseDmgFromDesc(b.desc) || 150) - sbRetreatHp * 0.8);
              return dA - dB;
            });
          if (pokes.length > 0) {
            const p = pokes[0];
            const dmg = p.action.kind === DirectKind.Attack ? estimateActionDmg(ai, slot, p.action, curSbHp) : parseDmgFromDesc(p.desc) || 180;
            simFoeHp.set(sbSlot, Math.max(55, curSbHp - dmg));
            usedDest.add(p.action.destY * ai.width + p.action.destX);
            chosen.push(p.action);
            notes.push(`herd s${sbSlot} hp->${simFoeHp.get(sbSlot)}`);
            continue;
          }
        }
      }

      // Special FARM_CLOCK logic: poke sandbag non-lethally when on recovery tile, else shuttle-heal or poke HOLD boss safely!
      const act = pickUtilityAction(slot, usedDest, simFoeHp, 'farm');
      usedDest.add(act.destY * ai.width + act.destX);
      chosen.push(act);
    }

    return {
      name: directive.phase === 'HERD_SANDBAG' ? 'HERD-SANDBAG' : 'FARM-SHUTTLE',
      actions: autoOrder(ai, chosen),
      note: notes.length > 0 ? notes.join(', ') : 'recovery-shuttle & non-lethal EXP farm',
    };
  };

  // --- CANDIDATE 4: CLOSEOUT-FINISH (Last-Turn Bonus EXP + Clean Exit / Duel / Boss Kill!) ---
  const buildCloseoutPlan = (): CandidatePlan => {
    const usedDest = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const ordered: DirectAction[] = [];

    // Crucial ordering: put the battle-ending actor (VIP exit or Duel actor) LAST so other allies
    // can squeeze final-turn kills / pokes / heals BEFORE the battle ends!
    const finisherSlot =
      directive.winMethod === 'exit'
        ? vipSlot
        : directive.winMethod === 'duel' && directive.duelActorSlot !== null
          ? directive.duelActorSlot
          : null;

    const firstSlots = activeSlots.filter((s) => s !== finisherSlot);
    const lastSlots = finisherSlot !== null && activeSlots.includes(finisherSlot) ? [finisherSlot] : [];

    for (const slot of firstSlots) {
      const act = pickUtilityAction(slot, usedDest, simFoeHp, 'closeout');
      usedDest.add(act.destY * ai.width + act.destX);
      ordered.push(act);
    }
    for (const slot of lastSlots) {
      const act = pickUtilityAction(slot, usedDest, simFoeHp, 'closeout');
      usedDest.add(act.destY * ai.width + act.destX);
      ordered.push(act);
    }
    return {
      name: 'CLOSEOUT-FINISH',
      actions: hasBlockingOrder(ordered) ? autoOrder(ai, ordered) : ordered,
      note: `closeout (${directive.winMethod})`,
    };
  };

  // --- CANDIDATE 5: DIRECTIVE-SANITIZED RUST 50-TURN BASELINE ---
  const buildSanitizedRustPlan = (): CandidatePlan => {
    const usedDest = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const out: DirectAction[] = [];

    for (const ra of rustActions) {
      if (!activeSlots.includes(ra.slot)) continue;
      const list = menus.get(ra.slot) ?? [];
      const matched = list.find(
        (m) =>
          m.action.destX === ra.destX &&
          m.action.destY === ra.destY &&
          m.action.kind === ra.kind &&
          m.action.target === ra.target,
      );
      const rustStallsDuel =
        duelDeadlineUrgent &&
        directive.winMethod === 'duel' &&
        duelClock !== null &&
        duelClock.curMp > 0 &&
        ra.slot === directive.duelActorSlot &&
        matched !== undefined &&
        !matched.tags.includes('TRIGGERS-ENDING-DUEL!') &&
        !matched.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') &&
        duelClock.distMap[ra.destY * ai.width + ra.destX] >= duelClock.curMp;
      if (
        matched &&
        !rustStallsDuel &&
        isEntryAllowed(ra.slot, matched, usedDest, simFoeHp, {
          allowExitNow: (isCloseout || exitDeadlineUrgent) && directive.winMethod === 'exit',
          allowDuelNow: (isCloseout || duelDeadlineUrgent) && directive.winMethod === 'duel',
        })
      ) {
        usedDest.add(ra.destY * ai.width + ra.destX);
        if (isOffenseAction(matched)) {
          const curHp = simFoeHp.get(ra.target) ?? 0;
          simFoeHp.set(ra.target, Math.max(0, curHp - estimateActionDmg(ai, ra.slot, ra, curHp)));
        }
        out.push(ra);
      } else {
        const rep = pickUtilityAction(ra.slot, usedDest, simFoeHp, isCloseout ? 'closeout' : 'defensive');
        usedDest.add(rep.destY * ai.width + rep.destX);
        out.push(rep);
      }
    }
    for (const slot of activeSlots) {
      if (out.some((a) => a.slot === slot)) continue;
      const rep = pickUtilityAction(slot, usedDest, simFoeHp, isCloseout ? 'closeout' : 'defensive');
      usedDest.add(rep.destY * ai.width + rep.destX);
      out.push(rep);
    }
    return { name: 'RUST-DIRECTIVE', actions: autoOrder(ai, out), note: 'directive-sanitized Rust 50-turn plan' };
  };

  // --- CANDIDATE 6: EVADE-AND-HEAL (Strict 0-threat retreat/forest kiting for crisis turns like #3 T6-T9!) ---
  const buildEvadeAndHealPlan = (): CandidatePlan => {
    const usedDest = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const chosen: DirectAction[] = [];
    const order = [...activeSlots].sort((a, b) => {
      if (a === vipSlot) return -1;
      if (b === vipSlot) return 1;
      const ha = ai.officers[ai.units[a].officer].hp / Math.max(1, maxHp(ai.officers[ai.units[a].officer]));
      const hb = ai.officers[ai.units[b].officer].hp / Math.max(1, maxHp(ai.officers[ai.units[b].officer]));
      return ha - hb;
    });
    for (const slot of order) {
      const act = pickUtilityAction(slot, usedDest, simFoeHp, 'evade');
      usedDest.add(act.destY * ai.width + act.destX);
      chosen.push(act);
    }
    return { name: 'EVADE-HEAL', actions: autoOrder(ai, chosen), note: 'cohesive zero-threat evade & heal' };
  };

  // --- CANDIDATE 7: PHALANX-HOLD (Cohesive Frontline Shield + Rear Healer/VIP Anchor for 4+ Charging Swarms!) ---
  const buildPhalanxHoldPlan = (): CandidatePlan => {
    const usedDest = new Set<number>();
    const simFoeHp = new Map<number, number>();
    for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);
    const chosen: DirectAction[] = [];
    // Frontline bruisers / duel interceptors secure defensive tiles FIRST, then healers & VIP tuck safely behind!
    const isRear = (s: number): boolean => {
      if (s === vipSlot) return true;
      const o = ai.officers[ai.units[s].officer];
      if (CLASS_ATTACK_TYPE[o.cls] === 1) return true;
      const list = menus.get(s) ?? [];
      return list.some((m) => isHealAction(m) && m.action.kind === DirectKind.Tactic);
    };
    const order = [...activeSlots].sort((a, b) => {
      const ra = isRear(a) ? 1 : 0;
      const rb = isRear(b) ? 1 : 0;
      if (ra !== rb) return ra - rb;
      // Frontline: non-ending duel actors and highest-HP tanks first
      const da = nonEndingDuelMap.has(a) ? 0 : 1;
      const db = nonEndingDuelMap.has(b) ? 0 : 1;
      if (da !== db) return da - db;
      return ai.officers[ai.units[b].officer].hp - ai.officers[ai.units[a].officer].hp;
    });
    for (const slot of order) {
      const act = pickUtilityAction(slot, usedDest, simFoeHp, 'phalanx');
      usedDest.add(act.destY * ai.width + act.destX);
      chosen.push(act);
    }
    return { name: 'PHALANX-HOLD', actions: autoOrder(ai, chosen), note: 'cohesive frontline phalanx & rear support' };
  };

  // Assemble phase-appropriate candidate roster (Directive-Steered Rust Coordinate Ascent + specialized phase candidates!)
  const rawCandidates: CandidatePlan[] = [];
  if (rustDirectiveActions && rustDirectiveActions.length > 0) {
    rawCandidates.push({
      name: 'RUST-DIR-SEARCH',
      actions: [...rustDirectiveActions],
      note: 'LLM-directive steered Rust Coordinate Ascent + 50-turn playout',
    });
  }
  if (isCloseout) {
    rawCandidates.push(buildCloseoutPlan());
    rawCandidates.push(buildKillFunnelPlan(false));
    rawCandidates.push(buildSanitizedRustPlan());
    rawCandidates.push(buildSafeDefensePlan());
    rawCandidates.push(buildEvadeAndHealPlan());
  } else if (directive.phase === 'HERD_SANDBAG' || directive.phase === 'FARM_CLOCK') {
    rawCandidates.push(buildHerdAndFarmPlan());
    rawCandidates.push(buildSafeDefensePlan());
    rawCandidates.push(buildEvadeAndHealPlan());
    rawCandidates.push(buildSanitizedRustPlan());
  } else {
    rawCandidates.push(buildKillFunnelPlan(false));
    rawCandidates.push(buildKillFunnelPlan(true));
    if (activeChargingFoes >= 4 && activeSlots.length >= 3) {
      rawCandidates.push(buildPhalanxHoldPlan());
    }
    rawCandidates.push(buildSafeDefensePlan());
    rawCandidates.push(buildEvadeAndHealPlan());
    rawCandidates.push(buildSanitizedRustPlan());
  }
  // Include unmodified Rust whole-turn plan (still subjected to ALL 5-seed + directive hard gates!) so multi-unit chain-kill step-in combos pass!
  if (rustActions.length > 0) {
    rawCandidates.push({
      name: 'RUST-RAW',
      actions: [...rustActions],
      note: 'verified Rust 50-turn chain-kill/safety plan',
    });
  }

  // Deduplicate exact action sequences before 5-seed WASM tournament!
  const uniqueCands: CandidatePlan[] = [];
  const seenSigs = new Set<string>();
  for (const c of rawCandidates) {
    const sig = actionSignature(c.actions);
    if (!seenSigs.has(sig)) {
      seenSigs.add(sig);
      uniqueCands.push(c);
    }
  }

  // Run exact 5-seed Rust WASM 1-turn hard gates + batched 5-turn Rust WASM rollout scoring!
  const vipCur = bs.ours.find((u) => u.slot === vipSlot);
  const vipCurHp = vipCur ? vipCur.troops : 0;
  const vipMaxHp = vipCur ? Math.max(1, vipCur.maxTroops) : 1;
  const vipCurHpPct = Math.round((vipCurHp * 100) / vipMaxHp);
  const vipCurExitMp =
    exitDeadlineUrgent && directive.winMethod === 'exit' && vipCur && exitCoords.length > 0
      ? computeExitMp(ai, vipCur.x, vipCur.y, ai.officers[ai.units[vipSlot].officer].cls, exitCoords)
      : 999;

  const passingEntries: {
    cand: CandidatePlan;
    ver: SolverVerifySummary;
    score: number;
    m2VipTrapped: boolean;
    m2AllyTrapped: number;
  }[] = [];
  const survivalFallbacks: { cand: CandidatePlan; ver: SolverVerifySummary }[] = [];
  const rejectSummaries: string[] = [];

  const killableFoesNow = bs.enemies.filter((e) => !protectedSet.has(e.slot)).length;
  const forbidExitNow =
    exitCoords.length > 0 &&
    !isCloseout &&
    !exitDeadlineUrgent &&
    ((directive.forbidEarlyEnd && (directive.phase !== 'CLEAR_THREATS' || killableFoesNow > 0)) ||
      (remTurns >= 6 && killableFoesNow >= 2 && bs.ours.length >= 3));
  const forbidBossEndNow = directive.forbidEarlyEnd && !isCloseout && !intel?.routVictoryOnly && !chargingBossNow;
  const vipUnitNow = ai.units[vipSlot];
  const vipExitMpNow =
    vipUnitNow && vipUnitNow.status === Status.Field && exitCoords.length > 0
      ? computeExitMp(ai, vipUnitNow.x, vipUnitNow.y, ai.officers[vipUnitNow.officer].cls, exitCoords)
      : 999;
  const vipMovNow =
    vipUnitNow && vipUnitNow.status === Status.Field
      ? Math.max(2, movePoints(ai.officers[vipUnitNow.officer], ai.items))
      : 4;
  const vipTurnsToExitNow = vipExitMpNow < 500 ? Math.ceil(vipExitMpNow / vipMovNow) : 99;
  const protectRoutExitLastFoe =
    Boolean(intel?.routVictoryOnly) &&
    exitCoords.length > 0 &&
    exitBonus > combatBonus &&
    directive.winMethod === 'exit' &&
    bs.enemies.length === 1 &&
    vipTurnsToExitNow <= remTurns &&
    (remTurns >= 2 || vipTurnsToExitNow <= 1);

  for (const cand of uniqueCands) {
    const ver = verifyFn(cand.actions);
    // Hard safety & directive compliance gates
    if (!ver.valid) {
      rejectSummaries.push(`${cand.name}:illegal(${ver.errors[0]?.slice(0, 48) ?? '?'})`);
      continue;
    }
    const routExitKillsLast =
      protectRoutExitLastFoe && !ver.triggeredExit && ver.killedEnemySlots.includes(bs.enemies[0].slot);
    const earlyEndViolation =
      (forbidExitNow && ver.triggeredExit) ||
      (forbidBossEndNow && (ver.bossKilledInSim || ver.triggeredEndingDuel));
    const violatesEndRule =
      (directive.winMethod === 'exit' && !intel?.routVictoryOnly && (ver.bossKilledInSim || ver.triggeredEndingDuel)) ||
      routExitKillsLast ||
      earlyEndViolation;
    const violatesAmbush = !directive.allowAmbush && !isCloseout && !exitDeadlineUrgent && ver.triggeredAmbush;

    if (ver.vipDeaths > 0 || ver.totalAllyDeaths > 0) {
      rejectSummaries.push(`${cand.name}:dead(vip=${ver.vipDeaths},ally=${ver.totalAllyDeaths})`);
      if (ver.vipDeaths === 0 && !violatesEndRule && !violatesAmbush && !ver.npcBossStealRisk) {
        survivalFallbacks.push({ cand, ver });
      }
      continue;
    }
    if (violatesAmbush) {
      rejectSummaries.push(`${cand.name}:ambush`);
      continue;
    }
    if (ver.npcBossStealRisk) {
      rejectSummaries.push(`${cand.name}:npcBossSteal`);
      continue;
    }
    if ((directive.winMethod === 'exit' && !intel?.routVictoryOnly && (ver.bossKilledInSim || ver.triggeredEndingDuel)) || routExitKillsLast) {
      rejectSummaries.push(`${cand.name}:exitBossKilled`);
      if (!routExitKillsLast && ver.vipDeaths === 0 && ver.totalAllyDeaths === 0) {
        survivalFallbacks.push({ cand, ver });
      }
      continue;
    }
    if (earlyEndViolation) {
      rejectSummaries.push(`${cand.name}:earlyEnd`);
      survivalFallbacks.push({ cand, ver });
      continue;
    }
    if (ver.killedEnemySlots.some((s) => protectedSet.has(s))) {
      rejectSummaries.push(`${cand.name}:killedProtected`);
      continue;
    }
    // Smart VIP safety check: allow low VIP HP if VIP took 0 damage (recovery shuttle!), won cleanly,
    // or survived with >=18% HP during CLOSEOUT (penalized heavily in score rather than throwing away the only 0-death plan!).
    const wonCleanly = isCloseout && (ver.triggeredExit || ver.triggeredEndingDuel || ver.bossKilledInSim);
    const vipSafeShuttle = ver.vipWorstHp >= vipCurHp;
    const vipChipOk =
      (isCloseout && (remTurns <= 3 || exitDeadlineUrgent || duelDeadlineUrgent) && ver.vipWorstHpPct >= 18) ||
      (isCloseout && ver.vipWorstHpPct >= 36) ||
      (vipCurHpPct < 45 && ver.vipWorstHpPct >= 22 && vipCurHp - ver.vipWorstHp <= vipMaxHp * 0.16);
    if (!wonCleanly && ver.vipWorstHpPct < 40 && !vipSafeShuttle && !vipChipOk) {
      rejectSummaries.push(`${cand.name}:vipDrop(${ver.vipWorstHpPct}%)`);
      survivalFallbacks.push({ cand, ver });
      continue;
    }
    // Exit deadline check
    if (exitDeadlineUrgent && directive.winMethod === 'exit' && vipCur && exitCoords.length > 0 && !ver.triggeredExit) {
      const vipAct = cand.actions.find((a) => a.slot === vipSlot);
      if (vipAct) {
        const nextMp = computeExitMp(ai, vipAct.destX, vipAct.destY, ai.officers[ai.units[vipSlot].officer].cls, exitCoords);
        if (nextMp >= vipCurExitMp) {
          rejectSummaries.push(`${cand.name}:exitStall`);
          continue;
        }
      }
    }
    // Duel deadline check: when duel closeout clock is urgent, duelist MUST trigger the ending duel or strictly reduce terrain-MP distance!
    if (
      duelDeadlineUrgent &&
      directive.winMethod === 'duel' &&
      duelClock &&
      duelClock.curMp > 0 &&
      duelClock.curMp < 0x3fffffff &&
      !ver.triggeredEndingDuel
    ) {
      const dAct = cand.actions.find((a) => a.slot === directive.duelActorSlot);
      if (dAct) {
        const nextMp = duelClock.distMap[dAct.destY * ai.width + dAct.destX];
        if (nextMp >= duelClock.curMp) {
          rejectSummaries.push(`${cand.name}:duelStall`);
          continue;
        }
      }
    }

    // Score passing 0-death candidate against Directive Objective!
    let sc = ver.expAvg * 18 + ver.killsAvg * 35;
    if (!wonCleanly && ver.vipWorstHpPct < 40 && !vipSafeShuttle) {
      sc -= (40 - ver.vipWorstHpPct) * 65; // Strongly prefer safer VIP HP when available!
    }

    // Reward kills on focusTargets, non-ending instant-kill duels, & funneling kills strictly to execution-order FINISHER!
    const lastAttackerByTarget = new Map<number, number>();
    for (const act of cand.actions) {
      if (act.target !== NONE && (act.kind === DirectKind.Attack || act.kind === DirectKind.Tactic || act.kind === DirectKind.Item)) {
        lastAttackerByTarget.set(act.target, act.slot);
      }
    }
    const nonEndDuelTargets = new Set<number>([...nonEndingDuelMap.values()].map((x) => x.eSlot));
    for (const ks of ver.killedEnemySlots) {
      if (focusSet.has(ks)) sc += 150;
      if (nonEndDuelTargets.has(ks)) sc += 450; // Huge value: instant-kill non-ending duel vanguard removal (e.g. 기영/우금)!
      const finisherSlot = lastAttackerByTarget.get(ks);
      if (finisherSlot !== undefined) {
        sc += (allyPriorityWeight.get(finisherSlot) ?? 0) * 3.0;
      }
    }

    // Precompute final positions of all allies for squad cohesion & lone-wolf overextension checks
    const finalPosBySlot = new Map<number, [number, number]>();
    for (const u of bs.ours) finalPosBySlot.set(u.slot, [u.x, u.y]);
    for (const act of cand.actions) finalPosBySlot.set(act.slot, [act.destX, act.destY]);

    for (const act of cand.actions) {
      if (directive.collectTreasures && treasureSet.has(act.destY * ai.width + act.destX)) {
        // Don't reward chasing a distant treasure while VIP is in danger under heavy enemy swarm!
        sc += activeChargingFoes >= 4 && vipCurHpPct < 70 ? 25 : 130;
      }
      // Penalize blocking a retreating sandbag's path to its recovery tile!
      if (sandbagCorridorSet.has(act.destY * ai.width + act.destX)) {
        sc -= 220;
      }
      // Reward injured allies stepping onto / staying on open recovery tiles for free healing!
      const u = ai.units[act.slot];
      const o = ai.officers[u.officer];
      const hpPct = (o.hp * 100) / Math.max(1, maxHp(o));
      if (hpPct < 75 && onRecoveryTerrain(ai, act.destX, act.destY)) {
        sc += 95;
      }
      // Reward active non-ending instant-kill duel intercept (e.g. 장비 closing on 기영, 관우 closing on 우금!)
      const nd = nonEndingDuelMap.get(act.slot);
      if (nd && !ver.killedEnemySlots.includes(nd.eSlot) && nd.curMp > 0) {
        const rawAfter = nd.distMap[act.destY * ai.width + act.destX];
        const dAfter = rawAfter >= 0x3fffffff ? 999 : rawAfter;
        sc += Math.max(-6, Math.min(8, nd.curMp - dAfter)) * 85;
      }
      // Penalize lone-wolf overextension & VIP abandonment during heavy multi-enemy rushes (4+ charging foes)!
      if (!isCloseout && activeChargingFoes >= 4 && activeSlots.length >= 3) {
        let nearbyAllies = 0;
        for (const [os, [ox, oy]] of finalPosBySlot) {
          if (os !== act.slot && manhattan(act.destX, act.destY, ox, oy) <= 3) nearbyAllies++;
        }
        const postHp = ver.allyWorstHpBySlot[act.slot] ?? o.hp;
        const tookHeavyHit = o.hp - postHp >= maxHp(o) * 0.35 || postHp < maxHp(o) * 0.45;
        if (nearbyAllies === 0 && tookHeavyHit) {
          sc -= 520; // Prevents isolated solo dives (e.g. Guangling T3 번궁, Taishan T4 번궁)!
        }
        if (act.slot === vipSlot && nearbyAllies === 0) {
          let guardWithin4 = 0;
          for (const [os, [ox, oy]] of finalPosBySlot) {
            if (os !== vipSlot && manhattan(act.destX, act.destY, ox, oy) <= 4) guardWithin4++;
          }
          if (guardWithin4 === 0) sc -= 420; // Never leave VIP completely unguarded during a swarm!
        }
      }
      // Reward terrain-BFS progress toward focusTargets / exit / duel / boss
      if (!isCloseout && directive.phase === 'CLEAR_THREATS' && focusCoords.length > 0) {
        const dBefore = bfsDist(distCacheFocus, focusCoords, o.cls, u.x, u.y);
        const dAfter = bfsDist(distCacheFocus, focusCoords, o.cls, act.destX, act.destY);
        sc += Math.max(-10, Math.min(12, dBefore - dAfter)) * 8;
      }
      if (isCloseout && directive.winMethod === 'exit' && act.slot === vipSlot && exitCoords.length > 0) {
        const dBefore = computeExitMp(ai, u.x, u.y, o.cls, exitCoords);
        const dAfter = computeExitMp(ai, act.destX, act.destY, o.cls, exitCoords);
        sc += Math.max(-10, Math.min(15, dBefore - dAfter)) * 90;
      }
      if (
        (isCloseout || duelDeadlineUrgent) &&
        directive.winMethod === 'duel' &&
        duelClock &&
        duelClock.curMp < 0x3fffffff &&
        act.slot === directive.duelActorSlot
      ) {
        const dBefore = Math.min(999, duelClock.curMp);
        const rawAfter = duelClock.distMap[act.destY * ai.width + act.destX];
        const dAfter = rawAfter >= 0x3fffffff ? 999 : rawAfter;
        sc += Math.max(-10, Math.min(15, dBefore - dAfter)) * 140;
      } else if (
        !isCloseout &&
        directive.phase === 'FARM_CLOCK' &&
        directive.winMethod === 'duel' &&
        duelClock &&
        duelClock.curMp < 0x3fffffff &&
        act.slot === directive.duelActorSlot &&
        remTurns <= duelClock.safeTurns + 3
      ) {
        const dBefore = Math.min(999, duelClock.curMp);
        const rawAfter = duelClock.distMap[act.destY * ai.width + act.destX];
        const dAfter = rawAfter >= 0x3fffffff ? 999 : rawAfter;
        if (dAfter > dBefore) sc -= Math.min(12, dAfter - dBefore) * 45;
      }
      if (isCloseout && (directive.winMethod === 'boss' || directive.winMethod === 'rout') && focusCoords.length > 0) {
        const dBefore = bfsDist(distCacheFocus, focusCoords, o.cls, u.x, u.y);
        const dAfter = bfsDist(distCacheFocus, focusCoords, o.cls, act.destX, act.destY);
        sc += Math.max(-10, Math.min(15, dBefore - dAfter)) * 65;
      }
    }

    // 2-Ply Deterministic Lookahead Bonus (~0.25ms): inspect exact T+1 post-enemy-phase board!
    let m2VipTrapped = false;
    let m2AllyTrapped = 0;
    if (eval2PlyFn) {
      const m2 = eval2PlyFn(cand.actions);
      if (m2) {
        if (!isCloseout && (directive.phase === 'HERD_SANDBAG' || directive.phase === 'FARM_CLOCK')) {
          if (m2.sandbagOnRecAfter) sc += 240;
          else if (m2.sandbagDistAfter < m2.sandbagDistBefore) sc += (m2.sandbagDistBefore - m2.sandbagDistAfter) * 90;
          else if (!m2.sandbagMoved && !sbOnRec && sbOff && sbOff.hp <= sbRetreatHp) sc -= 240; // Blocked retreating sandbag!
        }
        if (!isCloseout && m2.wokeProtectedBoss) sc -= 2500; // Strongly prevent premature boss aggro (e.g. 여포 T19)!
        if (!isCloseout && directive.phase === 'CLEAR_THREATS') sc += m2.nextTurnSetupKills * 110;
        m2VipTrapped = Boolean(!wonCleanly && m2.nextTurnVipTrapped);
        m2AllyTrapped = m2.nextTurnAllyTrapped ?? 0;
      }
    }

    // Closeout completion bonus (only when actually in closeout window!)
    if (isCloseout) {
      if (directive.winMethod === 'exit' && ver.triggeredExit && (remTurns <= 1 || exitDeadlineUrgent || ver.expAvg >= 0)) {
        sc += remTurns <= 1 || exitDeadlineUrgent ? 6000 : 800;
      }
      if (
        directive.winMethod === 'duel' &&
        ver.triggeredEndingDuel &&
        (remTurns <= 2 || bs.turn + 1 >= directive.closeoutTurn || duelDeadlineUrgent || directive.phase === 'CLOSEOUT')
      ) {
        sc += 6000;
      }
      if ((directive.winMethod === 'boss' || directive.winMethod === 'rout') && ver.bossKilledInSim) {
        sc += 4000;
      }
    }

    // Save consumables penalty when safe 0-item plans exist (exempt on final closeout turns where spare beans give +8 EXP!)
    if (directive.saveConsumables && ver.itemsUsed > 0 && !(isCloseout && remTurns <= 2)) {
      sc -= ver.itemsUsed * 65;
    }

    // Survival margin tiebreaker (min ally HP % + VIP HP loss penalty)
    let minAllyPct = 100;
    for (const our of bs.ours) {
      const whp = ver.allyWorstHpBySlot[our.slot] ?? our.troops;
      const pct = Math.round((whp * 100) / Math.max(1, our.maxTroops));
      if (pct < minAllyPct) minAllyPct = pct;
    }
    sc += minAllyPct * 0.8 - Math.max(0, vipCurHp - ver.vipWorstHp) * 0.25;
    if (!wonCleanly) {
      const vipAct = cand.actions.find((a) => a.slot === vipSlot);
      if (vipAct && !exitSet.has(vipAct.destY * ai.width + vipAct.destX)) {
        const vx = vipAct.destX;
        const vy = vipAct.destY;
        const nearFoes = bs.enemies.filter((e) => manhattan(e.x, e.y, vx, vy) <= 9).length;
        if (nearFoes >= 2) {
          const isCorner = (vx <= 1 || vx >= ai.width - 2) && (vy <= 1 || vy >= ai.height - 2);
          if (isCorner) sc -= 550;
        }
      }
    }

    passingEntries.push({ cand, ver, score: sc, m2VipTrapped, m2AllyTrapped });
  }

  // Batched 5-Turn Rust WASM Rollout Evaluation (~4-8ms total for all passing candidates!):
  // Looks 5 full turns ahead (Turn 0 candidate + 4 full enemy/player turns) to eliminate
  // 1-turn-alive/next-turn-trapped death spirals, scattered formations, and blocked exit corridors!
  const rolloutModeHint: 0 | 1 | 2 | 3 =
    isCloseout && directive.winMethod === 'exit'
      ? 1
      : !isCloseout && (directive.phase === 'HERD_SANDBAG' || directive.phase === 'FARM_CLOCK')
        ? 2
        : isCloseout
          ? 3
          : 0;

  let bestWin: { cand: CandidatePlan; ver: SolverVerifySummary; score: number; r5?: FiveTurnRolloutMetrics } | null = null;
  const needCombinedRollout = Boolean(evalRolloutBatchFn) && passingEntries.length >= 1;
  const combinedBatch = needCombinedRollout
    ? [...passingEntries.map((e) => e.cand.actions), ...survivalFallbacks.map((f) => f.cand.actions)]
    : [];
  const combinedRollouts =
    needCombinedRollout && evalRolloutBatchFn ? evalRolloutBatchFn(combinedBatch, rolloutModeHint) : null;

  if (passingEntries.length > 0) {
    for (let i = 0; i < passingEntries.length; i++) {
      const entry = passingEntries[i];
      let totalScore = entry.score;
      const r5 = combinedRollouts && combinedRollouts.length === combinedBatch.length ? combinedRollouts[i] : undefined;
      // Only apply naive Manhattan 2-ply trap penalties when 5-turn exact physics is absent or corroborates real danger!
      if (entry.m2VipTrapped && (!r5 || r5.vipDeadPct > 0 || r5.vipMinHpPct < 45)) {
        totalScore -= 4000;
      }
      if (entry.m2AllyTrapped > 0 && (!r5 || r5.allyDeathsAvg > 0)) {
        totalScore -= entry.m2AllyTrapped * 320;
      }
      if (r5) {
        const isFarmMode = rolloutModeHint === 2;
        totalScore -= (r5.vipDeadPct / 100) * 10000;
        totalScore -= r5.allyDeathsAvg * 1700;
        if (r5.vipMinHpPct < 35) {
          totalScore -= (35 - r5.vipMinHpPct) * 65; // Non-linear VIP critical-HP cliff penalty!
        }
        totalScore += r5.vipMinHpPct * 8 + r5.allyHpPct * 4;
        if (isFarmMode) {
          totalScore += r5.expGainAvg * 2.5;
        } else {
          totalScore += r5.killsAvg * 130 + (1 - r5.enemyHpRatioAvg) * 400 + r5.expGainAvg * 3.5;
          totalScore += (r5.duelPct / 100) * 450;
          if (isCloseout && directive.winMethod === 'exit') {
            totalScore += (r5.wonByExitPct / 100) * 5500;
            if (r5.wonTurnAvg !== undefined && r5.wonByExitPct > 0) {
              totalScore -= r5.wonTurnAvg * 450;
            }
            if (r5.finalEscapeDist < 0xffff) {
              totalScore -= Math.min(80, r5.finalEscapeDist) * 35;
            }
          } else if (isCloseout) {
            totalScore += (r5.wonPct / 100) * 4000;
            if (r5.wonTurnAvg !== undefined && r5.wonPct > 0) {
              totalScore -= r5.wonTurnAvg * 600; // Strictly prefer finishing NOW over procrastinating 2-4 turns!
            }
            if (directive.winMethod === 'boss' || directive.winMethod === 'rout') {
              const t0Offense = entry.cand.actions.filter(
                (a) =>
                  a.target >= PLAYER_SLOTS &&
                  a.target !== NONE &&
                  (a.kind === DirectKind.Attack || a.kind === DirectKind.Tactic || a.kind === DirectKind.Item),
              ).length;
              totalScore += t0Offense * 180;
            }
          }
        }
      }
      if (!bestWin || totalScore > bestWin.score) {
        bestWin = { cand: entry.cand, ver: entry.ver, score: totalScore, r5 };
      }
    }
  }

  // 5-Turn Dominance Override: if the best Turn-0 0-death candidate (e.g. fleeing backward into a corner wall!)
  // actually collapses over the next 5 turns (VIP dies, VIP < 40% HP, or >= 1.0 allies die over 5 turns),
  // check whether a VIP-alive fighting candidate in `survivalFallbacks` achieves a STRICTLY BETTER 5-turn outcome!
  const exitCorridorPressured = Boolean(
    bestWin?.r5 &&
      bestWin.r5.wonByExitPct >= 50 &&
      (bestWin.r5.vipDeadPct > 0 ||
        bestWin.r5.vipMinHpPct < 35 ||
        bestWin.r5.allyDeathsAvg >= 1.5 ||
        ((isCloseout || exitDeadlineUrgent || bs.enemies.length <= 2) &&
          (bestWin.r5.allyDeathsAvg >= 0.5 || bestWin.r5.vipMinHpPct < 70))),
  );
  if (
    bestWin?.r5 &&
    survivalFallbacks.length > 0 &&
    combinedRollouts &&
    combinedRollouts.length === combinedBatch.length &&
    (bestWin.r5.vipDeadPct > 0 || bestWin.r5.allyDeathsAvg >= 1.0 || bestWin.r5.vipMinHpPct < 40 || exitCorridorPressured)
  ) {
    const baseR5 = bestWin.r5;
    let bestOverride: { cand: CandidatePlan; ver: SolverVerifySummary; score: number; r5: FiveTurnRolloutMetrics } | null = null;
    for (let j = 0; j < survivalFallbacks.length; j++) {
      const fb = survivalFallbacks[j];
      const r5 = combinedRollouts[passingEntries.length + j];
      if (!r5) continue;
      // Candidate MUST keep VIP alive on Turn 0 and NOT be worse on 5-turn VIP mortality!
      if (fb.ver.vipDeaths > 0 || r5.vipDeadPct > baseR5.vipDeadPct) continue;
      const savesVip = r5.vipDeadPct < baseR5.vipDeadPct;
      const fbEndsEarly =
        (forbidExitNow && fb.ver.triggeredExit) ||
        (forbidBossEndNow && (fb.ver.bossKilledInSim || fb.ver.triggeredEndingDuel));
      const cleanExitCorridorEscape =
        exitCorridorPressured &&
        fb.ver.triggeredExit &&
        fb.ver.vipDeaths === 0 &&
        fb.ver.totalAllyDeaths === 0;
      const cleanCollapseRescue =
        (baseR5.vipDeadPct > 0 || (baseR5.allyDeathsAvg >= 1.0 && baseR5.wonPct === 0)) &&
        (fb.ver.bossKilledInSim || fb.ver.triggeredEndingDuel) &&
        fb.ver.vipDeaths === 0 &&
        fb.ver.totalAllyDeaths === 0 &&
        r5.vipDeadPct === 0 &&
        r5.allyDeathsAvg === 0;
      const strictlyFewer5tDeaths =
        !fbEndsEarly &&
        r5.allyDeathsAvg + 0.75 <= baseR5.allyDeathsAvg &&
        r5.vipMinHpPct >= Math.min(50, baseR5.vipMinHpPct);
      const winsIn5t =
        !fbEndsEarly &&
        r5.wonPct >= 50 &&
        baseR5.wonPct === 0 &&
        r5.vipDeadPct === 0 &&
        r5.allyDeathsAvg <= baseR5.allyDeathsAvg &&
        r5.vipMinHpPct >= Math.min(45, baseR5.vipMinHpPct);
      if (!savesVip && !strictlyFewer5tDeaths && !winsIn5t && !cleanExitCorridorEscape && !cleanCollapseRescue) continue;
      const ovScore =
        -(r5.vipDeadPct / 100) * 12000 -
        r5.allyDeathsAvg * 2000 -
        (r5.vipMinHpPct < 35 ? (35 - r5.vipMinHpPct) * 80 : 0) +
        (r5.wonPct / 100) * 4500 +
        r5.vipMinHpPct * 12 +
        r5.killsAvg * 200 +
        r5.expGainAvg * 4 +
        (r5.duelPct / 100) * 500;
      if (!bestOverride || ovScore > bestOverride.score) {
        bestOverride = { cand: fb.cand, ver: fb.ver, score: ovScore, r5 };
      }
    }
    if (bestOverride) {
      bestWin = {
        ...bestOverride,
        cand: { ...bestOverride.cand, note: `${bestOverride.cand.note} · 5T-OVERRIDE` },
      };
    }
  }

  const ms = Date.now() - t0;
  // Hard 5-turn VIP & squad survival gate: NEVER blindly accept a Turn-0 0-death move whose 5-turn rollout kills VIP,
  // or a static TS heuristic whose 5-turn rollout suffers catastrophic collapse (VIP < 25% HP, >= 2 dead, 0% win)!
  const is5tVipDead = Boolean(bestWin?.r5 && bestWin.r5.vipDeadPct > 0);
  const is5tHeuristicCollapse = Boolean(
    bestWin?.r5 &&
      bestWin.cand.name !== 'RUST-DIR-SEARCH' &&
      bestWin.cand.name !== 'RUST-RAW' &&
      bestWin.r5.wonPct === 0 &&
      bestWin.r5.vipMinHpPct < 25 &&
      bestWin.r5.allyDeathsAvg >= 2.0,
  );
  if (bestWin && !is5tVipDead && !is5tHeuristicCollapse) {
    const r5Tag = bestWin.r5
      ? ` [5T:vipMin=${bestWin.r5.vipMinHpPct}%,dead=${bestWin.r5.allyDeathsAvg.toFixed(1)},k=${bestWin.r5.killsAvg.toFixed(1)}${bestWin.r5.wonPct > 0 ? `,win=${bestWin.r5.wonPct}%` : ''}]`
      : '';
    return {
      solved: true,
      actions: bestWin.cand.actions,
      ver: bestWin.ver,
      candidateName: bestWin.cand.name,
      reasoning: `[${directive.phase}/${bestWin.cand.name}] ${directive.summary} (${bestWin.cand.note})${r5Tag}`,
      evalCount: uniqueCands.length,
      ms,
    };
  }
  if (bestWin?.r5 && is5tVipDead) {
    rejectSummaries.push(`${bestWin.cand.name}:5tVipDead(${bestWin.r5.vipDeadPct}%)`);
    survivalFallbacks.push({ cand: bestWin.cand, ver: bestWin.ver });
  } else if (bestWin?.r5 && is5tHeuristicCollapse) {
    rejectSummaries.push(`${bestWin.cand.name}:5tCollapse(vip=${bestWin.r5.vipMinHpPct}%,dead=${bestWin.r5.allyDeathsAvg.toFixed(1)})`);
    survivalFallbacks.push({ cand: bestWin.cand, ver: bestWin.ver });
  }

  // If 0-death was impossible across all local candidates, pick the best 5-turn VIP-alive least-loss fallback
  // so crisis wakeup has a proven safety floor without thrashing 3 LLM retries!
  let bestSurvivalFallback: TacticalSolveResult['bestSurvivalFallback'];
  if (survivalFallbacks.length > 0) {
    const fbRollouts =
      combinedRollouts && combinedRollouts.length === combinedBatch.length
        ? combinedRollouts.slice(passingEntries.length)
        : evalRolloutBatchFn
          ? evalRolloutBatchFn(
              survivalFallbacks.map((f) => f.cand.actions),
              rolloutModeHint,
            )
          : null;
    let bestFbScore = -1e12;
    for (let i = 0; i < survivalFallbacks.length; i++) {
      const f = survivalFallbacks[i];
      const r5 = fbRollouts && fbRollouts.length === survivalFallbacks.length ? fbRollouts[i] : undefined;
      let fsc = -f.ver.totalAllyDeaths * 1200 + f.ver.vipWorstHpPct * 12 + f.ver.expAvg * 8;
      if (f.ver.vipWorstHpPct < 35) fsc -= (35 - f.ver.vipWorstHpPct) * 85;
      if (r5) {
        fsc -= (r5.vipDeadPct / 100) * 12000 + r5.allyDeathsAvg * 2000;
        if (r5.vipMinHpPct < 35) fsc -= (35 - r5.vipMinHpPct) * 85;
        fsc += (r5.wonPct / 100) * 4000 + r5.vipMinHpPct * 10 + r5.killsAvg * 120;
      }
      if (fsc > bestFbScore) {
        bestFbScore = fsc;
        bestSurvivalFallback = {
          actions: f.cand.actions,
          ver: f.ver,
          candidateName: f.cand.name,
          rollout: r5,
        };
      }
    }
  }

  return {
    solved: false,
    actions: [],
    ver: null,
    candidateName: 'NONE',
    reasoning: '',
    evalCount: uniqueCands.length,
    ms,
    stuckReason: `All ${uniqueCands.length} local candidates failed 5-seed safety/directive gates (${rejectSummaries.join('; ')})`,
    bestSurvivalFallback,
  };
}
