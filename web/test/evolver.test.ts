import { describe, expect, it } from 'vitest';
import { FARMING_STRATEGY, parseState, STATE_SIZE } from '../src/commander';
import {
  adaptFromTurn,
  createLearningMemory,
  DEFAULT_BENCHMARKS,
  evaluateStrategy,
  evolveStrategy,
  simulateBattle,
} from '../src/evolver';

function makeDump(turn: number, turnLimit: number, exp: number, oursCount: number, enemiesCount: number, cmdHp: number) {
  const file = new Uint8Array(STATE_SIZE);
  file[0] = 1;
  const ds = file.subarray(1);
  ds[0xe194] = 16;
  ds[0xe195] = 16;
  ds[0xe198] = turn;
  ds[0xe199] = turnLimit;
  let mask = 0;
  for (let i = 0; i < oursCount; i++) {
    mask |= 1 << i;
    const r = 0xe2a2 + i * 14;
    ds[r] = i + 1;
    ds[r + 3] = 3 + i;
    ds[r + 4] = 5;
    ds[r + 9] = 2;
    const o = 0x7a94 + (i + 1) * 0x2c;
    ds[o + 0x1a] = 70;
    ds[o + 0x1e] = 500 & 0xff;
    ds[o + 0x1f] = 500 >> 8;
    ds[o + 0x20] = 0;
    ds[o + 0x21] = 10;
    ds[o + 0x22] = i === 0 ? exp : 0;
  }
  ds[0x3ad5] = mask & 0xff;
  ds[0x3ad6] = mask >> 8;
  for (let i = 0; i < enemiesCount; i++) {
    const slot = 15 + i;
    const r = 0xe2a2 + slot * 14;
    ds[r] = 50 + i;
    ds[r + 3] = 10 + i;
    ds[r + 4] = 5;
    ds[r + 9] = 2;
    const o = 0x7a94 + (50 + i) * 0x2c;
    const hp = i === 0 ? cmdHp : 500;
    ds[o + 0x1e] = hp & 0xff;
    ds[o + 0x1f] = hp >> 8;
    ds[o + 0x20] = 0;
    ds[o + 0x21] = 10;
  }
  return parseState(file)!;
}

describe('recursive strategy evolver', () => {
  it('simulates full battles with real rules and avoids intel=94 Lv.99 MP overflow', () => {
    const capTrap = DEFAULT_BENCHMARKS.find((b) => b.id === 'cap_trap')!;
    const m = simulateBattle(capTrap, FARMING_STRATEGY, 7);
    expect(m.turnsUsed).toBeGreaterThan(0);
    expect(m.totalExp).toBeGreaterThan(0);
    expect(m.mpOverflowCount).toBe(0);
  });

  it('evaluates and evolves strategy fitness monotonically across generations', () => {
    const result = evolveStrategy(FARMING_STRATEGY, {
      generations: 8,
      population: 8,
      elites: 2,
      seeds: [7, 19],
      rngSeed: 2026,
    });
    expect(result.history).toHaveLength(8);
    expect(result.best.avgFitness).toBeGreaterThanOrEqual(result.baseline.avgFitness);
    expect(result.best.totalOverflows).toBe(0);
    for (let i = 1; i < result.history.length; i++) {
      expect(result.history[i].bestFitness).toBeGreaterThanOrEqual(result.history[i - 1].bestFitness);
    }
    const recheck = evaluateStrategy(result.bestStrategy, DEFAULT_BENCHMARKS, [7, 19]);
    expect(recheck.avgFitness).toBe(result.best.avgFitness);
    console.log(
      'EVOLVE RESULT:',
      JSON.stringify({
        baseline: result.baseline,
        best: result.best,
        bestParams: {
          retreatAt: result.bestStrategy.retreatAt,
          leaderRetreatAt: result.bestStrategy.leaderRetreatAt,
          chaseRange: result.bestStrategy.chaseRange,
          farmingParams: result.bestStrategy.farmingParams,
        },
        curve: result.history.map((h) => ({ gen: h.gen, bestFit: h.bestFitness, avgFit: h.avgFitness, win: h.winRate, exp: h.avgExp, lv: h.avgLevels, turns: h.avgTurns })),
      }),
    );
  });

  it('adapts live strategy when allies retreat, EXP stalls, or battles time out', () => {
    let mem = createLearningMemory();
    let st = { ...FARMING_STRATEGY, retreatAt: 0.4, leaderRetreatAt: 0.6, farmingParams: { spareEnemies: 2, finishTurns: 3, tacticOrder: 'support-first' as const } };

    // Turn 1 snapshot: 3 ours, 1 enemy remaining
    let r = adaptFromTurn(makeDump(0, 20, 0, 3, 1, 900), st, mem);
    st = r.strategy; mem = r.memory;

    // Turn 2: 1 ally lost + 0 EXP gained
    r = adaptFromTurn(makeDump(1, 20, 0, 2, 1, 900), st, mem);
    st = r.strategy; mem = r.memory;
    expect(st.retreatAt).toBeCloseTo(0.45);
    expect(st.leaderRetreatAt).toBeCloseTo(0.65);

    // Turn 3: still 0 EXP -> rotates tacticOrder
    r = adaptFromTurn(makeDump(2, 20, 0, 2, 1, 900), st, mem);
    st = r.strategy; mem = r.memory;
    expect(st.farmingParams!.tacticOrder).toBe('area-first');

    // New battle started after previous hit turn limit -> bumps finishTurns
    const prevEnd = makeDump(19, 20, 50, 2, 1, 800);
    mem.lastSnapshot = { turn: prevEnd.turn, turnLimit: 20, totalExp: 2050, oursCount: 2, enemiesCount: 1, commanderHpRatio: 0.8 };
    r = adaptFromTurn(makeDump(0, 20, 0, 3, 4, 900), st, mem);
    expect(r.strategy.farmingParams!.finishTurns).toBe(4);
    expect(r.memory.timeouts).toBe(1);
  });
});
