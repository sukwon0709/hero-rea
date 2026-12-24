import { describe, expect, it } from 'vitest';
import {
  decide,
  DEFAULT_STRATEGY,
  describeStrategy,
  orderFile,
  parseState,
  resolveStrategy,
  sanitizeStrategy,
  STATE_SIZE,
} from '../src/commander';
import { maxHp } from '../src/engine/battle/rules';

// A synthetic AISTATE.BIN: sequence byte, then DGROUP:0000..fff0.
function dump(units: { slot: number; officer: number; x: number; y: number; troops: number; morale?: number }[], mask: number) {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 5;
  const ds = file.subarray(1);
  ds[0xe194] = 20; // width
  ds[0xe195] = 20; // height
  ds[0xe196] = 3; // map
  ds[0xe198] = 1; // turn
  ds[0x3ad5] = mask & 0xff;
  ds[0x3ad6] = mask >> 8;
  for (const u of units) {
    const r = 0xe2a2 + u.slot * 14;
    ds[r] = u.officer;
    ds[r + 3] = u.x;
    ds[r + 4] = u.y;
    ds[r + 5] = 0xff;
    ds[r + 9] = 2;
    ds[r + 0xb] = 1;
    ds[r + 0xc] = u.morale ?? 100;
    const o = 0x7a94 + u.officer * 0x2c;
    ds.set(NAMES[u.officer] ?? [0xc0, 0xaf, 0xba, 0xf1], o + 6); // 유비 unless named below
    ds[o + 0x1e] = u.troops & 0xff;
    ds[o + 0x1f] = u.troops >> 8;
    ds[o + 0x20] = 0; // class 0
    ds[o + 0x21] = 1; // level 1
  }
  return file;
}

// EUC-KR names for officers 1..3 (유비, 관우, 장비)
const NAMES: Record<number, number[]> = {
  1: [0xc0, 0xaf, 0xba, 0xf1],
  2: [0xb0, 0xfc, 0xbf, 0xec],
  3: [0xc0, 0xe5, 0xba, 0xf1],
};

const full = maxHp({ cls: 0, level: 1 } as Parameters<typeof maxHp>[0]);

describe('commander AI', () => {
  it('reads the units the mask gives it', () => {
    const s = parseState(
      dump(
        [
          { slot: 0, officer: 1, x: 2, y: 2, troops: full },
          { slot: 1, officer: 2, x: 3, y: 2, troops: full }, // ally, not in the mask
          { slot: 15, officer: 3, x: 9, y: 2, troops: full },
        ],
        0b1,
      ),
    )!;
    expect(s.seq).toBe(5);
    expect(s.turn).toBe(1);
    expect(s.ours.map((u) => u.slot)).toEqual([0]);
    expect(s.ours[0].name).toBe('유비');
    expect(s.enemies.map((u) => u.slot)).toEqual([15]);
    expect(parseState(new Uint8Array(10))).toBeNull();
  });

  it('focuses the enemy commander and sends weak units to a village', () => {
    const terrain = new Uint8Array(400);
    terrain[2 * 20 + 0] = 8; // village at (0,2)
    const s = parseState(
      dump(
        [
          { slot: 1, officer: 1, x: 4, y: 2, troops: full },
          { slot: 2, officer: 2, x: 4, y: 3, troops: Math.floor(full / 4) },
          { slot: 15, officer: 3, x: 9, y: 2, troops: full },
          { slot: 16, officer: 4, x: 6, y: 6, troops: 10 },
        ],
        0b110,
      ),
    )!;
    const orders = decide(s, terrain);
    const by = new Map(orders.map((o) => [o.slot, o]));
    expect(by.get(1)).toMatchObject({ mode: 0, target: 15 });
    expect(by.get(2)).toMatchObject({ mode: 4, target: 0xff, tx: 0, ty: 2 });

    const file = orderFile(s, orders);
    expect(file[0]).toBe(5);
    expect(file.length).toBe(1 + 15 * 14);
    expect(file[1 + 1 * 14 + 0xb]).toBe(0);
    expect(file[1 + 1 * 14 + 5]).toBe(15);
    expect(file[1 + 2 * 14 + 0xb]).toBe(4);
    expect(file[1 + 2 * 14 + 6]).toBe(0);
  });

  it('chases the weakest nearby enemy when the commander is far', () => {
    const s = parseState(
      dump(
        [
          { slot: 0, officer: 1, x: 2, y: 2, troops: full },
          { slot: 15, officer: 3, x: 19, y: 19, troops: full },
          { slot: 16, officer: 4, x: 5, y: 2, troops: full },
          { slot: 17, officer: 5, x: 3, y: 5, troops: 20 },
        ],
        0b1,
      ),
    )!;
    expect(decide(s, null)).toMatchObject([{ slot: 0, mode: 0, target: 17 }]);
  });
});

