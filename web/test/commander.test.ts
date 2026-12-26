import { describe, expect, it } from 'vitest';
import {
  hasMpOverflowRisk,
  isSleepingEnemy,
  MODE_ATTACK,
  MODE_HOLD,
  MODE_MOVE,
  MODE_WAIT,
  orderFile,
  parseState,
  STATE_SIZE,
  STATE_SIZE_WITH_TERRAIN,
  TERRAIN_DUMP_SIZE,
} from '../src/commander';
import { maxHp } from '../src/engine/battle/rules';

const NAMES: Record<number, number[]> = {
  1: [0xc0, 0xaf, 0xba, 0xf1], // 유비
  2: [0xb0, 0xfc, 0xbf, 0xec], // 관우
  3: [0xc0, 0xe5, 0xba, 0xf1], // 장비
};

function dump(units: { slot: number; officer: number; x: number; y: number; troops: number; morale?: number }[], mask: number) {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 5;
  const ds = file.subarray(1);
  ds[0xe194] = 20;
  ds[0xe195] = 20;
  ds[0xe196] = 3;
  ds[0xe198] = 1;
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
    ds.set(NAMES[u.officer] ?? NAMES[1], o + 6);
    ds[o + 0x1e] = u.troops & 0xff;
    ds[o + 0x1f] = u.troops >> 8;
    ds[o + 0x20] = 0;
    ds[o + 0x21] = 1;
  }
  return file;
}

const full = maxHp({ cls: 0, level: 1 } as Parameters<typeof maxHp>[0]);

describe('Classic DOS AISTATE.BIN parser & protocol', () => {
  it('parses player mask, officers, and enemies from AISTATE.BIN', () => {
    const s = parseState(
      dump(
        [
          { slot: 0, officer: 1, x: 2, y: 2, troops: full },
          { slot: 1, officer: 2, x: 3, y: 2, troops: full },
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
    expect(s.liveTerrain).toBeUndefined();
    expect(parseState(new Uint8Array(10))).toBeNull();
  });

  it('parses live MAP_CHIP terrain suffix from extended STATE_SIZE_WITH_TERRAIN AISTATE.BIN', () => {
    const base = dump(
      [
        { slot: 0, officer: 1, x: 12, y: 12, troops: full },
        { slot: 15, officer: 3, x: 12, y: 5, troops: full },
      ],
      0b1,
    );
    const ext = new Uint8Array(STATE_SIZE_WITH_TERRAIN);
    ext.set(base, 0);
    // Simulate MAP_CHIP lowering a drawbridge at (12, 11) from water (17) to bridge (18)
    const bridgeIdx = 11 * 20 + 12;
    ext[STATE_SIZE + bridgeIdx] = 18;
    const s = parseState(ext)!;
    expect(s.liveTerrain).toBeInstanceOf(Uint8Array);
    expect(TERRAIN_DUMP_SIZE).toBe(0x03c0);
    expect(s.liveTerrain!.length).toBe(20 * 20);
    expect(s.liveTerrain![bridgeIdx]).toBe(18);
  });

  it('encodes legacy orderFile packets cleanly', () => {
    const s = parseState(
      dump(
        [
          { slot: 1, officer: 1, x: 4, y: 2, troops: full },
          { slot: 15, officer: 3, x: 9, y: 2, troops: full },
        ],
        0b10,
      ),
    )!;
    const pkt = orderFile(s, [{ slot: 1, mode: MODE_HOLD, target: 15, tx: 4, ty: 2, text: 'hold' }]);
    expect(pkt[0]).toBe(5);
    expect(pkt.length).toBe(1 + 15 * 14);
    expect(pkt[1 + 1 * 14 + 5]).toBe(15);
    expect(pkt[1 + 1 * 14 + 0xb]).toBe(MODE_HOLD);
  });

  it('detects Lv.99 intel=94 MP overflow risk and sleeping enemy modes', () => {
    expect(hasMpOverflowRisk({ intel: 94, level: 98 })).toBe(true);
    expect(hasMpOverflowRisk({ intel: 94, level: 97 })).toBe(false);
    expect(hasMpOverflowRisk({ intel: 95, level: 99 })).toBe(false);
    expect(isSleepingEnemy({ mode: MODE_HOLD })).toBe(true);
    expect(isSleepingEnemy({ mode: MODE_WAIT })).toBe(true);
    expect(isSleepingEnemy({ mode: MODE_MOVE })).toBe(false);
    expect(isSleepingEnemy({ mode: MODE_ATTACK })).toBe(false);
  });
});
