// Live stage script analyzer for hero-rea Classic AI.
//
// Reads the active battle block/group from SNR{chapter}D.R3 using the live script context
// dumped in AISTATE.BIN (DS:0xd4dc: chapter, stage, block, group, 256 event flags, victory/defeat
// target officers). Extracts:
//   1. Active, not-yet-triggered duels (trigger 4 adjacent -> DUEL) so the AI steers the duelist
//      adjacent to the rival officer while preventing teammates from stealing the kill early.
//   2. Multiple victory conditions: combat victory (trigger 7 targetDefeated / victoryOfficer) vs
//      position/area escape exits (trigger 6 unitAt / trigger 11 unitInArea -> BATTLE_END) along
//      with each route's DATA kind=4 team victory EXP bonus, so the AI chooses the route that
//      maximizes whole-team EXP and avoids stepping on premature escape tiles.
//   3. Stage-specific protected VIP officer (defeatOfficer at DS:0xd4dc+0x3c2).

import { unpackLs11 } from './formats/ls11';
import { parseCommand, type Block, type Command, type EventRecord, type Stage } from './formats/scenario';
import { isSleepingEnemy, type BattleState, type ScriptContextInfo } from './commander';

const ENEMY_COMMANDER = 15;

export interface DuelOpportunity {
  /** Acting player officer ID required (or 0x400 = any player officer). */
  actorOfficer: number;
  /** Adjacent enemy officer ID required. */
  enemyOfficer: number;
  /** True if the event removes/defeats the enemy or awards an item. */
  givesItem: boolean;
  defeatsEnemy: boolean;
  /** True if triggering this duel ends the battle or defeats the enemy commander. */
  endsBattle?: boolean;
  /** Number of on-field enemy officers removed/defected/retreated by this event. */
  removesCount?: number;
  /** Additional enemy officer IDs (besides enemyOfficer) routed/removed when this duel triggers. */
  routsOfficers?: number[];
  /** True if this duel directly or via SET_FLAG chains into MAP_CHIP (lowering a drawbridge / opening a gate). */
  unlocksMap?: boolean;
  /** Exact terrain tiles modified when MAP_CHIP fires directly or via flag chain. */
  mapChips?: { x: number; y: number; terrain: number }[];
}

export interface ExitObjective {
  /** Officer ID that triggers the exit (e.g. 0 = 유비, or 0x400 = any player unit). */
  officer: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** DATA kind=4 team bonus EXP inside this exit victory event (0 if none). */
  teamBonusExp: number;
}

export interface TreasureObjective {
  /** Officer ID that can collect the item (0x400 = any player unit). */
  officer: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  itemIds: number[];
  /** Optional gold reward (DATA kind=2) when the chest grants money instead of/in addition to items. */
  goldAmount?: number;
}

export interface AdjacencyEvent {
  /** Acting player officer ID (or 0x400 = any player unit). */
  actorOfficer: number;
  /** Adjacent target enemy officer ID. */
  enemyOfficer: number;
  /** Effect kind: 'defect' (UNIT_FORCE), 'remove' (enemy leaves), 'halve' (enemy halved), 'item' (ADD_ITEM), 'unlock' (MAP_CHIP), 'victory' (instant win). */
  kind: 'defect' | 'remove' | 'halve' | 'item' | 'unlock' | 'victory';
  /** True if triggering this event ends the battle or defeats the enemy commander. */
  endsBattle?: boolean;
  /** Number of on-field enemy officers removed/defected/retreated by this event. */
  removesCount?: number;
  /** Additional enemy officer IDs (besides enemyOfficer) routed/removed when this event triggers. */
  routsOfficers?: number[];
  /** True if this event directly or via SET_FLAG chains into MAP_CHIP (lowering a drawbridge / opening a gate). */
  unlocksMap?: boolean;
  /** Exact terrain tiles modified when MAP_CHIP fires directly or via flag chain. */
  mapChips?: { x: number; y: number; terrain: number }[];
}

export interface WakeupEffect {
  /** Existing on-field enemy officer ID whose AI mode changes via SET_AI. */
  officer: number;
  /** Exact MAIN.EXE AiMode mapped through ORDER_TO_MODE[algo]. */
  mode: number;
  /** Target x coordinate for algo 4/6 (0xff if unused). */
  tx: number;
  /** Target y coordinate for algo 4/6 (0xff if unused). */
  ty: number;
  /** Target officer ID for algo 3/5 (0xffff if unused). */
  targetOfficer: number;
}

export interface AmbushWarning {
  kind: 'area' | 'turn' | 'defeat';
  /** Triggering officer (0x400 = any player unit for area; target officer for defeat; -1 for turn). */
  officer: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Turn number when kind === 'turn'. */
  turn: number;
  /** True number of NEW enemy units spawned via PLACE / REINFORCE / BATTLE_UNITS (NEVER SET_AI wakeups!). */
  spawnCount: number;
  /** Optional spawn coordinates parsed from PLACE / REINFORCE / BATTLE_UNITS commands. */
  spawnCoords?: [number, number][];
  /** Exact spawned officer IDs from PLACE / REINFORCE / BATTLE_UNITS (for exact Status.Reserve parity). */
  spawnOfficers?: number[];
  /** Existing on-field enemy units woken up / retargeted via SET_AI (zero clone spawning!). */
  wakeups?: WakeupEffect[];
  /** Number of HALVE(side=0, what=1) commands halving player HP when this event fires. */
  halvePlayerHp?: number;
  /** Number of HALVE(side=0, what=0) commands halving player morale when this event fires. */
  halvePlayerMorale?: number;
  /** Number of HALVE(side!=0, what=1) commands halving enemy HP when this event fires. */
  halveEnemyHp?: number;
  /** Number of HALVE(side!=0, what=0) commands halving enemy morale when this event fires. */
  halveEnemyMorale?: number;
  /** True when SET_FLAG inside this turn event permanently disables active victory switches. */
  expiresVictorySwitches?: boolean;
  /** True when this trigger calls LEAVE_GROUP, silencing sibling triggers in the same group once fired. */
  leavesGroup?: boolean;
}

export interface MapSwitchObjective {
  /** Officer ID that triggers MAP_CHIP or multi-checkpoint capture (0 = 유비, 0x400 = any player unit). */
  officer: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Exact terrain tiles modified when MAP_CHIP fires (DS:0x4ff5 table). */
  mapChips?: { x: number; y: number; terrain: number }[];
  /** True when capturing this (and sibling flag-chained) checkpoint(s) ends the battle in victory. */
  endsBattle?: boolean;
  /** Real enemy guards spawned when this MAP_CHIP switch triggers (excluding cutscene REIN+REMOVE actors). */
  spawnCount?: number;
  spawnCoords?: [number, number][];
  spawnOfficers?: number[];
}

export interface StageIntel {
  /** Active, not-yet-triggered duels where both participants are currently on the field. */
  duels: DuelOpportunity[];
  /** Not-yet-spawned duels where the enemy is currently in Status.Reserve (activates automatically inside playouts). */
  reserveDuels?: DuelOpportunity[];
  /** Victory target officer ID (from DS:0xd4dc+0x3be when victoryEnabled), or null. */
  victoryOfficer: number | null;
  /** Defeat-trigger protected officer ID (from DS:0xd4dc+0x3c2 when defeatEnabled), or null. */
  defeatOfficer: number | null;
  /** Team bonus EXP from DATA kind=4 in combat victory event (trigger 7 / victoryOfficer defeat). */
  combatVictoryBonusExp: number;
  /** True if defeating the enemy commander / eliminating all enemies wins the stage. */
  hasCombatVictory: boolean;
  /** True when combat victory requires eliminating ALL enemies (trigger 7) rather than defeating a single commander. */
  routVictoryOnly?: boolean;
  /** Active position/area victory exits for player-controlled units (unitAt / unitInArea -> BATTLE_END without GAME_OVER). */
  exits: ExitObjective[];
  /** Active position/area victory exits for allied green NPC units (e.g. escorted civilians reaching exit). */
  npcExits?: ExitObjective[];
  /** 1-based battle turn when a scripted turn event triggers automatic victory (trigger 9 -> BATTLE_END). */
  surviveVictoryTurn?: number;
  /** Preferred victory strategy: 'combat-team-exp' (avoid premature exit) or 'exit' (escape-only stage). */
  preferredVictory: 'combat-team-exp' | 'exit';
  /** Active collectible item/treasure cells (unitAt / unitInArea -> ADD_ITEM without ending battle). */
  treasures?: TreasureObjective[];
  /** Active non-duel beneficial adjacency events (persuasion, defection, enemy retreat/halve, instant win). */
  adjEvents?: AdjacencyEvent[];
  /** Not-yet-spawned beneficial adjacency events targeting Status.Reserve enemies. */
  reserveAdjEvents?: AdjacencyEvent[];
  /** Active enemy reinforcement / ambush / garrison wakeup warnings (area lines, upcoming turns, officer defeats). */
  ambushes?: AmbushWarning[];
  /** Active position/area MAP_CHIP switch cells (lowering a drawbridge or opening a castle gate). */
  mapSwitches?: MapSwitchObjective[];
  /** 1-based battle turn when a scripted turn event triggers GAME_OVER before turnLimit (e.g. fire spread). */
  scriptDeadline?: number;
}