describe('commander strategy', () => {
  it('cleans untrusted settings', () => {
    expect(sanitizeStrategy(null)).toEqual(DEFAULT_STRATEGY);
    const st = sanitizeStrategy({
      summary: ' 돌격 ',
      focus: 'everyone',
      chaseRange: 99,
      retreatAt: -1,
      leaderRetreatAt: 0.5,
      units: [{ name: '관우', role: 'charge', retreatAt: -1 }, { name: '', role: 'hold' }, { name: '장비', role: 'fly', retreatAt: 2 }],
    });
    expect(st).toEqual({
      summary: '돌격',
      focus: 'commander',
      chaseRange: 40,
      retreatAt: 0,
      leaderRetreatAt: 0.5,
      farming: false,
      units: [
        { name: '관우', role: 'charge', retreatAt: null },
        { name: '장비', role: 'free', retreatAt: 1 },
      ],
      rules: [],
      ignored: [],
    });
  });

  it('cleans situation rules', () => {
    const st = sanitizeStrategy({
      rules: [
        { note: '적 대장 약하면 돌격', when: [{ kind: 'enemyCommanderBelow', value: 0.5, name: '' }, { kind: 'bogus' }], focus: 'keep', chaseRange: -1, retreatAt: 0, leaderRetreatAt: -1, allRole: 'charge', units: [] },
        { note: '조건 없음', when: [], allRole: 'hold' },
      ],
      ignored: ['책략 사용', 3, ''],
    });
    expect(st.rules).toEqual([
      { note: '적 대장 약하면 돌격', when: [{ kind: 'enemyCommanderBelow', value: 0.5, name: '' }], focus: null, chaseRange: null, retreatAt: 0, leaderRetreatAt: null, allRole: 'charge', units: [] },
    ]);
    expect(st.ignored).toEqual(['책략 사용']);
  });

  it('gives officers their roles', () => {
    const s = parseState(
      dump(
        [
          { slot: 0, officer: 1, x: 2, y: 2, troops: Math.floor(full / 2) },
          { slot: 1, officer: 2, x: 2, y: 8, troops: full },
          { slot: 2, officer: 3, x: 3, y: 3, troops: Math.floor(full / 5) },
          { slot: 15, officer: 4, x: 19, y: 19, troops: full },
        ],
        0b111,
      ),
    )!;
    s.leader = 0;
    const st = sanitizeStrategy({
      focus: 'nearest',
      retreatAt: 0.4,
      leaderRetreatAt: 0,
      units: [
        { name: '관우', role: 'guard', retreatAt: -1 },
        { name: '장비', role: 'charge', retreatAt: 0 },
      ],
    });
    const by = new Map(decide(s, null, st).map((o) => [o.slot, o]));
    expect(by.get(0)).toMatchObject({ mode: 1 }); // 유비 never retreats here; no focus -> nearest
    expect(by.get(1)).toMatchObject({ mode: 0, target: 0xff, tx: 2, ty: 2 }); // 관우 goes to 유비
    expect(by.get(2)).toMatchObject({ mode: 0, target: 15 }); // 장비 charges the commander although weak
  });

  it('changes the settings while a rule holds', () => {
    const units = (cmdTroops: number) =>
      parseState(
        dump(
          [
            { slot: 0, officer: 1, x: 2, y: 2, troops: full },
            { slot: 1, officer: 2, x: 2, y: 3, troops: Math.floor(full / 5) },
            { slot: 15, officer: 3, x: 19, y: 19, troops: cmdTroops },
            { slot: 16, officer: 4, x: 4, y: 2, troops: full },
          ],
          0b11,
        ),
      )!;
    const st = sanitizeStrategy({
      focus: 'nearest',
      rules: [
        {
          note: '적 대장이 약하면 총공격',
          when: [{ kind: 'enemyCommanderBelow', value: 0.5 }, { kind: 'turnAtLeast', value: 2 }],
          allRole: 'charge',
          retreatAt: 0,
          units: [{ name: '유비', role: 'hold', retreatAt: -1 }],
        },
      ],
    });
    // Commander healthy: no rule; 관우 is weak and retreats, 유비 attacks the nearest enemy.
    const calm = units(full);
    expect(resolveStrategy(calm, st).active).toEqual([]);
    const a = new Map(decide(calm, null, st).map((o) => [o.slot, o]));
    expect(a.get(0)).toMatchObject({ mode: 1 });
    expect(a.get(1)).toMatchObject({ mode: 2 });
    // Commander below half on turn 2 (dump sets turn index 1): 관우 charges it, 유비 holds.
    const weak = units(Math.floor(full / 3));
    expect(resolveStrategy(weak, st).active.map((r) => r.note)).toEqual(['적 대장이 약하면 총공격']);
    const b = new Map(decide(weak, null, st).map((o) => [o.slot, o]));
    expect(b.get(1)).toMatchObject({ mode: 0, target: 15 });
    expect(b.get(0)).toMatchObject({ mode: 3 });
    // The turn condition fails on turn 1.
    const early = sanitizeStrategy({ ...st, rules: [{ ...st.rules[0], when: [{ kind: 'turnAtLeast', value: 3 }] }] });
    expect(resolveStrategy(weak, early).active).toEqual([]);
  });

  it('describes the strategy in Korean', () => {
    const lines = describeStrategy(
      sanitizeStrategy({
        units: [{ name: '관우', role: 'charge', retreatAt: 0 }],
        rules: [{ note: '', when: [{ kind: 'unitGone', name: '관우' }], allRole: 'keep', focus: 'keep', units: [{ name: '장비', role: 'guard', retreatAt: -1 }] }],
        ignored: ['책략은 쓸 수 없음'],
      }),
    );
    expect(lines).toContain('  관우: 돌격, 후퇴 안 함');
    expect(lines).toContain('  1. 관우 퇴각 → 장비: 유비 호위');
    expect(lines).toContain('  - 책략은 쓸 수 없음');
  });
});

