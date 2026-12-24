import { describe, expect, it } from 'vitest';
import { itemDisplayName, orderFile, parseState, STATE_SIZE } from '../src/commander';
import { createAiState, rebuildUnitMap } from '../src/engine/battle/ai';
import { useTacticBookItem } from '../src/engine/battle/combat';
import { Rng } from '../src/engine/battle/rules';
import { CLASS_BAND, CLASS_COUNT, LEARN_TABLE_OFFSET, newUnit, NONE, Status, UNIT_SLOTS, type Officer, type Unit } from '../src/engine/battle/types';
import { analyzeCampaignCoach, classFarmTier, officerUrgency, tacticBookSpec } from '../src/level99';

function makeLevel99Dump() {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 5;
  const ds = file.subarray(1);
  ds[0xe194] = 14;
  ds[0xe195] = 12;
  ds[0xe196] = 1;
  ds[0xe198] = 4; // turn 5
  ds[0xe199] = 30; // turnLimit 30
  ds[0xe19a] = 0; // sunny
  ds[0x3ad5] = 0b1111; // slots 0..3 controlled

  // Learn table: only slot 1 (band), slot 2 (cavalry), slot 0 (infantry) have >=15 tactics; slot 3 (martial artist cls=13) has none
  const ltBase = LEARN_TABLE_OFFSET;
  ds.fill(0xff, ltBase, ltBase + 36 * CLASS_COUNT);
  ds[ltBase + 21 * CLASS_COUNT + 1] = 1; // 격려 for cls 1
  ds[ltBase + 21 * CLASS_COUNT + CLASS_BAND] = 1; // 격려 for band
  ds[ltBase + 18 * CLASS_COUNT + 4] = 1; // 견제 for cavalry

  const setUnit = (
    slot: number,
    off: number,
    x: number,
    y: number,
    cls: number,
    lv: number,
    exp: number,
    hp: number,
    intel: number,
    items: number[] = [],
  ) => {
    const r = 0xe2a2 + slot * 14;
    ds[r] = off;
    ds[r + 3] = x;
    ds[r + 4] = y;
    ds[r + 5] = NONE;
    ds[r + 9] = 2; // on field
    ds[r + 0xb] = 1;
    ds[r + 0xc] = 100;
    ds[r + 0xd] = 30;
    const o = 0x7a94 + off * 0x2c;
    ds[o + 0x18] = 80;
    ds[o + 0x19] = 80;
    ds[o + 0x1a] = intel;
    ds[o + 0x1e] = hp & 0xff;
    ds[o + 0x1f] = hp >> 8;
    ds[o + 0x20] = cls;
    ds[o + 0x21] = lv;
    ds[o + 0x22] = exp;
    for (let i = 0; i < 8; i++) ds[o + 0x23 + i] = items[i] ?? NONE;
  };

  // Slot 0: 유비 (Lv.22, surplus vs squad avg -> should yield)
  setUnit(0, 1, 4, 4, 1, 22, 40, 900, 75);
  // Slot 1: 군악대 #1 (Lv.16)
  setUnit(1, 2, 3, 4, CLASS_BAND, 16, 10, 650, 70);
  // Slot 2: 군악대 #2 (Lv.18)
  setUnit(2, 3, 7, 4, CLASS_BAND, 18, 20, 680, 72);
  // Slot 3: 무도가 (+4 class, Lv.15, carrying 초열서 0x28)
  setUnit(3, 4, 5, 4, 13, 15, 5, 720, 60, [0x28]);
  // Slot 15: enemy on plains at (6,4)
  setUnit(15, 10, 6, 4, 1, 18, 0, 800, 60);

  return file;
}