const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);

/** Parses only the event data file SNR{chapter}D.R3 (no message file needed) into Stage objects. */
export function parseChapterStages(chapter: number, dFile: Uint8Array): Stage[] {
  return unpackLs11(dFile).map((d, index): Stage => {
    const offsets: number[] = [];
    for (let o = 0; o + 1 < d.length; o += 2) {
      const v = u16(d, o);
      if (v === 0xffff) break;
      offsets.push(v);
    }
    const commands = new Map<number, Command>();
    const blocks: Block[] = offsets.map((bo, bi) => {
      const records: EventRecord[] = [];
      for (let o = bo; o < d.length && d[o] !== 0xff; o += 10) {
        records.push({
          index: records.length,
          trigger: d[o],
          group: d[o + 1] & 0x7f,
          resident: (d[o + 1] & 0x80) !== 0,
          p1: u16(d, o + 2),
          p2: u16(d, o + 4),
          p3: u16(d, o + 6),
          code: bo + u16(d, o + 8),
        });
      }
      const groupStarts = records.filter((r, i) => i === 0 || records[i - 1].group !== r.group).map((r) => r.index);
      const end = bi + 1 < offsets.length ? offsets[bi + 1] : d.length;
      if (records.length) {
        let o = Math.min(...records.map((r) => r.code));
        while (o < end) {
          const c = parseCommand(d, o);
          commands.set(o, c);
          o += c.size;
        }
      }
      return { index: bi, offset: bo, records, groupStarts };
    });
    return { chapter, index, data: d, blocks, commands };
  });
}

function getFlagBit(flags: Uint8Array, n: number): boolean {
  if (n < 0 || n >= 256 || flags.length < 32) return false;
  return (flags[n >> 3] & (0x80 >> (n & 7))) !== 0;
}

function evalIfFlags(c: Extract<Command, { name: 'IF' }>, flags: Uint8Array): boolean {
  return c.set.every((f) => getFlagBit(flags, f)) && c.clear.every((f) => !getFlagBit(flags, f));
}

/** Walks commands starting at `codeOffset`, honoring IF flag guards against live `flags`. */
function walkReachableCommands(stage: Stage, codeOffset: number, flags: Uint8Array): Command[] {
  const out: Command[] = [];
  let pc = codeOffset;
  let skip = 0;
  for (let steps = 0; steps < 256; steps++) {
    const c = stage.commands.get(pc);
    if (!c) break;
    pc += c.size;
    if (skip > 0) {
      skip--;
      continue;
    }
    if (c.name === 'END') break;
    if (c.name === 'IF') {
      if (!evalIfFlags(c, flags)) skip = c.skip;
      continue;
    }
    out.push(c);
    if (c.name === 'GOTO_BLOCK' || c.name === 'NEXT_CHAPTER' || c.name === 'GAME_OVER' || c.name === 'ENDING') break;
  }
  return out;
}

function activeGroupRecords(stage: Stage, ctx: ScriptContextInfo): EventRecord[] {
  const blk = stage.blocks[ctx.block];
  if (!blk || !blk.records.length) return [];
  const startIdx = ctx.group < blk.records.length ? ctx.group : 0;
  const g = blk.records[startIdx].group;
  const out: EventRecord[] = [];
  for (let i = startIdx; i < blk.records.length && blk.records[i].group === g; i++) {
    out.push(blk.records[i]);
  }
  return out;
}

const SCRIPT_ORDER_TO_MODE = [3, 1, 2, 0, 0, 4, 4];

/** Separates REAL enemy reinforcement spawns (PLACE/REINFORCE/BATTLE_UNITS) from SET_AI garrison wakeups! */
function extractEnemySpawns(
  cmds: Command[],
  excludedAllyOfficers: Set<number>,
  reserveCoords?: ReadonlyMap<number, [number, number][]>,
  reserveAllyOfficers?: ReadonlySet<number>,
): { count: number; spawnCoords: [number, number][]; spawnOfficers: number[]; wakeups: WakeupEffect[] } {
  let count = 0;
  const spawnCoords: [number, number][] = [];
  const spawnOfficers: number[] = [];
  const wakeups: WakeupEffect[] = [];
  const usedIdx = new Map<number, number>();
  const removedInCmds = new Set<number>();
  for (const c of cmds) {
    if (c.name === 'REMOVE') removedInCmds.add(c.officer);
  }
  for (const c of cmds) {
    if (c.name === 'PLACE') {
      if (!removedInCmds.has(c.officer)) {
        if (!excludedAllyOfficers.has(c.officer)) {
          count++;
          spawnCoords.push([c.x, c.y]);
          spawnOfficers.push(c.officer);
        } else if (reserveAllyOfficers?.has(c.officer)) {
          spawnOfficers.push(c.officer);
        }
      }
    } else if (c.name === 'REINFORCE') {
      if (!removedInCmds.has(c.officer)) {
        if (!excludedAllyOfficers.has(c.officer)) {
          count++;
          spawnOfficers.push(c.officer);
          const list = reserveCoords?.get(c.officer);
          if (list && list.length > 0) {
            const idx = usedIdx.get(c.officer) ?? 0;
            spawnCoords.push(list[idx % list.length]);
            usedIdx.set(c.officer, idx + 1);
          }
        } else if (reserveAllyOfficers?.has(c.officer)) {
          spawnOfficers.push(c.officer);
        }
      }
    } else if (c.name === 'BATTLE_UNITS' && c.side === 0) {
      for (const u of c.units) {
        if (u.officer !== 0xffff) {
          count++;
          spawnCoords.push([u.x, u.y]);
          spawnOfficers.push(u.officer);
        }
      }
    } else if (c.name === 'SET_AI') {
      // algo 1 = AttackNearest, 3 = MoveTo(officer), 4 = MoveTo(x,y): waking an EXISTING sleeping enemy garrison!
      const wakesAggressive = c.algo === 1 || c.algo === 3 || c.algo === 4;
      if (wakesAggressive && !excludedAllyOfficers.has(c.officer)) {
        const mode = SCRIPT_ORDER_TO_MODE[c.algo] ?? 1;
        const tx = c.algo === 4 || c.algo === 6 ? c.a : 0xff;
        const ty = c.algo === 4 || c.algo === 6 ? c.b : 0xff;
        const targetOfficer = c.algo === 3 || c.algo === 5 ? (c.a | (c.b << 8)) : 0xffff;
        wakeups.push({ officer: c.officer, mode, tx, ty, targetOfficer });
      }
    }
  }
  return { count, spawnCoords, spawnOfficers, wakeups };
}

const MAP_CHIP_TERRAIN_TABLE = [19, 10, 0, 3, 4, 8];

function decodeMapChipCmd(c: Extract<Command, { name: 'MAP_CHIP' }>): { x: number; y: number; terrain: number } {
  const k = c.c & 0x7f;
  const terrain = k === 2 ? (c.c & 1 ? 4 : 0) : (MAP_CHIP_TERRAIN_TABLE[k + (c.c & 1 ? 0 : 2)] ?? 0);
  return { x: c.a, y: c.b, terrain };
}

/** Checks whether a command list directly ends the battle, unlocks map tiles (MAP_CHIP), or removes/routs enemies. */
function inspectTerminationCommands(
  cmds: Command[],
  enemyOfficers: Set<number>,
): { endsBattle: boolean; unlocksMap: boolean; mapChips: { x: number; y: number; terrain: number }[]; removed: Set<number> } {
  const hasGameOver = cmds.some((c) => c.name === 'GAME_OVER');
  // Note: GOTO_BLOCK switches script blocks inside a multi-phase battle (e.g. lowering a drawbridge / Phase 2),
  // just like LEAVE_GROUP — ONLY BATTLE_END, NEXT_CHAPTER, and ENDING actually terminate the battle!
  const endsBattle =
    !hasGameOver &&
    cmds.some(
      (c) =>
        c.name === 'BATTLE_END' ||
        c.name === 'NEXT_CHAPTER' ||
        c.name === 'ENDING',
    );
  const mapChips: { x: number; y: number; terrain: number }[] = [];
  if (!hasGameOver) {
    for (const c of cmds) {
      if (c.name === 'MAP_CHIP') mapChips.push(decodeMapChipCmd(c));
    }
  }
  const unlocksMap = mapChips.length > 0;
  const removed = new Set<number>();
  for (const c of cmds) {
    if ((c.name === 'REMOVE' || c.name === 'UNIT_FORCE') && enemyOfficers.has(c.officer)) {
      removed.add(c.officer);
    } else if (c.name === 'SET_AI' && c.algo === 2 && enemyOfficers.has(c.officer)) {
      // algo 2 = retreat/flee
      removed.add(c.officer);
    }
  }
  return { endsBattle, unlocksMap, mapChips, removed };
}

