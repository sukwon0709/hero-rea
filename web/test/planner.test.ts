import { describe, expect, it } from 'vitest';
import { EVOLVED_STRATEGY, FARMING_STRATEGY, parseState, STATE_SIZE } from '../src/commander';
import { DEFAULT_BENCHMARKS, simulateBattle } from '../src/evolver';
import { planTurn } from '../src/planner';
import { CLASS_COUNT } from '../src/engine/battle/types';

function makeFullDump() {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 7;
  const ds = file.subarray(1);
  ds[0xe194] = 14;
  ds[0xe195] = 11;
  ds[0xe196] = 2;
  ds[0xe198] = 3; // turn 3
  ds[0xe199] = 24; // turnLimit 24
  ds[0xe19a] = 4; // rain
  ds[0x7a84] = 0x10; // closeup enabled
  ds[0x3ad5] = 0b11; // slots 0, 1 controlled

  // Live item table entry #5: +2 movement boots (type 4, value 2)
  ds[0xd09a + 5 * 17 + 0xf] = 2;
  ds[0xd09a + 5 * 17 + 0x10] = 4;

  // Slot 0: 유비
  const r0 = 0xe2a2;
  ds[r0] = 1;
  ds[r0 + 3] = 3;
  ds[r0 + 4] = 5;
  ds[r0 + 5] = 0xff;
  ds[r0 + 9] = 2;
  ds[r0 + 0xb] = 7;
  ds[r0 + 0xc] = 100;
  ds[r0 + 0xd] = 30;
  const o1 = 0x7a94 + 1 * 0x2c;
  ds[o1 + 0x18] = 91; // lead
  ds[o1 + 0x19] = 75; // force
  ds[o1 + 0x1a] = 64; // intel
  ds[o1 + 0x1e] = 800 & 0xff;
  ds[o1 + 0x1f] = 800 >> 8;
  ds[o1 + 0x20] = 1;
  ds[o1 + 0x21] = 15;
  ds[o1 + 0x23] = 5; // item #5 equipped
  for (let i = 1; i < 8; i++) ds[o1 + 0x23 + i] = 0xff;

  // Slot 15: enemy
  const r15 = 0xe2a2 + 15 * 14;
  ds[r15] = 2;
  ds[r15 + 3] = 9;
  ds[r15 + 4] = 5;
  ds[r15 + 5] = 0xff;
  ds[r15 + 9] = 2;
  ds[r15 + 0xb] = 1;
  ds[r15 + 0xc] = 100;
  ds[r15 + 0xd] = 40;
  const o2 = 0x7a94 + 2 * 0x2c;
  ds[o2 + 0x18] = 70;
  ds[o2 + 0x19] = 72;
  ds[o2 + 0x1a] = 88;
  ds[o2 + 0x1e] = 700 & 0xff;
  ds[o2 + 0x1f] = 700 >> 8;
  ds[o2 + 0x20] = 15;
  ds[o2 + 0x21] = 15;
  for (let i = 0; i < 8; i++) ds[o2 + 0x23 + i] = 0xff;

  return file;
}

describe('multi-turn lookahead planner', () => {
  it('parses full combat stats (lead, force, items, closeup, live itemTable) from AISTATE.BIN', () => {
    const s = parseState(makeFullDump())!;
    expect(s.weather).toBe(4);
    expect(s.closeup).toBe(true);
    expect(s.itemTable?.[5]).toEqual({ value: 2, type: 4 });
    const liu = s.bySlot.get(0)!;
    expect(liu.lead).toBe(91);
    expect(liu.force).toBe(75);
    expect(liu.intel).toBe(64);
    expect(liu.items?.[0]).toBe(5);
    expect(liu.items?.[1]).toBe(0xff);
  });

  it('uses iterative deepening within budget and explains its multi-turn decision', () => {
    const s = parseState(makeFullDump())!;
    s.learnTable.fill(0xff);
    s.learnTable[5 * CLASS_COUNT + 15] = 1; // enemy water/탁류
    const terrain = new Uint8Array(s.width * s.height);
    terrain[5 * s.width + 2] = 13; // fortress behind 유비
    terrain[5 * s.width + 5] = 4; // river in front

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 3 });
    expect(res.orders).toHaveLength(1);
    expect(res.evaluated).toBeGreaterThan(3);
    expect(res.depthReached).toBeGreaterThanOrEqual(2);
    expect(res.elapsedMs).toBeLessThan(1200);
    expect(res.best.leaderDeathRate).toBe(0);
    expect(res.best.score).toBeGreaterThanOrEqual(res.baseline.score);
    expect(res.reason).toContain('수읽기');
  });

  it('prevents intel=94 Lv.99 MP overflow on cap_trap under full lookahead battle simulation', () => {
    const capTrap = DEFAULT_BENCHMARKS.find((b) => b.id === 'cap_trap')!;
    const m = simulateBattle(capTrap, EVOLVED_STRATEGY, 7, (bs, terrain, st) => {
      const p = planTurn(bs, terrain, st, { budgetMs: 60, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions };
    });
    expect(m.won).toBe(true);
    expect(m.leaderAlive).toBe(true);
    expect(m.mpOverflowCount).toBe(0);
  });

  it('clears the rainy tactic_marsh scenario with 유비 alive via multi-turn lookahead', () => {
    const marsh = DEFAULT_BENCHMARKS.find((b) => b.id === 'tactic_marsh')!;
    const m = simulateBattle(marsh, FARMING_STRATEGY, 7, (bs, terrain, st) => {
      const p = planTurn(bs, terrain, st, { budgetMs: 120, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions };
    });
    expect(m.won).toBe(true);
    expect(m.leaderAlive).toBe(true);
    expect(m.totalExp).toBeGreaterThan(200);
  });

  it('refuses to camp into timeout on the final turn and takes the winning boss kill', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe198] = 23; // final turn (turn 23 of turnLimit 24)
    ds[0xe199] = 24;
    // Place 유비 adjacent to a low-HP enemy commander on the final turn
    const r0 = 0xe2a2;
    ds[r0 + 3] = 8;
    ds[r0 + 4] = 5;
    const o2 = 0x7a94 + 2 * 0x2c;
    ds[o2 + 0x1e] = 40; // low HP boss killable this turn
    ds[o2 + 0x1f] = 0;

    const s = parseState(file)!;
    const terrain = new Uint8Array(s.width * s.height);
    terrain[5 * s.width + 6] = 13; // tempting fortress behind 유비
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 180, maxDepth: 2 });
    expect(res.best.winRate).toBeGreaterThan(0.5);
    expect(res.best.timeoutRate).toBeLessThan(0.5);
    expect(res.reason).toContain('[돌파]');
  });

  it('breaches static Hold/Wait castle defenders without stalling into timeout', () => {
    const castle = DEFAULT_BENCHMARKS.find((b) => b.id === 'static_castle')!;
    const m = simulateBattle(castle, EVOLVED_STRATEGY, 7, (bs, terrain, st) => {
      const p = planTurn(bs, terrain, st, { budgetMs: 120, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions };
    });
    expect(m.won).toBe(true);
    expect(m.timeout).toBe(false);
    expect(m.leaderAlive).toBe(true);
  });
});
