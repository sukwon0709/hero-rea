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
import type { BattleState, ScriptContextInfo } from './commander';

export interface DuelOpportunity {
  /** Acting player officer ID required (or 0x400 = any player officer). */
  actorOfficer: number;
  /** Adjacent enemy officer ID required. */
  enemyOfficer: number;
  /** True if the event removes/defeats the enemy or awards an item. */
  givesItem: boolean;
  defeatsEnemy: boolean;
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

export interface StageIntel {
  /** Active, not-yet-triggered duels where both participants are currently on the field. */
  duels: DuelOpportunity[];
  /** Victory target officer ID (from DS:0xd4dc+0x3be when victoryEnabled), or null. */
  victoryOfficer: number | null;
  /** Defeat-trigger protected officer ID (from DS:0xd4dc+0x3c2 when defeatEnabled), or null. */
  defeatOfficer: number | null;
  /** Team bonus EXP from DATA kind=4 in combat victory event (trigger 7 / victoryOfficer defeat). */
  combatVictoryBonusExp: number;
  /** True if defeating the enemy commander / eliminating all enemies wins the stage. */
  hasCombatVictory: boolean;
  /** Active position/area victory exits (unitAt / unitInArea -> BATTLE_END without GAME_OVER). */
  exits: ExitObjective[];
  /** Preferred victory strategy: 'combat-team-exp' (avoid premature exit) or 'exit' (escape-only stage). */
  preferredVictory: 'combat-team-exp' | 'exit';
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

/**
 * Analyzes the active battle's script context + stage data to discover active duels,
 * all victory routes (combat vs position/area exits), team bonus EXP, and protected VIPs.
 */
export function analyzeStageIntel(s: BattleState, stage?: Stage | null): StageIntel | null {
  const ctx = s.scriptContext;
  if (!ctx && !stage) return null;

  const victoryOfficer = ctx?.victoryEnabled ? ctx.victoryOfficer : null;
  const defeatOfficer = ctx?.defeatEnabled ? ctx.defeatOfficer : null;
  const flags = ctx?.flags ?? new Uint8Array(32);

  const duels: DuelOpportunity[] = [];
  const exits: ExitObjective[] = [];
  let combatVictoryBonusExp = 0;
  let hasTargetDefeatedVictory = false;

  const ourOfficers = new Set(s.ours.map((u) => u.officer));
  const enemyOfficers = new Set(s.enemies.map((u) => u.officer));

  if (stage && ctx) {
    const recs = activeGroupRecords(stage, ctx);
    const seenDuels = new Set<string>();

    for (const r of recs) {
      const cmds = walkReachableCommands(stage, r.code, flags);
      if (!cmds.length) continue;

      // 1) Adjacency duels (trigger 4: p1 = acting officer or 0x400, p2 = neighbour officer)
      if (r.trigger === 4) {
        const duelCmd = cmds.find((c) => c.name === 'DUEL');
        if (duelCmd && duelCmd.name === 'DUEL') {
          const actorOk = r.p1 === 0x400 || ourOfficers.has(r.p1);
          const enemyOk = enemyOfficers.has(r.p2);
          if (actorOk && enemyOk) {
            const key = `${r.p1}:${r.p2}`;
            if (!seenDuels.has(key)) {
              seenDuels.add(key);
              const givesItem = cmds.some((c) => c.name === 'ADD_ITEM');
              const defeatsEnemy = cmds.some(
                (c) => (c.name === 'REMOVE' && c.officer === r.p2) || c.name === 'BATTLE_END',
              );
              duels.push({
                actorOfficer: r.p1,
                enemyOfficer: r.p2,
                givesItem,
                defeatsEnemy,
              });
            }
          }
        }
      }

      // Inspect victory BATTLE_END events (not followed by GAME_OVER)
      const endIdx = cmds.findIndex((c) => c.name === 'BATTLE_END');
      const isVictory = endIdx >= 0 && cmds[endIdx + 1]?.name !== 'GAME_OVER';
      if (!isVictory) continue;

      const bonusExp = cmds.reduce(
        (acc, c) => (c.name === 'DATA' && c.kind === 4 ? acc + c.value : acc),
        0,
      );

      if (r.trigger === 7 || (r.trigger === 12 && victoryOfficer !== null && r.p1 === victoryOfficer)) {
        hasTargetDefeatedVictory = true;
        if (bonusExp > combatVictoryBonusExp) combatVictoryBonusExp = bonusExp;
      } else if (r.trigger === 6) {
        // unitAt: p1 = officer (or 0x400), p2 = (y << 8) | x
        const x = r.p2 & 0xff;
        const y = (r.p2 >> 8) & 0xff;
        exits.push({ officer: r.p1, x1: x, y1: y, x2: x, y2: y, teamBonusExp: bonusExp });
      } else if (r.trigger === 11) {
        // unitInArea: p1 = officer (or 0x400), p2 = (y1 << 8) | x1, p3 = (y2 << 8) | x2
        const x1 = r.p2 & 0xff;
        const y1 = (r.p2 >> 8) & 0xff;
        const x2 = r.p3 & 0xff;
        const y2 = (r.p3 >> 8) & 0xff;
        exits.push({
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

  const hasCombatVictory = hasTargetDefeatedVictory || victoryOfficer !== null || exits.length === 0;
  // When multiple victory conditions exist (combat + exit), prefer combat-team-exp so the entire
  // surviving team collects kill EXP, duels, and the full team victory bonus instead of escaping early.
  const preferredVictory: 'combat-team-exp' | 'exit' = hasCombatVictory ? 'combat-team-exp' : 'exit';

  return {
    duels,
    victoryOfficer,
    defeatOfficer,
    combatVictoryBonusExp,
    hasCombatVictory,
    exits,
    preferredVictory,
  };
}

/** True when unit `(x, y)` sits inside an active exit victory zone for that unit's officer ID. */
export function isInExitZone(intel: StageIntel | null | undefined, officer: number, x: number, y: number): boolean {
  if (!intel || !intel.exits.length) return false;
  return intel.exits.some(
    (ex) => (ex.officer === officer || ex.officer === 0x400) && x >= ex.x1 && x <= ex.x2 && y >= ex.y1 && y <= ex.y2,
  );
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
  for (const d of intel.duels) {
    lines.push(`일기토 감지: ${nameOf(d.actorOfficer)} ↔ ${nameOf(d.enemyOfficer)} (접근·유도 우선)`);
  }
  if (intel.exits.length > 0 && intel.hasCombatVictory) {
    const ex = intel.exits[0];
    lines.push(
      `복수 승리조건: 조기 탈출(${ex.x1},${ex.y1}) 회피 → 전원 생존·적 소탕·팀 경험치(+${intel.combatVictoryBonusExp || '승리보너스'}) 우선`,
    );
  } else if (intel.exits.length > 0 && !intel.hasCombatVictory) {
    const ex = intel.exits[0];
    lines.push(`탈출 승리 스테이지: ${nameOf(ex.officer)} → (${ex.x1},${ex.y1}) 호위 돌파`);
  }
  if (intel.defeatOfficer !== null && intel.defeatOfficer !== 0) {
    const vip = [...s.bySlot.values()].find((u) => u.officer === intel.defeatOfficer);
    if (vip) lines.push(`패배 조건 보호 대상: ${vip.name} (절대 생존)`);
  }
  return lines;
}