/** Returns MAP_CHIP terrain overrides guarded by any flag in `setFlags` inside a record body. */
function recordFlagUnlockChips(
  stage: Stage,
  codeOffset: number,
  setFlags: number[],
): { x: number; y: number; terrain: number }[] {
  if (!setFlags.length) return [];
  const chips: { x: number; y: number; terrain: number }[] = [];
  let pc = codeOffset;
  let matchRemaining = 0;
  for (let steps = 0; steps < 256; steps++) {
    const c = stage.commands.get(pc);
    if (!c) break;
    pc += c.size;
    if (c.name === 'END') break;
    if (c.name === 'IF') {
      if (c.set.some((f) => setFlags.includes(f))) {
        matchRemaining = Math.max(matchRemaining, c.skip > 0 ? c.skip : 256);
      }
      continue;
    }
    if (c.name === 'MAP_CHIP' && matchRemaining > 0) chips.push(decodeMapChipCmd(c));
    if (matchRemaining > 0) matchRemaining--;
    if (c.name === 'GOTO_BLOCK' || c.name === 'NEXT_CHAPTER' || c.name === 'GAME_OVER' || c.name === 'ENDING') break;
  }
  return chips;
}

/**
 * Scans stage blocks 0..blockIndex for the latest BATTLE_SETUP command.
 * In MAIN.EXE, DS:0xd4dc+0x3bc/+0x3be (victoryEnabled/victoryOfficer) and +0x3c0/+0x3c2 (defeatEnabled/defeatOfficer)
 * are NOT saved in ESAVE*.R3S, so reloading a mid-battle save zeroes them in RAM. Reading BATTLE_SETUP directly
 * from the stage script restores the exact true victory/defeat targets!
 */
function recoverBattleSetupTargets(
  stage: Stage,
  blockIndex: number,
): {
  found: boolean;
  victoryEnabled: boolean;
  victoryOfficer: number;
  defeatEnabled: boolean;
  defeatOfficer: number;
} {
  let found = false;
  let victoryEnabled = false;
  let victoryOfficer = 0;
  let defeatEnabled = false;
  let defeatOfficer = 0;
  const maxBlock = Math.min(Math.max(0, blockIndex), stage.blocks.length - 1);
  for (let bi = 0; bi <= maxBlock; bi++) {
    const blk = stage.blocks[bi];
    if (!blk || !blk.records.length) continue;
    const blockEnd = bi + 1 < stage.blocks.length ? stage.blocks[bi + 1].offset : stage.data.length;
    const minCode = Math.min(...blk.records.map((r) => r.code));
    for (const [off, cmd] of stage.commands) {
      if (off < minCode || off >= blockEnd) continue;
      if (cmd.name === 'BATTLE_SETUP') {
        found = true;
        victoryEnabled = cmd.victoryEnabled !== 0;
        victoryOfficer = cmd.victoryOfficer;
        defeatEnabled = cmd.defeatEnabled !== 0;
        defeatOfficer = cmd.defeatOfficer;
      }
    }
  }
  return { found, victoryEnabled, victoryOfficer, defeatEnabled, defeatOfficer };
}

/** Peeks immediate auto-trigger records (group 0, trigger 0/1) of a GOTO_BLOCK target block. */
function peekGotoBlockTermination(
  stage: Stage,
  cmds: Command[],
  enemyOfficers: Set<number>,
  flags: Uint8Array,
): { endsBattle: boolean; unlocksMap: boolean; mapChips: { x: number; y: number; terrain: number }[]; removed: Set<number> } {
  let endsBattle = false;
  let unlocksMap = false;
  const mapChips: { x: number; y: number; terrain: number }[] = [];
  const removed = new Set<number>();
  for (const c of cmds) {
    if (c.name !== 'GOTO_BLOCK') continue;
    const targetBlk = stage.blocks[c.block];
    if (!targetBlk || !targetBlk.records.length) continue;
    const firstGroup = targetBlk.records[0].group;
    for (const r of targetBlk.records) {
      if (r.group !== firstGroup) break;
      if (r.trigger !== 0 && r.trigger !== 1) continue;
      const bCmds = walkReachableCommands(stage, r.code, flags);
      if (!bCmds.length) continue;
      const sub = inspectTerminationCommands(bCmds, enemyOfficers);
      if (sub.endsBattle) endsBattle = true;
      if (sub.unlocksMap) unlocksMap = true;
      mapChips.push(...sub.mapChips);
      for (const off of sub.removed) removed.add(off);
    }
  }
  return { endsBattle, unlocksMap, mapChips, removed };
}

/**
 * Classifies whether a duel or adjacency event ends the battle, defeats the enemy commander,
 * unlocks map tiles (MAP_CHIP drawbridge/gate), or routs multiple enemies (including via chained trigger 12, SET_FLAG, or GOTO_BLOCK).
 */
function analyzeEventTermination(
  cmds: Command[],
  targetOfficer: number,
  commanderOfficer: number | null,
  enemyOfficers: Set<number>,
  recs: EventRecord[],
  stage: Stage,
  ctx: ScriptContextInfo,
  flags: Uint8Array,
): { endsBattle: boolean; unlocksMap: boolean; mapChips: { x: number; y: number; terrain: number }[]; removesCount: number; routsOfficers: number[] } {
  const direct = inspectTerminationCommands(cmds, enemyOfficers);
  let endsBattle = direct.endsBattle || (commanderOfficer !== null && targetOfficer === commanderOfficer);
  let unlocksMap = direct.unlocksMap;
  const mapChips: { x: number; y: number; terrain: number }[] = [...direct.mapChips];
  const removed = new Set(direct.removed);

  // Check chained trigger 12 (targetOfficer defeated) and SET_FLAG-gated records in the same active group
  const setFlags = cmds
    .filter((c): c is Extract<Command, { name: 'SET_FLAG' }> => c.name === 'SET_FLAG' && c.clear === 0)
    .map((c) => c.flag);
  const nextFlags = setFlags.length ? new Uint8Array(flags) : flags;
  for (const f of setFlags) {
    if (f >= 0 && f < 256 && nextFlags.length >= 32) {
      nextFlags[f >> 3] |= 0x80 >> (f & 7);
    }
  }

  if (!endsBattle && peekLeaveGroupVictory(stage, ctx, cmds, nextFlags).isVictory) {
    endsBattle = true;
  }

  const gotoDirect = peekGotoBlockTermination(stage, cmds, enemyOfficers, nextFlags);
  if (gotoDirect.endsBattle) endsBattle = true;
  if (gotoDirect.unlocksMap) unlocksMap = true;
  mapChips.push(...gotoDirect.mapChips);
  for (const off of gotoDirect.removed) removed.add(off);

  for (const r2 of recs) {
    if (setFlags.length > 0) {
      const fChips = recordFlagUnlockChips(stage, r2.code, setFlags);
      if (fChips.length > 0) {
        unlocksMap = true;
        mapChips.push(...fChips);
      }
    }
    const isChainedDefeat = r2.trigger === 12 && r2.p1 === targetOfficer;
    const checkWithFlags = isChainedDefeat || setFlags.length > 0;
    if (!checkWithFlags) continue;
    const cmds2 = walkReachableCommands(stage, r2.code, nextFlags);
    if (!cmds2.length) continue;
    if (!isChainedDefeat) {
      // Only treat non-defeat record as chained if it actually became newly reachable due to setFlags
      const before = walkReachableCommands(stage, r2.code, flags);
      if (before.length === cmds2.length) continue;
    }
    const sub = inspectTerminationCommands(cmds2, enemyOfficers);
    if (sub.endsBattle) endsBattle = true;
    if (sub.unlocksMap) unlocksMap = true;
    mapChips.push(...sub.mapChips);
    for (const off of sub.removed) removed.add(off);
    if (!endsBattle && peekLeaveGroupVictory(stage, ctx, cmds2, nextFlags).isVictory) {
      endsBattle = true;
    }
    const gotoSub = peekGotoBlockTermination(stage, cmds2, enemyOfficers, nextFlags);
    if (gotoSub.endsBattle) endsBattle = true;
    if (gotoSub.unlocksMap) unlocksMap = true;
    mapChips.push(...gotoSub.mapChips);
    for (const off of gotoSub.removed) removed.add(off);
  }

  if (commanderOfficer !== null && removed.has(commanderOfficer)) endsBattle = true;
  const routsOfficers = [...removed].filter((off) => off !== targetOfficer);
  // Deduplicate mapChips by (x, y)
  const uniqChips: { x: number; y: number; terrain: number }[] = [];
  const seenChip = new Set<number>();
  for (const ch of mapChips) {
    const k = (ch.y << 8) | ch.x;
    if (!seenChip.has(k)) {
      seenChip.add(k);
      uniqChips.push(ch);
    }
  }
  return { endsBattle, unlocksMap, mapChips: uniqChips, removesCount: removed.size, routsOfficers };
}

