import { describe, expect, it } from 'vitest';
import { parseState, STATE_SIZE } from '../src/commander';
import type { Command, EventRecord, Stage } from '../src/formats/scenario';
import {
  analyzeStageIntel,
  describeStageIntel,
  hasImminentTurnAmbush,
  isEventDeferred,
  isInAmbushZone,
  isInExitZone,
  isInMapSwitchZone,
  isInTreasureZone,
} from '../src/stageintel';

function makeDumpWithContext(opts?: {
  chapter?: number;
  stage?: number;
  block?: number;
  group?: number;
  setFlags?: number[];
  victoryEnabled?: boolean;
  victoryOfficer?: number;
  defeatEnabled?: boolean;
  defeatOfficer?: number;
}) {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 3;
  const ds = file.subarray(1);
  ds[0xe194] = 14;
  ds[0xe195] = 11;
  ds[0xe196] = 2;
  ds[0xe198] = 2;
  ds[0xe199] = 20;
  ds[0x3ad5] = 0b11; // slots 0, 1 controlled

  // Live script context at DS:0xd4dc
  const ctx = 0xd4dc;
  const w16 = (off: number, v: number) => {
    ds[off] = v & 0xff;
    ds[off + 1] = (v >> 8) & 0xff;
  };
  w16(ctx + 0x00, opts?.chapter ?? 1);
  w16(ctx + 0x02, opts?.stage ?? 3);
  w16(ctx + 0x04, opts?.block ?? 0);
  w16(ctx + 0x06, opts?.group ?? 0);
  ds[ctx + 0x0b] = 0x30; // hex battle
  for (const f of opts?.setFlags ?? []) {
    ds[ctx + 0x11 + (f >> 3)] |= 0x80 >> (f & 7);
  }
  w16(ctx + 0x3bc, opts?.victoryEnabled === false ? 0 : 1);
  w16(ctx + 0x3be, opts?.victoryOfficer ?? 5);
  w16(ctx + 0x3c0, opts?.defeatEnabled === false ? 0 : 1);
  w16(ctx + 0x3c2, opts?.defeatOfficer ?? 0);

  // Slot 0: 유비 (officer 0)
  const r0 = 0xe2a2;
  ds[r0] = 0;
  ds[r0 + 3] = 2;
  ds[r0 + 4] = 5;
  ds[r0 + 5] = 0xff;
  ds[r0 + 9] = 2;
  ds[r0 + 0xb] = 7;
  ds[r0 + 0xc] = 100;
  const o0 = 0x7a94;
  ds[o0 + 0x18] = 85;
  ds[o0 + 0x19] = 75;
  ds[o0 + 0x1a] = 70;
  ds[o0 + 0x1e] = 800 & 0xff;
  ds[o0 + 0x1f] = 800 >> 8;
  ds[o0 + 0x20] = 1;
  ds[o0 + 0x21] = 12;

  // Slot 1: 관우 (officer 1)
  const r1 = 0xe2a2 + 14;
  ds[r1] = 1;
  ds[r1 + 3] = 4;
  ds[r1 + 4] = 5;
  ds[r1 + 5] = 0xff;
  ds[r1 + 9] = 2;
  ds[r1 + 0xb] = 7;
  ds[r1 + 0xc] = 100;
  const o1 = 0x7a94 + 1 * 0x2c;
  ds[o1 + 0x18] = 95;
  ds[o1 + 0x19] = 98;
  ds[o1 + 0x1a] = 78;
  ds[o1 + 0x1e] = 950 & 0xff;
  ds[o1 + 0x1f] = 950 >> 8;
  ds[o1 + 0x20] = 2;
  ds[o1 + 0x21] = 14;

  // Slot 15: 화웅 (officer 5)
  const r15 = 0xe2a2 + 15 * 14;
  ds[r15] = 5;
  ds[r15 + 3] = 9;
  ds[r15 + 4] = 5;
  ds[r15 + 5] = 0xff;
  ds[r15 + 9] = 2;
  ds[r15 + 0xb] = 1;
  ds[r15 + 0xc] = 100;
  const o5 = 0x7a94 + 5 * 0x2c;
  ds[o5 + 0x18] = 82;
  ds[o5 + 0x19] = 90;
  ds[o5 + 0x1a] = 50;
  ds[o5 + 0x1e] = 900 & 0xff;
  ds[o5 + 0x1f] = 900 >> 8;
  ds[o5 + 0x20] = 2;
  ds[o5 + 0x21] = 14;

  return file;
}

function makeStage(records: EventRecord[], commandLists: Map<number, Command[]>): Stage {
  const commands = new Map<number, Command>();
  for (const [startPc, list] of commandLists) {
    let pc = startPc;
    for (const c of list) {
      commands.set(pc, c);
      pc += c.size;
    }
  }
  return {
    chapter: 1,
    index: 3,
    data: new Uint8Array(0),
    blocks: [{ index: 0, offset: 0, records, groupStarts: [0] }],
    commands,
  };
}