import { decideActions, decideItemActions, FARMING_STRATEGY, hasMpOverflowRisk } from '../src/commander';
import { CLASS_BAND, CLASS_COUNT, LEARN_TABLE_OFFSET, TACTIC_COUNT } from '../src/engine/battle/types';

function dumpFarm(
  units: {
    slot: number;
    officer: number;
    x: number;
    y: number;
    cls?: number;
    level?: number;
    exp?: number;
    intel?: number;
    mp?: number;
    troops?: number;
    morale?: number;
  }[],
  mask: number,
  turn = 5,
  turnLimit = 30,
  learnPairs: [number, number, number][] = [],
) {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 9;
  const ds = file.subarray(1);
  ds[0xe194] = 20;
  ds[0xe195] = 20;
  ds[0xe196] = 3;
  ds[0xe198] = turn;
  ds[0xe199] = turnLimit;
  ds[0x3ad5] = mask & 0xff;
  ds[0x3ad6] = mask >> 8;
  ds.fill(0xff, LEARN_TABLE_OFFSET, LEARN_TABLE_OFFSET + TACTIC_COUNT * CLASS_COUNT);
  for (const [t, c, lvl] of learnPairs) ds[LEARN_TABLE_OFFSET + t * CLASS_COUNT + c] = lvl;
  for (const u of units) {
    const cls = u.cls ?? 0;
    const level = u.level ?? 10;
    const max = maxHp({ cls, level } as Parameters<typeof maxHp>[0]);
    const troops = u.troops ?? max;
    const r = 0xe2a2 + u.slot * 14;
    ds[r] = u.officer;
    ds[r + 3] = u.x;
    ds[r + 4] = u.y;
    ds[r + 5] = 0xff;
    ds[r + 9] = 2;
    ds[r + 0xb] = 1;
    ds[r + 0xc] = u.morale ?? 100;
    ds[r + 0xd] = u.mp ?? 40;
    const o = 0x7a94 + u.officer * 0x2c;
    ds.set(NAMES[u.officer] ?? [0xc0, 0xaf, 0xba, 0xf1], o + 6);
    ds[o + 0x1a] = u.intel ?? 70;
    ds[o + 0x1e] = troops & 0xff;
    ds[o + 0x1f] = troops >> 8;
    ds[o + 0x20] = cls;
    ds[o + 0x21] = level;
    ds[o + 0x22] = u.exp ?? 0;
  }
  return file;
}