/**
 * Analyzes the active battle's script context + stage data to discover active duels,
 * all victory routes (combat vs position/area exits), treasures, special persuasion/debuff
 * adjacency events, ambush/reinforcement warnings, team bonus EXP, and protected VIPs.
 */
/**
 * Peeks into the immediately following group of the same block when `cmds` contains `LEAVE_GROUP`
 * (without `GAME_OVER`). Some stages (e.g. exit triggers that advance to a victory group) put
 * `BATTLE_END` inside the next group's auto-trigger (trigger 0 or 1).
 */
function applySetFlagsToCopy(flags: Uint8Array, cmds: Command[]): Uint8Array {
  let copy: Uint8Array | null = null;
  for (const c of cmds) {
    if (c.name !== 'SET_FLAG' || c.flag < 0 || c.flag >= 256) continue;
    if (!copy) copy = flags.slice();
    const mask = 0x80 >> (c.flag & 7);
    if (c.clear === 0) copy[c.flag >> 3] |= mask;
    else copy[c.flag >> 3] &= ~mask;
  }
  return copy ?? flags;
}

function peekLeaveGroupVictory(
  stage: Stage,
  ctx: ScriptContextInfo,
  cmds: Command[],
  flags: Uint8Array,
): { isVictory: boolean; bonusExp: number } {
  if (cmds.some((c) => c.name === 'GAME_OVER')) return { isVictory: false, bonusExp: 0 };
  if (!cmds.some((c) => c.name === 'LEAVE_GROUP')) return { isVictory: false, bonusExp: 0 };
  const blk = stage.blocks[ctx.block];
  if (!blk || !blk.records.length) return { isVictory: false, bonusExp: 0 };
  const startIdx = ctx.group < blk.records.length ? ctx.group : 0;
  const curGroup = blk.records[startIdx].group;
  let nextIdx = startIdx;
  while (nextIdx < blk.records.length && blk.records[nextIdx].group === curGroup) nextIdx++;
  let targetBlk = blk;
  if (nextIdx >= blk.records.length) {
    const fallBlk = stage.blocks[ctx.block + 1];
    if (!fallBlk || !fallBlk.records.length) return { isVictory: false, bonusExp: 0 };
    targetBlk = fallBlk;
    nextIdx = 0;
  }
  const nextGroup = targetBlk.records[nextIdx].group;
  const nextFlags = applySetFlagsToCopy(flags, cmds);
  for (let i = nextIdx; i < targetBlk.records.length && targetBlk.records[i].group === nextGroup; i++) {
    const r = targetBlk.records[i];
    if (r.trigger !== 0 && r.trigger !== 1) continue;
    const nCmds = walkReachableCommands(stage, r.code, nextFlags);
    if (!nCmds.length || nCmds.some((c) => c.name === 'GAME_OVER')) continue;
    const endIdx = nCmds.findIndex((c) => c.name === 'BATTLE_END' || c.name === 'NEXT_CHAPTER' || c.name === 'ENDING');
    if (endIdx >= 0 && nCmds[endIdx + 1]?.name !== 'GAME_OVER') {
      const bonusExp = nCmds.reduce((acc, c) => (c.name === 'DATA' && c.kind === 4 ? acc + c.value : acc), 0);
      return { isVictory: true, bonusExp };
    }
  }
  return { isVictory: false, bonusExp: 0 };
}

/**
 * Peeks into the immediately following group's auto-triggers (trigger 0/1) when `cmds` contains `LEAVE_GROUP`
 * (without `GAME_OVER`). Applies `SET_FLAG` from `cmds` to cloned `nextFlags` so flag-branched transitions
 * (e.g. Eight-Gate formation weak-point defeat -> SET_FLAG -> HALVE enemy morale + 6 retreats vs 18 chargers!)
 * are predicted with 100% accuracy!
 */
function peekLeaveGroupCommands(
  stage: Stage,
  ctx: ScriptContextInfo,
  cmds: Command[],
  flags: Uint8Array,
): Command[] {
  if (cmds.some((c) => c.name === 'GAME_OVER')) return [];
  if (!cmds.some((c) => c.name === 'LEAVE_GROUP')) return [];
  const blk = stage.blocks[ctx.block];
  if (!blk || !blk.records.length) return [];
  const startIdx = ctx.group < blk.records.length ? ctx.group : 0;
  const curGroup = blk.records[startIdx].group;
  let nextIdx = startIdx;
  while (nextIdx < blk.records.length && blk.records[nextIdx].group === curGroup) nextIdx++;
  if (nextIdx >= blk.records.length) return [];
  const nextGroup = blk.records[nextIdx].group;
  const nextFlags = applySetFlagsToCopy(flags, cmds);
  const out: Command[] = [];
  for (let i = nextIdx; i < blk.records.length && blk.records[i].group === nextGroup; i++) {
    const r = blk.records[i];
    if (r.trigger !== 0 && r.trigger !== 1) continue;
    const nCmds = walkReachableCommands(stage, r.code, nextFlags);
    if (!nCmds.length || nCmds.some((c) => c.name === 'GAME_OVER')) continue;
    out.push(...nCmds);
  }
  return out;
}

