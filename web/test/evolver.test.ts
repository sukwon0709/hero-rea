import { describe, expect, it } from 'vitest';
import {
  decide,
  decideActions,
  EVOLVED_STRATEGY,
  FARMING_STRATEGY,
  parseState,
  sanitizeFarmingParams,
  STATE_SIZE,
} from '../src/commander';
import { CLASS_COUNT } from '../src/engine/battle/types';
import {
  adaptFromTurn,
  createLearningMemory,
  DEFAULT_BENCHMARKS,
  DEFAULT_SEEDS,
  evaluateStrategy,
  evolveStrategy,
  evolveStrategyAsync,
  genomeKey,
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
    ds[r + 0xc] = 100;
    const o = 0x7a94 + (i + 1) * 0x2c;
    ds[o + 0x1a] = 70;
    ds[o + 0x1e] = 1000 & 0xff;
    ds[o + 0x1f] = 1000 >> 8;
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
  it('provides 10 diverse scenarios and 8 seeds and avoids intel=94 Lv.99 MP overflow', () => {
    expect(DEFAULT_BENCHMARKS).toHaveLength(10);
    expect(DEFAULT_BENCHMARKS.some((b) => b.id === 'tactic_marsh')).toBe(true);
    expect(DEFAULT_BENCHMARKS.some((b) => b.id === 'static_castle')).toBe(true);
    expect(DEFAULT_SEEDS).toHaveLength(8);
    const capTrap = DEFAULT_BENCHMARKS.find((b) => b.id === 'cap_trap')!;
    const m = simulateBattle(capTrap, FARMING_STRATEGY, 7);
    expect(m.turnsUsed).toBeGreaterThan(0);
    expect(m.totalExp).toBeGreaterThan(0);
    expect(m.mpOverflowCount).toBe(0);
  });

  it('sanitizes and executes new farming genes (balanced, safe-follow, bossMargin, allowEarlyFarm, midCombat, leaderRole, terrainSense)', () => {
    const fp = sanitizeFarmingParams({
      spareEnemies: 2,
      finishTurns: 4,
      tacticOrder: 'balanced',
      bandRole: 'safe-follow',
      bossMargin: 0.9, // clamped to 0.5
      allowEarlyFarm: true,
      midCombat: 'focus-commander',
      leaderRole: 'safe-rear',
      terrainSense: 'cautious',
    });
    expect(fp).toEqual({
      spareEnemies: 2,
      finishTurns: 4,
      tacticOrder: 'balanced',
      bandRole: 'safe-follow',
      bossMargin: 0.5,
      allowEarlyFarm: true,
      midCombat: 'focus-commander',
      leaderRole: 'safe-rear',
      terrainSense: 'cautious',
    });

    const s = makeDump(2, 20, 0, 2, 4, 800);
    const st = { ...FARMING_STRATEGY, chaseRange: 20, farmingParams: fp };
    const orders = decide(s, null, st);
    expect(orders[0]).toMatchObject({ mode: 0, target: 15 });
    expect(decideActions(s, { ...FARMING_STRATEGY, farmingParams: { ...fp, allowEarlyFarm: false } }, orders)).toEqual([]);
    expect(genomeKey(st)).not.toBe(genomeKey(FARMING_STRATEGY));
  });

  it('avoids rain-boosted 탁류 plains/water in favor of tactic-immune fortress/village tiles', () => {
    const s = makeDump(2, 24, 0, 2, 3, 800);
    s.weather = 4; // rain: water/탁류 +25% dmg on plain(0) and river(4)
    const u = s.bySlot.get(0)!;
    u.x = 3;
    u.y = 5;
    u.cls = 1; // move 4, reach 2
    // Enemy sorcerer at (8,5) with MP and water tactic (#5) threatening plains/river in front.
    const foe = s.bySlot.get(15)!;
    foe.x = 8;
    foe.y = 5;
    foe.cls = 15;
    foe.mp = 40;
    s.learnTable = new Uint8Array(s.learnTable.length).fill(0xff);
    s.learnTable[5 * CLASS_COUNT + 15] = 1;

    const terrain = new Uint8Array(s.width * s.height); // all plain (0) — vulnerable to 탁류!
    terrain[5 * s.width + 5] = 4; // river right in front
    terrain[4 * s.width + 4] = 13; // immune fortress (+30% DEF) slightly north-east

    const orders = decide(s, terrain, EVOLVED_STRATEGY);
    const uOrder = orders.find((o) => o.slot === 0)!;
    expect(uOrder.mode).toBe(4); // MODE_MOVE_ONLY onto safe immune tile (not blindly rushing onto river!)
    expect(terrain[uOrder.ty * s.width + uOrder.tx]).toBe(13);
    expect(uOrder.text).toMatch(/탁류|면역/);
  });

  it('emergency-protects hurt Liu Bei with actual HP heal (#24) instead of morale heal (#21)', () => {
    const s = makeDump(2, 20, 0, 2, 4, 800);
    // Slot 0 (유비) hurt below 65% HP and morale 90; slot 1 (군악대) knows both #21 (morale) and #24 (HP).
    const leader = s.bySlot.get(0)!;
    leader.troops = Math.floor(leader.maxTroops * 0.5);
    leader.morale = 90;
    const band = s.bySlot.get(1)!;
    band.cls = 12;
    band.mp = 40;
    s.learnTable = new Uint8Array(s.learnTable.length).fill(0xff);
    s.learnTable[21 * CLASS_COUNT + 12] = 1; // morale heal (cheaper MP, must NOT be picked for emergency HP!)
    s.learnTable[24 * CLASS_COUNT + 12] = 1; // HP heal

    const actions = decideActions(s, EVOLVED_STRATEGY, []);
    expect(actions.length).toBeGreaterThanOrEqual(1);
    expect(actions[0]).toMatchObject({ slot: 1, tactic: 24, target: 0 });
  });

  it('evaluates, caches, populates diverse hallOfFame, and evolves monotonically', () => {
    const quickScenarios = DEFAULT_BENCHMARKS.slice(0, 3);
    const result = evolveStrategy(FARMING_STRATEGY, {
      generations: 6,
      population: 6,
      elites: 2,
      scenarios: quickScenarios,
      seeds: [7, 19],
      rngSeed: 2026,
    });
    expect(result.history).toHaveLength(6);
    expect(result.generationsRun).toBe(6);
    expect(result.stoppedReason).toBe('max-generations');
    expect(result.uniqueEvaluated).toBeGreaterThan(0);
    expect(result.cacheHits).toBeGreaterThanOrEqual(0);
    expect(result.hallOfFame.length).toBeGreaterThanOrEqual(2);
    const keys = new Set(result.hallOfFame.map((h) => h.key));
    expect(keys.size).toBe(result.hallOfFame.length);
    expect(result.best.avgFitness).toBeGreaterThanOrEqual(result.baseline.avgFitness);
    expect(result.best.totalOverflows).toBe(0);
    for (let i = 1; i < result.history.length; i++) {
      expect(result.history[i].bestFitness).toBeGreaterThanOrEqual(result.history[i - 1].bestFitness);
    }
    const recheck = evaluateStrategy(result.bestStrategy, quickScenarios, [7, 19]);
    expect(recheck.avgFitness).toBe(result.best.avgFitness);
  });

  it('exports EVOLVED_STRATEGY beating FARMING_STRATEGY across all 10 scenarios × 8 seeds with high leader HP', () => {
    const base = evaluateStrategy(FARMING_STRATEGY, DEFAULT_BENCHMARKS, DEFAULT_SEEDS);
    const champ = evaluateStrategy(EVOLVED_STRATEGY, DEFAULT_BENCHMARKS, DEFAULT_SEEDS);
    expect(champ.totalOverflows).toBe(0);
    expect(champ.avgFitness).toBeGreaterThan(base.avgFitness);
    expect(champ.winRate).toBeGreaterThanOrEqual(0.95);
    expect(champ.leaderDeaths).toBeLessThan(base.leaderDeaths);
    expect(champ.leaderDeaths).toBeLessThanOrEqual(2);
    expect(champ.leaderMinHpRatio).toBeGreaterThanOrEqual(0.74);
    expect(champ.avgLevels).toBeGreaterThan(base.avgLevels);
  });

  it('supports non-blocking chunked evolution and AbortSignal cancellation', async () => {
    const controller = new AbortController();
    const seen: number[] = [];
    const res = await evolveStrategyAsync(FARMING_STRATEGY, {
      generations: 10,
      population: 4,
      elites: 1,
      scenarios: DEFAULT_BENCHMARKS.slice(0, 2),
      seeds: [7],
      chunkSize: 1,
      signal: controller.signal,
      onProgress(log) {
        seen.push(log.gen);
        if (log.gen >= 2) controller.abort();
      },
    });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(res.stoppedReason).toBe('aborted');
    expect(res.generationsRun).toBeLessThan(10);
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

    // Repeated ally retreats must NEVER push retreatAt past 50% (prevents paralyzing fighters at 74% HP)
    let stCap = { ...FARMING_STRATEGY, retreatAt: 0.48, leaderRetreatAt: 0.72 };
    let memCap = createLearningMemory();
    r = adaptFromTurn(makeDump(0, 20, 0, 5, 3, 900), stCap, memCap);
    stCap = r.strategy; memCap = r.memory;
    for (let t = 1; t <= 4; t++) {
      r = adaptFromTurn(makeDump(t, 20, t * 20, 5 - t, 3, 900), stCap, memCap);
      stCap = r.strategy; memCap = r.memory;
    }
    expect(stCap.retreatAt).toBeLessThanOrEqual(0.5);
    expect(stCap.leaderRetreatAt).toBeLessThanOrEqual(0.75);
  });
});