describe('stageintel live script analyzer', () => {
  it('parses DS:0xd4dc live scriptContext (chapter, stage, block, group, flags, victory/defeat officers)', () => {
    const s = parseState(
      makeDumpWithContext({
        chapter: 2,
        stage: 5,
        block: 1,
        group: 4,
        setFlags: [0, 12, 255],
        victoryEnabled: true,
        victoryOfficer: 5,
        defeatEnabled: true,
        defeatOfficer: 0,
      }),
    )!;
    expect(s.scriptContext).toBeDefined();
    expect(s.scriptContext?.chapter).toBe(2);
    expect(s.scriptContext?.stage).toBe(5);
    expect(s.scriptContext?.block).toBe(1);
    expect(s.scriptContext?.group).toBe(4);
    expect(s.scriptContext?.victoryEnabled).toBe(true);
    expect(s.scriptContext?.victoryOfficer).toBe(5);
    expect(s.scriptContext?.defeatEnabled).toBe(true);
    expect(s.scriptContext?.defeatOfficer).toBe(0);
    expect((s.scriptContext!.flags[0] & 0x80) !== 0).toBe(true); // flag 0
    expect((s.scriptContext!.flags[12 >> 3] & (0x80 >> (12 & 7))) !== 0).toBe(true); // flag 12
    expect((s.scriptContext!.flags[31] & 0x01) !== 0).toBe(true); // flag 255
  });

  it('detects active IF-guarded duels and multiple victory routes (prefers combat team EXP over premature exit)', () => {
    const stage = makeStage(
      [
        // Event 0: trigger 4 (adjacent) 관우(1) <-> 화웅(5) guarded by clear flag 12
        { index: 0, trigger: 4, group: 0, resident: false, p1: 1, p2: 5, p3: 0, code: 100 },
        // Event 1: trigger 7 (combat victory) -> DATA kind=4 (+50 team EXP), BATTLE_END
        { index: 1, trigger: 7, group: 0, resident: false, p1: 5, p2: 0, p3: 0, code: 200 },
        // Event 2: trigger 6 (unitAt) 유비(0) at (12, 5) -> DATA kind=4 (+20 team EXP), BATTLE_END
        { index: 2, trigger: 6, group: 0, resident: false, p1: 0, p2: (12 << 8) | 5, p3: 0, code: 300 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x01, name: 'IF', size: 4, set: [], clear: [12], skip: 4 },
            { op: 0x32, name: 'DUEL', size: 6, a: 1, b: 5, outcome: 0 },
            { op: 0x2b, name: 'ADD_ITEM', size: 2, item: 10 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 5 },
            { op: 0x02, name: 'SET_FLAG', size: 2, flag: 12 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x0b, name: 'DATA', size: 4, kind: 4, value: 50 },
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          300,
          [
            { op: 0x0b, name: 'DATA', size: 4, kind: 4, value: 20 },
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    // Flag 12 clear -> duel is active!
    const sActive = parseState(makeDumpWithContext({ setFlags: [] }))!;
    const intel = analyzeStageIntel(sActive, stage)!;
    expect(intel.duels).toEqual([
      { actorOfficer: 1, enemyOfficer: 5, givesItem: true, defeatsEnemy: true, endsBattle: true, removesCount: 1 },
    ]);
    expect(intel.hasCombatVictory).toBe(true);
    expect(intel.combatVictoryBonusExp).toBe(50);
    expect(intel.exits).toEqual([{ officer: 0, x1: 12, y1: 5, x2: 12, y2: 5, teamBonusExp: 20 }]);
    expect(intel.preferredVictory).toBe('combat-team-exp');
    expect(isInExitZone(intel, 0, 12, 5)).toBe(true);
    expect(isInExitZone(intel, 1, 12, 5)).toBe(false);
    expect(describeStageIntel(intel, sActive).join('\n')).toContain('일기토');

    // Flag 12 already set -> duel was already triggered and must be filtered out!
    const sDone = parseState(makeDumpWithContext({ setFlags: [12] }))!;
    const intelDone = analyzeStageIntel(sDone, stage)!;
    expect(intelDone.duels).toEqual([]);
  });

  it('switches to escape victory mode on escape-only stages (trigger 11 unitInArea)', () => {
    const stage = makeStage(
      [
        {
          index: 0,
          trigger: 11,
          group: 0,
          resident: false,
          p1: 0,
          p2: (10 << 8) | 2,
          p3: (13 << 8) | 4,
          code: 100,
        },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x0b, name: 'DATA', size: 4, kind: 4, value: 40 },
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const sEscape = parseState(makeDumpWithContext({ victoryEnabled: false }))!;
    const intel = analyzeStageIntel(sEscape, stage)!;
    expect(intel.hasCombatVictory).toBe(false);
    expect(intel.preferredVictory).toBe('exit');
    expect(intel.exits).toEqual([{ officer: 0, x1: 10, y1: 2, x2: 13, y2: 4, teamBonusExp: 40 }]);
    expect(isInExitZone(intel, 0, 11, 3)).toBe(true);
    expect(isInExitZone(intel, 0, 9, 3)).toBe(false);
  });

  it('extracts treasures (ADD_ITEM), non-duel adjacency events (UNIT_FORCE/HALVE), and ambush/reinforcement warnings', () => {
    const stage = makeStage(
      [
        // Event 0: trigger 6 (unitAt) any player (0x400) at (3, 7) -> ADD_ITEM(0x20) (non-victory treasure!)
        { index: 0, trigger: 6, group: 0, resident: false, p1: 0x400, p2: (3 << 8) | 7, p3: 0, code: 100 },
        // Event 1: trigger 4 (adjacent) 유비(0) <-> 화웅(5) -> UNIT_FORCE (persuasion/defection!)
        { index: 1, trigger: 4, group: 0, resident: false, p1: 0, p2: 5, p3: 0, code: 200 },
        // Event 2: trigger 11 (unitInArea) any player in (8,2)-(12,6) -> REINFORCE (area ambush!)
        { index: 2, trigger: 11, group: 0, resident: false, p1: 0x400, p2: (8 << 8) | 2, p3: (12 << 8) | 6, code: 300 },
        // Event 3: trigger 9 (turn 5) -> REINFORCE (turn reinforcement!)
        { index: 3, trigger: 9, group: 0, resident: false, p1: 5, p2: 0, p3: 0, code: 400 },
        // Event 4: trigger 11 (unitInArea) any player in (14,10)-(22,16) -> SET_AI aggressive (wakes sleeping garrison!)
        { index: 4, trigger: 11, group: 0, resident: false, p1: 0x400, p2: (14 << 8) | 10, p3: (22 << 8) | 16, code: 500 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x2b, name: 'ADD_ITEM', size: 2, item: 0x20 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x1a, name: 'UNIT_FORCE', size: 3, officer: 5, force: 0 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          300,
          [
            { op: 0x22, name: 'REINFORCE', size: 7, officer: 20, x: 10, y: 4, facing: 0, mode: 1 } as unknown as Command,
            { op: 0x22, name: 'REINFORCE', size: 7, officer: 21, x: 11, y: 4, facing: 0, mode: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          400,
          [
            { op: 0x22, name: 'REINFORCE', size: 7, officer: 22, x: 12, y: 5, facing: 0, mode: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          500,
          [
            { op: 0x1c, name: 'SET_AI', size: 6, officer: 30, algo: 1, a: 0, b: 0 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const s = parseState(makeDumpWithContext())!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.treasures).toEqual([{ officer: 0x400, x1: 3, y1: 7, x2: 3, y2: 7, itemIds: [0x20] }]);
    expect(intel.adjEvents).toEqual([
      { actorOfficer: 0, enemyOfficer: 5, kind: 'defect', endsBattle: true, removesCount: 1 },
    ]);
    expect(intel.ambushes).toHaveLength(3);
    expect(intel.ambushes?.some((a) => a.kind === 'area' && a.spawnCount === 2)).toBe(true);
    expect(intel.ambushes?.some((a) => a.kind === 'area' && a.x1 === 14 && a.y1 === 10)).toBe(true);
    expect(intel.ambushes?.some((a) => a.kind === 'turn' && a.turn === 5)).toBe(true);
    expect(isInTreasureZone(intel, 0, 3, 7)).toBe(true);
    expect(isInTreasureZone(intel, 0, 4, 7)).toBe(false);
    expect(isInAmbushZone(intel, 0, 9, 4)).toBe(true);
    expect(isInAmbushZone(intel, 0, 18, 12)).toBe(true);
    expect(isInAmbushZone(intel, 0, 2, 2)).toBe(false);
    const desc = describeStageIntel(intel, s).join('\n');
    expect(desc).toContain('보물');
    expect(desc).toContain('특수 인접');
    expect(desc).toContain('매복');
    expect(desc).toContain('적 증원 예고');
  });

  it('detects chained trigger-12 battle ends and multi-enemy routs (removesCount >= 2) and defers them until sweep', () => {
    const stage = makeStage(
      [
        // Event 0: trigger 4 adjacent 관우(1) <-> 부장(6) -> DUEL + REMOVE(6) + REMOVE(7) (multi-rout!)
        { index: 0, trigger: 4, group: 0, resident: false, p1: 1, p2: 6, p3: 0, code: 100 },
        // Event 1: trigger 12 (부장 6 defeated) -> BATTLE_END
        { index: 1, trigger: 12, group: 0, resident: false, p1: 6, p2: 0, p3: 0, code: 200 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x32, name: 'DUEL', size: 6, a: 1, b: 6, outcome: 0 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 6 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 7 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const buf = makeDumpWithContext();
    const ds = buf.subarray(1);
    // Add extra enemy officer 6 at slot 16 and officer 7 at slot 17
    for (const [slot, offId, x, y] of [
      [16, 6, 8, 5],
      [17, 7, 9, 5],
    ]) {
      const r = 0xe2a2 + slot * 14;
      ds[r] = offId;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = 1;
      ds[r + 0xc] = 100;
    }
    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.duels).toEqual([
      {
        actorOfficer: 1,
        enemyOfficer: 6,
        givesItem: false,
        defeatsEnemy: true,
        endsBattle: true,
        removesCount: 2,
        routsOfficers: [7],
      },
    ]);
    expect(describeStageIntel(intel, s).join('\n')).toContain('적 소탕 후 마무리 일기토 예약');
  });

  it('defers a non-ending multi-rout sub-general duel only while its routsOfficers escorts are alive, then unlocks immediately', () => {
    const stage = makeStage(
      [
        // Non-ending sub-general duel: 관우(1) <-> 부장(6) routs 부장(6) and 호위(7), but does NOT end battle!
        { index: 0, trigger: 4, group: 0, resident: false, p1: 1, p2: 6, p3: 0, code: 100 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x32, name: 'DUEL', size: 6, a: 1, b: 6, outcome: 0 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 6 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 7 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const bufWithEscort = makeDumpWithContext();
    const ds1 = bufWithEscort.subarray(1);
    for (const [slot, offId, x, y] of [
      [16, 6, 8, 5],
      [17, 7, 9, 5],
    ]) {
      const r = 0xe2a2 + slot * 14;
      ds1[r] = offId;
      ds1[r + 3] = x;
      ds1[r + 4] = y;
      ds1[r + 5] = 0xff;
      ds1[r + 9] = 2;
      ds1[r + 0xb] = 1;
      ds1[r + 0xc] = 100;
    }
    const sWithEscort = parseState(bufWithEscort)!;
    const intelWith = analyzeStageIntel(sWithEscort, stage)!;
    expect(intelWith.duels[0].endsBattle).toBe(false);
    expect(intelWith.duels[0].routsOfficers).toEqual([7]);
    // Escort 7 is alive -> deferred so we don't forfeit escort 7's EXP!
    expect(isEventDeferred(intelWith.duels[0], sWithEscort, 15, false, true, false)).toBe(true);

    // Once escort 7 is gone (even though boss 5 is still alive at slot 15!), the sub-duel immediately unlocks!
    const bufNoEscort = bufWithEscort.slice();
    bufNoEscort[1 + 0xe2a2 + 17 * 14 + 9] = 0; // slot 17 empty
    const sNoEscort = parseState(bufNoEscort)!;
    expect(isEventDeferred(intelWith.duels[0], sNoEscort, 15, false, true, false)).toBe(false);
  });

  it('detects 1-based Turn 6 reinforcements right on Turn 1 (s.turn=0) and drops them once Turn 6 (s.turn=5) starts', () => {
    const stage = makeStage(
      [{ index: 0, trigger: 9, group: 0, resident: false, p1: 6, p2: 0, p3: 0, code: 100 }],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x1a, name: 'REINFORCE', size: 3, officer: 20 } as unknown as Command,
            { op: 0x1a, name: 'REINFORCE', size: 3, officer: 21 } as unknown as Command,
            { op: 0x1a, name: 'REINFORCE', size: 3, officer: 22 } as unknown as Command,
            { op: 0xff, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const bufT1 = makeDumpWithContext();
    bufT1[1 + 0xe198] = 0; // Turn 1 (0-based 0)
    const sT1 = parseState(bufT1)!;
    const intelT1 = analyzeStageIntel(sT1, stage)!;
    expect(intelT1.ambushes).toHaveLength(1);
    expect(hasImminentTurnAmbush(intelT1, sT1.turn, 5)).not.toBeNull();
    const descT1 = describeStageIntel(intelT1, sT1).join('\n');
    expect(descT1).toContain('6턴 적 증원 ~3부대');
    expect(descT1).not.toContain('7턴');

    const bufT6 = makeDumpWithContext();
    bufT6[1 + 0xe198] = 5; // Turn 6 (0-based 5) — reinforcement already arrived at start of Turn 6!
    const sT6 = parseState(bufT6)!;
    const intelT6 = analyzeStageIntel(sT6, stage)!;
    expect(intelT6.ambushes).toHaveLength(0);
    expect(hasImminentTurnAmbush(intelT6, sT6.turn, 5)).toBeNull();
  });

  it('does not classify LEAVE_GROUP or CLEAR_CHARS in multi-phase battle duels as battle-ending', () => {
    const stage = makeStage(
      [
        // Non-boss duel (e.g. 유비 <-> 후성) that uses CLEAR_CHARS + LEAVE_GROUP to transition to phase 2, NOT end the battle
        { index: 0, trigger: 4, group: 0, resident: false, p1: 0, p2: 6, p3: 0, code: 100 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x32, name: 'DUEL', size: 6, a: 0, b: 6, outcome: 0 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 6 },
            { op: 0x1e, name: 'CLEAR_CHARS', size: 1 } as unknown as Command,
            { op: 0x13, name: 'LEAVE_GROUP', size: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const buf = makeDumpWithContext();
    const ds = buf.subarray(1);
    // Add non-boss sub-general officer 6 at slot 16
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 6;
    ds[r16 + 3] = 7;
    ds[r16 + 4] = 5;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 1;
    ds[r16 + 0xc] = 100;

    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.duels).toHaveLength(1);
    expect(intel.duels[0].endsBattle).toBe(false);
    expect(isEventDeferred(intel.duels[0], s, 15, false, true, false)).toBe(false);
    expect(describeStageIntel(intel, s).join('\n')).toContain('접근·유도 우선');
  });

  it('detects 3-flag MAP_CHIP + GOTO_BLOCK drawbridge duels as unlocksMap (never endsBattle/deferred even on the 3rd duel)', () => {
    const stage = makeStage(
      [
        { index: 0, trigger: 4, group: 0, resident: false, p1: 0, p2: 6, p3: 0, code: 100 },
        { index: 1, trigger: 4, group: 0, resident: false, p1: 0, p2: 7, p3: 0, code: 200 },
        { index: 2, trigger: 4, group: 0, resident: false, p1: 0, p2: 8, p3: 0, code: 300 },
        { index: 3, trigger: 0, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 400 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x10, name: 'DUEL', size: 5, a: 0, b: 6 } as unknown as Command,
            { op: 0x0b, name: 'REMOVE', size: 3, officer: 6 } as unknown as Command,
            { op: 0x14, name: 'SET_FLAG', size: 3, flag: 10, clear: 0 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x10, name: 'DUEL', size: 5, a: 0, b: 7 } as unknown as Command,
            { op: 0x0b, name: 'REMOVE', size: 3, officer: 7 } as unknown as Command,
            { op: 0x14, name: 'SET_FLAG', size: 3, flag: 11, clear: 0 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          300,
          [
            { op: 0x10, name: 'DUEL', size: 5, a: 0, b: 8 } as unknown as Command,
            { op: 0x0b, name: 'REMOVE', size: 3, officer: 8 } as unknown as Command,
            { op: 0x14, name: 'SET_FLAG', size: 3, flag: 12, clear: 0 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          400,
          [
            { op: 0x22, name: 'IF', size: 5, set: [10, 11, 12], clear: [], skip: 2 } as unknown as Command,
            { op: 0x26, name: 'MAP_CHIP', size: 4, a: 10, b: 5, c: 1 } as unknown as Command,
            { op: 0x0f, name: 'GOTO_BLOCK', size: 2, block: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const putEnemy = (ds: Uint8Array, slot: number, off: number, x: number, y: number, mode = 2) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
    };

    // Case 1: Turn 1 (0 of 3 flags set) — all 3 duels must be recognized as unlocksMap & non-ending
    const buf0 = makeDumpWithContext();
    const ds0 = buf0.subarray(1);
    putEnemy(ds0, 16, 6, 4, 5, 2); // sleeping gatekeeper 1
    putEnemy(ds0, 17, 7, 8, 5, 2); // sleeping gatekeeper 2
    putEnemy(ds0, 18, 8, 12, 5, 2); // sleeping gatekeeper 3
    const s0 = parseState(buf0)!;
    const intel0 = analyzeStageIntel(s0, stage)!;
    expect(intel0.duels).toHaveLength(3);
    for (const d of intel0.duels) {
      expect(d.unlocksMap).toBe(true);
      expect(d.endsBattle).toBe(false);
      expect(isEventDeferred(d, s0, 15, false, true, true)).toBe(false);
    }
    expect(describeStageIntel(intel0, s0).join('\n')).toContain('지형·적교 개방 일기토 우선');

    // Case 2: After 2 of 3 duels completed (flags 10 & 11 set) — the 3rd duel triggers MAP_CHIP + GOTO_BLOCK,
    // yet MUST STILL have endsBattle=false, unlocksMap=true, and isEventDeferred=false!
    const buf2 = makeDumpWithContext({ setFlags: [10, 11] });
    const ds2 = buf2.subarray(1);
    putEnemy(ds2, 18, 8, 12, 5, 2);
    const s2 = parseState(buf2)!;
    const intel2 = analyzeStageIntel(s2, stage)!;
    expect(intel2.duels).toHaveLength(1);
    expect(intel2.duels[0].enemyOfficer).toBe(8);
    expect(intel2.duels[0].unlocksMap).toBe(true);
    expect(intel2.duels[0].endsBattle).toBe(false);
    expect(isEventDeferred(intel2.duels[0], s2, 15, false, true, true)).toBe(false);
  });

  it('detects non-duel trigger-4 adjacency persuasion that unlocks MAP_CHIP via SET_FLAG as kind=unlock', () => {
    const stage = makeStage(
      [
        { index: 0, trigger: 4, group: 0, resident: false, p1: 0, p2: 6, p3: 0, code: 100 },
        { index: 1, trigger: 0, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 200 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x14, name: 'SET_FLAG', size: 3, flag: 20, clear: 0 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x22, name: 'IF', size: 5, set: [20], clear: [], skip: 1 } as unknown as Command,
            { op: 0x26, name: 'MAP_CHIP', size: 4, a: 7, b: 3, c: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const buf = makeDumpWithContext();
    const ds = buf.subarray(1);
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 6;
    ds[r16 + 3] = 7;
    ds[r16 + 4] = 5;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 2;
    ds[r16 + 0xc] = 100;
    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.adjEvents).toHaveLength(1);
    expect(intel.adjEvents![0].kind).toBe('unlock');
    expect(intel.adjEvents![0].unlocksMap).toBe(true);
    expect(describeStageIntel(intel, s).join('\n')).toContain('지형·적교 개방');
  });

  it('classifies trigger-7 rout + trigger-11 exit stages without victoryOfficer as routVictoryOnly (slot-15 duel is NOT battle-ending)', () => {
    // Generalized dual-victory rout stage (like Xuzhou): victoryEnabled=false, trigger 7 = rout all enemies,
    // trigger 11 = area exit, plus a slot-15 enemy officer duel that removes ONLY that officer.
    const stage = makeStage(
      [
        { index: 0, trigger: 4, group: 0, resident: false, p1: 1, p2: 5, p3: 0, code: 100 },
        { index: 1, trigger: 7, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 200 },
        { index: 2, trigger: 11, group: 0, resident: false, p1: 0, p2: (6 << 8) | 18, p3: (10 << 8) | 19, code: 300 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x32, name: 'DUEL', size: 6, a: 1, b: 5, outcome: 0 },
            { op: 0x19, name: 'REMOVE', size: 3, officer: 5 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x0b, name: 'DATA', size: 4, kind: 4, value: 50 },
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          300,
          [
            { op: 0x0b, name: 'DATA', size: 4, kind: 4, value: 30 },
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const buf = makeDumpWithContext({ victoryEnabled: false });
    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.routVictoryOnly).toBe(true);
    expect(intel.victoryOfficer).toBeNull();
    expect(intel.hasCombatVictory).toBe(true);
    expect(intel.preferredVictory).toBe('combat-team-exp');
    expect(intel.duels).toHaveLength(1);
    expect(intel.duels[0].enemyOfficer).toBe(5);
    expect(intel.duels[0].endsBattle).toBe(false);
    // Because slot 15 is NOT a battle-ending boss, isEventDeferred(victorySlot=0xff) must NOT defer it!
    expect(isEventDeferred(intel.duels[0], s, 0xff, false, true, false)).toBe(false);
  });

  it('recovers victoryOfficer from BATTLE_SETUP even when ESAVE reload zeroes ctx.victoryEnabled (prevents premature boss duels)', () => {
    // Simulates a mid-battle ESAVE reload on a boss-duel stage (like 사수관 화웅 / 호로관 여포):
    // ctx.victoryEnabled is false in RAM (not saved in ESAVE), trigger 7 is present, and block 0's BATTLE_SETUP
    // defines victoryEnabled=1, victoryOfficer=5. Must recover victoryOfficer=5 and DEFER the duel!
    const stage: Stage = {
      chapter: 0,
      index: 0,
      data: new Uint8Array(600),
      blocks: [
        {
          index: 0,
          offset: 0,
          records: [
            { index: 0, trigger: 0, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 50 },
            { index: 1, trigger: 4, group: 0, resident: false, p1: 1, p2: 5, p3: 0, code: 100 },
            { index: 2, trigger: 7, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 200 },
          ],
          groupStarts: [0],
        },
      ],
      commands: new Map<number, Command>([
        [
          50,
          {
            op: 0x03,
            name: 'BATTLE_SETUP',
            size: 0x119,
            hexFlag: 0,
            b: 0,
            c: 0,
            unused: 0,
            victoryEnabled: 1,
            victoryOfficer: 5,
            unused2: 0,
            defeatEnabled: 1,
            defeatOfficer: 0,
            units: [],
          } as unknown as Command,
        ],
        [
          100,
          { op: 0x32, name: 'DUEL', size: 6, a: 1, b: 5, outcome: 0 } as unknown as Command,
        ],
        [106, { op: 0x19, name: 'REMOVE', size: 3, officer: 5 } as unknown as Command],
        [109, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
        [200, { op: 0x28, name: 'BATTLE_END', size: 1 } as unknown as Command],
        [201, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
      ]),
    };

    const buf = makeDumpWithContext({ victoryEnabled: false, defeatEnabled: false });
    const ds = buf.subarray(1);
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 20;
    ds[r16 + 3] = 8;
    ds[r16 + 4] = 6;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 1;
    ds[r16 + 0xc] = 100;
    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.routVictoryOnly).toBeFalsy();
    expect(intel.victoryOfficer).toBe(5);
    expect(intel.defeatOfficer).toBe(0);
    expect(intel.duels).toHaveLength(1);
    expect(intel.duels[0].endsBattle).toBe(true);
    expect(isEventDeferred(intel.duels[0], s, 15, false, true, false)).toBe(true);
  });

  it('detects duels that jump via GOTO_BLOCK into a BATTLE_END block as endsBattle', () => {
    const stage: Stage = {
      chapter: 0,
      index: 0,
      data: new Uint8Array(600),
      blocks: [
        {
          index: 0,
          offset: 0,
          records: [
            { index: 0, trigger: 4, group: 0, resident: false, p1: 1, p2: 5, p3: 0, code: 100 },
          ],
          groupStarts: [0],
        },
        {
          index: 1,
          offset: 250,
          records: [
            { index: 0, trigger: 0, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 300 },
          ],
          groupStarts: [0],
        },
      ],
      commands: new Map<number, Command>([
        [100, { op: 0x32, name: 'DUEL', size: 6, a: 1, b: 5, outcome: 0 } as unknown as Command],
        [106, { op: 0x0f, name: 'GOTO_BLOCK', size: 2, block: 1 } as unknown as Command],
        [108, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
        [300, { op: 0x28, name: 'BATTLE_END', size: 1 } as unknown as Command],
        [301, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
      ]),
    };

    const buf = makeDumpWithContext({ victoryEnabled: false });
    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.duels).toHaveLength(1);
    expect(intel.duels[0].endsBattle).toBe(true);
  });

  it('detects scripted turn GAME_OVER deadlines (trigger 9 -> GAME_OVER) and describes them', () => {
    const stage: Stage = {
      chapter: 3,
      index: 4,
      data: new Uint8Array(400),
      blocks: [
        {
          index: 0,
          offset: 0,
          records: [
            { index: 0, trigger: 9, group: 0, resident: false, p1: 12, p2: 0, p3: 0, code: 100 },
            { index: 1, trigger: 9, group: 0, resident: false, p1: 18, p2: 0, p3: 0, code: 120 },
          ],
          groupStarts: [0],
        },
      ],
      commands: new Map<number, Command>([
        [100, { op: 0x28, name: 'BATTLE_END', size: 1 } as unknown as Command],
        [101, { op: 0x05, name: 'GAME_OVER', size: 1 } as unknown as Command],
        [102, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
        [120, { op: 0x05, name: 'GAME_OVER', size: 1 } as unknown as Command],
        [121, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
      ]),
    };

    const s = parseState(makeDumpWithContext({ chapter: 3, stage: 4 }))!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.scriptDeadline).toBe(12);
    expect(describeStageIntel(intel, s).some((line) => line.includes('12턴'))).toBe(true);
  });

  it('detects trigger 6/11 MAP_CHIP switches and matches coordinates via isInMapSwitchZone', () => {
    const stage: Stage = {
      chapter: 2,
      index: 2,
      data: new Uint8Array(400),
      blocks: [
        {
          index: 0,
          offset: 0,
          records: [
            { index: 0, trigger: 6, group: 0, resident: false, p1: 0, p2: (6 << 8) | 4, p3: 0, code: 100 },
            { index: 1, trigger: 11, group: 0, resident: false, p1: 0x400, p2: (8 << 8) | 2, p3: (9 << 8) | 3, code: 120 },
          ],
          groupStarts: [0],
        },
      ],
      commands: new Map<number, Command>([
        [100, { op: 0x22, name: 'MAP_CHIP', size: 4, x: 6, y: 5, tile: 1 } as unknown as Command],
        [104, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
        [120, { op: 0x22, name: 'MAP_CHIP', size: 4, x: 8, y: 4, tile: 1 } as unknown as Command],
        [124, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
      ]),
    };

    const s = parseState(makeDumpWithContext({ chapter: 2, stage: 2 }))!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.mapSwitches).toHaveLength(2);
    expect(isInMapSwitchZone(intel, 0, 6, 4)).toBe(true);
    expect(isInMapSwitchZone(intel, 1, 6, 4)).toBe(false);
    expect(isInMapSwitchZone(intel, 1, 9, 3)).toBe(true);
    expect(describeStageIntel(intel, s).some((line) => line.includes('개방 지점 감지'))).toBe(true);
  });

  it('detects LEAVE_GROUP chained exit victories and their DATA kind=4 team bonus EXP', () => {
    const stage: Stage = {
      chapter: 1,
      index: 7,
      data: new Uint8Array(500),
      blocks: [
        {
          index: 0,
          offset: 0,
          records: [
            { index: 0, trigger: 11, group: 0, resident: false, p1: 0, p2: (10 << 8) | 1, p3: (12 << 8) | 2, code: 100 },
            { index: 1, trigger: 0, group: 1, resident: false, p1: 0, p2: 0, p3: 0, code: 200 },
          ],
          groupStarts: [0, 1],
        },
      ],
      commands: new Map<number, Command>([
        [100, { op: 0x0e, name: 'LEAVE_GROUP', size: 1 } as unknown as Command],
        [101, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
        [200, { op: 0x2a, name: 'DATA', size: 5, kind: 4, arg: 50, value: 50 } as unknown as Command],
        [205, { op: 0x28, name: 'BATTLE_END', size: 1 } as unknown as Command],
        [206, { op: 0x00, name: 'END', size: 1 } as unknown as Command],
      ]),
    };

    const s = parseState(makeDumpWithContext({ chapter: 1, stage: 7, group: 0 }))!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.exits).toHaveLength(1);
    expect(intel.exits[0]).toMatchObject({ officer: 0, x1: 10, y1: 1, x2: 12, y2: 2, teamBonusExp: 50 });
    expect(isInExitZone(intel, 0, 11, 2)).toBe(true);
  });

  it('detects trigger-4 defect/persuasion events that LEAVE_GROUP into a BATTLE_END group as endsBattle and un-defers them in severe combat crisis', () => {
    const stage: Stage = {
      chapter: 1,
      index: 2,
      data: new Uint8Array(500),
      blocks: [
        {
          index: 0,
          offset: 0,
          records: [
            { index: 0, trigger: 4, group: 0, resident: false, p1: 0, p2: 5, p3: 0, code: 100 },
            { index: 1, trigger: 7, group: 0, resident: false, p1: 0, p2: 0, p3: 0, code: 150 },
            { index: 2, trigger: 0, group: 1, resident: false, p1: 0, p2: 0, p3: 0, code: 200 },
          ],
          groupStarts: [0, 2],
        },
      ],
      commands: new Map<number, Command>([
        [100, { op: 40, name: 'UNIT_FORCE', size: 4, officer: 5, force: 0 } as unknown as Command],
        [104, { op: 19, name: 'LEAVE_GROUP', size: 1 } as unknown as Command],
        [105, { op: 255, name: 'END', size: 1 } as unknown as Command],
        [150, { op: 19, name: 'LEAVE_GROUP', size: 1 } as unknown as Command],
        [151, { op: 255, name: 'END', size: 1 } as unknown as Command],
        [200, { op: 17, name: 'BATTLE_END', size: 3, map: 4096 } as unknown as Command],
        [203, { op: 255, name: 'END', size: 1 } as unknown as Command],
      ]),
    };

    const buf = makeDumpWithContext({ victoryEnabled: false, group: 0 });
    const ds = buf.subarray(1);
    const r1 = 0xe2a2 + 1 * 14;
    ds[r1 + 9] = 0; // slot 1 off-field so only 1 ally remains (1 vs 3 severe combat crisis)
    // Add 2 extra enemies (slots 16 and 17) so 1 ally vs 3 enemies = severe combat crisis
    for (const [slot, off, x, y] of [
      [16, 6, 8, 5],
      [17, 7, 9, 5],
    ] as [number, number, number, number][]) {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = 0;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x1e] = 500 & 0xff;
      ds[o + 0x1f] = 500 >> 8;
      ds[o + 0x20] = 0;
      ds[o + 0x21] = 8;
    }
    const sCrisis = parseState(buf)!;
    const intel = analyzeStageIntel(sCrisis, stage)!;
    expect(intel.adjEvents).toHaveLength(1);
    expect(intel.adjEvents![0]).toMatchObject({ actorOfficer: 0, enemyOfficer: 5, kind: 'defect', endsBattle: true });
    // Severe crisis (1 vs 3+): never defer!
    expect(isEventDeferred(intel.adjEvents![0], sCrisis, 0xff, false, true, false)).toBe(false);

    // With 2 allies vs 3 enemies (not severe crisis): still defer battle-ending persuasion while other foes remain!
    ds[r1 + 9] = 2;
    const sHealthy = parseState(buf)!;
    expect(isEventDeferred(intel.adjEvents![0], sHealthy, 0xff, false, true, false)).toBe(true);
  });

  it('classifies trigger 6/11 records containing both MAP_CHIP and REINFORCE as mapSwitches and excludes them from avoidable ambushes', () => {
    const stage = makeStage(
      [
        // Event 0: trigger 11 (unitInArea) any player in (10,4)-(12,5) -> MAP_CHIP (lower drawbridge) + REINFORCE (defenders)
        { index: 0, trigger: 11, group: 0, resident: false, p1: 0x400, p2: (10 << 8) | 4, p3: (12 << 8) | 5, code: 100 },
        // Event 1: trigger 11 (unitInArea) pure ambush without MAP_CHIP -> must STILL be reported as an area ambush
        { index: 1, trigger: 11, group: 0, resident: false, p1: 0x400, p2: (2 << 8) | 1, p3: (4 << 8) | 3, code: 200 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x26, name: 'MAP_CHIP', size: 4, x: 11, y: 6, tile: 1 } as unknown as Command,
            { op: 0x22, name: 'REINFORCE', size: 7, officer: 20, x: 11, y: 7, facing: 0, mode: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x22, name: 'REINFORCE', size: 7, officer: 21, x: 3, y: 2, facing: 0, mode: 1 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const s = parseState(makeDumpWithContext())!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.mapSwitches).toHaveLength(1);
    expect(isInMapSwitchZone(intel, 0, 11, 4)).toBe(true);
    // Mandatory MAP_CHIP switch must NOT be double-classified as an avoidable area ambush
    expect(isInAmbushZone(intel, 0, 11, 4)).toBe(false);
    // Pure REINFORCE ambush without MAP_CHIP remains classified as an ambush
    expect(isInAmbushZone(intel, 0, 3, 2)).toBe(true);
  });

  it('extracts Forward Model v3 script parity: SET_AI wakeups without fake spawns, surviveVictoryTurn, npcExits, and victory adjacency', () => {
    const buf = makeDumpWithContext();
    const ds = buf.subarray(1);
    // Slot 2: green NPC escort unit (officer 7, NOT in player mask bit 2)
    const r2 = 0xe2a2 + 2 * 14;
    ds[r2] = 7;
    ds[r2 + 3] = 3;
    ds[r2 + 4] = 5;
    ds[r2 + 5] = 0xff;
    ds[r2 + 9] = 2;
    ds[r2 + 0xb] = 1;
    ds[r2 + 0xc] = 100;
    const o7 = 0x7a94 + 7 * 0x2c;
    ds[o7 + 0x18] = 60;
    ds[o7 + 0x19] = 50;
    ds[o7 + 0x1a] = 50;
    ds[o7 + 0x1e] = 500 & 0xff;
    ds[o7 + 0x1f] = 500 >> 8;
    ds[o7 + 0x20] = 1;
    ds[o7 + 0x21] = 10;

    const stage = makeStage(
      [
        // Event 0: trigger 11 pure SET_AI garrison wakeup (no PLACE/REINFORCE) -> spawnCount=0, wakeups=[...]
        { index: 0, trigger: 11, group: 0, resident: false, p1: 0x400, p2: (8 << 8) | 2, p3: (12 << 8) | 6, code: 100 },
        // Event 1: trigger 9 turn 10 -> BATTLE_END (survive-to-turn auto-victory)
        { index: 1, trigger: 9, group: 0, resident: false, p1: 10, p2: 0, p3: 0, code: 200 },
        // Event 2: trigger 6 green NPC (officer 7) reaches (1, 1) -> BATTLE_END (npcExits)
        { index: 2, trigger: 6, group: 0, resident: false, p1: 7, p2: (1 << 8) | 1, p3: 0, code: 300 },
        // Event 3: trigger 4 wildcard 0x400 adjacent to enemy officer 5 -> BATTLE_END (victory adjacency event)
        { index: 3, trigger: 4, group: 0, resident: false, p1: 0x400, p2: 5, p3: 0, code: 400 },
      ],
      new Map<number, Command[]>([
        [
          100,
          [
            { op: 0x1c, name: 'SET_AI', size: 6, officer: 5, algo: 1, a: 2, b: 3 } as unknown as Command,
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          200,
          [
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          300,
          [
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
        [
          400,
          [
            { op: 0x28, name: 'BATTLE_END', size: 1 },
            { op: 0x00, name: 'END', size: 1 },
          ],
        ],
      ]),
    );

    const s = parseState(buf)!;
    const intel = analyzeStageIntel(s, stage)!;
    expect(intel.ambushes).toHaveLength(1);
    expect(intel.ambushes![0].spawnCount).toBe(0);
    expect(intel.ambushes![0].wakeups).toEqual([
      { officer: 5, mode: 1, targetOfficer: 0xffff, tx: 0xff, ty: 0xff },
    ]);
    expect(intel.surviveVictoryTurn).toBe(10);
    expect(intel.npcExits).toEqual([{ officer: 7, x1: 1, y1: 1, x2: 1, y2: 1, teamBonusExp: 0 }]);
    expect(intel.exits).toHaveLength(0);
    expect(intel.adjEvents).toEqual([
      { actorOfficer: 0x400, enemyOfficer: 5, kind: 'victory', endsBattle: true, removesCount: 0 },
    ]);
    const desc = describeStageIntel(intel, s).join('\n');
    expect(desc).toContain('거점 각성 구역 경보');
    expect(desc).toContain('생존 승리 조건: 10턴까지 생존 시 자동 승리');
    expect(desc).toContain('즉시 승리');
  });
});