export function analyzeStageIntel(s: BattleState, stage?: Stage | null): StageIntel | null {
  const ctx = s.scriptContext;
  if (!ctx && !stage) return null;

  const setup = stage && ctx ? recoverBattleSetupTargets(stage, ctx.block) : {
    found: false,
    victoryEnabled: false,
    victoryOfficer: 0,
    defeatEnabled: false,
    defeatOfficer: 0,
  };
  const victoryOfficer = ctx?.victoryEnabled
    ? ctx.victoryOfficer
    : setup.found && setup.victoryEnabled
      ? setup.victoryOfficer
      : null;
  const defeatOfficer = ctx?.defeatEnabled
    ? ctx.defeatOfficer
    : setup.found && setup.defeatEnabled
      ? setup.defeatOfficer
      : null;
  const flags = ctx?.flags ?? new Uint8Array(32);

  const duels: DuelOpportunity[] = [];
  const reserveDuels: DuelOpportunity[] = [];
  const exits: ExitObjective[] = [];
  const npcExits: ExitObjective[] = [];
  const treasures: TreasureObjective[] = [];
  const adjEvents: AdjacencyEvent[] = [];
  const reserveAdjEvents: AdjacencyEvent[] = [];
  const ambushes: AmbushWarning[] = [];
  const mapSwitches: MapSwitchObjective[] = [];
  let scriptDeadline: number | undefined;
  let surviveVictoryTurn: number | undefined;
  let combatVictoryBonusExp = 0;
  let hasTargetDefeatedVictory = false;

  const ourOfficers = new Set(s.ours.map((u) => u.officer));
  const allAllyOfficers = new Set(
    [...s.bySlot.values()].filter((u) => u.slot < 15).map((u) => u.officer),
  );
  const reserveAllyOfficers = new Set(
    (s.reserves ?? []).filter((u) => u.slot < 15).map((u) => u.officer),
  );
  const reserveEnemyOfficers = new Set(
    (s.reserves ?? []).filter((u) => u.slot >= 15).map((u) => u.officer),
  );
  const enemyOfficers = new Set(s.enemies.map((u) => u.officer));
  const allEnemyOfficers = new Set<number>([...enemyOfficers, ...reserveEnemyOfficers]);
  let inferredVictoryOfficer: number | null = victoryOfficer;
  let hasRoutVictoryTrigger = false;
  let hasExitVictoryTrigger = false;
  const recs = stage && ctx ? activeGroupRecords(stage, ctx) : [];
  if (stage && ctx) {
    for (const r of recs) {
      if (r.trigger !== 6 && r.trigger !== 7 && r.trigger !== 11 && r.trigger !== 12) continue;
      const cmds = walkReachableCommands(stage, r.code, flags);
      const endIdx = cmds.findIndex((c) => c.name === 'BATTLE_END');
      const hasGameOver = cmds.some((c) => c.name === 'GAME_OVER');
      const directVictory = endIdx >= 0 && cmds[endIdx + 1]?.name !== 'GAME_OVER' && !hasGameOver;
      const leaveVictory = !directVictory && peekLeaveGroupVictory(stage, ctx, cmds, flags).isVictory;
      const isVictory = directVictory || leaveVictory;
      if (!isVictory) continue;
      if (r.trigger === 7) hasRoutVictoryTrigger = true;
      else if ((r.trigger === 6 || r.trigger === 11) && (r.p1 === 0x400 || allAllyOfficers.has(r.p1))) {
        hasExitVictoryTrigger = true;
      } else if (r.trigger === 12 && inferredVictoryOfficer === null && enemyOfficers.has(r.p1)) {
        inferredVictoryOfficer = r.p1;
      }
    }
  }
  // Only classify as rout-only when we have positive evidence of no single victory officer:
  // either BATTLE_SETUP explicitly has victoryEnabled=0, or a dual-victory exit stage lacks any victory officer.
  // Never misclassify normal boss battles (whose ESAVE zeroed ctx+0x3bc/+0x3be) as rout-only!
  const hasExplicitNoBossSetup = setup.found && !setup.victoryEnabled;
  const routVictoryOnly =
    inferredVictoryOfficer === null &&
    hasRoutVictoryTrigger &&
    (hasExplicitNoBossSetup || (!setup.found && hasExitVictoryTrigger));
  const commanderOfficer =
    inferredVictoryOfficer ?? (routVictoryOnly ? null : s.enemies.find((e) => e.slot === ENEMY_COMMANDER)?.officer ?? null);

  if (stage && ctx) {
    const reserveCoords = new Map<number, [number, number][]>();
    const excludedAllyOfficers = new Set<number>([...allAllyOfficers, ...reserveAllyOfficers]);
    const addReserve = (officer: number, x: number, y: number) => {
      let arr = reserveCoords.get(officer);
      if (!arr) {
        arr = [];
        reserveCoords.set(officer, arr);
      }
      arr.push([x, y]);
    };
    // 1) Prefer live Status.Reserve deployment coordinates first (exact for current battle!)
    for (const ru of s.reserves ?? []) {
      if (ru.slot >= 15 && ru.x < s.width && ru.y < s.height) {
        addReserve(ru.officer, ru.x, ru.y);
      }
    }
    // 2) Then current battle block (+ preceding setup block) before falling back to other stage blocks
    const addSetupCmds = (cmdsIter: Iterable<Command>) => {
      for (const c of cmdsIter) {
        if (c.name === 'BATTLE_SETUP') {
          for (const u of c.units) {
            if (u.officer === 0xffff) continue;
            if ((u.flags & 1) !== 0) addReserve(u.officer, u.x, u.y);
            else if (!allEnemyOfficers.has(u.officer)) excludedAllyOfficers.add(u.officer);
          }
        } else if (c.name === 'BATTLE_UNITS') {
          for (const u of c.units) {
            if (u.officer === 0xffff) continue;
            if (c.side === 0) addReserve(u.officer, u.x, u.y);
            else if (!allEnemyOfficers.has(u.officer)) excludedAllyOfficers.add(u.officer);
          }
        }
      }
    };
    const localBlockCmds: Command[] = [];
    for (const bi of [ctx.block, ctx.block - 1]) {
      if (bi < 0 || bi >= stage.blocks.length) continue;
      const b = stage.blocks[bi];
      const nextOff = bi + 1 < stage.blocks.length ? stage.blocks[bi + 1].offset : stage.data.length;
      for (const [off, c] of stage.commands) {
        if (off >= b.offset && off < nextOff) localBlockCmds.push(c);
      }
    }
    addSetupCmds(localBlockCmds);
    addSetupCmds(stage.commands.values());

    const seenDuels = new Set<string>();
    const seenAdj = new Set<string>();
    const seenTreasures = new Set<string>();
    const seenAmbushes = new Set<string>();
    const seenSwitches = new Set<string>();

    // Pre-scan clear-flag guards and group-scoped victory switches (e.g. IF(set=[106], clr=[110]) -> REMOVE(boss),
    // or group 3 checkpoint switches removed when LEAVE_GROUP enters group 4) so turn/area triggers that expire
    // those switches are generically recognized in the forward model!
    const victorySwitchClearFlags = new Set<number>();
    const expiringVictorySwitchRecs = new Set<typeof recs[number]>();
    let hasGroupVictorySwitches = false;
    for (const r of recs) {
      if (r.trigger !== 6) continue;
      if (r.p1 !== 0x400 && !ourOfficers.has(r.p1)) continue;
      const ownSet = new Set<number>();
      const clearGuards: number[] = [];
      const rawAll: Command[] = [];
      let pc = r.code;
      for (let step = 0; step < 128; step++) {
        const c = stage.commands.get(pc);
        if (!c) break;
        pc += c.size;
        if (c.name === 'END') break;
        if (c.name === 'IF') {
          for (const cf of c.clear) clearGuards.push(cf);
        } else {
          if (c.name === 'SET_FLAG' && c.clear === 0) ownSet.add(c.flag);
          rawAll.push(c);
        }
      }
      if (ownSet.size === 0) continue;
      if (rawAll.some((c) => c.name === 'ADD_ITEM' || c.name === 'GAME_OVER' || c.name === 'PLACE' || c.name === 'REINFORCE' || c.name === 'BATTLE_UNITS')) {
        continue;
      }
      const sub = inspectTerminationCommands(rawAll, enemyOfficers);
      const gotoWin = peekGotoBlockTermination(stage, rawAll, enemyOfficers, flags).endsBattle;
      const leaveWin = peekLeaveGroupVictory(stage, ctx, rawAll, flags).isVictory;
      const removesCmd = inferredVictoryOfficer !== null && sub.removed.has(inferredVictoryOfficer);
      if (sub.endsBattle || gotoWin || leaveWin || removesCmd) {
        hasGroupVictorySwitches = true;
        let addedClear = false;
        for (const cf of clearGuards) {
          if (!ownSet.has(cf)) {
            victorySwitchClearFlags.add(cf);
            addedClear = true;
          }
        }
        if (addedClear) expiringVictorySwitchRecs.add(r);
      }
    }
    let leaveGroupExpiresSwitches = false;
    if (hasGroupVictorySwitches && stage && ctx) {
      const blk = stage.blocks[ctx.block];
      if (blk && blk.records.length) {
        const startIdx = ctx.group < blk.records.length ? ctx.group : 0;
        const curGroup = blk.records[startIdx].group;
        let nextIdx = startIdx;
        while (nextIdx < blk.records.length && blk.records[nextIdx].group === curGroup) nextIdx++;
        let nextHasVictorySwitch = false;
        if (nextIdx < blk.records.length) {
          const nextGroup = blk.records[nextIdx].group;
          for (let i = nextIdx; i < blk.records.length && blk.records[i].group === nextGroup; i++) {
            const nr = blk.records[i];
            if (nr.trigger !== 6) continue;
            const nCmds = walkReachableCommands(stage, nr.code, flags);
            const sub = inspectTerminationCommands(nCmds, enemyOfficers);
            if (sub.endsBattle || (inferredVictoryOfficer !== null && sub.removed.has(inferredVictoryOfficer))) {
              nextHasVictorySwitch = true;
              break;
            }
          }
        }
        leaveGroupExpiresSwitches = !nextHasVictorySwitch;
      }
    }

    for (const r of recs) {
      const cmds = walkReachableCommands(stage, r.code, flags);
      if (!cmds.length) continue;

      // 1) Adjacency events (trigger 4: p1 = acting officer or 0x400, p2 = neighbour officer)
      if (r.trigger === 4) {
        const actorOk = r.p1 === 0x400 || ourOfficers.has(r.p1) || reserveAllyOfficers.has(r.p1);
        const enemyOnField = enemyOfficers.has(r.p2);
        const enemyInReserve = !enemyOnField && reserveEnemyOfficers.has(r.p2);
        const actorOnField = r.p1 === 0x400 || ourOfficers.has(r.p1);
        if (actorOk && (enemyOnField || enemyInReserve)) {
          const isReservedEv = enemyInReserve || !actorOnField;
          const duelCmd = cmds.find((c) => c.name === 'DUEL');
          if (duelCmd && duelCmd.name === 'DUEL') {
            const key = `${r.p1}:${r.p2}`;
            if (!seenDuels.has(key)) {
              seenDuels.add(key);
              const givesItem = cmds.some((c) => c.name === 'ADD_ITEM');
              const defeatsEnemy = cmds.some(
                (c) => (c.name === 'REMOVE' && c.officer === r.p2) || c.name === 'BATTLE_END',
              );
              const term = analyzeEventTermination(cmds, r.p2, commanderOfficer, allEnemyOfficers, recs, stage, ctx, flags);
              const entry: DuelOpportunity = {
                actorOfficer: r.p1,
                enemyOfficer: r.p2,
                givesItem,
                defeatsEnemy,
                endsBattle: term.endsBattle,
                removesCount: term.removesCount,
                ...(term.routsOfficers.length ? { routsOfficers: term.routsOfficers } : {}),
                ...(term.unlocksMap ? { unlocksMap: true } : {}),
                ...(term.mapChips.length ? { mapChips: term.mapChips } : {}),
              };
              if (isReservedEv) reserveDuels.push(entry);
              else duels.push(entry);
            }
          } else {
            // Non-duel beneficial adjacency events: defection/recruit, enemy leaves, enemy halved, free item, MAP_CHIP unlock, or instant battle victory!
            const term = analyzeEventTermination(cmds, r.p2, commanderOfficer, allEnemyOfficers, recs, stage, ctx, flags);
            const kind: AdjacencyEvent['kind'] | null = cmds.some((c) => c.name === 'UNIT_FORCE' && c.officer === r.p2)
              ? 'defect'
              : cmds.some((c) => c.name === 'REMOVE' && c.officer === r.p2)
                ? 'remove'
                : cmds.some((c) => c.name === 'HALVE' && c.a !== 0)
                  ? 'halve'
                  : cmds.some((c) => c.name === 'ADD_ITEM')
                    ? 'item'
                    : term.unlocksMap
                      ? 'unlock'
                      : term.endsBattle
                        ? 'victory'
                        : null;
            if (kind) {
              const key = `${r.p1}:${r.p2}:${kind}`;
              if (!seenAdj.has(key)) {
                seenAdj.add(key);
                const entry: AdjacencyEvent = {
                  actorOfficer: r.p1,
                  enemyOfficer: r.p2,
                  kind,
                  endsBattle: term.endsBattle,
                  removesCount: term.removesCount,
                  ...(term.routsOfficers.length ? { routsOfficers: term.routsOfficers } : {}),
                  ...(term.unlocksMap ? { unlocksMap: true } : {}),
                  ...(term.mapChips.length ? { mapChips: term.mapChips } : {}),
                };
                if (isReservedEv) reserveAdjEvents.push(entry);
                else adjEvents.push(entry);
              }
            }
          }
        }
      }

      const endIdx = cmds.findIndex((c) => c.name === 'BATTLE_END');
      const hasGameOver = cmds.some((c) => c.name === 'GAME_OVER');
      const directVictory = endIdx >= 0 && cmds[endIdx + 1]?.name !== 'GAME_OVER' && !hasGameOver;
      const leaveRes = !directVictory ? peekLeaveGroupVictory(stage, ctx, cmds, flags) : { isVictory: false, bonusExp: 0 };
      const isVictory = directVictory || leaveRes.isVictory;

      // 2) Turn-based (trigger 9, p1 = 1-based battle turn) or defeat/area-triggered enemy reinforcements, wakeups, HALVE & switch expiry
      const leaveExtraCmds = !isVictory && !hasGameOver ? peekLeaveGroupCommands(stage, ctx, cmds, flags) : [];
      const effCmds = leaveExtraCmds.length > 0 ? [...cmds, ...leaveExtraCmds] : cmds;
      const { count: enemySpawns, spawnCoords, spawnOfficers, wakeups } = extractEnemySpawns(
        effCmds,
        excludedAllyOfficers,
        reserveCoords,
        reserveAllyOfficers,
      );
      let halvePlayerHp = 0;
      let halvePlayerMorale = 0;
      let halveEnemyHp = 0;
      let halveEnemyMorale = 0;
      const leavesGroup = cmds.some((c) => c.name === 'LEAVE_GROUP');
      let expiresVictorySwitches = leaveGroupExpiresSwitches && leavesGroup;
      for (const c of effCmds) {
        if (c.name === 'HALVE') {
          if (c.a === 0) {
            if (c.b === 0) halvePlayerMorale++;
            else halvePlayerHp++;
          } else {
            if (c.b === 0) halveEnemyMorale++;
            else halveEnemyHp++;
          }
        } else if (c.name === 'SET_FLAG' && c.clear === 0 && victorySwitchClearFlags.has(c.flag)) {
          expiresVictorySwitches = true;
        }
      }
      const hasScriptEffect =
        halvePlayerHp > 0 || halvePlayerMorale > 0 || halveEnemyHp > 0 || halveEnemyMorale > 0 || expiresVictorySwitches;
      const effectPatch = {
        ...(halvePlayerHp > 0 ? { halvePlayerHp } : {}),
        ...(halvePlayerMorale > 0 ? { halvePlayerMorale } : {}),
        ...(halveEnemyHp > 0 ? { halveEnemyHp } : {}),
        ...(halveEnemyMorale > 0 ? { halveEnemyMorale } : {}),
        ...(expiresVictorySwitches ? { expiresVictorySwitches: true } : {}),
        ...(leavesGroup ? { leavesGroup: true } : {}),
      };
      const currentTurn1Based = s.turn + 1;
      if ((enemySpawns > 0 || spawnOfficers.length > 0 || wakeups.length > 0 || hasScriptEffect) && !isVictory && !hasGameOver) {
        if (r.trigger === 9 && r.p1 > currentTurn1Based) {
          const key = `turn:${r.p1}`;
          if (!seenAmbushes.has(key)) {
            seenAmbushes.add(key);
            ambushes.push({
              kind: 'turn',
              officer: -1,
              x1: 0,
              y1: 0,
              x2: 0,
              y2: 0,
              turn: r.p1,
              spawnCount: enemySpawns,
              ...(spawnCoords.length > 0 ? { spawnCoords } : {}),
              ...(spawnOfficers.length > 0 ? { spawnOfficers } : {}),
              ...(wakeups.length > 0 ? { wakeups } : {}),
              ...effectPatch,
            });
          }
        } else if (r.trigger === 12 && enemyOfficers.has(r.p1)) {
          const key = `defeat:${r.p1}`;
          if (!seenAmbushes.has(key)) {
            seenAmbushes.add(key);
            ambushes.push({
              kind: 'defeat',
              officer: r.p1,
              x1: 0,
              y1: 0,
              x2: 0,
              y2: 0,
              turn: 0,
              spawnCount: enemySpawns,
              ...(spawnCoords.length > 0 ? { spawnCoords } : {}),
              ...(spawnOfficers.length > 0 ? { spawnOfficers } : {}),
              ...(wakeups.length > 0 ? { wakeups } : {}),
              ...effectPatch,
            });
          }
        } else if ((r.trigger === 6 || r.trigger === 11) && !cmds.some((c) => c.name === 'MAP_CHIP')) {
          const actorOk = r.p1 === 0x400 || ourOfficers.has(r.p1);
          if (actorOk) {
            const x1 = (r.p2 >> 8) & 0xff;
            const y1 = r.p2 & 0xff;
            const x2 = r.trigger === 11 ? (r.p3 >> 8) & 0xff : x1;
            const y2 = r.trigger === 11 ? r.p3 & 0xff : y1;
            const ax1 = Math.min(x1, x2);
            const ay1 = Math.min(y1, y2);
            const ax2 = Math.max(x1, x2);
            const ay2 = Math.max(y1, y2);
            const key = `area:${r.p1}:${ax1},${ay1},${ax2},${ay2}`;
            if (!seenAmbushes.has(key)) {
              seenAmbushes.add(key);
              ambushes.push({
                kind: 'area',
                officer: r.p1,
                x1: ax1,
                y1: ay1,
                x2: ax2,
                y2: ay2,
                turn: 0,
                spawnCount: enemySpawns,
                ...(spawnCoords.length > 0 ? { spawnCoords } : {}),
                ...(spawnOfficers.length > 0 ? { spawnOfficers } : {}),
                ...(wakeups.length > 0 ? { wakeups } : {}),
                ...effectPatch,
              });
            }
          }
        }
      }

      // 2b) Turn-based scripted GAME_OVER deadline (e.g. fire spreads on turn 28)
      if (r.trigger === 9 && r.p1 > 0 && hasGameOver) {
        scriptDeadline = scriptDeadline === undefined ? r.p1 : Math.min(scriptDeadline, r.p1);
      }
      // 2c) Turn-based scripted survive-to-turn auto-victory (trigger 9 -> BATTLE_END without GAME_OVER)
      if (r.trigger === 9 && r.p1 > 0 && isVictory && !hasGameOver) {
        surviveVictoryTurn = surviveVictoryTurn === undefined ? r.p1 : Math.min(surviveVictoryTurn, r.p1);
      }

      // 3) Collectible treasure / hidden item cells (unitAt / unitInArea -> ADD_ITEM without ending battle)
      //    and MAP_CHIP switch cells (unitAt / unitInArea -> lowering a drawbridge or opening a gate)
      if ((r.trigger === 6 || r.trigger === 11) && !isVictory && !hasGameOver) {
        const actorOk = r.p1 === 0x400 || ourOfficers.has(r.p1);
        const itemIds = cmds.filter((c): c is Extract<Command, { name: 'ADD_ITEM' }> => c.name === 'ADD_ITEM').map((c) => c.item);
        const goldAmount = cmds
          .filter((c): c is Extract<Command, { name: 'DATA' }> => c.name === 'DATA' && c.kind === 2 && c.value > 0)
          .reduce((acc, c) => acc + c.value, 0);
        const x1 = (r.p2 >> 8) & 0xff;
        const y1 = r.p2 & 0xff;
        const x2 = r.trigger === 11 ? (r.p3 >> 8) & 0xff : x1;
        const y2 = r.trigger === 11 ? r.p3 & 0xff : y1;
        const tx1 = Math.min(x1, x2);
        const ty1 = Math.min(y1, y2);
        const tx2 = Math.max(x1, x2);
        const ty2 = Math.max(y1, y2);
        if (actorOk && (itemIds.length > 0 || (goldAmount > 0 && enemySpawns === 0))) {
          const key = `${r.p1}:${tx1},${ty1},${tx2},${ty2}`;
          if (!seenTreasures.has(key)) {
            seenTreasures.add(key);
            treasures.push({ officer: r.p1, x1: tx1, y1: ty1, x2: tx2, y2: ty2, itemIds, ...(goldAmount > 0 ? { goldAmount } : {}) });
          }
        }
        if (actorOk && cmds.some((c) => c.name === 'MAP_CHIP')) {
          const key = `${r.p1}:${tx1},${ty1},${tx2},${ty2}`;
          if (!seenSwitches.has(key)) {
            seenSwitches.add(key);
            const mapChips = cmds
              .filter((c): c is Extract<Command, { name: 'MAP_CHIP' }> => c.name === 'MAP_CHIP')
              .map(decodeMapChipCmd);
            mapSwitches.push({
              officer: r.p1,
              x1: tx1,
              y1: ty1,
              x2: tx2,
              y2: ty2,
              mapChips,
              ...(enemySpawns > 0 ? { spawnCount: enemySpawns } : {}),
              ...(enemySpawns > 0 && spawnCoords.length > 0 ? { spawnCoords } : {}),
              ...(spawnOfficers.length > 0 ? { spawnOfficers } : {}),
            });
          }
        } else if (
          r.trigger === 6 &&
          actorOk &&
          itemIds.length === 0 &&
          cmds.some((c) => c.name === 'SET_FLAG' && c.clear === 0) &&
          !cmds.some((c) => c.name === 'PLACE' || c.name === 'REINFORCE' || c.name === 'BATTLE_UNITS')
        ) {
          // Flag-chained multi-checkpoint victory objective: IF(/f_self) SET_FLAG(f_self) IF(siblings/) -> BATTLE_END / GOTO_BLOCK(win) / REMOVE(commander)
          const rawAll: Command[] = [];
          let pc = r.code;
          for (let step = 0; step < 128; step++) {
            const c = stage.commands.get(pc);
            if (!c) break;
            pc += c.size;
            if (c.name === 'END') break;
            if (c.name !== 'IF') rawAll.push(c);
          }
          const hasBad = rawAll.some((c) => c.name === 'GAME_OVER' || c.name === 'PLACE' || c.name === 'REINFORCE' || c.name === 'BATTLE_UNITS');
          if (!hasBad) {
            const sub = inspectTerminationCommands(rawAll, enemyOfficers);
            const gotoWin = peekGotoBlockTermination(stage, rawAll, enemyOfficers, flags).endsBattle;
            const leaveWin = peekLeaveGroupVictory(stage, ctx, rawAll, flags).isVictory;
            const removesCmd = inferredVictoryOfficer !== null && sub.removed.has(inferredVictoryOfficer);
            if (sub.endsBattle || gotoWin || leaveWin || removesCmd) {
              const key = `${r.p1}:${tx1},${ty1},${tx2},${ty2}`;
              if (!seenSwitches.has(key)) {
                seenSwitches.add(key);
                mapSwitches.push({ officer: r.p1, x1: tx1, y1: ty1, x2: tx2, y2: ty2, endsBattle: true });
              }
            }
          }
        }
      }

      // 4) Victory routes (BATTLE_END without GAME_OVER, including LEAVE_GROUP -> next-group BATTLE_END)
      if (!isVictory) continue;

      const bonusExp =
        cmds.reduce((acc, c) => (c.name === 'DATA' && c.kind === 4 ? acc + c.value : acc), 0) + leaveRes.bonusExp;

      if (r.trigger === 7 || (r.trigger === 12 && inferredVictoryOfficer !== null && r.p1 === inferredVictoryOfficer)) {
        hasTargetDefeatedVictory = true;
        if (bonusExp > combatVictoryBonusExp) combatVictoryBonusExp = bonusExp;
      } else if (r.trigger === 6 && (r.p1 === 0x400 || ourOfficers.has(r.p1))) {
        const x = (r.p2 >> 8) & 0xff;
        const y = r.p2 & 0xff;
        if (expiringVictorySwitchRecs.has(r)) {
          const key = `${r.p1}:${x},${y},${x},${y}`;
          if (!seenSwitches.has(key)) {
            seenSwitches.add(key);
            mapSwitches.push({ officer: r.p1, x1: x, y1: y, x2: x, y2: y, endsBattle: true });
          }
        } else {
          exits.push({ officer: r.p1, x1: x, y1: y, x2: x, y2: y, teamBonusExp: bonusExp });
        }
      } else if (r.trigger === 6 && allAllyOfficers.has(r.p1) && !ourOfficers.has(r.p1)) {
        const x = (r.p2 >> 8) & 0xff;
        const y = r.p2 & 0xff;
        npcExits.push({ officer: r.p1, x1: x, y1: y, x2: x, y2: y, teamBonusExp: bonusExp });
      } else if (r.trigger === 11 && (r.p1 === 0x400 || ourOfficers.has(r.p1))) {
        const x1 = (r.p2 >> 8) & 0xff;
        const y1 = r.p2 & 0xff;
        const x2 = (r.p3 >> 8) & 0xff;
        const y2 = r.p3 & 0xff;
        exits.push({
          officer: r.p1,
          x1: Math.min(x1, x2),
          y1: Math.min(y1, y2),
          x2: Math.max(x1, x2),
          y2: Math.max(y1, y2),
          teamBonusExp: bonusExp,
        });
      } else if (r.trigger === 11 && allAllyOfficers.has(r.p1) && !ourOfficers.has(r.p1)) {
        const x1 = (r.p2 >> 8) & 0xff;
        const y1 = r.p2 & 0xff;
        const x2 = (r.p3 >> 8) & 0xff;
        const y2 = r.p3 & 0xff;
        npcExits.push({
          officer: r.p1,
          x1: Math.min(x1, x2),
          y1: Math.min(y1, y2),
          x2: Math.max(x1, x2),
          y2: Math.max(y1, y2),
          teamBonusExp: bonusExp,
        });
      }
    }
  }

  const hasCombatVictory = hasTargetDefeatedVictory || inferredVictoryOfficer !== null || exits.length === 0;
  const preferredVictory: 'combat-team-exp' | 'exit' = hasCombatVictory ? 'combat-team-exp' : 'exit';

  return {
    duels,
    ...(reserveDuels.length ? { reserveDuels } : {}),
    victoryOfficer: inferredVictoryOfficer,
    defeatOfficer,
    combatVictoryBonusExp,
    hasCombatVictory,
    ...(routVictoryOnly ? { routVictoryOnly: true } : {}),
    exits,
    ...(npcExits.length ? { npcExits } : {}),
    ...(surviveVictoryTurn !== undefined ? { surviveVictoryTurn } : {}),
    preferredVictory,
    treasures,
    adjEvents,
    ...(reserveAdjEvents.length ? { reserveAdjEvents } : {}),
    ambushes,
    ...(mapSwitches.length ? { mapSwitches } : {}),
    ...(scriptDeadline !== undefined ? { scriptDeadline } : {}),
  };
}

