import { describe, expect, it } from 'vitest';
import { parseState, STATE_SIZE } from '../src/commander';
import type { Command, EventRecord, Stage } from '../src/formats/scenario';
import { analyzeStageIntel, describeStageIntel, isInExitZone } from '../src/stageintel';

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
        { index: 2, trigger: 6, group: 0, resident: false, p1: 0, p2: (5 << 8) | 12, p3: 0, code: 300 },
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
    expect(intel.duels).toEqual([{ actorOfficer: 1, enemyOfficer: 5, givesItem: true, defeatsEnemy: true }]);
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
          p2: (2 << 8) | 10,
          p3: (4 << 8) | 13,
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
});