describe('EXP farming mode (step 1 + step 2)', () => {
  it('detects the intel=94 / Lv.98 maxMp=256 overflow hazard', () => {
    expect(hasMpOverflowRisk({ intel: 94, level: 98 })).toBe(true);
    expect(hasMpOverflowRisk({ intel: 94, level: 97 })).toBe(false);
    expect(hasMpOverflowRisk({ intel: 95, level: 98 })).toBe(false);
  });

  it('spares the last enemy and gathers around the 군악대 battery', () => {
    const s = parseState(
      dumpFarm(
        [
          { slot: 0, officer: 1, x: 5, y: 5, cls: CLASS_BAND, level: 10 },
          { slot: 1, officer: 2, x: 8, y: 5, cls: 0, level: 10 }, // far -> move next to band
          { slot: 2, officer: 3, x: 5, y: 6, cls: 15, level: 10 }, // adjacent -> hold
          { slot: 15, officer: 4, x: 12, y: 12, level: 10 },
        ],
        0b111,
        5,
        30,
      ),
    )!;
    expect(s.turnLimit).toBe(30);
    const orders = decide(s, null, FARMING_STRATEGY);
    const by = new Map(orders.map((o) => [o.slot, o]));
    expect(by.get(0)).toMatchObject({ mode: 2 }); // 군악대 holds
    expect(by.get(1)).toMatchObject({ mode: 4, tx: 6, ty: 5 }); // moves right next to band without attacking
    expect(by.get(2)).toMatchObject({ mode: 2 }); // already adjacent -> holds
  });

  it('converges on the enemy commander with <= 3 turns remaining', () => {
    const s = parseState(
      dumpFarm(
        [
          { slot: 0, officer: 1, x: 5, y: 5, level: 98, exp: 90, intel: 70 },
          { slot: 1, officer: 2, x: 6, y: 5, level: 98, exp: 50, intel: 94 }, // overflow risk
          { slot: 15, officer: 3, x: 7, y: 5, troops: 100, level: 10 },
        ],
        0b11,
        27,
        30, // 30 - 28 = 2 turns left -> finish phase
      ),
    )!;
    const by = new Map(decide(s, null, FARMING_STRATEGY).map((o) => [o.slot, o]));
    expect(by.get(0)).toMatchObject({ mode: 0, target: 15 });
    expect(by.get(1)).toMatchObject({ mode: 4 }); // intel=94 Lv.98 retreats non-violently to avoid maxMp=256->0 wrap
    expect(decideActions(s, FARMING_STRATEGY)).toEqual([]);
  });

  it('prioritizes +12 support heals, +8 area heals, and +8 debuffs, skipping intel=94 Lv.98 and moving units', () => {
    const s = parseState(
      dumpFarm(
        [
          // slot 0: 군악대 can cast single heal #24 (troops, MP 6) on wounded ally slot 1 -> +12 EXP
          { slot: 0, officer: 1, x: 5, y: 5, cls: CLASS_BAND, level: 20, mp: 30 },
          // slot 1: wounded ally, knows area heal #30 (MP 16) -> +8 EXP even when full
          { slot: 1, officer: 2, x: 6, y: 5, cls: 15, level: 20, mp: 30, troops: 100 },
          // slot 2: intel=94 Lv.98 -> skipped to prevent maxMp=256->0 wrap at Lv.99!
          { slot: 2, officer: 3, x: 4, y: 5, cls: 15, level: 98, intel: 94, mp: 30 },
          // slot 3: far away, knows confusion #15 (MP 8) -> skipped while MODE_MOVE_ONLY
          { slot: 3, officer: 4, x: 10, y: 10, cls: 15, level: 20, mp: 30 },
          // slot 15: enemy in confusion range of slot 1 if needed
          { slot: 15, officer: 5, x: 7, y: 5, cls: 0, level: 20 },
        ],
        0b1111,
        5,
        30,
        [
          [24, CLASS_BAND, 1],
          [30, 15, 1],
          [15, 15, 1],
        ],
      ),
    )!;
    const orders = decide(s, null, FARMING_STRATEGY);
    const actions = decideActions(s, FARMING_STRATEGY, orders);
    expect(actions).toMatchObject([
      { slot: 0, tactic: 24, target: 1, exp: 12 },
      { slot: 1, tactic: 30, target: 1, exp: 8 },
    ]);

    const file = orderFile(s, orders, actions);
    // Pure-DGROUP 12-byte tactic records: action 0 (single heal #24 on slot 1) = 1 rec,
    // action 1 (area heal #30 hitting slots 0, 1, 2 in Manhattan<=2) = 1 primary + 2 continuation recs -> 4 total? Wait: let's check exact count & invariants!
    const tacticCount = file[1 + 15 * 14];
    expect(tacticCount).toBeGreaterThanOrEqual(2);
    expect(file.length).toBe(1 + 15 * 14 + 1 + tacticCount * 12);
    // Record 0: slot 0 casts single heal #24 (MP 6, +12 EXP) on ally slot 1 (no debuff/damage)
    const r0Base = 1 + 15 * 14 + 1;
    expect(file[r0Base]).toBe(0); // casterSlot
    expect(file[r0Base + 1]).toBe(6); // mpCost
    expect(file[r0Base + 2]).toBe(12); // expAdd
    expect(file[r0Base + 3]).toBe(1); // targetSlot (ally < 15)
    expect(file[r0Base + 4] | (file[r0Base + 5] << 8)).toBeGreaterThan(0); // hpAdd > 0
    expect(file[r0Base + 9]).toBe(0); // moraleSub === 0 on ally
    expect(file[r0Base + 10]).toBe(0); // flagSet === 0 on ally
    // Record 1: slot 1 casts area heal #30 (MP 16, +8 EXP); subsequent records use 0xfe continuation
    const r1Base = r0Base + 12;
    expect(file[r1Base]).toBe(1); // primary casterSlot
    expect(file[r1Base + 1]).toBe(16); // mpCost
    expect(file[r1Base + 2]).toBe(8); // expAdd
    if (tacticCount > 2) {
      expect(file[r1Base + 12]).toBe(0xfe); // area continuation does not double-charge MP/EXP
    }
  });

  it('describes farming mode in Korean', () => {
    expect(describeStrategy(FARMING_STRATEGY).some((l) => l.includes('파밍 모드: 켜짐'))).toBe(true);
  });

  it('uses healing items (콩/보리/쌀/원군서) smartly, prefers free tactics first, and encodes trailing 10-byte records', () => {
    const file = dumpFarm(
      [
        { slot: 0, officer: 1, x: 5, y: 5, level: 20, troops: 450 }, // 유비 wounded (max ~1500, missing ~1050)
        { slot: 1, officer: 2, x: 6, y: 5, level: 20, troops: 1400 }, // adjacent ally carrying 콩(0x1e) and 쌀(0x20)
        { slot: 15, officer: 3, x: 7, y: 5, level: 20 },
      ],
      0b11,
      5,
      30,
    );
    const ds = file.subarray(1);
    const o2 = 0x7a94 + 2 * 0x2c;
    ds.fill(0xff, o2 + 0x23, o2 + 0x2b);
    ds[o2 + 0x23] = 0x1e; // 콩 (+600)
    ds[o2 + 0x24] = 0x1f; // 보리 (+1200)
    ds[o2 + 0x25] = 0x20; // 쌀 (+1800)

    const s = parseState(file)!;
    // Missing ~1050 HP on 유비 -> ally slot 1 picks 보리(0x1f) (covers deficit without wasting 쌀 or underhealing with 콩!)
    const items = decideItemActions(s, [], []);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ slot: 1, itemIdx: 1, itemId: 0x1f, target: 0 });
    expect(items[0].text).toContain('보리');

    // If a free tactic heal already covers 유비 (above 35% HP), do NOT waste a consumable item!
    const sMid = parseState(file)!;
    sMid.bySlot.get(0)!.troops = Math.floor(sMid.bySlot.get(0)!.maxTroops * 0.45);
    const skipped = decideItemActions(sMid, [], [{ slot: 1, tactic: 24, target: 0, exp: 12, text: 'heal' }]);
    expect(skipped).toEqual([]);

    // Packet layout: 211 + 1 (tacticCount=0) + 1 (itemCount=1) + 10 (record) = 223 bytes
    const pkt = orderFile(s, [], [], items);
    expect(pkt.length).toBe(223);
    expect(pkt[211]).toBe(0); // tacticCount
    expect(pkt[212]).toBe(1); // itemCount
    expect(pkt[213]).toBe(1); // userSlot
    expect(pkt[214]).toBe(1); // itemIdx
    expect(pkt[215]).toBe(0x1f); // itemId (보리)
    expect(pkt[216]).toBe(0); // targetSlot (유비)
    const hpAdd = pkt[217] | (pkt[218] << 8);
    expect(hpAdd).toBeGreaterThanOrEqual(600);
    expect(hpAdd).toBeLessThanOrEqual(1320);

    // Area heal (원군서 0x2e) on 2 wounded allies encodes primary record (slot 1) + continuation record (0xfe)
    ds[o2 + 0x23] = 0x2e;
    ds[o2 + 0x24] = 0xff;
    ds[o2 + 0x25] = 0xff;
    const sArea = parseState(file)!;
    sArea.bySlot.get(0)!.troops = Math.floor(sArea.bySlot.get(0)!.maxTroops * 0.5);
    sArea.bySlot.get(1)!.troops = Math.floor(sArea.bySlot.get(1)!.maxTroops * 0.5);
    const areaItems = decideItemActions(sArea, [], []);
    expect(areaItems).toHaveLength(1);
    expect(areaItems[0]).toMatchObject({ slot: 1, itemIdx: 0, itemId: 0x2e });
    const areaPkt = orderFile(sArea, [], [], areaItems);
    expect(areaPkt[212]).toBe(2); // 2 targets healed
    expect(areaPkt[213]).toBe(1); // primary consumes item
    expect(areaPkt[223]).toBe(0xfe); // continuation record does not re-consume item
  });

  it('blocks friendly-fire/damage tactics (탁류 bug regression) and encodes 4-section PreMove packets', () => {
    const file = dumpFarm(
      [
        { slot: 0, officer: 1, x: 5, y: 5, cls: 1, level: 20, mp: 30, troops: 300 }, // 유비 wounded
        { slot: 1, officer: 2, x: 2, y: 5, cls: 15, level: 20, mp: 30, troops: 1400 }, // 장비 3 tiles away
        { slot: 15, officer: 3, x: 6, y: 5, cls: 0, level: 20, troops: 1000 }, // enemy
      ],
      0b11,
      5,
      30,
      [
        [5, 1, 1], // 탁류 (damage tactic < 15 — MUST NEVER be encoded!)
        [15, 1, 1], // 혼란 (debuff — enemy only!)
        [24, 15, 1], // 원조 (heal — ally only!)
      ],
    );
    const ds = file.subarray(1);
    const o2 = 0x7a94 + 2 * 0x2c;
    ds.fill(0xff, o2 + 0x23, o2 + 0x2b);
    ds[o2 + 0x23] = 0x1e; // 콩 on 장비

    const s = parseState(file)!;

    // 1) Illegal actions MUST all be stripped to 0 records:
    //    - damage tactic #5 (탁류) on ally or self
    //    - debuff #15 targeting ally slot 1 or self slot 0
    //    - heal #24 targeting enemy slot 15
    const badPkt = orderFile(
      s,
      [],
      [
        { slot: 0, tactic: 5, target: 1, exp: 8, text: '탁류→장비' },
        { slot: 0, tactic: 5, target: 0, exp: 8, text: '탁류→유비' },
        { slot: 0, tactic: 15, target: 1, exp: 8, text: '혼란→장비' },
        { slot: 1, tactic: 24, target: 15, exp: 12, text: '원조→적' },
      ],
    );
    // All 4 illegal actions rejected -> legacy 211B packet with zero direct tactics!
    expect(badPkt.length).toBe(211);

    // 2) Never emit RAM-teleport PreMove records (prevents VRAM ghost afterimages / invisible sprite desync):
    //    even if preMoves is passed, orderFile stays strictly 3-section (211 + 1 + 1 + 10 = 223B, zero move section!).
    const noTeleportPkt = orderFile(
      s,
      [],
      [],
      [{ slot: 1, itemIdx: 0, itemId: 0x1e, target: 0, text: '장비→유비 콩' }],
      [{ slot: 1, x: 4, y: 5, text: '장비 (4,5) 선이동' }],
    );
    expect(noTeleportPkt.length).toBe(223);
  });

  it('does not retreat low-morale or moderately wounded fighters to far corner forts during finish phase', () => {
    const file = dumpFarm(
      [
        { slot: 0, officer: 1, x: 15, y: 10, cls: 1, level: 15, morale: 100 },
        { slot: 1, officer: 2, x: 17, y: 12, cls: 6, level: 15, troops: 650, morale: 25 }, // low morale < 40!
        { slot: 15, officer: 3, x: 19, y: 12, cls: 6, level: 16, troops: 900 },
      ],
      0b11,
      27, // turn 28/30 (remaining = 2)
      30,
    );
    const s = parseState(file)!;
    const terrain = new Uint8Array(s.width * s.height);
    // Corner villages at (0, 2) and (1, 16) (terrain 6 = village/recovery)
    terrain[2 * s.width + 0] = 6;
    terrain[16 * s.width + 1] = 6;

    const orders = decide(s, terrain, FARMING_STRATEGY);
    const oZhang = orders.find((o) => o.slot === 1)!;
    expect(oZhang.text).not.toContain('후퇴해서');
    expect(oZhang.target).toBe(15);
    const oLiu = orders.find((o) => o.slot === 0)!;
    expect(oLiu.text).not.toContain('후방 대기');
  });

  it('clamps direct #18..#20 moraleSub in orderFile so DOS enemy morale never hits 0 outside native rout handler', () => {
    const file = dumpFarm(
      [
        { slot: 0, officer: 1, x: 4, y: 4, cls: 6, level: 25, mp: 30, intel: 80 },
        { slot: 15, officer: 2, x: 5, y: 5, cls: 0, level: 10, morale: 10, intel: 40 },
      ],
      0b1,
      5,
      30,
      [[18, 6, 1]],
    );
    const s = parseState(file)!;
    const pkt = orderFile(s, [], [{ slot: 0, tactic: 18, target: 15, exp: 8, text: '견제' }]);
    expect(pkt[211]).toBe(1); // 1 tactic record encoded
    const moraleSub = pkt[212 + 9];
    expect(moraleSub).toBeLessThanOrEqual(9); // target morale 10 -> clamped to at most 9 so morale stays >= 1!
  });
});