/** True when unit `(x, y)` sits inside an active MAP_CHIP switch cell for that unit's officer ID. */
export function isInMapSwitchZone(intel: StageIntel | null | undefined, officer: number, x: number, y: number): boolean {
  if (!intel?.mapSwitches?.length) return false;
  return intel.mapSwitches.some(
    (sw) => (sw.officer === officer || sw.officer === 0x400) && x >= sw.x1 && x <= sw.x2 && y >= sw.y1 && y <= sw.y2,
  );
}

/** True when unit `(x, y)` sits inside an active exit victory zone for that unit's officer ID. */
export function isInExitZone(intel: StageIntel | null | undefined, officer: number, x: number, y: number): boolean {
  if (!intel || !intel.exits.length) return false;
  return intel.exits.some(
    (ex) => (ex.officer === officer || ex.officer === 0x400) && x >= ex.x1 && x <= ex.x2 && y >= ex.y1 && y <= ex.y2,
  );
}

/** True when unit `(x, y)` sits inside an active collectible treasure zone for that unit's officer ID. */
export function isInTreasureZone(intel: StageIntel | null | undefined, officer: number, x: number, y: number): boolean {
  if (!intel?.treasures?.length) return false;
  return intel.treasures.some(
    (tr) => (tr.officer === officer || tr.officer === 0x400) && x >= tr.x1 && x <= tr.x2 && y >= tr.y1 && y <= tr.y2,
  );
}