describe('extreme 99-leveling (2099+) intelligence', () => {
  it('decodes all offensive tactic books (0x22..0x2a) accurately and rejects non-book items', () => {
    expect(tacticBookSpec(0x21)).toBeNull();
    expect(tacticBookSpec(0x2b)).toBeNull();

    const rock = tacticBookSpec(0x22)!;
    expect(rock).toMatchObject({ id: 0x22, element: 2, power: 0, rangeShape: 0x80, defaultName: '낙석서' });

    const water = tacticBookSpec(0x25)!;
    expect(water).toMatchObject({ id: 0x25, element: 1, power: 0, rangeShape: 0x80, defaultName: '소용돌이서' });

    const fire = tacticBookSpec(0x28)!;
    expect(fire).toMatchObject({ id: 0x28, element: 0, power: 0, rangeShape: 0x80, defaultName: '초열서' });

    const maxFire = tacticBookSpec(0x2a)!;
    expect(maxFire).toMatchObject({ id: 0x2a, element: 0, power: 2, rangeShape: 0x82, defaultName: '맹화서' });
  });

  it('ranks officerUrgency properly: pinned > +4 class > standard > yielding 유비 > capped/MP-overflow guard', () => {
    const learnTable = new Uint8Array(36 * CLASS_COUNT).fill(0xff);
    learnTable[21 * CLASS_COUNT + 1] = 1; // cls 1 has +8 tactic
    learnTable[21 * CLASS_COUNT + CLASS_BAND] = 1;

    expect(classFarmTier(CLASS_BAND, learnTable).expPerTurn).toBe(12);
    expect(classFarmTier(1, learnTable).expPerTurn).toBe(8);
    expect(classFarmTier(13, learnTable).expPerTurn).toBe(4);

    const ctx = {
      leaderSlot: 0,
      squadAvgLevel: 20,
      squadNeedsExpCount: 4,
      learnTable,
      priorityOfficers: new Set([42]),
    };

    const pinned = officerUrgency({ slot: 2, officer: 42, cls: 1, level: 20, exp: 0, intel: 70 }, ctx);
    const plus4 = officerUrgency({ slot: 3, officer: 43, cls: 13, level: 18, exp: 0, intel: 60 }, ctx);
    const leaderSurplus = officerUrgency({ slot: 0, officer: 1, cls: 1, level: 22, exp: 50, intel: 75 }, ctx);
    const mpGuard = officerUrgency({ slot: 4, officer: 44, cls: 15, level: 98, exp: 90, intel: 94 }, ctx);
    const lv99 = officerUrgency({ slot: 5, officer: 45, cls: 1, level: 99, exp: 0, intel: 80 }, ctx);

    expect(pinned.weight).toBeGreaterThan(plus4.weight);
    expect(plus4.weight).toBeGreaterThan(1.2);
    expect(leaderSurplus.isYielding).toBe(true);
    expect(leaderSurplus.weight).toBeLessThan(1.0);
    expect(mpGuard.weight).toBe(0);
    expect(mpGuard.isYielding).toBe(true);
    expect(lv99.weight).toBe(0);
  });

  it('builds a live 2099+ Campaign Coach report with multi-band detection, boss finisher, and yielding names', () => {
    const s = parseState(makeLevel99Dump())!;
    const report = analyzeCampaignCoach(s, new Set([4]));
    expect(report.bandCount).toBe(2);
    expect(report.totalDeployed).toBe(4);
    expect(report.recommendedBossFinisher?.officer).toBe(4);
    expect(report.yieldNames).toContain('장수#1');
    expect(report.actionTips.some((t) => t.includes('다중 군악대 2기'))).toBe(true);
    expect(report.actionTips.some((t) => t.includes('병법서 1개'))).toBe(true);
    expect(itemDisplayName(s, 0x28)).toBe('초열서');
  });

  it('simulates non-lethal tactic book chip items safely and encodes flags=2 into AIORDER.BIN', () => {
    // 1) Engine simulation: 초열서 on a low-HP enemy clamps HP & morale >= 1, awards combatExp, consumes item
    const width = 10;
    const height = 10;
    const terrain = new Uint8Array(width * height).fill(0); // plains (valid for fire)
    const unitAt = new Uint8Array(width * height).fill(NONE);
    const units: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, i) => newUnit(i));
    const officers: Officer[] = [
      { lead: 80, force: 80, intel: 80, hp: 700, cls: 13, level: 15, exp: 10, items: [0x28, NONE, NONE, NONE, NONE, NONE, NONE, NONE] },
      { lead: 60, force: 60, intel: 50, hp: 25, cls: 1, level: 20, exp: 0, items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE] },
    ];
    units[0].officer = 0;
    units[0].status = Status.Field;
    units[0].x = 4;
    units[0].y = 4;
    units[0].morale = 100;
    units[15].officer = 1;
    units[15].status = Status.Field;
    units[15].x = 5;
    units[15].y = 4;
    units[15].morale = 10;
    const field = { width, height, terrain, unitAt, units, officers };
    rebuildUnitMap(field);
    const learn = new Uint8Array(36 * CLASS_COUNT).fill(0xff);
    const state = Object.assign(createAiState(field, new Rng(11), () => undefined, learn, 0), {
      closeup: false,
      officerIds: [4, 10],
    });

    const res = useTacticBookItem(state, 0, 0, 15, true);
    expect(res.ok).toBe(true);
    expect(officers[1].hp).toBe(1); // non-lethal clamp
    expect(units[15].morale).toBeGreaterThanOrEqual(1);
    expect(officers[0].exp).toBeGreaterThan(10); // awarded combatExp
    expect(officers[0].items[0]).toBe(NONE); // item consumed

    // 2) Binary AIORDER.BIN encoding for aiblob.asm (flags = 2, targetSlot = 15)
    const s = parseState(makeLevel99Dump())!;
    const plains = new Uint8Array(s.width * s.height).fill(0);
    const buf = orderFile(
      s,
      [],
      [],
      [{ slot: 3, itemIdx: 0, itemId: 0x28, target: 15, text: '병법서' }],
      [],
      plains,
    );
    // Layout: seq(1) + playerRecords(210) + tacticCount(1=0) + itemCount(1=1) + 10-byte item record
    const tBase = 1 + s.playerRecords.length;
    expect(buf[tBase]).toBe(0); // tacticCount
    const iBase = tBase + 1;
    expect(buf[iBase]).toBe(1); // itemCount
    const p = iBase + 1;
    expect(buf[p + 0]).toBe(3); // userSlot
    expect(buf[p + 1]).toBe(0); // itemIdx
    expect(buf[p + 2]).toBe(0x28); // itemId (초열서)
    expect(buf[p + 3]).toBe(15); // targetSlot (enemy)
    const hpSub = buf[p + 4] | (buf[p + 5] << 8);
    const expAdd = buf[p + 6] | (buf[p + 7] << 8);
    expect(hpSub).toBeGreaterThan(0);
    expect(expAdd).toBeGreaterThanOrEqual(4);
    expect(buf[p + 9]).toBe(2); // flags bit 1 = non-lethal enemy tactic book
  });
});