/** True when unit `(x, y)` crosses an active area-triggered enemy ambush line. */
export function isInAmbushZone(intel: StageIntel | null | undefined, officer: number, x: number, y: number): boolean {
  if (!intel?.ambushes?.length) return false;
  return intel.ambushes.some(
    (am) =>
      am.kind === 'area' &&
      (am.officer === officer || am.officer === 0x400) &&
      x >= am.x1 &&
      x <= am.x2 &&
      y >= am.y1 &&
      y <= am.y2,
  );
}

/**
 * Returns an upcoming turn-based enemy reinforcement within `windowTurns` turns, or null.
 * `currentTurn` is 0-based (`BattleState.turn`), while `AmbushWarning.turn` (`trigger 9 p1`) is 1-based.
 */
export function hasImminentTurnAmbush(
  intel: StageIntel | null | undefined,
  currentTurn: number,
  windowTurns = 5,
): AmbushWarning | null {
  if (!intel?.ambushes?.length) return null;
  const cur1Based = currentTurn + 1;
  let soonest: AmbushWarning | null = null;
  for (const am of intel.ambushes) {
    if (am.kind !== 'turn') continue;
    if (am.turn > cur1Based && am.turn <= cur1Based + windowTurns) {
      if (!soonest || am.turn < soonest.turn) soonest = am;
    }
  }
  return soonest;
}

/** True if triggering this duel/adjacency event ends the battle, targets the victory commander, or routs 2+ enemies. */
export function isBattleEndingEvent(
  ev: { enemyOfficer: number; endsBattle?: boolean; removesCount?: number; routsOfficers?: number[]; unlocksMap?: boolean },
  s: BattleState,
  victorySlot: number = ENEMY_COMMANDER,
): boolean {
  if (ev.endsBattle) return true;
  const cmd = victorySlot < 45 ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  if (cmd && cmd.officer === ev.enemyOfficer) return true;
  if (ev.unlocksMap) return false;
  if (ev.routsOfficers && ev.routsOfficers.length > 0) {
    return Boolean(cmd && ev.routsOfficers.includes(cmd.officer));
  }
  return (ev.removesCount ?? 0) >= 2;
}

/**
 * True when an active duel or adjacency event should be DEFERRED to maximize team EXP:
 * 1) The event ends the battle / defeats the enemy commander while other enemies are still alive (`farming && !inFinish`).
 * 2) A non-ending multi-rout sub-event has additional officers in `routsOfficers` still alive on the field —
 *    once those specific routed wingmen are cleared, the sub-duel immediately unlocks!
 * 3) The rival is a sleeping garrison unit inside a guarded pack (>=2 other enemies within dist 3) while mobile foes fight (`isolateSleeping`).
 * Map-unlocking events (`unlocksMap`, e.g. lowering a drawbridge via MAP_CHIP) are NEVER deferred unless they directly end the battle.
 */
/** True when our squad is severely outnumbered so battle-ending events rescue the stage immediately instead of deferring. */
export function isSevereCombatCrisis(allyCount: number, enemyCount: number): boolean {
  return (
    (allyCount <= 1 && enemyCount >= 3) ||
    (allyCount <= 2 && enemyCount >= 5) ||
    (allyCount <= 3 && enemyCount >= 10) ||
    (enemyCount >= 18 && enemyCount >= allyCount * 4)
  );
}

export function isEventDeferred(
  ev: { enemyOfficer: number; endsBattle?: boolean; removesCount?: number; routsOfficers?: number[]; unlocksMap?: boolean },
  s: BattleState,
  victorySlot: number,
  inFinish: boolean,
  farming: boolean,
  isolateSleeping = false,
): boolean {
  if (inFinish || !farming || isSevereCombatCrisis(s.ours.length, s.enemies.length)) return false;
  const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
  if (!rival) return false;
  const otherEnemies = s.enemies.filter((e) => e.slot !== rival.slot);
  if (otherEnemies.length > 0 && isBattleEndingEvent(ev, s, victorySlot)) {
    return true;
  }
  if (ev.unlocksMap) return false;
  if (ev.routsOfficers && ev.routsOfficers.length > 0) {
    const aliveRouted = ev.routsOfficers.some((off) => s.enemies.some((e) => e.officer === off));
    if (aliveRouted) return true;
  }
  if (isolateSleeping && isSleepingEnemy(rival)) {
    const nearbyGuards = otherEnemies.filter(
      (e) => Math.abs(e.x - rival.x) + Math.abs(e.y - rival.y) <= 3,
    ).length;
    if (nearbyGuards >= 2) return true;
  }
  return false;
}

/** Concise Korean summary lines for the live battle log. */
export function describeStageIntel(intel: StageIntel | null | undefined, s: BattleState): string[] {
  if (!intel) return [];
  const lines: string[] = [];
  const nameOf = (offId: number) => {
    if (offId === 0x400) return '아군 누구든';
    for (const u of s.bySlot.values()) if (u.officer === offId) return u.name || `장수#${offId}`;
    return `장수#${offId}`;
  };
  const victorySlot = intel.routVictoryOnly
    ? 0xff
    : intel.victoryOfficer !== null
      ? (s.enemies.find((e) => e.officer === intel.victoryOfficer)?.slot ?? ENEMY_COMMANDER)
      : ENEMY_COMMANDER;
  const otherEnemyCount = (enemyOfficer: number) => s.enemies.filter((e) => e.officer !== enemyOfficer).length;
  for (const d of intel.duels) {
    const ends = isBattleEndingEvent(d, s, victorySlot);
    const note =
      ends && otherEnemyCount(d.enemyOfficer) > 0
        ? '적 소탕 후 마무리 일기토 예약'
        : d.unlocksMap
          ? '지형·적교 개방 일기토 우선'
          : '접근·유도 우선';
    lines.push(`일기토 감지: ${nameOf(d.actorOfficer)} ↔ ${nameOf(d.enemyOfficer)} (${note})`);
  }
  for (const ev of intel.adjEvents ?? []) {
    const label =
      ev.kind === 'defect'
        ? '아군 전향'
        : ev.kind === 'remove'
          ? '즉시 퇴각'
          : ev.kind === 'halve'
            ? '적군 반감'
            : ev.kind === 'unlock'
              ? '지형·적교 개방'
              : ev.kind === 'victory'
                ? '즉시 승리'
                : '아이템';
    const ends = isBattleEndingEvent(ev, s, victorySlot);
    const tail = ends && otherEnemyCount(ev.enemyOfficer) > 0 ? ' [적 소탕 후 마무리]' : '';
    lines.push(`특수 인접 이벤트(${label}): ${nameOf(ev.actorOfficer)} ↔ ${nameOf(ev.enemyOfficer)}${tail}`);
  }
  for (const tr of intel.treasures ?? []) {
    lines.push(`보물/아이템 감지: (${tr.x1},${tr.y1}) [${nameOf(tr.officer)}, 도구 ${tr.itemIds.length}개]`);
  }
  const cur1Based = s.turn + 1;
  for (const am of intel.ambushes ?? []) {
    const wakeN = am.wakeups?.length ?? 0;
    const desc =
      am.spawnCount > 0 && wakeN > 0
        ? `적 증원 ${am.spawnCount}·각성 ${wakeN}부대`
        : am.spawnCount > 0
          ? `적 증원 ~${am.spawnCount}부대`
          : `적 거점 각성 ${wakeN}부대`;
    if (am.kind === 'area') {
      const label = am.spawnCount > 0 ? '매복 구역 경보' : '거점 각성 구역 경보';
      lines.push(`${label}: (${am.x1},${am.y1})~(${am.x2},${am.y2}) 진입 시 ${desc}`);
    } else if (am.kind === 'turn' && am.turn > cur1Based && am.turn <= cur1Based + 5) {
      const label = am.spawnCount > 0 ? '적 증원 예고' : '적 거점 각성 예고';
      lines.push(`${label}: ${am.turn}턴 ${desc}`);
    }
  }
  if (intel.surviveVictoryTurn !== undefined && intel.surviveVictoryTurn > cur1Based) {
    lines.push(`생존 승리 조건: ${intel.surviveVictoryTurn}턴까지 생존 시 자동 승리`);
  }
  const fmtExit = (ex: ExitObjective) =>
    ex.x1 === ex.x2 && ex.y1 === ex.y2 ? `(${ex.x1},${ex.y1})` : `(${ex.x1},${ex.y1})~(${ex.x2},${ex.y2})`;
  if (intel.exits.length > 0 && intel.hasCombatVictory) {
    const label = intel.exits.map(fmtExit).join('/');
    lines.push(
      `복수 승리조건: 조기 탈출${label} 회피 → 전원 생존·적 소탕·팀 경험치(+${intel.combatVictoryBonusExp || '승리보너스'}) 우선`,
    );
  } else if (intel.exits.length > 0 && !intel.hasCombatVictory) {
    const ex = intel.exits[0];
    const label = intel.exits.map(fmtExit).join('/');
    lines.push(`탈출 승리 스테이지: ${nameOf(ex.officer)} → ${label} 호위 돌파`);
  }
  for (const sw of intel.mapSwitches ?? []) {
    const pos = sw.x1 === sw.x2 && sw.y1 === sw.y2 ? `(${sw.x1},${sw.y1})` : `(${sw.x1},${sw.y1})~(${sw.x2},${sw.y2})`;
    lines.push(`지형·적교 개방 지점 감지: ${pos} [${nameOf(sw.officer)}]`);
  }
  if (intel.scriptDeadline !== undefined && intel.scriptDeadline > 0) {
    lines.push(`특수 턴 제한 경보: ${intel.scriptDeadline}턴 이전 결착 필요`);
  }
  if (intel.defeatOfficer !== null && intel.defeatOfficer !== 0) {
    const vip = [...s.bySlot.values()].find((u) => u.officer === intel.defeatOfficer);
    if (vip) lines.push(`패배 조건 보호 대상: ${vip.name} (절대 생존)`);
  }
  return lines;
}
