import { describe, expect, it } from 'vitest';
import { buildTacticalMap, EVOLVED_STRATEGY, FARMING_STRATEGY, MODE_ATTACK, MODE_HOLD, MODE_MOVE, MODE_MOVE_ONLY, MODE_WAIT, parseState, STATE_SIZE } from '../src/commander';
import { DEFAULT_BENCHMARKS, simulateBattle, TACTICAL_BENCHMARKS } from '../src/evolver';
import {
  applyDirectTactic,
  classifyBattlePhase,
  compareRollout,
  compareRolloutTiers,
  DEFAULT_VERIFY_SEEDS,
  evaluateHorizonState,
  evaluateHorizonValue,
  evaluatePlanCandidates,
  extractHorizonFeatures,
  isBetterRollout,
  LEARNED_HORIZON_WEIGHTS,
  makeRolloutSummary,
  planKey,
  planSignature,
  planTurn,
  sequentialBeamSearch,
  setRuntimeHorizonWeights,
  type RolloutSummary,
} from '../src/planner';
import {
  buildSnapshot,
  computeDynamicFinishTurns,
  filterSafeItemActions,
  findLurableSandbag,
  isCombatCrisis,
  pickBossMarchOrder,
  pickChipFarmTarget,
  safeOrders,
  selectSafeChippers,
} from '../src/planner/snapshot';
import { buildMacroPlans } from '../src/planner/macros';
import { findRescueApproachCell } from '../src/planner/candidates';
import { createAiState, planUnit, rebuildUnitMap } from '../src/engine/battle/ai';
import { Rng } from '../src/engine/battle/rules';
import { CLASS_COUNT, NONE, Status, UnitFlag } from '../src/engine/battle/types';
import type { StageIntel } from '../src/stageintel';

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
    const dumpOff = makeFullDump();
    const s = parseState(dumpOff)!;
    expect(s.weather).toBe(4);
    expect(s.closeup).toBe(false); // DS:0x7a84 = 0x10 -> close-ups OFF per MAIN.EXE 1cb6:defe
    const dumpOn = makeFullDump();
    dumpOn[1 + 0x7a84] = 0x04; // 5속 + close-ups ON (bits 4..7 == 0)
    expect(parseState(dumpOn)!.closeup).toBe(true);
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
      const p = planTurn(bs, terrain, st, { budgetMs: 120, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions, itemActions: p.itemActions, preMoves: p.preMoves };
    });
    expect(m.won).toBe(true);
    expect(m.leaderAlive).toBe(true);
    expect(m.mpOverflowCount).toBe(0);
  }, 15_000);

  it('clears the rainy tactic_marsh scenario with 유비 alive via multi-turn lookahead', () => {
    const marsh = DEFAULT_BENCHMARKS.find((b) => b.id === 'tactic_marsh')!;
    const m = simulateBattle(marsh, EVOLVED_STRATEGY, 7, (bs, terrain, st) => {
      const p = planTurn(bs, terrain, st, { maxEvals: 18, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions, itemActions: p.itemActions, preMoves: p.preMoves };
    });
    expect(m.won).toBe(true);
    expect(m.leaderAlive).toBe(true);
    expect(m.totalExp).toBeGreaterThan(200);
  }, 30_000);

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
      const p = planTurn(bs, terrain, st, { budgetMs: 200, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions, itemActions: p.itemActions, preMoves: p.preMoves };
    });
    expect(m.won).toBe(true);
    expect(m.timeout).toBe(false);
    expect(m.leaderAlive).toBe(true);
  }, 15_000);

  it('uses 콩(0x1e) via lookahead to save a critically wounded 유비 when out of heal MP, prefers free heal tactics, and conserves when safe', () => {
    const terrain = new Uint8Array(14 * 11);

    // 1) Critical emergency with 0 MP (no free heal tactic): 유비 at 180 HP boxed in by 2 enemies, carrying 콩(0x1e)
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe198] = 4;
    const r0 = 0xe2a2;
    ds[r0 + 3] = 5;
    ds[r0 + 4] = 5;
    ds[r0 + 0xd] = 0; // 0 MP -> cannot cast free heal tactic!
    const o1 = 0x7a94 + 1 * 0x2c;
    ds[o1 + 0x1e] = 180; // critically low HP!
    ds[o1 + 0x1f] = 0;
    ds[o1 + 0x23] = 0x1e; // 콩 in slot 0
    // Enemy 1 (slot 15) east of 유비 at (6,5)
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 6;
    ds[r15 + 4] = 5;
    const o2 = 0x7a94 + 2 * 0x2c;
    ds[o2 + 0x20] = 0; // infantry (~220 dmg/hit: kills 180 HP 유비, survivable after +600 콩!)
    ds[o2 + 0x19] = 72;
    // Enemy 2 (slot 16) west of 유비 at (4,5) so 유비 cannot simply flee out of both ranges
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 3;
    ds[r16 + 3] = 4;
    ds[r16 + 4] = 5;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 1;
    ds[r16 + 0xc] = 100;
    const o3 = 0x7a94 + 3 * 0x2c;
    ds[o3 + 0x18] = 65;
    ds[o3 + 0x19] = 70;
    ds[o3 + 0x1a] = 50;
    ds[o3 + 0x1e] = 600 & 0xff;
    ds[o3 + 0x1f] = 600 >> 8;
    ds[o3 + 0x20] = 0;
    ds[o3 + 0x21] = 12;
    for (let i = 0; i < 8; i++) ds[o3 + 0x23 + i] = 0xff;

    const sDanger = parseState(file)!;
    sDanger.learnTable.fill(0xff);
    const resDanger = planTurn(sDanger, terrain, EVOLVED_STRATEGY, { budgetMs: 250, maxDepth: 2 });
    expect(resDanger.itemActions).toHaveLength(1);
    expect(resDanger.itemActions[0]).toMatchObject({ slot: 0, itemIdx: 0, itemId: 0x1e, target: 0 });
    expect(resDanger.best.leaderDeathRate).toBe(0);

    // 2) Same critical pinch, but with 30 MP and free heal tactic #24 available -> prefers FREE tactic (+8 EXP) & conserves 콩!
    ds[r0 + 0xd] = 30;
    const sFreeTactic = parseState(file)!;
    sFreeTactic.learnTable.fill(0xff);
    sFreeTactic.learnTable[24 * CLASS_COUNT + 1] = 1;
    const resFree = planTurn(sFreeTactic, terrain, EVOLVED_STRATEGY, { budgetMs: 250, maxDepth: 2 });
    expect(resFree.actions.some((a) => a.tactic === 24 && a.target === 0)).toBe(true);
    expect(resFree.itemActions).toEqual([]);

    // 3) Safe & healthy: 유비 at full HP far from enemy with 콩 and 0 MP -> MUST conserve it!
    const fileSafe = makeFullDump();
    const dsSafe = fileSafe.subarray(1);
    dsSafe[0xe2a2 + 0xd] = 0;
    const o1Safe = 0x7a94 + 1 * 0x2c;
    dsSafe[o1Safe + 0x1e] = 1200 & 0xff;
    dsSafe[o1Safe + 0x1f] = 1200 >> 8;
    dsSafe[o1Safe + 0x23] = 0x1e;
    const sSafe = parseState(fileSafe)!;
    sSafe.learnTable.fill(0xff);
    const resSafe = planTurn(sSafe, terrain, EVOLVED_STRATEGY, { budgetMs: 180, maxDepth: 2 });
    expect(resSafe.itemActions).toEqual([]);
  });

  it('defers battle-ending commander duels while non-boss enemies remain, and executes non-ending or post-sweep duels immediately', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    // Place duelist 유비 (slot 0, officer 1) at (6, 5), non-boss enemy (slot 16, officer 3) at (4, 5),
    // and enemy commander (slot 15, officer 2) at (9, 5).
    const r0 = 0xe2a2;
    ds[r0 + 3] = 6;
    ds[r0 + 4] = 5;
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 9;
    ds[r15 + 4] = 5;
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 3;
    ds[r16 + 3] = 4;
    ds[r16 + 4] = 5;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 1;
    ds[r16 + 0xc] = 100;
    const o3 = 0x7a94 + 3 * 0x2c;
    ds[o3 + 0x18] = 50;
    ds[o3 + 0x19] = 50;
    ds[o3 + 0x1a] = 40;
    ds[o3 + 0x1e] = 500 & 0xff;
    ds[o3 + 0x1f] = 500 >> 8;
    ds[o3 + 0x20] = 0;
    ds[o3 + 0x21] = 8;
    for (let i = 0; i < 8; i++) ds[o3 + 0x23 + i] = 0xff;

    const s = parseState(file)!;
    const terrain = new Uint8Array(s.width * s.height);

    // Case 1: Commander duel while non-boss slot 16 is still alive and turns remain -> DEFER commander duel, sweep slot 16 first!
    const bossDuelIntel = {
      duels: [{ actorOfficer: 1, enemyOfficer: 2, givesItem: false, defeatsEnemy: true, endsBattle: true, removesCount: 1 }],
      victoryOfficer: 2,
      defeatOfficer: 1,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
    };
    const resDeferred = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 250, maxDepth: 2, stageIntel: bossDuelIntel });
    const o0Def = resDeferred.orders.find((o) => o.slot === 0)!;
    const adjBoss = Math.abs(o0Def.tx - 9) + Math.abs(o0Def.ty - 5) === 1;
    expect(adjBoss).toBe(false);
    expect(o0Def.target).not.toBe(15);
    expect(resDeferred.reason).toContain('[일기토 예약]');

    // Case 2: Non-boss enemy (slot 16) already routed -> ONLY commander remains -> IMMEDIATELY steer to commander duel!
    ds[r16 + 9] = 0; // slot 16 off field
    const sPostSweep = parseState(file)!;
    const resFinish = planTurn(sPostSweep, terrain, EVOLVED_STRATEGY, { budgetMs: 250, maxDepth: 2, stageIntel: bossDuelIntel });
    const o0Fin = resFinish.orders.find((o) => o.slot === 0)!;
    const adjBossNow = Math.abs(o0Fin.tx - 9) + Math.abs(o0Fin.ty - 5) === 1;
    expect(o0Fin.target === 15 || adjBossNow).toBe(true);
    expect(resFinish.reason).toContain('[일기토]');
  });

  it('avoids stepping onto a premature escape exit tile when combat victory gives team EXP', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    // Put 유비 (slot 0, officer 1) at (3, 5), enemy at (7, 5), and a tempting fortress at (2, 5) that is ALSO an escape exit!
    const r0 = 0xe2a2;
    ds[r0 + 3] = 3;
    ds[r0 + 4] = 5;
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 7;
    ds[r15 + 4] = 5;
    const s = parseState(file)!;
    const terrain = new Uint8Array(s.width * s.height);
    terrain[5 * s.width + 2] = 13; // fortress at exit tile (2, 5)
    const stageIntel = {
      duels: [],
      victoryOfficer: 2,
      defeatOfficer: 1,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [{ officer: 1, x1: 2, y1: 5, x2: 2, y2: 5, teamBonusExp: 10 }],
      preferredVictory: 'combat-team-exp' as const,
    };
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 250, maxDepth: 2, stageIntel });
    const o0 = res.orders.find((o) => o.slot === 0)!;
    expect(o0.tx === 2 && o0.ty === 5).toBe(false);
  });

  it('reaches Depth 4 (8 ply = 4 full turns) under deep budget mode', () => {
    const s = parseState(makeFullDump())!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(s.width * s.height);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 2500, maxDepth: 4 });
    expect(res.depthReached).toBe(4);
    expect(res.reason).toContain('4턴(8수)');
    expect(res.best.leaderDeathRate).toBe(0);
  });

  it('never emits RAM-teleport preMoves (prevents ghost afterimages) and escorts wounded allies via native movement', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0x3ad5] = 0b11; // slots 0 and 1 controlled
    // Slot 0: 유비 at (5,5), 260 HP, 0 MP, NO items
    const r0 = 0xe2a2;
    ds[r0 + 3] = 5;
    ds[r0 + 4] = 5;
    ds[r0 + 0xd] = 0; // 0 MP
    const o1 = 0x7a94 + 1 * 0x2c;
    ds[o1 + 0x1e] = 260 & 0xff;
    ds[o1 + 0x1f] = 260 >> 8;
    for (let i = 0; i < 8; i++) ds[o1 + 0x23 + i] = 0xff;

    // Slot 1: teammate at (2,5) — 3 tiles away from 유비, carrying 콩(0x1e), cavalry (move 6)
    const r1 = 0xe2a2 + 1 * 14;
    ds[r1] = 4;
    ds[r1 + 3] = 2;
    ds[r1 + 4] = 5;
    ds[r1 + 5] = 0xff;
    ds[r1 + 9] = 2;
    ds[r1 + 0xb] = 7;
    ds[r1 + 0xc] = 100;
    ds[r1 + 0xd] = 0;
    const o4 = 0x7a94 + 4 * 0x2c;
    ds[o4 + 0x18] = 80;
    ds[o4 + 0x19] = 85;
    ds[o4 + 0x1a] = 55;
    ds[o4 + 0x1e] = 900 & 0xff;
    ds[o4 + 0x1f] = 900 >> 8;
    ds[o4 + 0x20] = 2;
    ds[o4 + 0x21] = 14;
    for (let i = 0; i < 8; i++) ds[o4 + 0x23 + i] = 0xff;
    ds[o4 + 0x23] = 0x1e; // 콩 (+600)

    // Enemy at (7,5) threatening 유비
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 7;
    ds[r15 + 4] = 5;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(s.width * s.height);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2 });
    // Strictly ZERO RAM-teleport preMoves!
    expect(res.preMoves).toEqual([]);
    expect(res.best.leaderDeathRate).toBe(0);
  });

  it('collects reachable safe treasures and avoids stepping into area ambushes when wounded', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    const r0 = 0xe2a2;
    ds[r0 + 3] = 3;
    ds[r0 + 4] = 5;
    const o1 = 0x7a94 + 1 * 0x2c;
    ds[o1 + 0x1e] = 320 & 0xff; // wounded 유비 (~29% HP)
    ds[o1 + 0x1f] = 320 >> 8;
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 11;
    ds[r15 + 4] = 5;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(s.width * s.height);
    const stageIntel = {
      duels: [],
      victoryOfficer: 2,
      defeatOfficer: 1,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
      treasures: [{ officer: 0x400, x1: 2, y1: 5, x2: 2, y2: 5, itemIds: [0x20] }],
      ambushes: [{ kind: 'area' as const, officer: 0x400, x1: 5, y1: 3, x2: 8, y2: 7, turn: 0, spawnCount: 3 }],
    };
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2, stageIntel });
    const o0 = res.orders.find((o) => o.slot === 0)!;
    // Must not charge into the ambush zone (x in [5..8]) while wounded
    expect(o0.tx >= 5 && o0.tx <= 8 && o0.ty >= 3 && o0.ty <= 7).toBe(false);
  });

  it('supports portfolioVariant and parallel 17-seed verification via evaluatePlanCandidates', () => {
    const s = parseState(makeFullDump())!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(s.width * s.height);
    const r0 = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 220, maxDepth: 2, portfolioVariant: 0 });
    const r1 = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 220, maxDepth: 2, portfolioVariant: 1 });
    expect(DEFAULT_VERIFY_SEEDS).toHaveLength(17);
    expect(r0.topCandidates && r0.topCandidates.length > 0).toBe(true);
    const merged = [...(r0.topCandidates ?? []), ...(r1.topCandidates ?? [])].slice(0, 4);
    const verified = evaluatePlanCandidates(s, terrain, EVOLVED_STRATEGY, merged, 2, DEFAULT_VERIFY_SEEDS.slice(0, 5));
    expect(verified).toHaveLength(merged.length);
    for (const v of verified) {
      expect(Number.isFinite(v.score)).toBe(true);
      expect(v.leaderDeathRate).toBeGreaterThanOrEqual(0);
    }
  });

  it('computes chokepoint narrowness, relative terrain advantage, MODE_HOLD reach, and mobile vs sleeping aggro accurately', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    // Slot 15: mobile charging enemy (mode 1) at (8, 5)
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 8;
    ds[r15 + 4] = 5;
    ds[r15 + 0xb] = 1; // MODE_ATTACK (mobile)
    // Slot 16: fixed garrison enemy (mode 2 = HOLD) at (12, 5) -> move=0, reach=1
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 3;
    ds[r16 + 3] = 12;
    ds[r16 + 4] = 5;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 2; // MODE_HOLD (stationary!)
    ds[r16 + 0xc] = 100;
    const o3 = 0x7a94 + 3 * 0x2c;
    ds[o3 + 0x18] = 70;
    ds[o3 + 0x19] = 70;
    ds[o3 + 0x1a] = 50;
    ds[o3 + 0x1e] = 800 & 0xff;
    ds[o3 + 0x1f] = 800 >> 8;
    ds[o3 + 0x20] = 0; // infantry reach 1
    ds[o3 + 0x21] = 12;
    for (let i = 0; i < 8; i++) ds[o3 + 0x23 + i] = 0xff;

    const s = parseState(file)!;
    const terrain = new Uint8Array(s.width * s.height);
    // Build a fortress chokepoint at (5,5) flanked north/south by impassable cliffs (3)
    terrain[4 * s.width + 5] = 3;
    terrain[6 * s.width + 5] = 3;
    terrain[5 * s.width + 5] = 13; // fortress (+30% DEF + recovery)
    const tmap = buildTacticalMap(s, terrain);

    expect(tmap.hasMobileEnemies).toBe(true);
    expect(tmap.hasSleepingEnemies).toBe(true);
    expect(tmap.openNeighborsAt(5, 5)).toBe(2); // narrow 2-exit chokepoint
    expect(tmap.openNeighborsAt(2, 2)).toBe(4); // open plains
    expect(tmap.terrainAdvantageAt(5, 5, 5 * s.width + 5)).toBeGreaterThan(
      tmap.terrainAdvantageAt(2, 2, 2 * s.width + 2) + 45,
    );
    // MODE_HOLD infantry at (12,5) ONLY threatens distance 1 ((11,5)), NOT (9,5)!
    expect(tmap.sleepingAttackersAt(11, 5)).toBe(1);
    expect(tmap.sleepingAttackersAt(9, 5)).toBe(0);
    // Mobile enemy at (8,5) threatens (6,5) as active attacker
    expect(tmap.activeAttackersAt(6, 5)).toBe(1);
    expect(tmap.sleepingAttackersAt(6, 5)).toBe(0);
  });

  it('defeats mixed_aggro_ambush piecemeal and holds bridge_chokepoint outnumbered with 유비 alive', () => {
    const mixed = TACTICAL_BENCHMARKS.find((b) => b.id === 'mixed_aggro_ambush')!;
    const bridge = TACTICAL_BENCHMARKS.find((b) => b.id === 'bridge_chokepoint')!;

    const mMixed = simulateBattle(mixed, EVOLVED_STRATEGY, 7, (bs, terrain, st) => {
      const p = planTurn(bs, terrain, st, { maxEvaluations: 95, maxDepth: 2 });
      return { orders: p.orders, actions: p.actions, itemActions: p.itemActions, preMoves: p.preMoves };
    });
    expect(mMixed.won).toBe(true);
    expect(mMixed.leaderAlive).toBe(true);
    expect(mMixed.survivors).toBeGreaterThanOrEqual(4);

    const mBridge = simulateBattle(bridge, EVOLVED_STRATEGY, 7, (bs, terrain, st) => {
      const p = planTurn(bs, terrain, st, { maxEvaluations: 95, maxDepth: 3 });
      return { orders: p.orders, actions: p.actions, itemActions: p.itemActions, preMoves: p.preMoves };
    });
    expect(mBridge.won).toBe(true);
    expect(mBridge.leaderAlive).toBe(true);
    expect(mBridge.survivors).toBeGreaterThanOrEqual(3);
  }, 20_000);

  it('converges a 9-unit army onto a distant boss in finish phase without camping on forests or chasing treasures (Xiapi regression)', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 9;
    const ds = file.subarray(1);
    ds[0xe194] = 24;
    ds[0xe195] = 14;
    ds[0xe196] = 2;
    ds[0xe198] = 24; // turn 25/30 (5 turns left)
    ds[0xe199] = 30;
    ds[0x3ad5] = 0xff; // slots 0..7
    ds[0x3ad6] = 0x01; // slot 8 -> 9 controlled units!

    const startCoords = [
      [17, 7],
      [18, 6],
      [16, 8],
      [18, 8],
      [19, 7],
      [17, 5],
      [19, 5],
      [20, 6],
      [18, 4],
    ];
    for (let i = 0; i < 9; i++) {
      const r = 0xe2a2 + i * 14;
      ds[r] = i + 1;
      ds[r + 3] = startCoords[i][0];
      ds[r + 4] = startCoords[i][1];
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = 7;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 20;
      const o = 0x7a94 + (i + 1) * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 82;
      ds[o + 0x1a] = 65;
      ds[o + 0x1e] = 1000 & 0xff;
      ds[o + 0x1f] = 1000 >> 8;
      ds[o + 0x20] = i === 1 || i === 2 ? 6 : 1; // infantry/cavalry
      ds[o + 0x21] = 15;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    }

    // Distant enemy commander at (5, 5)
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15] = 20;
    ds[r15 + 3] = 5;
    ds[r15 + 4] = 5;
    ds[r15 + 5] = 0xff;
    ds[r15 + 9] = 2;
    ds[r15 + 0xb] = 2; // HOLD
    ds[r15 + 0xc] = 100;
    const o20 = 0x7a94 + 20 * 0x2c;
    ds[o20 + 0x18] = 75;
    ds[o20 + 0x19] = 75;
    ds[o20 + 0x1a] = 55;
    ds[o20 + 0x1e] = 900 & 0xff;
    ds[o20 + 0x1f] = 900 >> 8;
    ds[o20 + 0x20] = 1;
    ds[o20 + 0x21] = 16;
    for (let k = 0; k < 8; k++) ds[o20 + 0x23 + k] = 0xff;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(24 * 14);
    // Tempting +20% forests right under all 9 units!
    for (const [x, y] of startCoords) terrain[y * 24 + x] = 1;

    const stageIntel = {
      duels: [],
      victoryOfficer: 20,
      defeatOfficer: 1,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [{ officer: 1, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 0 }],
      preferredVictory: 'combat-team-exp' as const,
      treasures: [{ officer: 0x400, x1: 22, y1: 2, x2: 22, y2: 2, itemIds: [0x20] }],
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 2, stageIntel });
    expect(res.reason).toContain('[돌파]');
    // ZERO units may chase the treasure at (22, 2) during finish push!
    expect(res.orders.some((o) => o.text.includes('보물'))).toBe(false);
    // At least 7 of 9 units must actively move/charge toward the boss (not HOLD/WAIT on forests!)
    const advancing = res.orders.filter((o) => o.target === 15 || (o.mode !== 2 && o.mode !== 3 && o.tx < 17));
    expect(advancing.length).toBeGreaterThanOrEqual(7);
  });

  it('uses dual-victory emergency escape on the final turn instead of losing by timeout when the boss is unreachable', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe198] = 29; // final turn 30/30!
    ds[0xe199] = 30;
    // 유비 at (4, 0) — 2 tiles from escape exit (2, 0), while boss is unreachable at (13, 10)
    const r0 = 0xe2a2;
    ds[r0 + 3] = 4;
    ds[r0 + 4] = 0;
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15 + 3] = 13;
    ds[r15 + 4] = 10;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(s.width * s.height);
    const stageIntel = {
      duels: [],
      victoryOfficer: 2,
      defeatOfficer: 1,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [{ officer: 1, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 0 }],
      preferredVictory: 'combat-team-exp' as const,
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 250, maxDepth: 2, stageIntel });
    expect(res.best.winRate).toBe(1);
    expect(res.best.timeoutRate).toBe(0);
    const o0 = res.orders.find((o) => o.slot === 0)!;
    expect(o0.tx).toBe(2);
    expect(o0.ty).toBe(0);
  });

  it('focuses a fortified enemy commander during final crunch instead of farming soft archers or retreating', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe194] = 24;
    ds[0xe195] = 20;
    ds[0xe198] = 26; // turn 27/30 (remaining = 3)
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b1111; // 4 player slots controlled
    ds[0x3ad6] = 0;

    // 4 fighters near fortified boss at (18, 12), some with low morale and moderate HP (~45%)
    const ourSpecs = [
      { slot: 0, off: 1, x: 15, y: 12, hp: 1000, morale: 90, cls: 1 }, // 유비 100%
      { slot: 1, off: 2, x: 17, y: 12, hp: 600, morale: 25, cls: 6 },  // 관우 low morale
      { slot: 2, off: 3, x: 18, y: 11, hp: 520, morale: 30, cls: 6 },  // 장비 low morale
      { slot: 3, off: 4, x: 17, y: 13, hp: 480, morale: 28, cls: 1 },  // 관순 low morale
    ];
    for (const sp of ourSpecs) {
      const r = 0xe2a2 + sp.slot * 14;
      ds[r] = sp.off;
      ds[r + 3] = sp.x;
      ds[r + 4] = sp.y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xc] = sp.morale;
      const o = 0x7a94 + sp.off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = sp.hp & 0xff;
      ds[o + 0x1f] = sp.hp >> 8;
      ds[o + 0x20] = sp.cls;
      ds[o + 0x21] = 18;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    }

    // Fortified boss at (18, 12) on fortress tile (terrain 7 = +30% DEF & regen)
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15] = 20;
    ds[r15 + 3] = 18;
    ds[r15 + 4] = 12;
    ds[r15 + 5] = 0xff;
    ds[r15 + 9] = 2;
    ds[r15 + 0xb] = 2; // HOLD
    ds[r15 + 0xc] = 100;
    const o20 = 0x7a94 + 20 * 0x2c;
    ds[o20 + 0x18] = 80;
    ds[o20 + 0x19] = 80;
    ds[o20 + 0x1a] = 60;
    ds[o20 + 0x1e] = 900 & 0xff;
    ds[o20 + 0x1f] = 900 >> 8;
    ds[o20 + 0x20] = 6;
    ds[o20 + 0x21] = 17;
    for (let k = 0; k < 8; k++) ds[o20 + 0x23 + k] = 0xff;

    // Distracting soft archer at (15, 14) on plains with low HP (tempting easy kill!)
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 21;
    ds[r16 + 3] = 15;
    ds[r16 + 4] = 14;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 2;
    ds[r16 + 0xc] = 80;
    const o21 = 0x7a94 + 21 * 0x2c;
    ds[o21 + 0x18] = 55;
    ds[o21 + 0x19] = 55;
    ds[o21 + 0x1a] = 45;
    ds[o21 + 0x1e] = 260 & 0xff;
    ds[o21 + 0x1f] = 260 >> 8;
    ds[o21 + 0x20] = 3; // archer
    ds[o21 + 0x21] = 12;
    for (let k = 0; k < 8; k++) ds[o21 + 0x23 + k] = 0xff;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(24 * 20);
    terrain[12 * 24 + 18] = 7; // boss fortress
    terrain[16 * 24 + 1] = 6;  // distant corner village (1, 16)
    terrain[19 * 24 + 18] = 6; // southern village (18, 19)

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 3 });
    expect(res.best.winRate).toBe(1);
    expect(res.best.timeoutRate).toBe(0);
    // Zero units may retreat to distant villages during final crunch!
    expect(res.orders.some((o) => o.text.includes('후퇴해서') || o.text.includes('안전 회복 이동'))).toBe(false);
    // Majority of fighters focus the boss (slot 15) rather than the distracting archer (slot 16)
    const bossAttackers = res.orders.filter((o) => o.target === 15 || o.mode === 0);
    expect(bossAttackers.length).toBeGreaterThanOrEqual(3);
  });

  it('triggers multi-turn emergency escape at point-of-no-return when fortified boss still has high HP', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe194] = 24;
    ds[0xe195] = 20;
    ds[0xe198] = 26; // turn 27/30 (remaining = 3 turns left!)
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    ds[0x3ad6] = 0;

    // 유비 at (6, 2) — 6 tiles from exit (2, 0), can escape in 2 turns!
    const r0 = 0xe2a2;
    ds[r0] = 1;
    ds[r0 + 3] = 6;
    ds[r0 + 4] = 2;
    ds[r0 + 9] = 2;
    ds[r0 + 0xc] = 100;
    const o1 = 0x7a94 + 1 * 0x2c;
    ds[o1 + 0x18] = 80;
    ds[o1 + 0x19] = 80;
    ds[o1 + 0x1a] = 80;
    ds[o1 + 0x1e] = 1200 & 0xff;
    ds[o1 + 0x1f] = 1200 >> 8;
    ds[o1 + 0x20] = 6; // cavalry move=6
    ds[o1 + 0x21] = 18;
    for (let k = 0; k < 8; k++) ds[o1 + 0x23 + k] = 0xff;

    // Ally at (19, 12) right next to a super-tanky full-HP boss at (20, 12) (so endMinCmdDist === 1!)
    const r1 = 0xe2a2 + 14;
    ds[r1] = 2;
    ds[r1 + 3] = 19;
    ds[r1 + 4] = 12;
    ds[r1 + 9] = 2;
    ds[r1 + 0xc] = 90;
    const o2 = 0x7a94 + 2 * 0x2c;
    ds[o2 + 0x18] = 60;
    ds[o2 + 0x19] = 60;
    ds[o2 + 0x1a] = 50;
    ds[o2 + 0x1e] = 400 & 0xff;
    ds[o2 + 0x1f] = 400 >> 8;
    ds[o2 + 0x20] = 1;
    ds[o2 + 0x21] = 10;
    for (let k = 0; k < 8; k++) ds[o2 + 0x23 + k] = 0xff;

    // Super-tanky boss at (20, 12) with 3000 HP on fortress (cannot die in 3 turns to 1 weak ally!)
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15] = 20;
    ds[r15 + 3] = 20;
    ds[r15 + 4] = 12;
    ds[r15 + 5] = 0xff;
    ds[r15 + 9] = 2;
    ds[r15 + 0xb] = 2;
    ds[r15 + 0xc] = 100;
    const o20 = 0x7a94 + 20 * 0x2c;
    ds[o20 + 0x18] = 95;
    ds[o20 + 0x19] = 95;
    ds[o20 + 0x1a] = 80;
    ds[o20 + 0x1e] = 3000 & 0xff;
    ds[o20 + 0x1f] = 3000 >> 8;
    ds[o20 + 0x20] = 6;
    ds[o20 + 0x21] = 30;
    for (let k = 0; k < 8; k++) ds[o20 + 0x23 + k] = 0xff;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(24 * 20);
    terrain[12 * 24 + 20] = 7;

    const stageIntel = {
      duels: [],
      victoryOfficer: 20,
      defeatOfficer: 1,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [{ officer: 1, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 0 }],
      preferredVictory: 'combat-team-exp' as const,
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 3, stageIntel });
    expect(res.best.winRate).toBe(1);
    expect(res.best.timeoutRate).toBe(0);
    const o0 = res.orders.find((o) => o.slot === 0)!;
    // 유비 must sprint strictly closer to exit (2, 0) (initial dist = 6)
    expect(Math.abs(o0.tx - 2) + Math.abs(o0.ty - 0)).toBeLessThan(6);
  });

  it('prefers 0-MP physical kill over wasting tactics, fires 소용돌이 on plains, and isolates sleeping southern boss while fighting mobile vanguard', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe194] = 24;
    ds[0xe195] = 20;
    ds[0xe198] = 6; // turn 7/30 (mid-battle, NOT inFinish!)
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b1111;
    ds[0x3ad6] = 0;

    // Slot 0: 유비 (cls 1 infantry) safe on forest at (16, 4)
    // Slot 1: 관우 (cls 6 cavalry) at (15, 5), next to low-HP mobile vanguard (slot 16 at 14,5) -> should melee kill (0 MP), NOT cast #21 격려!
    // Slot 2: 간옹 (cls 15 sorcerer) at (17, 5) with water tactic 소용돌이 (#6) -> should fire water tactic at healthy mobile enemy on plains (slot 17 at 15,3)
    // Slot 3: 동량 (cls 14 mountain bandit, moveType 3) at (18, 4) next to +30% mountain ridge (17,3) & (18,3)
    const ourSpecs = [
      { slot: 0, off: 1, x: 16, y: 4, hp: 1000, mp: 30, cls: 1, force: 80, intel: 80 },
      { slot: 1, off: 2, x: 15, y: 5, hp: 1200, mp: 20, cls: 6, force: 96, intel: 75 },
      { slot: 2, off: 3, x: 17, y: 5, hp: 700, mp: 40, cls: 15, force: 40, intel: 90 },
      { slot: 3, off: 4, x: 18, y: 4, hp: 1100, mp: 10, cls: 14, force: 82, intel: 55 },
    ];
    for (const sp of ourSpecs) {
      const r = 0xe2a2 + sp.slot * 14;
      ds[r] = sp.off;
      ds[r + 3] = sp.x;
      ds[r + 4] = sp.y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xc] = 95;
      ds[r + 0xd] = sp.mp;
      const o = 0x7a94 + sp.off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = sp.force;
      ds[o + 0x1a] = sp.intel;
      ds[o + 0x1e] = sp.hp & 0xff;
      ds[o + 0x1f] = sp.hp >> 8;
      ds[o + 0x20] = sp.cls;
      ds[o + 0x21] = 16;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    }

    // Slot 15: Sleeping southern boss 기영 at (18, 12) (MODE_HOLD = 2) -> MUST NOT be targeted yet!
    const r15 = 0xe2a2 + 15 * 14;
    ds[r15] = 20;
    ds[r15 + 3] = 18;
    ds[r15 + 4] = 12;
    ds[r15 + 5] = 0xff;
    ds[r15 + 9] = 2;
    ds[r15 + 0xb] = 2; // HOLD
    ds[r15 + 0xc] = 100;
    const o20 = 0x7a94 + 20 * 0x2c;
    ds[o20 + 0x18] = 85;
    ds[o20 + 0x19] = 85;
    ds[o20 + 0x1a] = 65;
    ds[o20 + 0x1e] = 1800 & 0xff;
    ds[o20 + 0x1f] = 1800 >> 8;
    ds[o20 + 0x20] = 6;
    ds[o20 + 0x21] = 18;
    for (let k = 0; k < 8; k++) ds[o20 + 0x23 + k] = 0xff;

    // Slot 16: Low-HP mobile vanguard at (14, 5) (1-hit killable by 관우!)
    const r16 = 0xe2a2 + 16 * 14;
    ds[r16] = 21;
    ds[r16 + 3] = 14;
    ds[r16 + 4] = 5;
    ds[r16 + 5] = 0xff;
    ds[r16 + 9] = 2;
    ds[r16 + 0xb] = 1; // AttackNearest (mobile!)
    ds[r16 + 0xc] = 80;
    const o21 = 0x7a94 + 21 * 0x2c;
    ds[o21 + 0x18] = 60;
    ds[o21 + 0x19] = 70;
    ds[o21 + 0x1a] = 50;
    ds[o21 + 0x1e] = 80 & 0xff;
    ds[o21 + 0x1f] = 80 >> 8;
    ds[o21 + 0x20] = 1;
    ds[o21 + 0x21] = 14;
    for (let k = 0; k < 8; k++) ds[o21 + 0x23 + k] = 0xff;

    // Slot 17: Healthy mobile enemy at (16, 2) on plains (vulnerable to 간옹's 소용돌이!)
    const r17 = 0xe2a2 + 17 * 14;
    ds[r17] = 22;
    ds[r17 + 3] = 16;
    ds[r17 + 4] = 2;
    ds[r17 + 5] = 0xff;
    ds[r17 + 9] = 2;
    ds[r17 + 0xb] = 1; // AttackNearest (mobile!)
    ds[r17 + 0xc] = 90;
    const o22 = 0x7a94 + 22 * 0x2c;
    ds[o22 + 0x18] = 75;
    ds[o22 + 0x19] = 75;
    ds[o22 + 0x1a] = 45;
    ds[o22 + 0x1e] = 900 & 0xff;
    ds[o22 + 0x1f] = 900 >> 8;
    ds[o22 + 0x20] = 6;
    ds[o22 + 0x21] = 15;
    for (let k = 0; k < 8; k++) ds[o22 + 0x23 + k] = 0xff;

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    // Teach 관우 (cls 6) #21 격려, and 간옹 (cls 15) #6 소용돌이/탁류 (water!)
    s.learnTable[21 * 19 + 6] = 1;
    s.learnTable[6 * 19 + 15] = 1;

    const terrain = new Uint8Array(24 * 20);
    terrain[4 * 24 + 16] = 1; // forest under 유비
    terrain[4 * 24 + 17] = 1; // forest cover for 간옹
    terrain[3 * 24 + 17] = 2; // mountain ridge for 동량
    terrain[3 * 24 + 18] = 2; // mountain ridge for 동량

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 400, maxDepth: 2 });
    // 1) 관우 must NOT waste his turn casting #21 격려 when he can 1-hit melee-kill slot 16!
    expect(res.actions.some((a) => a.slot === 1 && a.tactic === 21)).toBe(false);
    // 2) Nobody may charge south to wake sleeping boss 기영 (slot 15) while northern mobile vanguard is alive!
    expect(res.orders.some((o) => o.target === 15)).toBe(false);
    expect(res.orders.every((o) => o.ty <= 8)).toBe(true);
    // 3) 간옹 (slot 2) must actively engage (NOT idle HOLD or silent MOVE_ONLY)
    const oGan = res.orders.find((o) => o.slot === 2)!;
    expect(oGan.mode === 0 || oGan.mode === 1).toBe(true);
  });

  it('cures a confused leader with morale-cure tactics (healKind & 2) rather than HP-only heal #24 and protects separate VIPs', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 7;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 11;
    ds[0xe198] = 2;
    ds[0xe199] = 20;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2 controlled

    const setU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, flags: number, morale: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = flags;
      ds[r + 0xb] = slot < 15 ? 7 : 1;
      ds[r + 0xc] = morale;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 75;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    // Slot 0: 유비 at (4,5) CONFUSED (Visible | Confused = 0x22), full HP, low morale
    setU(0, 1, 4, 5, 1, 15, 2500, 30, 0x22, 35);
    // Slot 1: 군악대 at (4,6) adjacent to 유비 with MP=30
    setU(1, 2, 4, 6, 12, 10, 1200, 30, 0x20, 100);
    // Slot 2: Separate defeat-condition VIP at (6,5) with low HP (350) next to enemy at (7,5)
    setU(2, 3, 6, 5, 0, 10, 350, 0, 0x20, 100);
    // Slot 15: Enemy at (7,5)
    setU(15, 10, 7, 5, 0, 10, 900, 0, 0x20, 100);

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    // Teach 군악대 #21 (morale/confusion cure, kind=2) and #24 (HP-only heal, kind=1)
    s.learnTable[21 * 19 + 12] = 1;
    s.learnTable[24 * 19 + 12] = 1;

    const terrain = new Uint8Array(s.width * s.height);
    const stageIntel = {
      duels: [],
      victoryOfficer: 10,
      defeatOfficer: 3, // Slot 2 is a separate defeat-condition VIP!
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2, stageIntel });
    // 1) 군악대 must cast #21 (morale/confusion cure, NOT #24) on confused 유비 (slot 0)
    const bandAct = res.actions.find((a) => a.slot === 1);
    expect(bandAct?.tactic).toBe(21);
    expect(bandAct?.target).toBe(0);
    // 2) Hurt VIP (slot 2) must NOT stay on reckless MODE_ATTACK (1) or MODE_WAIT (3), and survives!
    const vipOrder = res.orders.find((o) => o.slot === 2)!;
    expect(vipOrder.mode === 1 || vipOrder.mode === 3).toBe(false);
    expect(res.best.leaderDeathRate).toBe(0);
  });

  it('scales tactic hazard by target unit intel and respects exact terrain-cost enemy cavalry reach', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 8;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 1;
    ds[0xe199] = 20;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, intel: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = slot < 15 ? 7 : 1;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = intel;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 1, 2, 5, 1, 14, 1500, 10, 68); // leader
    putU(1, 2, 5, 5, 6, 14, 1600, 10, 38); // low-intel cavalry (장비-type)
    putU(2, 3, 5, 6, 15, 14, 1200, 40, 88); // high-intel caster (간옹-type)
    // Enemy high-intel sorcerer at (7, 5) with water + confusion
    putU(15, 10, 7, 5, 15, 15, 1400, 40, 88);
    // Enemy cavalry at (10, 2) separated from (8, 2) by a full vertical wall of mountains at x=9
    putU(16, 11, 10, 2, 6, 15, 1500, 0, 50);

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    s.learnTable[5 * 19 + 15] = 1; // water tactic
    s.learnTable[15 * 19 + 15] = 1; // confusion tactic

    const terrain = new Uint8Array(14 * 10);
    for (let y = 0; y < 10; y++) terrain[y * 14 + 9] = 2; // mountain wall blocking enemy cavalry at x=10!

    const tmap = buildTacticalMap(s, terrain, { exactReach: true });
    const lowIntelHaz = tmap.elemHazardAt(5, 5, 5 * 14 + 5, 38);
    const highIntelHaz = tmap.elemHazardAt(5, 5, 5 * 14 + 5, 88);
    expect(lowIntelHaz).toBeGreaterThan(highIntelHaz * 1.5);
    // Exact terrain-cost reach knows enemy cavalry at (10,2) cannot cross the mountain wall at x=9 to reach (7,2)!
    expect(tmap.attackersAt(7, 2)).toBe(1); // only sorcerer at (7,5), NOT blocked cavalry at (10,2)
  });

  it('retreats a wounded frontline cavalry hero out of a 4-enemy kill zone instead of trading its life for damage', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 9;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 3;
    ds[0xe199] = 25;
    ds[0x3ad5] = 0b1111; // slots 0..3

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, intel: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = slot < 15 ? 7 : 1;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = intel;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 1, 1, 4, 1, 15, 2200, 20, 68); // healthy leader in rear
    // Wounded low-intel frontline cavalry at (7, 6) with only 480 HP facing 4 strong enemies!
    putU(1, 2, 7, 6, 6, 15, 480, 0, 38);
    putU(2, 3, 5, 5, 1, 15, 2200, 10, 70); // healthy infantry screen
    putU(3, 4, 2, 6, 18, 15, 1600, 40, 80); // supply healer next to rear village (1, 6)
    // 4 nearby enemies ready to focus-kill slot 1 if it stays forward
    putU(15, 10, 10, 6, 7, 16, 2200, 0, 60);
    putU(16, 11, 9, 5, 6, 15, 1800, 0, 48);
    putU(17, 12, 9, 7, 6, 15, 1800, 0, 48);
    putU(18, 13, 10, 5, 15, 15, 1500, 40, 86);

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    s.learnTable[5 * 19 + 15] = 1;
    s.learnTable[24 * 19 + 18] = 1;

    const terrain = new Uint8Array(16 * 12);
    terrain[6 * 16 + 1] = 8; // safe rear village adjacent to healer (2, 6)
    terrain[5 * 16 + 4] = 1; // forest cover for screen
    terrain[6 * 16 + 4] = 1; // forest blocking enemy cavalry straight chase

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 2 });
    expect(res.best.avgAllyDeaths).toBe(0);
    const cavOrder = res.orders.find((o) => o.slot === 1)!;
    // Wounded cavalry must pull back west (tx < 7) rather than diving east into the 4-enemy pack!
    expect(cavOrder.tx).toBeLessThan(7);
  });

  it('safely farms EXP around 군악대 when only the lone boss remains with many turns left, then finishes decisively in inFinish', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 11;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 6; // turn 6 of 26 -> 19 turns left (plenty for safe EXP farming!)
    ds[0xe199] = 26;
    ds[0x3ad5] = 0b1111; // slots 0..3

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 82;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    // Healthy squad in '+' cross around 군악대 (slot 1 at 4,5) with area heals learned
    putU(0, 1, 4, 4, 1, 15, 2200, 30, 7); // leader
    putU(1, 2, 4, 5, 12, 15, 1600, 40, 7); // 군악대
    putU(2, 3, 3, 5, 15, 15, 1500, 45, 7); // sorcerer
    putU(3, 4, 5, 5, 6, 15, 2100, 0, 7); // cavalry fighter
    // Lone static boss on fortress at (10,5) with low HP (killable in 1 hit if rushed!)
    putU(15, 10, 10, 5, 0, 15, 300, 0, 2);

    const sFarm = parseState(file)!;
    sFarm.learnTable.fill(0xff);
    sFarm.learnTable[30 * 19 + 12] = 1; // 군악대 area heal #30
    sFarm.learnTable[30 * 19 + 15] = 1; // sorcerer area heal #30

    const terrain = new Uint8Array(14 * 10);
    terrain[5 * 14 + 10] = 13; // fortress under boss

    const resFarm = planTurn(sFarm, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2 });
    // Should choose safe EXP farming (not ending the battle 19 turns early!) and fire area-heal farming tactics!
    expect(resFarm.best.winRate).toBe(0);
    expect(resFarm.actions.length).toBeGreaterThanOrEqual(2);
    expect(resFarm.best.avgExp).toBeGreaterThanOrEqual(32);

    // Now advance to turn 21 of 26 (only 4 turns left -> inFinish!) -> must decisively finish the boss!
    ds[0xe198] = 21;
    const sFin = parseState(file)!;
    sFin.learnTable.fill(0xff);
    sFin.learnTable[30 * 19 + 12] = 1;
    sFin.learnTable[30 * 19 + 15] = 1;
    const resFin = planTurn(sFin, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2 });
    expect(resFin.reason).toContain('[돌파]');
    expect(resFin.best.winRate).toBeGreaterThan(0.5);
  });

  it('uses cavalry #18 견제 for +8 EXP farming when enemy morale > 45 and guards against routing low-morale spared enemies', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 11;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 5;
    ds[0xe199] = 26;
    ds[0x3ad5] = 0b111; // slots 0..2

    const putU = (
      slot: number,
      off: number,
      x: number,
      y: number,
      cls: number,
      lvl: number,
      hp: number,
      mp: number,
      mode: number,
      morale = 100,
    ) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = morale;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 82;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    // Leader at (5,4), 군악대 at (6,4), Cavalry at (7,4) diagonally adjacent (3x3 range of #18 견제, non-melee) to static boss at (8,5)
    putU(0, 1, 5, 4, 1, 15, 2200, 20, 7, 100);
    putU(1, 2, 6, 4, 12, 15, 1600, 30, 7, 100);
    putU(2, 3, 7, 4, 6, 15, 2100, 20, 7, 100); // cavalry
    putU(15, 10, 8, 5, 0, 15, 2200, 0, 2, 100); // static boss on fortress, morale 100

    const terrain = new Uint8Array(14 * 10);
    terrain[5 * 14 + 8] = 13; // fortress under boss

    const sHigh = parseState(file)!;
    sHigh.learnTable.fill(0xff);
    sHigh.learnTable[18 * 19 + 6] = 1; // cavalry 견제 (#18)
    sHigh.learnTable[21 * 19 + 6] = 5; // cavalry 격려 (#21)
    sHigh.learnTable[30 * 19 + 12] = 1; // 군악대 area heal (#30)

    const resHigh = planTurn(sHigh, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2 });
    const cavCastHigh = resHigh.actions.find((a) => a.slot === 2);
    expect(cavCastHigh?.tactic).toBe(18);
    expect(resHigh.best.winRate).toBe(0);

    // Now drop boss morale to 20 (would rout if hit by #18 견제!) -> cavalry must NOT cast #18 on the spared boss!
    ds[0xe2a2 + 15 * 14 + 0xc] = 20;
    const sLow = parseState(file)!;
    sLow.learnTable.fill(0xff);
    sLow.learnTable[18 * 19 + 6] = 1;
    sLow.learnTable[21 * 19 + 6] = 5;
    sLow.learnTable[30 * 19 + 12] = 1;

    const resLow = planTurn(sLow, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2 });
    const cavCastLow = resLow.actions.find((a) => a.slot === 2 && a.tactic === 18);
    expect(cavCastLow).toBeUndefined();
  });

  it('farms safe non-lethal chip-damage EXP on a fortress-regenerating static boss even with 0 MP and no 군악대', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 11;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 5;
    ds[0xe199] = 26;
    ds[0x3ad5] = 0b11; // slots 0..1

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 1, 4, 5, 1, 16, 2300, 0, 7); // leader, 0 MP
    putU(1, 2, 6, 5, 6, 12, 1900, 0, 7); // under-leveled cavalry, 0 MP
    putU(15, 10, 8, 5, 0, 18, 2500, 0, 2); // full-HP static boss on fortress

    const terrain = new Uint8Array(14 * 10);
    terrain[5 * 14 + 8] = 13; // fortress under boss

    const sChip = parseState(file)!;
    sChip.learnTable.fill(0xff);

    const res = planTurn(sChip, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2 });
    expect(res.best.leaderDeathRate).toBe(0);
    expect(res.best.avgAllyDeaths).toBe(0);
    expect(res.best.winRate).toBe(0);
    expect(res.best.avgExp).toBeGreaterThan(0);
  });

  it('detours around impassable rivers/walls to reach an emergency exit instead of stalling in a Manhattan cul-de-sac', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 12;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 12;
    ds[0xe198] = 26; // turn 27/30 (3 turns left — too far to kill boss, MUST detour around wall to (2,0)!)
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b1; // 유비 at slot 0

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 8, 0, 1, 15, 2200, 7); // 유비 trapped at (8,0) east of a vertical wall
    putU(15, 10, 13, 11, 7, 16, 2600, 2); // full-HP enemy commander far south-east

    const terrain = new Uint8Array(14 * 12);
    // Vertical impassable wall (terrain=12) at x=5, y=0..2 — forces detour south through y=3 (temporarily INCREASING Manhattan dist to (2,0)!)
    terrain[0 * 14 + 5] = 12;
    terrain[1 * 14 + 5] = 12;
    terrain[2 * 14 + 5] = 12;

    const s = parseState(file)!;
    const stageIntel = {
      duels: [],
      adjEvents: [],
      treasures: [],
      ambushes: [],
      victoryOfficer: 10,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [{ officer: 0, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 0 }],
      preferredVictory: 'combat-team-exp' as const,
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 4, stageIntel });
    const liuOrder = res.orders.find((o) => o.slot === 0)!;
    // Must NOT stay frozen at (8,0); must detour around the wall (ty > 0 or direct exit target (2,0)) and win via exit!
    expect(liuOrder.tx === 8 && liuOrder.ty === 0).toBe(false);
    expect(res.best.winRate).toBeGreaterThan(0.5);
  });

  it('never hugs an uncrossable riverbank staring at an unreachable exit and routes to a reachable secondary exit when one exists', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 13;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 12;
    ds[0xe198] = 25;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b1;

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 8, 2, 1, 15, 2200, 7); // 유비 east of a full-height uncrossable river
    putU(15, 10, 11, 8, 7, 16, 2600, 2); // enemy commander on the SAME east side of the river

    const terrain = new Uint8Array(14 * 12);
    // Full-height impassable river (terrain=9) at x=5, y=0..11 — exit (2,0) is completely unreachable!
    for (let y = 0; y < 12; y++) terrain[y * 14 + 5] = 9;

    const s = parseState(file)!;
    // Case A: only exit (2,0) across the uncrossable river -> must NEVER hug riverbank or emit escape order!
    const unreachableIntel = {
      duels: [],
      adjEvents: [],
      treasures: [],
      ambushes: [],
      victoryOfficer: 10,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      exits: [{ officer: 0, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 0 }],
      preferredVictory: 'combat-team-exp' as const,
    };
    const resUnreach = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2, stageIntel: unreachableIntel });
    const oUnreach = resUnreach.orders.find((o) => o.slot === 0)!;
    expect(oUnreach.text).not.toContain('탈출');
    expect(oUnreach.tx === 6 && oUnreach.ty === 0).toBe(false);

    // Case B: exits[0] = (2,0) unreachable across river, exits[1] = (12,0) reachable on east bank -> routes east to (12,0)!
    const multiExitIntel = {
      ...unreachableIntel,
      exits: [
        { officer: 0, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 0 },
        { officer: 0, x1: 12, y1: 0, x2: 12, y2: 0, teamBonusExp: 0 },
      ],
    };
    const resMulti = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 3, stageIntel: multiExitIntel });
    const oMulti = resMulti.orders.find((o) => o.slot === 0)!;
    expect(oMulti.tx).toBeGreaterThan(8);
    expect(resMulti.best.winRate).toBeGreaterThan(0.5);
  });

  it('marches stranded supply healers and band units toward a wounded leader and advancing squad instead of freezing in HOLD', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 14;
    const ds = file.subarray(1);
    ds[0xe194] = 20;
    ds[0xe195] = 14;
    ds[0xe198] = 18;
    ds[0xe199] = 45;
    ds[0x3ad5] = 0b1111; // slots 0, 1, 2, 3

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 80;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    // 유비 at (4,7) wounded at ~51% HP (maxHp at lv15 cls1 is ~2500 -> 1250 HP)
    putU(0, 0, 4, 7, 1, 15, 1250, 10, 7);
    // 관우 at (6,7) healthy frontliner
    putU(1, 1, 6, 7, 6, 15, 2500, 10, 7);
    // 손건 (CLASS_SUPPLY = 11) stranded 10 tiles east at (14,7) with MP=30
    putU(2, 2, 14, 7, 11, 12, 1500, 30, 7);
    // 미축 (CLASS_BAND = 12) stranded 10 tiles east at (15,7) with MP=30
    putU(3, 3, 15, 7, 12, 12, 1500, 30, 7);
    // Distant sleeping enemy boss far north-west at (2,1)
    putU(15, 10, 2, 1, 7, 16, 2600, 0, 2);

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    s.learnTable[24 * 19 + 11] = 1; // 손건 knows #24 HP heal
    s.learnTable[21 * 19 + 12] = 1; // 미축 knows #21 morale heal

    const terrain = new Uint8Array(20 * 14);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 400, maxDepth: 3 });
    const oSupply = res.orders.find((o) => o.slot === 2)!;
    const oBand = res.orders.find((o) => o.slot === 3)!;
    // Both stranded supports must move west toward wounded 유비 / squad instead of sitting frozen at x=14/15!
    expect(oSupply.tx).toBeLessThan(14);
    expect(oBand.tx).toBeLessThan(15);
  });

  it('suppresses non-lethal #18 견제 morale-drop farming in finalCrunch (<=4 turns left) so fighters rush the boss', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 15;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 42; // Turn 43/45 (2 turns remaining -> finalCrunch!)
    ds[0xe199] = 45;
    ds[0x3ad5] = 0b11; // slots 0, 1

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 96;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 2, 5, 1, 15, 2200, 0, 7); // 유비 safe
    putU(1, 1, 6, 5, 6, 16, 2400, 20, 7); // 관우 cavalry with #18 견제
    putU(15, 10, 10, 5, 7, 16, 650, 0, 2); // Enemy commander reachable within 1-2 turns
    putU(16, 11, 6, 3, 1, 14, 1400, 0, 2); // Healthy high-morale (100) grunt in #18 range (dist 2)

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    s.learnTable[18 * 19 + 6] = 1; // 관우 knows #18 견제

    const terrain = new Uint8Array(14 * 10);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 350, maxDepth: 3 });
    // 관우 must NOT waste Turn 43 casting non-lethal #18 견제 on grunt (slot 16)!
    expect(res.actions.some((a) => a.slot === 1 && a.tactic === 18)).toBe(false);
    // And 관우 should push east toward the commander (slot 15)
    const oGuan = res.orders.find((o) => o.slot === 1)!;
    expect(oGuan.target === 15 || oGuan.tx > 6).toBe(true);
  });

  it('uses MODE_MOVE_ONLY boss breakthrough march during inFinish so fighters sprint past adjacent side grunts toward a distant boss', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 16;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 16;
    ds[0xe198] = 39; // Turn 40/45 (remaining 5 -> inFinish)
    ds[0xe199] = 45;
    ds[0x3ad5] = 0b11; // slots 0, 1

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 96;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 2, 13, 1, 16, 2400, 0, 7); // 유비 safe
    putU(1, 1, 8, 12, 6, 17, 2600, 0, 7); // 관우 (cavalry, move 6)
    putU(15, 10, 8, 2, 7, 17, 900, 0, 2); // Distant enemy commander 10 tiles north (>1 move away)
    putU(16, 11, 9, 12, 1, 15, 1800, 0, 2); // Adjacent side grunt right next to 관우 (would hijack MODE_MOVE!)

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(16 * 16);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 3 });
    const oGuan = res.orders.find((o) => o.slot === 1)!;
    // Must sprint north toward the distant commander via MODE_MOVE_ONLY (4) instead of getting hijacked by adjacent grunt!
    expect(oGuan.mode).toBe(4);
    expect(oGuan.ty).toBeLessThanOrEqual(8);
  });

  it('suppresses non-lethal #18 견제 and #21 격려 on combat fighters across ALL of inFinish (even when remaining > 4)', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 17;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 16;
    ds[0xe198] = 36; // Turn 37/45 (remaining = 8 > 4, but inFinish active with finishTurns: 10)
    ds[0xe199] = 45;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 96;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 2, 13, 1, 16, 2400, 0, 7); // 유비 safe
    putU(1, 1, 8, 11, 6, 17, 2600, 20, 7); // 관우 with #18 견제 & #21 격려
    putU(2, 2, 9, 11, 6, 17, 2600, 20, 7); // 장비 with #18 견제 & #21 격려
    putU(15, 10, 8, 2, 7, 17, 1200, 0, 2); // Distant commander 9 tiles north
    putU(16, 11, 10, 11, 1, 15, 1800, 0, 2); // Healthy high-morale grunt in #18 range

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    s.learnTable[18 * 19 + 6] = 1; // #18 견제
    s.learnTable[21 * 19 + 6] = 1; // #21 격려
    // Slightly lower morale on slot 1 so #21 격려 would normally be castable for +8 EXP
    s.bySlot.get(1)!.morale = 80;

    const terrain = new Uint8Array(16 * 16);
    const strat = { ...EVOLVED_STRATEGY, farmingParams: { ...(EVOLVED_STRATEGY.farmingParams ?? {}), finishTurns: 10 } };
    const res = planTurn(s, terrain, strat, { budgetMs: 450, maxDepth: 3 });
    // Neither fighter should waste Turn 37 on non-lethal #18 견제 or +8 EXP #21 격려!
    expect(res.actions.some((a) => (a.slot === 1 || a.slot === 2) && (a.tactic === 18 || a.tactic === 21))).toBe(false);
    // Both fighters should march north toward the boss (no MODE_HOLD stalling!)
    const o1 = res.orders.find((o) => o.slot === 1)!;
    const o2 = res.orders.find((o) => o.slot === 2)!;
    expect(o1.ty).toBeLessThan(11);
    expect(o2.ty).toBeLessThan(11);
  });

  it('does not stall in safeFarmingWindow when a future turn-based reinforcement wave is pending', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 18;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 14;
    ds[0xe198] = 24; // Turn 25/45 (plenty of turns left, Turn 30 reinforcements pending!)
    ds[0xe199] = 45;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 96;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 4, 8, 1, 15, 2400, 0, 7); // 유비
    putU(1, 1, 6, 7, 6, 16, 2600, 0, 7); // 관우 adjacent to last Phase-1 enemy
    putU(2, 2, 5, 8, 12, 13, 1600, 20, 7); // 미축 band with #21 격려
    putU(16, 11, 7, 7, 1, 14, 350, 0, 2); // Lone remaining Phase-1 enemy (slot 16, non-commander, killable in 1 hit)

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    s.learnTable[21 * 19 + 12] = 1;
    s.bySlot.get(0)!.morale = 80;

    const terrain = new Uint8Array(14 * 14);
    const stageIntel = {
      duels: [],
      victoryOfficer: null,
      defeatOfficer: null,
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
      treasures: [],
      adjEvents: [],
      ambushes: [{ kind: 'turn' as const, officer: -1, x1: 0, y1: 0, x2: 0, y2: 0, turn: 30, spawnCount: 15 }],
    };
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 400, maxDepth: 3, stageIntel });
    // With a Turn-30 reinforcement wave pending, 관우 should finish off the lone Phase-1 enemy instead of stalling!
    expect(res.best.avgEnemyKills).toBeGreaterThanOrEqual(0.9);
  });

  it('protects ALL 3 simultaneous unlocksMap duel rivals from teammates and steers the actor decisively to the closest one', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 19;
    const ds = file.subarray(1);
    ds[0xe194] = 18;
    ds[0xe195] = 16;
    ds[0xe198] = 5; // Turn 6/45
    ds[0xe199] = 45;
    ds[0x3ad5] = 0b11; // slots 0 (유비), 1 (관우)

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lvl: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = 0x20;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 96;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lvl;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 9, 9, 1, 16, 2600, 0, 7); // 유비 at center (9,9)
    putU(1, 1, 13, 9, 6, 17, 2600, 0, 7); // 관우 right next to 3rd duel rival at (14,9)!
    // Distant enemy commander behind drawbridge
    putU(15, 10, 9, 1, 7, 17, 2600, 0, 2);
    // 3 simultaneous unlocksMap duel rivals on West, North, and East of 유비:
    putU(16, 11, 5, 9, 6, 15, 1200, 0, 2); // West rival (dist 4 from 유비)
    putU(17, 12, 9, 5, 6, 15, 1200, 0, 2); // North rival (dist 4 from 유비)
    putU(18, 13, 14, 9, 6, 15, 400, 0, 2); // East rival (dist 5 from 유비, adjacent to 관우, 1-hit killable!)
    // Regular non-duel grunt nearby 관우
    putU(19, 14, 13, 11, 1, 15, 1200, 0, 1);

    const s = parseState(file)!;
    s.learnTable.fill(0xff);
    const terrain = new Uint8Array(18 * 16);
    const stageIntel = {
      duels: [
        { actorOfficer: 0, enemyOfficer: 11, givesItem: false, defeatsEnemy: true, endsBattle: false, removesCount: 1, unlocksMap: true },
        { actorOfficer: 0, enemyOfficer: 12, givesItem: false, defeatsEnemy: true, endsBattle: false, removesCount: 1, unlocksMap: true },
        { actorOfficer: 0, enemyOfficer: 13, givesItem: false, defeatsEnemy: true, endsBattle: false, removesCount: 1, unlocksMap: true },
      ],
      victoryOfficer: 10,
      defeatOfficer: 0,
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
      treasures: [],
      adjEvents: [],
      ambushes: [],
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 500, maxDepth: 3, stageIntel });
    const oLiu = res.orders.find((o) => o.slot === 0)!;
    const oGuan = res.orders.find((o) => o.slot === 1)!;
    // 1) 유비 must decisively move toward one of the 3 rivals (no 3-way tug-of-war staying at (9,9)!)
    expect(oLiu.tx !== 9 || oLiu.ty !== 9 || oLiu.target === 16 || oLiu.target === 17 || oLiu.target === 18).toBe(true);
    // 2) 관우 must NOT target or kill the 3rd duel rival (slot 18) even though it's adjacent and 1-hit killable!
    expect(oGuan.target).not.toBe(18);
    expect(oGuan.target).not.toBe(17);
    expect(oGuan.target).not.toBe(16);
  });

  it('2099+: spreads two 군악대 (CLASS_BAND) apart into disjoint + crosses during safe farming', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 31;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 14;
    ds[0xe196] = 1;
    ds[0xe198] = 5; // turn 6/30 (plenty of farming turns left)
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b1111111; // slots 0..6

    const lt = 0x4510;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 30 * CLASS_COUNT + 1] = 1; // 대원조 (area morale, 16 MP) for cls 1
    ds[lt + 21 * CLASS_COUNT + 12] = 1; // 격려 for band

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 80;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    // Two 군악대 starting adjacent at (4,7) and (5,7) with 5 healthy MP-hungry farmers nearby, lone sleeping boss at (12,7)
    putU(0, 0, 3, 7, 1, 20, 1500, 16, 7); // 유비
    putU(1, 1, 4, 7, 12, 20, 1100, 20, 7); // 군악대 #1
    putU(2, 2, 5, 7, 12, 20, 1100, 20, 7); // 군악대 #2 (overlapping!)
    putU(3, 3, 4, 6, 1, 18, 1400, 16, 7);
    putU(4, 4, 4, 8, 1, 18, 1400, 16, 7);
    putU(5, 5, 6, 6, 1, 18, 1400, 16, 7);
    putU(6, 6, 6, 8, 1, 18, 1400, 16, 7);
    putU(15, 20, 12, 7, 1, 22, 1600, 0, 2); // lone static enemy on fortress

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 14);
    terrain[7 * 16 + 12] = 13; // fortress under boss

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    const oB1 = res.orders.find((o) => o.slot === 1)!;
    const oB2 = res.orders.find((o) => o.slot === 2)!;
    const b1Pos = oB1.mode === MODE_MOVE_ONLY || oB1.mode === MODE_MOVE ? { x: oB1.tx, y: oB1.ty } : { x: 4, y: 7 };
    const b2Pos = oB2.mode === MODE_MOVE_ONLY || oB2.mode === MODE_MOVE ? { x: oB2.tx, y: oB2.ty } : { x: 5, y: 7 };
    const sep = Math.abs(b1Pos.x - b2Pos.x) + Math.abs(b1Pos.y - b2Pos.y);
    expect(sep).toBeGreaterThanOrEqual(3);
  });

  it('2099+: yields a 1-HP kill to a user-pinned priority officer over surplus 유비', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 32;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe196] = 1;
    ds[0xe198] = 2;
    ds[0xe199] = 25;
    ds[0x3ad5] = 0b11;

    const lt = 0x4510;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    // Slot 0 유비 (Lv.28, surplus) at (4,5) and Slot 1 pinned hero (officer=7, Lv.18, +4 class 13) at (6,5)
    // Weak 30-HP grunt at (5,5) between them; enemy boss far at (12,5) so battle continues.
    putU(0, 0, 4, 5, 1, 28, 1900, 7);
    putU(1, 7, 6, 5, 13, 18, 1300, 7);
    putU(15, 20, 12, 5, 1, 24, 1800, 2); // boss far away
    putU(16, 21, 5, 5, 1, 22, 30, 2); // 1-hit killable grunt right between 유비 and pinned hero!

    const s = parseState(file)!;
    const terrain = new Uint8Array(14 * 10);

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, {
      budgetMs: 500,
      maxDepth: 2,
      priorityOfficers: [7],
    });
    const oLiu = res.orders.find((o) => o.slot === 0)!;
    const oPinned = res.orders.find((o) => o.slot === 1)!;
    // 유비 (lower slot, acts first!) must NOT steal slot 16's kill — must hold/step away so pinned officer 7 kills slot 16!
    expect(oLiu.target === 16 && oLiu.mode === MODE_MOVE).toBe(false);
    expect(oPinned.target === 16 || oPinned.mode === MODE_ATTACK || oPinned.mode === MODE_MOVE).toBe(true);
  });

  it('2099+: hits a 3-enemy + cluster with native AoE offense tactic (대화룡) for multi-hit EXP & damage', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 33;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 12;
    ds[0xe196] = 1;
    ds[0xe198] = 2;
    ds[0xe199] = 25;
    ds[0xe19a] = 0; // sunny
    ds[0x3ad5] = 0b11;

    const lt = 0x4510;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 4 * CLASS_COUNT + 15] = 1; // 대화룡 (AoE fire, t=4, t%5=4, range=0x81 = 2 tiles!) for sorcerer cls 15

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 70;
      ds[o + 0x19] = 60;
      ds[o + 0x1a] = 90;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    putU(0, 0, 2, 6, 1, 20, 1500, 0, 7); // 유비 safe in rear
    putU(1, 5, 5, 6, 15, 20, 1200, 40, 7); // sorcerer with 대화룡 (can shoot safely from (6,6) at dist 2!)
    // Distant enemy boss at (12,1)
    putU(15, 20, 12, 1, 1, 24, 1800, 0, 2);
    // 3-enemy '+' cluster centered at (8,6) (slot 16) + neighbors (8,5) & (8,7)
    putU(16, 21, 8, 6, 1, 20, 1000, 0, 2);
    putU(17, 22, 8, 5, 1, 20, 1000, 0, 2);
    putU(18, 23, 8, 7, 1, 20, 1000, 0, 2);

    const s = parseState(file)!;
    const terrain = new Uint8Array(14 * 12).fill(0); // plains (valid for fire)

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    // Native AoE 대화룡 hitting the 3-enemy '+' cluster safely from dist 2 earns >= +12 EXP and > 600 AoE splash damage!
    expect(res.best.avgExp).toBeGreaterThanOrEqual(12);
    expect(res.best.avgEnemyDmg).toBeGreaterThan(600);
  });

  it('2099+: uses non-lethal tactic book (초열서) on idle turn when fighter has 0 MP during safe farming', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 34;
    const ds = file.subarray(1);
    ds[0xe194] = 12;
    ds[0xe195] = 10;
    ds[0xe196] = 1;
    ds[0xe198] = 3;
    ds[0xe199] = 25;
    ds[0xe19a] = 0; // sunny
    ds[0x3ad5] = 0b11;

    const lt = 0x4510;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);

    const putU = (
      slot: number,
      off: number,
      x: number,
      y: number,
      cls: number,
      lv: number,
      hp: number,
      mp: number,
      mode: number,
      items: number[] = [],
    ) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = items[k] ?? 0xff;
    };

    // Slot 0 유비 safely behind deep river; Slot 1 4-way melee (cls=0, CLASS_RANGE=0, 0 MP, carrying 초열서 0x28) at (4,5)
    // Enemy at diagonal (5,4) is inside 초열서 range (0x80 = orthogonal + diagonal), while cls=0 melee cannot hit diagonally!
    putU(0, 0, 2, 5, 1, 20, 1500, 0, 7);
    putU(1, 5, 4, 5, 0, 15, 1200, 0, 7, [0x28]);
    putU(15, 20, 5, 4, 0, 22, 1600, 0, 2); // static 4-way melee enemy on plains at diagonal (+1,-1) in 초열서 0x80 range

    const s = parseState(file)!;
    const terrain = new Uint8Array(12 * 10).fill(5); // deep river impassable moat
    terrain[5 * 12 + 2] = 0; // 유비 tile (plains)
    terrain[5 * 12 + 4] = 0; // fighter tile (plains)
    terrain[4 * 12 + 5] = 0; // enemy tile (plains, valid for fire!)

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    const bookAct = res.itemActions.find((ia) => ia.slot === 1 && ia.itemId === 0x28 && ia.target === 15);
    expect(bookAct).toBeDefined();
  });

  it('triggers emergency escape toward south exit when squad collapses on rout-only dual-victory stage', () => {
    // Generalized collapsed-squad scenario (2 battered allies vs 6 enemies on a rout-only dual-victory map):
    // 유비 at (10,12) with south exit at (8,20)~(12,21), remaining 6 turns -> must sprint south toward exit,
    // NOT freeze in MODE_HOLD or flee north to (10,0)!
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 1;
    const ds = file.subarray(1);
    ds[0xe194] = 24;
    ds[0xe195] = 24;
    ds[0xe196] = 1;
    ds[0xe198] = 24; // turn 24 (25/30)
    ds[0xe199] = 30;
    ds[0xe19a] = 0; // sunny
    ds[0x3ad5] = 0b11;
    ds.fill(0xff, 0x4510, 0x4510 + 36 * CLASS_COUNT);

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 75;
      ds[o + 0x19] = 75;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
    };

    // 2 allies vs 6 enemies (combat rout clearly unfeasible in 6 turns; south exit at y=20..21 is open!)
    putU(0, 0, 10, 12, 1, 22, 1400, 7); // 유비 (light cavalry, mv=6)
    putU(1, 1, 10, 10, 1, 22, 1400, 7); // ally screen north of 유비
    putU(15, 20, 10, 7, 1, 24, 1800, 1);
    putU(16, 21, 9, 8, 0, 22, 1600, 1);
    putU(17, 22, 11, 8, 0, 22, 1600, 1);
    putU(18, 23, 8, 7, 3, 22, 1500, 1);
    putU(19, 24, 12, 7, 3, 22, 1500, 1);
    putU(20, 25, 10, 6, 1, 24, 1800, 1);

    const s = parseState(file)!;
    const terrain = new Uint8Array(24 * 24).fill(0);
    const intel: StageIntel = {
      victoryOfficer: null,
      defeatOfficer: 0,
      hasCombatVictory: true,
      routVictoryOnly: true,
      combatVictoryBonusExp: 50,
      exits: [{ officer: 0, x1: 8, y1: 20, x2: 12, y2: 21, teamBonusExp: 50 }],
      duels: [],
      preferredVictory: 'combat-team-exp',
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 700, maxDepth: 3, stageIntel: intel });
    const liuOrder = res.orders.find((o) => o.slot === 0)!;
    expect(liuOrder).toBeDefined();
    // 유비 must decisively move south toward the exit (ty > 12), NOT stay frozen or flee north!
    expect(liuOrder.mode).not.toBe(MODE_HOLD);
    expect(liuOrder.mode).not.toBe(MODE_WAIT);
    expect(liuOrder.ty).toBeGreaterThan(12);
  });

  it('does not treat slot 15 as a battle-ending boss on routVictoryOnly stages', () => {
    // Slot 15 is far north, while slot 16 is adjacent to our fighters:
    // on a routVictoryOnly stage, killing slot 15 does NOT end the battle, so our squad must not fake-charge slot 15
    // with "보스" / "마무리 총돌격" ignoring slot 16.
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 1;
    const ds = file.subarray(1);
    ds[0xe194] = 20;
    ds[0xe195] = 20;
    ds[0xe196] = 1;
    ds[0xe198] = 25; // inFinish window (26/30)
    ds[0xe199] = 30;
    ds[0xe19a] = 0; // sunny
    ds[0x3ad5] = 0b11;
    ds.fill(0xff, 0x4510, 0x4510 + 36 * CLASS_COUNT);

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
    };

    putU(0, 0, 10, 12, 1, 20, 1600, 7);
    putU(1, 1, 10, 11, 1, 20, 1600, 7);
    putU(2, 2, 11, 11, 1, 20, 1600, 7);
    putU(15, 20, 10, 2, 1, 20, 1800, 2); // distant slot-15 enemy (NOT battle-ending boss!)
    putU(16, 21, 10, 10, 0, 20, 300, 2); // adjacent low-HP enemy right in front of allies

    const s = parseState(file)!;
    const terrain = new Uint8Array(20 * 20).fill(0);
    const intel: StageIntel = {
      victoryOfficer: null,
      defeatOfficer: 0,
      hasCombatVictory: true,
      routVictoryOnly: true,
      combatVictoryBonusExp: 50,
      exits: [],
      duels: [],
      preferredVictory: 'combat-team-exp',
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 600, maxDepth: 2, stageIntel: intel });
    // No unit should emit fake boss-charge text like "보스 돌파 행군" or "마무리 총돌격"
    for (const o of res.orders) {
      expect(o.text).not.toContain('보스 돌파');
      expect(o.text).not.toContain('마무리 총돌격');
      expect(o.text).not.toContain('유비 엄호·보스 집중');
    }
  });

  it('defers boss-ending duel on a short 15-turn battle while non-boss enemies remain alive (Turn 6/15)', () => {
    // Generalized early-game boss-duel battle (like 사수관 화웅 / 호로관 여포):
    // 15-turn limit, Turn 6/15 (9 turns left), boss on fortress at (10,3), 3 non-boss enemies nearby,
    // duel actor (slot 1, officer 1) within 2 tiles of the boss (slot 15, officer 5).
    // Must NOT enter premature inFinish or step adjacent to boss while 3 other enemies remain alive!
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 1;
    const ds = file.subarray(1);
    ds[0xe194] = 20;
    ds[0xe195] = 20;
    ds[0xe196] = 1;
    ds[0xe198] = 5; // turn 5 (6/15 -> 9 turns remaining)
    ds[0xe199] = 15;
    ds[0xe19a] = 0; // sunny
    ds[0x3ad5] = 0b111;
    ds.fill(0xff, 0x4510, 0x4510 + 36 * CLASS_COUNT);

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
    };

    putU(0, 0, 10, 14, 1, 8, 900, 7); // 유비
    putU(1, 1, 10, 6, 1, 8, 950, 7); // 관우 (only 3 tiles from boss!)
    putU(2, 2, 12, 10, 1, 8, 950, 7); // 장비
    putU(15, 5, 10, 3, 1, 10, 1200, 2); // boss on fortress (10,3)
    putU(16, 20, 12, 8, 0, 7, 700, 1); // non-boss enemy 1
    putU(17, 21, 13, 9, 0, 7, 700, 1); // non-boss enemy 2
    putU(18, 22, 8, 9, 0, 7, 700, 1); // non-boss enemy 3

    const s = parseState(file)!;
    const terrain = new Uint8Array(20 * 20).fill(0);
    terrain[3 * 20 + 10] = 13; // fortress recovery tile under boss

    const intel: StageIntel = {
      victoryOfficer: 5,
      defeatOfficer: 0,
      hasCombatVictory: true,
      combatVictoryBonusExp: 50,
      exits: [],
      duels: [{ actorOfficer: 1, enemyOfficer: 5, givesItem: false, defeatsEnemy: true, endsBattle: true, removesCount: 1 }],
      preferredVictory: 'combat-team-exp',
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 700, maxDepth: 3, stageIntel: intel });
    const guanOrder = res.orders.find((o) => o.slot === 1)!;
    expect(guanOrder).toBeDefined();
    // 관우 must NOT step orthogonally adjacent to boss (10,3) or target boss (slot 15) while 3 non-boss enemies live!
    const adjToBoss = Math.abs(guanOrder.tx - 10) + Math.abs(guanOrder.ty - 3) === 1;
    expect(adjToBoss).toBe(false);
    expect(guanOrder.target).not.toBe(15);
    expect(res.reason).toContain('[일기토 예약]');
  });

  it('produces permutation-invariant canonical planSignature across orders, tactics, and items', () => {
    const oA = { slot: 0, mode: MODE_HOLD, target: 255, tx: 4, ty: 5, text: 'a' };
    const oB = { slot: 2, mode: MODE_ATTACK, target: 15, tx: 6, ty: 7, text: 'b' };
    const tA = { slot: 0, tactic: 21, target: 2, expectedExp: 12, text: 'ta' };
    const tB = { slot: 2, tactic: 24, target: 0, expectedExp: 12, text: 'tb' };
    const iA = { slot: 0, itemId: 10, itemIdx: 0, target: 0, healHp: 400, text: 'ia' };
    const iB = { slot: 2, itemId: 10, itemIdx: 1, target: 2, healHp: 400, text: 'ib' };

    const sig1 = planSignature([oA, oB], [tA, tB], [iA, iB]);
    const sig2 = planSignature([oB, oA], [tB, tA], [iB, iA]);
    expect(sig1).toBe(sig2);

    const oBDiff = { ...oB, tx: 7 };
    expect(planSignature([oA, oBDiff], [tA, tB], [iA, iB])).not.toBe(sig1);
  });

  it('penalizes 2-attacker lethal burst exposure on leader even at 100% HP beyond rollout horizon', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe194] = 18;
    ds[0xe195] = 12;
    ds[0xe198] = 1;
    ds[0xe199] = 24;
    ds[0xe19a] = 0; // clear weather
    ds[0x3ad5] = 0b1; // only slot 0 (유비)

    // Slot 0: 유비 at (6, 6), Lv.3 infantry (HP=500, healthy >80% HP, yet 2-shot lethal vs two Lv.25 cavalry!)
    const r0 = 0xe2a2;
    ds[r0] = 1;
    ds[r0 + 3] = 6;
    ds[r0 + 4] = 6;
    ds[r0 + 5] = 0xff;
    ds[r0 + 9] = 2;
    ds[r0 + 0xc] = 100;
    const o1 = 0x7a94 + 1 * 0x2c;
    ds[o1 + 0x18] = 55;
    ds[o1 + 0x19] = 55;
    ds[o1 + 0x1a] = 55;
    ds[o1 + 0x1e] = 500 & 0xff;
    ds[o1 + 0x1f] = 500 >> 8;
    ds[o1 + 0x20] = 1;
    ds[o1 + 0x21] = 3;
    for (let k = 0; k < 8; k++) ds[o1 + 0x23 + k] = 0xff;

    // Two heavy Lv.25 mobile cavalry enemies (slots 15, 16) at (16, 5) and (16, 7):
    // Turn 1: they march 6 tiles to (10,5)/(10,7) — still 2 tiles away from (8,6), so NO Turn-1 hit;
    // End of Turn 1 (horizon): BOTH threaten (8,6) next turn for >= 100% of 유비's HP, while (2,6) is safe!
    for (const [slot, off, x, y] of [
      [15, 20, 16, 5],
      [16, 21, 16, 7],
    ] as const) {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = 1; // AttackNearest (mobile!)
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 95;
      ds[o + 0x19] = 98;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = 2000 & 0xff;
      ds[o + 0x1f] = 2000 >> 8;
      ds[o + 0x20] = 6; // cavalry (move 6)
      ds[o + 0x21] = 25;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    }

    const s = parseState(file)!;
    const terrain = new Uint8Array(18 * 12).fill(0);
    const [exposed, safe] = evaluatePlanCandidates(
      s,
      terrain,
      EVOLVED_STRATEGY,
      [
        {
          label: 'exposed',
          orders: [{ slot: 0, mode: MODE_MOVE_ONLY, target: 255, tx: 8, ty: 6, text: 'forward' }],
          actions: [],
          itemActions: [],
          preMoves: [],
        },
        {
          label: 'safe',
          orders: [{ slot: 0, mode: MODE_MOVE_ONLY, target: 255, tx: 2, ty: 6, text: 'back' }],
          actions: [],
          itemActions: [],
          preMoves: [],
        },
      ],
      1,
      [101],
    );
    // Neither plan takes damage on Turn 1, yet the -28,000 exact-physics 2-attacker burst penalty
    // makes the safe retreat strictly outscore the forward tile despite forward-progress bonuses!
    expect(exposed.avgAllyDmg).toBe(0);
    expect(safe.score).toBeGreaterThan(exposed.score);
  });

  it('penalizes leader or frail band face-checking an untriggered area ambush while allowing a healthy frontline tank to open it first', () => {
    const file = makeFullDump();
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 3;
    ds[0xe199] = 24;
    ds[0xe19a] = 0;
    ds[0x3ad5] = 0b11; // slots 0 (유비) and 1 (관우 tank)

    // Slot 0: 유비 at (5, 5), 100% HP
    const put = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };

    put(0, 1, 5, 5, 1, 14, 1000, 7); // 유비
    put(1, 2, 5, 6, 6, 15, 1200, 7); // 관우 (healthy cavalry tank)
    put(15, 20, 14, 5, 1, 16, 1500, 2); // sleeping boss at (14, 5)

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 12).fill(0);
    const stageIntel: StageIntel = {
      victoryOfficer: 20,
      defeatOfficer: 1,
      hasCombatVictory: true,
      combatVictoryBonusExp: 50,
      exits: [],
      ambushes: [{ kind: 'area', officer: 0x400, x1: 7, y1: 0, x2: 15, y2: 11, turn: 0, spawnCount: 3 }],
      preferredVictory: 'combat-team-exp',
    };

    const [leaderChecks, tankChecks] = evaluatePlanCandidates(
      s,
      terrain,
      EVOLVED_STRATEGY,
      [
        {
          label: 'leader_face_checks',
          orders: [
            { slot: 0, mode: MODE_MOVE_ONLY, target: 255, tx: 8, ty: 5, text: 'leader in' },
            { slot: 1, mode: MODE_HOLD, target: 255, tx: 5, ty: 6, text: 'tank hold' },
          ],
          actions: [],
          itemActions: [],
          preMoves: [],
        },
        {
          label: 'tank_opens_cleanly',
          orders: [
            { slot: 0, mode: MODE_HOLD, target: 255, tx: 5, ty: 5, text: 'leader hold' },
            { slot: 1, mode: MODE_MOVE_ONLY, target: 255, tx: 8, ty: 6, text: 'tank in' },
          ],
          actions: [],
          itemActions: [],
          preMoves: [],
        },
      ],
      1,
      [101],
      { stageIntel },
    );
    expect(tankChecks.score).toBeGreaterThan(leaderChecks.score + 100_000);
  });

  it('enforces 5-tier lexicographic invariants (Tier 1 safety > Tier 2 desired win > Tier 3 discipline > Tier 4 score > Tier 5 ties)', () => {
    const base = (over: Partial<RolloutSummary>): RolloutSummary => ({
      score: 10_000,
      avgScore: 10_000,
      worstScore: 10_000,
      winRate: 0,
      desiredWinRate: 0,
      prematureEndRate: 0,
      recklessAmbushRate: 0,
      timeoutRate: 0,
      leaderDeathRate: 0,
      worstLeaderMinHpRatio: 0.9,
      avgLeaderMinHpRatio: 0.9,
      avgAllyDeaths: 0,
      avgEnemyKills: 1,
      avgAllyDmg: 100,
      avgEnemyDmg: 400,
      avgExp: 50,
      avgLevels: 0,
      totalOverflows: 0,
      ...over,
    });

    // Tier 1: zero leader/VIP deaths strictly beats huge scalar score with any leader death
    const safePlan = base({ score: -50_000, leaderDeathRate: 0 });
    const riskyPlan = base({ score: 900_000, leaderDeathRate: 0.2, desiredWinRate: 1 });
    expect(compareRolloutTiers(safePlan, riskyPlan)).toBeGreaterThan(0);
    expect(compareRollout(safePlan, riskyPlan)).toBeGreaterThan(0);

    // Tier 1: zero timeouts & zero MP overflows strictly beat higher scalar score
    const noTimeout = base({ score: 0, timeoutRate: 0 });
    const hasTimeout = base({ score: 500_000, timeoutRate: 0.2 });
    expect(compareRollout(noTimeout, hasTimeout)).toBeGreaterThan(0);
    expect(compareRollout(base({ totalOverflows: 0, score: 0 }), base({ totalOverflows: 1, score: 500_000 }))).toBeGreaterThan(0);

    // Tier 2: desired win strictly beats non-win, while a premature farming win (desiredWinRate=0, prematureEndRate=1) loses in Tier 3
    const desiredWin = base({ winRate: 1, desiredWinRate: 1, score: 5_000 });
    const prematureWin = base({ winRate: 1, desiredWinRate: 0, prematureEndRate: 1, score: 300_000 });
    const cleanFarm = base({ winRate: 0, desiredWinRate: 0, prematureEndRate: 0, score: 20_000 });
    expect(compareRollout(desiredWin, cleanFarm)).toBeGreaterThan(0);
    expect(compareRollout(cleanFarm, prematureWin)).toBeGreaterThan(0);

    // Tier 3: disciplined ambush approach beats reckless wounded-scout ambush
    expect(compareRollout(base({ recklessAmbushRate: 0, score: 1_000 }), base({ recklessAmbushRate: 1, score: 90_000 }))).toBeGreaterThan(0);

    // Tier 4 & 5: within equal Tiers 1-3, score margin and deterministic EXP/HP tie-breakers decide
    expect(isBetterRollout(base({ score: 10_010 }), base({ score: 10_000 }), 5)).toBe(true);
    expect(isBetterRollout(base({ score: 10_003 }), base({ score: 10_000 }), 5)).toBe(false);
    expect(compareRollout(base({ score: 10_000, avgExp: 80 }), base({ score: 10_000, avgExp: 40 }))).toBeGreaterThan(0);
  });

  it('produces 100% deterministic plans and Classic DOS compatible output (preMoves=[]) under maxEvaluations budget', () => {
    const s = parseState(makeFullDump())!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const r1 = planTurn(s, terrain, EVOLVED_STRATEGY, { maxEvaluations: 35, maxDepth: 2 });
    const r2 = planTurn(s, terrain, EVOLVED_STRATEGY, { maxEvaluations: 35, maxDepth: 2 });

    expect(planSignature(r1.orders, r1.actions, r1.itemActions, r1.preMoves)).toBe(
      planSignature(r2.orders, r2.actions, r2.itemActions, r2.preMoves),
    );
    expect(r1.evaluated).toBe(r2.evaluated);
    expect(r1.evaluated).toBeLessThanOrEqual(45);
    expect(r1.best.score).toBe(r2.best.score);
    expect(r1.phase).toBe(r2.phase);
    expect(r1.preMoves).toEqual([]);
    expect(['ISOLATE', 'AMBUSH_OPEN', 'SIEGE_HOLD', 'FARM_DRAIN', 'FINISH']).toContain(r1.phase);
  });

  it('evaluates learned end-of-horizon residual features monotonically and resets runtime weights cleanly', () => {
    const emptyFeats = {
      allyHpFrac: 1,
      enemyHpCleared: 0,
      forceRatioDelta: 0,
      leaderHpMargin: 1,
      allyMinHpMargin: 1,
      allySurvivalFrac: 0.5,
      enemyCastersCleared: 0,
      enemyActiveCleared: 0,
      avgAllyDefAdv: 0,
      squadCohesion: 1,
      paceSurplus: 0,
      mpReserveFrac: 0.2,
      expMomentum: 0,
      eventReadiness: 0,
    };
    const strongFeats = {
      ...emptyFeats,
      enemyHpCleared: 0.8,
      allySurvivalFrac: 1.0,
      mpReserveFrac: 0.9,
    };
    expect(evaluateHorizonValue(strongFeats, LEARNED_HORIZON_WEIGHTS)).toBeGreaterThan(
      evaluateHorizonValue(emptyFeats, LEARNED_HORIZON_WEIGHTS),
    );

    setRuntimeHorizonWeights({ enemyCastersCleared: 2000 });
    expect(evaluateHorizonValue({ ...emptyFeats, enemyCastersCleared: 1 })).toBeGreaterThan(
      evaluateHorizonValue(emptyFeats),
    );
    setRuntimeHorizonWeights(null);
  });

  it('matches Classic DOS aiblob.asm morale >= 1 clamp in applyDirectTactic without triggering direct morale-0 confusion', () => {
    const s = parseState(makeFullDump())!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    // Put an enemy adjacent to slot 0 with very low morale (3) and zero confusion
    const snap = buildSnapshot(s, terrain);
    const enemySlot = snap.activeSlots.find((sl) => sl >= 15)!;
    const units = snap.units.map((u) => ({ ...u }));
    const officers = snap.officers.map((o) => ({ ...o, items: o.items.slice() }));
    units[0].mp = 30;
    units[0].flags &= ~(UnitFlag.Acted | UnitFlag.Confused);
    units[enemySlot].x = units[0].x + 1;
    units[enemySlot].y = units[0].y;
    units[enemySlot].morale = 3;
    units[enemySlot].flags &= ~UnitFlag.Confused;
    const unitAt = new Uint8Array(snap.width * snap.height).fill(0xff);
    const field = { width: snap.width, height: snap.height, terrain, unitAt, units, officers };
    rebuildUnitMap(field);
    const state = Object.assign(createAiState(field, new Rng(17), snap.items, snap.learn, snap.weather), {
      closeup: false,
      officerIds: snap.officerIds,
    });

    const ok = applyDirectTactic(state, 0, 18, enemySlot); // 견제 (morale drop)
    expect(ok).toBe(true);
    expect(units[enemySlot].status).toBe(Status.Field);
    expect(units[enemySlot].morale).toBeGreaterThanOrEqual(1);
    expect(units[enemySlot].flags & UnitFlag.Confused).toBe(0);
  });

  it('synthesizes valid Classic DOS coordinated plans in sequentialBeamSearch and honors expired deadlines', () => {
    const s = parseState(makeFullDump())!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const snap = buildSnapshot(s, terrain);
    const tmap = buildTacticalMap(s, terrain, { exactReach: true });
    const baseOrders = s.ours.map((u) => ({
      slot: u.slot,
      mode: MODE_ATTACK,
      target: 0xff,
      tx: u.x,
      ty: u.y,
      text: `${u.name}: 교전`,
    }));

    // Expired deadline returns empty array cleanly without fabricating unstepped plans
    const expired = sequentialBeamSearch(
      s,
      snap,
      tmap,
      EVOLVED_STRATEGY,
      'ISOLATE',
      baseOrders,
      (_u, cur) => [cur],
      () => [null],
      () => [null],
      { beamWidth: 3, maxBranchPerUnit: 2, seed: 11, untilMs: 0 },
    );
    expect(expired).toEqual([]);

    // Active run produces Classic DOS compatible plans covering all player units with preMoves=[]
    const plans = sequentialBeamSearch(
      s,
      snap,
      tmap,
      EVOLVED_STRATEGY,
      'ISOLATE',
      baseOrders,
      (u, cur) => [
        cur,
        { slot: u.slot, mode: MODE_HOLD, target: 0xff, tx: u.x, ty: u.y, text: `${u.name}: 사수` },
      ],
      () => [null],
      () => [null],
      { beamWidth: 3, maxBranchPerUnit: 2, seed: 11, untilMs: Infinity },
    );
    expect(plans.length).toBeGreaterThanOrEqual(1);
    for (const p of plans) {
      expect(p.preMoves).toEqual([]);
      expect(p.orders.map((o) => o.slot).sort((a, b) => a - b)).toEqual(s.ours.map((u) => u.slot).sort((a, b) => a - b));
      expect(planKey(p)).toBe(planSignature(p.orders, p.actions, p.itemActions, p.preMoves));
    }
  });

  it('guarantees exact mathematical equivalence between fast-path evaluateHorizonState and full extractHorizonFeatures', () => {
    const s = parseState(makeFullDump())!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const snap = buildSnapshot(s, terrain);
    const ctx = {
      snap,
      units: snap.units,
      officers: snap.officers,
      endPlayerHp: Math.round(snap.initPlayerHp * 0.85),
      endPlayerMp: Math.round(snap.initPlayerMp * 0.7),
      endPlayerCount: snap.initPlayerCount,
      endEnemyHp: Math.round(snap.initEnemyHp * 0.4),
      endEnemyCount: Math.max(1, snap.initEnemyCount - 1),
      leaderMinHpRatio: 0.9,
      minAllyHpRatio: 0.75,
      weightedExpGained: 120,
      inFinish: false,
      farming: true,
      remainingTurns: 14,
      triggeredEvents: 1,
      missedEvents: 0,
      totalEvents: 2,
    };

    // Sparse default weights (fast path skips 45-slot board scan) must match full feature dot product exactly
    const sparseFast = evaluateHorizonState(ctx, LEARNED_HORIZON_WEIGHTS);
    const sparseFull = evaluateHorizonValue(extractHorizonFeatures(ctx), LEARNED_HORIZON_WEIGHTS);
    expect(sparseFast).toBeCloseTo(sparseFull, 9);

    // Dense weights (triggers board scan path) also match identically
    const denseW = { ...LEARNED_HORIZON_WEIGHTS, enemyCastersCleared: 500, squadCohesion: 300, paceSurplus: 400 };
    expect(evaluateHorizonState(ctx, denseW)).toBeCloseTo(evaluateHorizonValue(extractHorizonFeatures(ctx), denseW), 9);
  });

  it('classifies all 5 strategic BattlePhase states deterministically and builds clean default RolloutSummaries', () => {
    const s = parseState(makeFullDump())!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const snap = buildSnapshot(s, terrain);

    expect(classifyBattlePhase(snap, EVOLVED_STRATEGY, true, false)).toBe('FINISH');
    expect(classifyBattlePhase(snap, EVOLVED_STRATEGY, false, true)).toBe('FARM_DRAIN');
    expect(classifyBattlePhase({ ...snap, hasAreaAmbush: true, imminentReinforcement: false }, EVOLVED_STRATEGY, false, false)).toBe(
      'AMBUSH_OPEN',
    );
    expect(
      classifyBattlePhase(
        { ...snap, hasAreaAmbush: false, staticDefenders: true, mixedAggro: false, imminentReinforcement: false, outnumbered: false },
        EVOLVED_STRATEGY,
        false,
        false,
      ),
    ).toBe('SIEGE_HOLD');
    expect(
      classifyBattlePhase(
        { ...snap, hasAreaAmbush: false, staticDefenders: false, mixedAggro: true },
        EVOLVED_STRATEGY,
        false,
        false,
      ),
    ).toBe('ISOLATE');

    const summary = makeRolloutSummary({ score: 123, winRate: 1 });
    expect(summary.score).toBe(123);
    expect(summary.winRate).toBe(1);
    expect(summary.leaderDeathRate).toBe(0);
    expect(summary.totalOverflows).toBe(0);
  });

  it('routes around an impassable water wall via Dijkstra when 0 enemies are currently on the field', () => {
    const buf = makeFullDump();
    const ds = buf.subarray(1);
    // Remove all enemies (slots 15..44) using 16-bit 0xffff empty marker so 0-enemy router activates
    for (let slot = 15; slot < 45; slot++) {
      ds[0xe2a2 + slot * 14] = 0xff;
      ds[0xe2a2 + slot * 14 + 1] = 0xff;
    }
    // Only slot 0 (유비) at (3, 5) controlled
    ds[0x3ad5] = 0b1;
    ds[0xe2a2 + 14] = 0xff;
    ds[0xe2a2 + 15] = 0xff;

    const s = parseState(buf)!;
    expect(s.enemies).toHaveLength(0);
    // Vertical impassable water wall at x=5, y=0..9 with a single bridge opening at (5, 10)
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    for (let y = 0; y <= 9; y++) terrain[y * s.width + 5] = 17; // impassable water
    const intel: StageIntel = {
      duels: [],
      victoryOfficer: null,
      defeatOfficer: 1,
      combatVictoryBonusExp: 0,
      hasCombatVictory: false,
      exits: [],
      preferredVictory: 'combat-team-exp',
      mapSwitches: [{ officer: 0x400, x1: 8, y1: 5, x2: 8, y2: 5 }],
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { maxEvals: 12, depth: 2, budgetMs: 800, stageIntel: intel });
    expect(res.orders).toHaveLength(1);
    expect(res.orders[0].mode).toBe(MODE_MOVE_ONLY);
    // Must step downward toward the bridge opening at (5, 10), not slam into the water wall at x=5, y=5
    expect(res.orders[0].ty).toBeGreaterThan(5);
  });

  it('clamps effective turnLimit to scriptDeadline - 1 and enters FINISH before scripted GAME_OVER', () => {
    const buf = makeFullDump();
    const ds = buf.subarray(1);
    ds[0xe198] = 9; // turn 9 (10/24)
    ds[0xe199] = 24;
    const s = parseState(buf)!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const intel: StageIntel = {
      duels: [],
      victoryOfficer: s.enemies[0]?.officer ?? 20,
      defeatOfficer: s.ours[0]?.officer ?? 1,
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp',
      scriptDeadline: 12, // scripted GAME_OVER on turn 12 -> effective limit 11 (only 2 turns left)
    };
    const snap = buildSnapshot(s, terrain, undefined, intel);
    expect(snap.turnLimit).toBe(11);
    expect(classifyBattlePhase(snap, EVOLVED_STRATEGY, true, false)).toBe('FINISH');
  });

  it('steers the designated officer toward an active MAP_CHIP switch objective', () => {
    const buf = makeFullDump();
    const ds = buf.subarray(1);
    // Keep enemy far away at (13, 10) while MAP_CHIP switch is close to slot 0 at (6, 5)
    ds[0xe2a2 + 15 * 14 + 3] = 13;
    ds[0xe2a2 + 15 * 14 + 4] = 10;
    ds[0xe2a2 + 16 * 14] = 0xff;
    ds[0xe2a2 + 16 * 14 + 1] = 0xff;
    const s = parseState(buf)!;
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const intel: StageIntel = {
      duels: [],
      victoryOfficer: s.enemies[0].officer,
      defeatOfficer: s.ours[0].officer,
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp',
      mapSwitches: [{ officer: s.ours[0].officer, x1: 6, y1: 5, x2: 6, y2: 5 }],
    };

    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { maxEvals: 24, depth: 2, budgetMs: 1200, stageIntel: intel });
    const o0 = res.orders.find((o) => o.slot === 0)!;
    expect(o0).toBeDefined();
    expect(o0.mode).not.toBe(MODE_HOLD);
    expect(Math.abs(o0.tx - 6) + Math.abs(o0.ty - 5)).toBeLessThan(Math.abs(s.ours[0].x - 6) + Math.abs(s.ours[0].y - 5));
  });

  it('lets a Lv.24+ band support cast area #30 (+8 EXP) via Stage G without penalizing non-combat boss distance', () => {
    const buf = makeFullDump();
    const ds = buf.subarray(1);
    // Populate slot 1 as officer #3 Lv.24 군악대 (cls 12) adjacent to 유비 at (4, 5) with MP 40; enemy at (11, 5)
    const r1 = 0xe2a2 + 14;
    ds[r1] = 3; // officer #3
    ds[r1 + 3] = 4;
    ds[r1 + 4] = 5;
    ds[r1 + 5] = 0xff;
    ds[r1 + 9] = 2;
    ds[r1 + 0xb] = 1; // Status.Field
    ds[r1 + 0xc] = 100; // morale
    ds[r1 + 0xd] = 40; // MP
    const o3 = 0x7a94 + 3 * 0x2c;
    ds[o3 + 0x18] = 65; // lead
    ds[o3 + 0x19] = 50; // force
    ds[o3 + 0x1a] = 80; // intel
    ds[o3 + 0x1e] = 1000 & 0xff;
    ds[o3 + 0x1f] = 1000 >> 8;
    ds[o3 + 0x20] = 12; // CLASS_BAND (군악대)
    ds[o3 + 0x21] = 24; // Lv.24
    for (let i = 0; i < 8; i++) ds[o3 + 0x23 + i] = 0xff;
    // Place enemy commander at (11, 5) so slot 1 is out of danger and not adjacent to boss
    ds[0xe2a2 + 15 * 14 + 3] = 11;
    ds[0xe2a2 + 15 * 14 + 4] = 5;
    ds[0xe2a2 + 16 * 14] = 0xff;
    ds[0xe2a2 + 16 * 14 + 1] = 0xff;

    const s = parseState(buf)!;
    s.learnTable.fill(0xff);
    s.learnTable[21 * CLASS_COUNT + 12] = 1; // 격려
    s.learnTable[30 * CLASS_COUNT + 12] = 24; // 대격려 (area, always +8 EXP)
    const terrain = new Uint8Array(s.width * s.height).fill(0);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { maxEvals: 24, depth: 2, budgetMs: 1200 });
    expect(res.actions.some((a) => a.slot === 1 && a.tactic === 30)).toBe(true);
  });

  it('excludes uncontrollable green NPC allies from playerSlots while preserving NPC defeatOfficer vipSlot protection', () => {
    const buf = makeFullDump();
    const ds = buf.subarray(1);
    // Only slot 0 is player-controlled; slot 1 is an uncontrollable green NPC ally (officer #9)
    ds[0x3ad5] = 0b01;
    const r1 = 0xe2a2 + 14;
    ds[r1] = 9;
    ds[r1 + 3] = 5;
    ds[r1 + 4] = 5;
    ds[r1 + 5] = 0xff;
    ds[r1 + 9] = 2;
    ds[r1 + 0xb] = 1;
    ds[r1 + 0xc] = 100;
    ds[r1 + 0xd] = 10;
    const o9 = 0x7a94 + 9 * 0x2c;
    ds[o9 + 0x1e] = 900 & 0xff;
    ds[o9 + 0x1f] = 900 >> 8;
    ds[o9 + 0x20] = 0;
    ds[o9 + 0x21] = 10;

    const s = parseState(buf)!;
    expect(s.ours.map((u) => u.slot)).toEqual([0]);
    expect(s.bySlot.has(1)).toBe(true);
    const intel: StageIntel = {
      duels: [],
      victoryOfficer: s.enemies[0].officer,
      defeatOfficer: 9, // NPC ally in slot 1 is protected VIP
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      exits: [],
      preferredVictory: 'combat-team-exp',
    };
    const snap = buildSnapshot(s, new Uint8Array(s.width * s.height), undefined, intel);
    expect(snap.playerSlots).toEqual([0]);
    expect(snap.initPlayerCount).toBe(1);
    expect(snap.vipSlot).toBe(1);
  });

  it('pairs two Lv.24+ area-casting 군악대 adjacently (dist===1) for mutual infinite MP recharge during safe farming', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 44;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 14;
    ds[0xe198] = 6;
    ds[0xe199] = 35;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 30 * CLASS_COUNT + 12] = 24; // 대격려 (area #30) for 군악대
    ds[lt + 21 * CLASS_COUNT + 12] = 1;

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 85;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 4, 7, 1, 28, 1800, 20, 7); // 유비
    putU(1, 1, 5, 7, 12, 26, 1400, 12, 7); // 군악대 #1 (Lv.26 knows #30)
    putU(2, 2, 6, 7, 12, 26, 1400, 12, 7); // 군악대 #2 (Lv.26 knows #30, adjacent to #1!)
    putU(15, 20, 10, 7, 1, 26, 2000, 0, 2); // lone static enemy on fortress

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 14);
    terrain[7 * 16 + 10] = 13;
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 400, maxDepth: 2 });
    const oB1 = res.orders.find((o) => o.slot === 1)!;
    const oB2 = res.orders.find((o) => o.slot === 2)!;
    const b1Pos = oB1.mode === MODE_MOVE_ONLY || oB1.mode === MODE_MOVE ? { x: oB1.tx, y: oB1.ty } : { x: 5, y: 7 };
    const b2Pos = oB2.mode === MODE_MOVE_ONLY || oB2.mode === MODE_MOVE ? { x: oB2.tx, y: oB2.ty } : { x: 6, y: 7 };
    expect(Math.abs(b1Pos.x - b2Pos.x) + Math.abs(b1Pos.y - b2Pos.y)).toBe(1);
    expect(res.actions.some((a) => a.tactic === 30)).toBe(true);
  });

  it('clears a ranged sorcerer blocking a fortress boss melee slot during inFinish so healthy melee fighters can strike', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 45;
    const ds = file.subarray(1);
    ds[0xe194] = 12;
    ds[0xe195] = 10;
    ds[0xe198] = 22; // 2 turns left -> inFinish!
    ds[0xe199] = 24;
    ds[0x3ad5] = 0b111;
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 0 * CLASS_COUNT + 15] = 1; // fire tactic for sorcerer

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 95;
      ds[o + 0x1a] = 95;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    // Boss on top-edge fortress (5, 0) flanked by impassable walls at (4,0) and (6,0) -> ONLY (5,1) can melee it!
    putU(0, 0, 5, 3, 2, 25, 2200, 10, 7); // 유비 (healthy melee)
    putU(1, 1, 5, 2, 8, 28, 2600, 10, 7); // 관우 (healthy melee waiting right behind!)
    putU(2, 2, 5, 1, 15, 22, 1200, 0, 7); // 책략가 (0 MP, blocking the ONLY melee slot (5,1)!)
    putU(15, 20, 5, 0, 2, 24, 550, 0, 2); // fortress boss at 550 HP

    const s = parseState(file)!;
    const terrain = new Uint8Array(12 * 10);
    terrain[0 * 12 + 5] = 13; // fortress
    terrain[0 * 12 + 4] = 17; // impassable water/wall
    terrain[0 * 12 + 6] = 17;
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    const oSorc = res.orders.find((o) => o.slot === 2)!;
    // Sorcerer must vacate (5,1) so 관우 can step in and finish the boss!
    expect(Math.abs(oSorc.tx - 5) + Math.abs(oSorc.ty - 0)).toBeGreaterThanOrEqual(2);
  });

  it('does not stall in FARM_DRAIN when victoryOfficer has not spawned yet (multi-phase Phase-1 blocker)', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 46;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 12; // plenty of turns left
    ds[0xe199] = 50;
    ds[0x3ad5] = 0b111;
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 21 * CLASS_COUNT + 12] = 1;
    ds[lt + 30 * CLASS_COUNT + 12] = 24;

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 85;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 7, 5, 2, 16, 1600, 20, 7); // 유비
    putU(1, 1, 8, 5, 8, 18, 1900, 20, 7); // 관우
    putU(2, 2, 6, 5, 12, 16, 1000, 20, 7); // 군악대
    putU(15, 205, 11, 5, 2, 16, 1400, 0, 2); // Phase-1 blocker (NOT victoryOfficer=8!)

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 12);
    terrain[5 * 16 + 11] = 13; // fortress
    const intel: StageIntel = {
      victoryOfficer: 8, // real boss not on field yet!
      defeatOfficer: 0,
      routVictoryOnly: false,
      preferredVictory: 'combat-team-exp',
      duels: [],
      adjEvents: [],
      exits: [],
      treasures: [],
      ambushes: [],
      mapSwitches: [],
    };
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 400, maxDepth: 2, stageIntel: intel });
    expect(res.phase).not.toBe('FARM_DRAIN');
    expect(res.orders.some((o) => o.text.includes('군악대 안전 파밍 중심'))).toBe(false);
    // At least one fighter advances/engages the Phase-1 blocker instead of holding in place!
    const oGu = res.orders.find((o) => o.slot === 1)!;
    expect(oGu.mode === MODE_ATTACK || oGu.mode === MODE_MOVE || oGu.tx > 8).toBe(true);
  });

  it('allows non-HP-healer Lv.24+ 군악대 to cast #30 대격려 even when 유비 is wounded >4 tiles away', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 47;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 5;
    ds[0xe199] = 35;
    ds[0x3ad5] = 0b111;
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 21 * CLASS_COUNT + 12] = 1;
    ds[lt + 30 * CLASS_COUNT + 12] = 24;

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 85;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 10, 5, 2, 26, 1100, 20, 7); // 유비 wounded (~42% HP) 7 tiles away from bands
    putU(1, 1, 3, 5, 12, 28, 1400, 32, 7); // 군악대 #1 (paired at dist=1 with #2)
    putU(2, 2, 4, 5, 12, 28, 1400, 32, 7); // 군악대 #2
    putU(15, 20, 14, 5, 2, 26, 2000, 0, 2);
    putU(16, 21, 13, 6, 2, 24, 1800, 0, 2);

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 12);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 400, maxDepth: 2 });
    // Paired Lv.28 군악대 cannot heal HP anyway and MUST still fire #30 대격려 for +8 EXP!
    expect(res.actions.some((a) => (a.slot === 1 || a.slot === 2) && a.tactic === 30)).toBe(true);
  });

  it('does not freeze a morale-only (#21) + debuff (#18) fighter in FARM_DRAIN next to a full-morale wounded ally', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 48;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 10;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b111;
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 18 * CLASS_COUNT + 6] = 13; // 기병 knows #18 견제
    ds[lt + 21 * CLASS_COUNT + 6] = 13; // 기병 knows #21 격려 (morale-only!)

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = 85;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 4, 5, 0, 12, 1100, 0, 7); // 유비 (100% morale, slightly below max HP)
    putU(1, 1, 5, 5, 6, 14, 1500, 36, 7); // 관우 (기병 Lv.14, 36 MP, #18 & #21)
    putU(2, 2, 6, 5, 6, 14, 1400, 0, 7); // 장비 (100% morale, slightly missing HP)
    putU(15, 20, 10, 5, 2, 16, 1600, 0, 2); // lone static enemy on fortress

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 12);
    terrain[5 * 16 + 10] = 13;
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    const oGu = res.orders.find((o) => o.slot === 1)!;
    // 관우 must move closer toward the lone enemy at (10,5) to cast #18 instead of idling at (5,5)!
    expect(oGu.mode === MODE_MOVE_ONLY || oGu.mode === MODE_MOVE).toBe(true);
    expect(oGu.tx).toBeGreaterThan(5);
  });

  it('unlocks recovery-tile chip-farming on a lone MODE_WAIT fortress boss even with 0 tactics/MP', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 49;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 10;
    ds[0xe199] = 40;
    ds[0x3ad5] = 0b111;
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT); // zero tactics learned (early-game Ch.0-1)

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 6, 5, 0, 5, 740, 0, 7); // 유비
    putU(1, 1, 7, 5, 3, 5, 700, 0, 7); // 간옹 (궁병, ranged chipper)
    putU(2, 2, 7, 6, 6, 8, 920, 0, 7); // 관우
    putU(15, 20, 10, 5, 1, 13, 1100, 0, 3); // MODE_WAIT (3) fortress boss at 100% HP!

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 12);
    terrain[5 * 16 + 10] = 13; // fortress recovery tile
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    expect(res.phase).toBe('FARM_DRAIN');
    // At least one non-VIP fighter actively chips the MODE_WAIT fortress boss for +10..+16 EXP!
    expect(res.orders.some((o) => o.slot !== 0 && o.mode === MODE_MOVE && o.target === 15)).toBe(true);
  });

  it('pulls separated Lv.24+ 군악대 closer across >10 tiles on split-spawn active-combat maps', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 50;
    const ds = file.subarray(1);
    ds[0xe194] = 24;
    ds[0xe195] = 12;
    ds[0xe198] = 4;
    ds[0xe199] = 40;
    ds[0x3ad5] = 0b1111;
    const lt = 0x36c8;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 21 * CLASS_COUNT + 12] = 1;
    ds[lt + 30 * CLASS_COUNT + 12] = 24;

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 85;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 12, 8, 2, 30, 2200, 20, 7); // 유비
    putU(1, 1, 13, 8, 8, 32, 2600, 20, 7); // 관우
    putU(2, 2, 2, 10, 12, 28, 1500, 8, 7); // 군악대 #1 (west wing, low MP -> needs partner!)
    putU(3, 3, 18, 10, 12, 28, 1500, 8, 7); // 군악대 #2 (east wing, 16 tiles apart!)
    putU(15, 20, 12, 1, 2, 30, 2200, 0, 2);
    putU(16, 21, 11, 2, 2, 28, 2000, 0, 2);

    const s = parseState(file)!;
    const terrain = new Uint8Array(24 * 12);
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 450, maxDepth: 2 });
    const oB1 = res.orders.find((o) => o.slot === 2)!;
    const oB2 = res.orders.find((o) => o.slot === 3)!;
    const x1 = oB1.mode === MODE_MOVE_ONLY || oB1.mode === MODE_MOVE ? oB1.tx : 2;
    const x2 = oB2.mode === MODE_MOVE_ONLY || oB2.mode === MODE_MOVE ? oB2.tx : 18;
    // Distance between the two Lv.28 군악대 must shrink from 16!
    expect(Math.abs(x1 - x2)).toBeLessThan(16);
  });

  it('unstickFloodOrder rescues MODE_ATTACK units frozen by MAIN.EXE mixed-cost floodMove pass-skipping', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 51;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 8;
    ds[0xe198] = 0;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    ds.fill(0xff, 0x36c8, 0x36c8 + 36 * CLASS_COUNT);

    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 10] = UnitFlag.Visible;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 1, 5, 0, 5, 700, 7); // 유비
    putU(1, 1, 3, 1, 6, 6, 900, 7); // cavalry (move=6) on mixed cost-2 wasteland / cost-1 plains
    putU(15, 20, 13, 3, 0, 6, 800, 3); // distant visible enemy across the mixed terrain

    const s = parseState(file)!;
    // Authentic MAIN.EXE floodMove d=2 pass-skipping pocket:
    // From (3,1) on t11 (cost=2 for cavalry): pass d=0 sets (2,1)=1 (t0) and (4,1)=(3,0)=(3,2)=2 (t11), next=1.
    // Pass d=1 expands (2,1) into (2,0)=3 (t11) while (1,1)/(2,2)/(1,0) are impassable cliffs (t9), setting next=3
    // and permanently skipping d=2! Pass d=3 dead-ends at (2,0) -> planAttackNearest returns route=[]!
    const terrain = new Uint8Array(16 * 8).fill(11);
    terrain[1 * 16 + 2] = 0; // (2,1) cost=1
    terrain[1 * 16 + 1] = 9; // cliff west of (2,1)
    terrain[2 * 16 + 2] = 9; // cliff south of (2,1)
    terrain[0 * 16 + 1] = 9; // cliff west of (2,0)
    for (let x = 5; x < 16; x++) for (let y = 0; y < 8; y++) terrain[y * 16 + x] = 0;

    // Confirm raw MODE_ATTACK genuinely freezes slot 1 at (3,1) in MAIN.EXE's exact planUnit
    const snapRaw = buildSnapshot(s, terrain);
    const unitAtRaw = new Uint8Array(16 * 8).fill(NONE);
    const fieldRaw = { width: 16, height: 8, terrain, unitAt: unitAtRaw, units: snapRaw.units, officers: snapRaw.officers };
    rebuildUnitMap(fieldRaw);
    snapRaw.units[1].mode = MODE_ATTACK;
    const rawPlan = planUnit(createAiState(fieldRaw, new Rng(1), snapRaw.items, snapRaw.learn, 0), snapRaw.units[1]);
    expect(rawPlan?.route.length ?? 0).toBe(0);

    // safeOrders detects the MAIN.EXE floodMove stall and upgrades slot 1 so planUnit actually advances!
    const fixed = safeOrders(
      s,
      [
        { slot: 0, mode: MODE_HOLD, target: NONE, tx: 1, ty: 2, text: 'hold' },
        { slot: 1, mode: MODE_ATTACK, target: NONE, tx: 3, ty: 1, text: 'attack' },
      ],
      terrain,
    );
    const o1 = fixed.find((o) => o.slot === 1)!;
    expect(o1.mode).toBe(MODE_MOVE);

    const snapFix = buildSnapshot(s, terrain);
    const unitAtFix = new Uint8Array(16 * 8).fill(NONE);
    const fieldFix = { width: 16, height: 8, terrain, unitAt: unitAtFix, units: snapFix.units, officers: snapFix.officers };
    rebuildUnitMap(fieldFix);
    snapFix.units[1].mode = o1.mode;
    snapFix.units[1].target = o1.target;
    snapFix.units[1].tx = o1.tx;
    snapFix.units[1].ty = o1.ty;
    const fixedPlan = planUnit(createAiState(fieldFix, new Rng(1), snapFix.items, snapFix.learn, 0), snapFix.units[1]);
    expect((fixedPlan?.route.length ?? 0)).toBeGreaterThan(0);
    expect(fixedPlan!.dest![0]).toBeGreaterThan(3);
  });

  it('isCombatCrisis ignores normal outnumbered battle openings and triggers only on genuine squad collapse', () => {
    expect(isCombatCrisis(4, 10)).toBe(false);
    expect(isCombatCrisis(5, 11)).toBe(false);
    expect(isCombatCrisis(5, 17)).toBe(false);
    expect(isCombatCrisis(3, 9)).toBe(false);
    expect(isCombatCrisis(2, 6)).toBe(true);
    expect(isCombatCrisis(1, 3)).toBe(true);
    expect(isCombatCrisis(4, 20)).toBe(true);
  });

  it('filterSafeItemActions does not freeze a retreating wounded ally inside enemy threat range', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 52;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 2;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = 0;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      ds[o + 0x23] = 0; // 콩
      for (let k = 1; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 2, 5, 0, 5, 800, 7);
    putU(1, 1, 7, 5, 6, 5, 220, 7); // wounded fighter right next to enemy at (8,5)
    putU(15, 20, 8, 5, 0, 5, 800, 2); // MODE_HOLD enemy at (8,5)

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 10);
    const tmap = buildTacticalMap(s, terrain);
    const orders = [
      { slot: 0, mode: MODE_HOLD, target: NONE, tx: 2, ty: 5, text: 'hold' },
      { slot: 1, mode: MODE_MOVE_ONLY, target: NONE, tx: 3, ty: 5, text: 'retreat' },
    ];
    const items = [
      { slot: 1, itemIdx: 0, itemId: 0, target: 1, heal: 500, text: 'self-bean' },
      { slot: 0, itemIdx: 0, itemId: 0, target: 1, heal: 500, text: 'ally-bean' },
    ];
    const kept = filterSafeItemActions(s, orders, items, NONE, tmap);
    // Self-heal on the retreating fighter (slot 1 -> 1) is dropped so slot 1 actually escapes to safety at (3,5);
    // ally-assisted heal (slot 0 -> 1) is preserved.
    expect(kept.some((ia) => ia.slot === 1 && ia.target === 1)).toBe(false);
    expect(kept.some((ia) => ia.slot === 0 && ia.target === 1)).toBe(true);
  });

  it('findLurableSandbag detects a lone mobile enemy near a recovery tile and caps weak-enemy lure radius', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 53;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 5;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 75;
      ds[o + 0x19] = 75;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 2, 5, 0, 5, 800, 7);
    putU(1, 1, 3, 5, 6, 5, 800, 7);
    putU(15, 20, 7, 5, 0, 5, 800, 3); // lone mobile enemy (AiMode.Wait, move=4) at (7,5)

    const terrain = new Uint8Array(16 * 10);
    terrain[5 * 16 + 10] = 8; // VILLAGE at (10,5), dist=3 from (7,5)
    const s = parseState(file)!;
    const lure = findLurableSandbag(s, terrain, 15);
    expect(lure).not.toBeNull();
    expect(lure!.enemy.slot).toBe(15);
    expect(lure!.rx).toBe(10);
    expect(lure!.ry).toBe(5);

    // Already-weak (<=42% HP) enemy far (> foeMove+1 = 5) from the village must NOT trigger an infinite lure stall
    terrain[5 * 16 + 10] = 0;
    terrain[5 * 16 + 14] = 8; // VILLAGE at (14,5), dist=7 from (7,5)
    putU(15, 20, 7, 5, 0, 5, 200, 3);
    const sWeakFar = parseState(file)!;
    expect(findLurableSandbag(sWeakFar, terrain, 15)).toBeNull();
  });

  it('pickChipFarmTarget detects an isolated recovery-tile boss while non-bosses are distant sleeping guards', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 54;
    const ds = file.subarray(1);
    ds[0xe194] = 28;
    ds[0xe195] = 16;
    ds[0xe198] = 8;
    ds[0xe199] = 40;
    ds[0x3ad5] = 0b111;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 65;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 4, 8, 0, 5, 800, 7);
    putU(1, 1, 5, 8, 6, 8, 1100, 7);
    putU(2, 2, 4, 9, 3, 6, 800, 7); // archer (ranged chipper)
    putU(15, 20, 7, 8, 6, 12, 1600, 3); // enemy commander on recovery tile at (7,8)
    putU(16, 21, 25, 2, 0, 6, 900, 3); // distant sleeping guard (dist >= 12 from all allies)

    const terrain = new Uint8Array(28 * 16);
    terrain[8 * 28 + 7] = 8; // VILLAGE under commander
    const s = parseState(file)!;
    const chip = pickChipFarmTarget(s, terrain, null, 15);
    expect(chip).not.toBeNull();
    expect(chip!.target.slot).toBe(15);
    expect(chip!.isIsolatedRecBoss).toBe(true);

    // If a non-boss guard is nearby (<12 tiles), do NOT treat the boss as isolated
    putU(16, 21, 11, 8, 0, 6, 900, 3);
    const sNear = parseState(file)!;
    expect(pickChipFarmTarget(sNear, terrain, null, 15)).toBeNull();
  });

  it('selectSafeChippers prefers a safe heavier chipper subset to pin a mobile recovery-tile sandbag back into isWeak (<=40%)', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 55;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 10;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b111;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, force: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = force;
      ds[o + 0x19] = 75;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 4, 5, 0, 2, 600, 60, 7); // leader (weak dmg)
    putU(1, 1, 5, 5, 6, 5, 900, 96, 7); // strong cavalry chipper
    putU(2, 2, 5, 6, 3, 2, 600, 55, 7); // low-level archer (light dmg)
    // Mobile AiMode.Wait sandbag at (7,5) on VILLAGE with ~50% HP (500/1000, just above 40% isWeak=400)
    putU(15, 20, 7, 5, 0, 6, 500, 65, 3);
    const terrain = new Uint8Array(16 * 10);
    terrain[5 * 16 + 7] = 8; // VILLAGE
    const s = parseState(file)!;
    const target = s.enemies[0];
    const picked = selectSafeChippers(s, terrain, target, NONE, null, 15);
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.some((u) => u.slot === 1)).toBe(true);
  });

  it('filterSafeItemActions lets a retreating leader escape a multi-enemy killbox instead of self-healing in place', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 56;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 5;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b1;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      ds[o + 0x23] = 0; // 콩
      for (let k = 1; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 8, 5, 0, 5, 220, 7); // leader at 27% HP inside 3-enemy killbox
    putU(15, 20, 9, 5, 0, 6, 900, 0);
    putU(16, 21, 8, 6, 0, 6, 900, 0);
    putU(17, 22, 8, 4, 0, 6, 900, 0);

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 10);
    const tmap = buildTacticalMap(s, terrain);
    const orders = [{ slot: 0, mode: MODE_MOVE_ONLY, target: NONE, tx: 2, ty: 5, text: 'escape west' }];
    const items = [{ slot: 0, itemIdx: 0, itemId: 0, target: 0, heal: 500, text: 'self-bean' }];
    const kept = filterSafeItemActions(s, orders, items, NONE, tmap);
    expect(kept.length).toBe(0);
  });

  it('findRescueApproachCell refuses to march leader into a multi-enemy surround to heal an ally', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 57;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 5;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      ds[o + 0x23] = 0; // 콩 (range 1)
      for (let k = 1; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 5, 5, 0, 5, 800, 7); // healthy leader with bean
    putU(1, 1, 9, 5, 6, 5, 260, 7); // wounded ally surrounded by 3 cavalry enemies
    putU(15, 20, 10, 5, 6, 7, 1000, 0);
    putU(16, 21, 9, 6, 6, 7, 1000, 0);
    putU(17, 22, 9, 4, 6, 7, 1000, 0);

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 10);
    const tmap = buildTacticalMap(s, terrain);
    const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
    const dest = findRescueApproachCell(s, s.ours[0], terrain, tmap, occupied, NONE);
    expect(dest).toBeNull();
  });

  it('sprints lone leader to an endsBattle persuasion target during severe combat crisis instead of deferring', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 58;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 5;
    ds[0xe199] = 40;
    ds[0x3ad5] = 0b1;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 75;
      ds[o + 0x19] = 75;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    // Solo leader (1 vs 4 severe combat crisis) 3 tiles from battle-ending persuasion target
    putU(0, 0, 7, 5, 0, 7, 900, 7);
    putU(15, 375, 4, 5, 13, 12, 1100, 2);
    putU(16, 21, 12, 5, 0, 10, 900, 0);
    putU(17, 22, 13, 5, 0, 10, 900, 0);
    putU(18, 23, 14, 5, 0, 10, 900, 0);

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 10);
    const intel = {
      duels: [],
      adjEvents: [{ actorOfficer: 0, enemyOfficer: 375, kind: 'defect' as const, endsBattle: true, removesCount: 1 }],
      victoryOfficer: null,
      defeatOfficer: 0,
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      routVictoryOnly: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
    };
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2, stageIntel: intel });
    const o0 = res.orders.find((o) => o.slot === 0)!;
    const adjTarget = Math.abs(o0.tx - 4) + Math.abs(o0.ty - 5) === 1;
    expect(adjTarget || o0.tx < 7).toBe(true);
  });

  it('recruits a lone low-HP defect ally instead of killing them when the persuader is alive with turns left', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 59;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 10;
    ds[0xe198] = 18;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 95;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = 60;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    // Leader 3 tiles from low-HP recruitable defect officer; strong cavalry right beside defect officer must NOT kill him!
    putU(0, 0, 5, 5, 0, 8, 950, 7);
    putU(1, 2, 9, 5, 7, 15, 1600, 7);
    putU(15, 228, 8, 5, 9, 12, 320, 2);

    const s = parseState(file)!;
    const terrain = new Uint8Array(16 * 10);
    const intel = {
      duels: [],
      adjEvents: [{ actorOfficer: 0, enemyOfficer: 228, kind: 'defect' as const, endsBattle: true, removesCount: 1 }],
      victoryOfficer: null,
      defeatOfficer: 0,
      combatVictoryBonusExp: 0,
      hasCombatVictory: true,
      routVictoryOnly: true,
      exits: [],
      preferredVictory: 'combat-team-exp' as const,
    };
    const res = planTurn(s, terrain, EVOLVED_STRATEGY, { budgetMs: 300, maxDepth: 2, stageIntel: intel });
    const o0 = res.orders.find((o) => o.slot === 0)!;
    const o1 = res.orders.find((o) => o.slot === 1)!;
    expect(Math.abs(o0.tx - 8) + Math.abs(o0.ty - 5)).toBe(1);
    expect(o1.target).not.toBe(15);
  });

  it('populates finish-only routDistMap (crossing bridges) while leaving cmdDistMap null on routVictoryOnly stages, and scales computeDynamicFinishTurns cleanly', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 60;
    const ds = file.subarray(1);
    ds[0xe194] = 12;
    ds[0xe195] = 10;
    ds[0xe198] = 10;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 2, 2, 1, 14, 1500, 7);
    putU(1, 1, 3, 2, 6, 14, 1500, 7);
    putU(15, 10, 2, 8, 1, 14, 1500, 3);
    putU(16, 11, 5, 8, 1, 14, 1500, 3);

    const terrain = new Uint8Array(12 * 10);
    // Horizontal river at y=5 with a single bridge at (9,5)
    for (let x = 0; x < 12; x++) terrain[5 * 12 + x] = 9;
    terrain[5 * 12 + 9] = 7;

    const s = parseState(file)!;
    const intel: StageIntel = {
      duels: [],
      adjEvents: [],
      treasures: [],
      ambushes: [],
      mapSwitches: [],
      victoryOfficer: null,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      routVictoryOnly: true,
      exits: [],
      preferredVictory: 'combat-team-exp',
    };
    const snap = buildSnapshot(s, terrain, undefined, intel);
    // cmdDistMap must remain null on routVictoryOnly stages so mid-battle value.ts is untouched
    expect(snap.cmdDistMap).toBeNull();
    expect(snap.routDistMap).not.toBeNull();
    // Moving east toward bridge (9,5) must strictly decrease routDistMap cost from (2,2) -> (6,2)
    expect(snap.routDistMap![2 * 12 + 6]).toBeLessThan(snap.routDistMap![2 * 12 + 2]);

    // computeDynamicFinishTurns: static-only rout garrison allows wider cap than active mobile waves,
    // and large routs (>=6 enemies) scale cap from 9/12 to 11/14.
    const smallActiveRout = computeDynamicFinishTurns(14, 10, 30, 5, false, false, false, 1, 6, false, -1, 5, false);
    const activeRout = computeDynamicFinishTurns(14, 10, 30, 5, false, false, false, 1, 6, false, -1, 12, false);
    const staticRout = computeDynamicFinishTurns(14, 10, 30, 5, false, false, false, 1, 6, false, -1, 12, true);
    expect(smallActiveRout).toBeLessThanOrEqual(9);
    expect(activeRout).toBeLessThanOrEqual(11);
    expect(staticRout).toBeGreaterThanOrEqual(activeRout);
    expect(staticRout).toBeLessThanOrEqual(14);
  });

  it('pickBossMarchOrder strikes a reachable corridor blocker when a wall detour stalls forward progress', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 61;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 25;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    // Striker at (6,5) blocked by a castle wall at x=5 with a single 1-tile gate at (5,5) plugged by enemy slot 16
    putU(0, 0, 8, 5, 1, 15, 1600, 7);
    putU(1, 1, 6, 5, 6, 15, 1800, 7); // striker right beside gate blocker
    putU(15, 10, 2, 5, 7, 16, 2000, 2); // boss behind wall
    putU(16, 11, 5, 5, 1, 14, 900, 2); // gate blocker plugging the only corridor

    const terrain = new Uint8Array(14 * 10);
    // Wall along x=5 except gate (5,5) and a long detour at (5,0)
    for (let y = 1; y < 10; y++) terrain[y * 14 + 5] = 12;
    terrain[5 * 14 + 5] = 0;

    const s = parseState(file)!;
    const snap = buildSnapshot(s, terrain, null);
    // Force a corridor-stall cmdDistMap where (5,5) is closer to boss (cost 3) than (6,5) (cost 16 via wall detour)
    const fakeDist = new Int16Array(14 * 10).fill(30);
    fakeDist[5 * 14 + 6] = 16; // curCost=16 vs curManh=4 -> curCost >= curManh + 4!
    fakeDist[5 * 14 + 5] = 3; // blocker at (5,5) strictly ahead on cmdDistMap
    fakeDist[4 * 14 + 6] = 15; // bestStep only saves 1 cost (curCost - bestCost <= 1)

    const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
    const ord = pickBossMarchOrder(s.ours[1], s.enemies[0], s, terrain, occupied, new Set(), fakeDist, '마무리 돌격');
    expect(ord.mode).toBe(MODE_MOVE);
    expect(ord.target).toBe(16);
    expect(snap.cmdDistMap).not.toBeNull();
  });

  it('Macro 12c rotates a support blocker off a bridge chokepoint during inFinish and Macro 14b evicts non-actor allies off a mapSwitch', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 62;
    const ds = file.subarray(1);
    ds[0xe194] = 12;
    ds[0xe195] = 10;
    ds[0xe198] = 26;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b111;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 90;
      ds[o + 0x19] = 90;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    // 1-tile bridge at x=5, y=5: supply unit (slot 1) plugs (5,5) while healthy melee cavalry (slot 2) waits behind at (5,4)
    putU(0, 0, 4, 4, 1, 15, 1600, 7);
    putU(1, 1, 5, 5, 11, 14, 1400, 7); // CLASS_SUPPLY blocking bridge & standing on actor-specific switch (5,5)
    putU(2, 2, 5, 4, 6, 15, 1800, 7); // healthy melee striker blocked from reaching front foe at (5,6)
    putU(15, 10, 5, 6, 1, 15, 1400, 3);
    putU(16, 11, 5, 8, 1, 15, 1400, 3);

    const terrain = new Uint8Array(12 * 10);
    for (let x = 0; x < 12; x++) {
      if (x !== 5) terrain[5 * 12 + x] = 9; // river leaving only bridge (5,5)
    }

    const s = parseState(file)!;
    const tmap = buildTacticalMap(s, terrain);
    const intelSwitch: StageIntel = {
      duels: [],
      adjEvents: [],
      treasures: [],
      ambushes: [],
      mapSwitches: [{ officer: 0, x1: 5, y1: 5, x2: 5, y2: 5 }], // requires officer 0 (유비), blocked by officer 1 (slot 1)!
      victoryOfficer: null,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      routVictoryOnly: true,
      exits: [],
      preferredVictory: 'combat-team-exp',
    };
    const snap = buildSnapshot(s, terrain, undefined, intelSwitch);
    const plans = buildMacroPlans(s, terrain, tmap, EVOLVED_STRATEGY, true, true, intelSwitch, NONE, NONE, null, null, snap.routDistMap);
    // 1) Macro 12c must emit a frontline rotation plan evicting the supply blocker off (5,5)
    const rotPlan = plans.find((p) => p.label.includes('길목 돌파'));
    expect(rotPlan).toBeDefined();
    const supRot = rotPlan!.orders.find((o) => o.slot === 1)!;
    expect(supRot.tx === 5 && supRot.ty === 5).toBe(false);
    // 2) Macro 14b must emit a map-switch plan evicting non-actor slot 1 off (5,5) so actor slot 0 can step onto it
    const swPlan = plans.find((p) => p.label.includes('스위치 점령'));
    expect(swPlan).toBeDefined();
    const supSw = swPlan!.orders.find((o) => o.slot === 1)!;
    expect(supSw.mode).toBe(MODE_MOVE_ONLY);
    expect(supSw.tx === 5 && supSw.ty === 5).toBe(false);
  });

  it('retains permanent kind==="defect" recruits in Macro 10 during inFinish on routVictoryOnly stages when >=2 turns remain', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 63;
    const ds = file.subarray(1);
    ds[0xe194] = 14;
    ds[0xe195] = 10;
    ds[0xe198] = 26; // turn 27/30 -> remaining = 3 (>= 2) and inFinish = true
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11;
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 5, 5, 0, 10, 1200, 7); // persuader
    putU(1, 2, 8, 4, 7, 15, 1600, 7); // non-actor ally adjacent to recruit
    putU(15, 228, 8, 5, 9, 12, 1200, 3); // recruitable defect officer (endsBattle=false on routVictoryOnly!)

    const terrain = new Uint8Array(14 * 10);
    const s = parseState(file)!;
    const tmap = buildTacticalMap(s, terrain);
    const intel: StageIntel = {
      duels: [],
      adjEvents: [{ actorOfficer: 0, enemyOfficer: 228, kind: 'defect', endsBattle: false, removesCount: 1 }],
      treasures: [],
      ambushes: [],
      mapSwitches: [],
      victoryOfficer: null,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      routVictoryOnly: true,
      exits: [],
      preferredVictory: 'combat-team-exp',
    };
    const plans = buildMacroPlans(s, terrain, tmap, EVOLVED_STRATEGY, true, true, intel, NONE, NONE);
    const recruitPlan = plans.find((p) => p.label.includes('마무리 일기토·인접 유도'));
    expect(recruitPlan).toBeDefined();
    const oLeader = recruitPlan!.orders.find((o) => o.slot === 0)!;
    const oAlly = recruitPlan!.orders.find((o) => o.slot === 1)!;
    expect(Math.abs(oLeader.tx - 8) + Math.abs(oLeader.ty - 5)).toBe(1);
    expect(oAlly.target).not.toBe(15);
  });

  it('selectSafeChippers pins a mobile recovery-tile sandbag <=20% HP so post-regen stays <=40% (isWeak)', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 64;
    const ds = file.subarray(1);
    ds[0xe194] = 12;
    ds[0xe195] = 10;
    ds[0xe198] = 8;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, atkStat: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = atkStat;
      ds[o + 0x19] = atkStat;
      ds[o + 0x1a] = 70;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    // Sandbag at (6,5) on recovery fortress (terrain=13) with MODE_WAIT (mobile!), Lv.12 cls=0 (maxTroops=1200), hp=430 (36%)
    putU(0, 0, 2, 5, 0, 12, 1200, 75, 7); // 유비 safe
    putU(1, 1, 5, 5, 0, 5, 700, 55, 7); // lighter low-level chipper (leaves sandbag >20% alone)
    putU(2, 2, 7, 5, 0, 10, 1000, 88, 7); // heavier safe chipper that pins <=20% (240 HP) without overkill
    putU(15, 10, 6, 5, 0, 12, 430, 75, MODE_WAIT); // mobile sandbag on recovery tile

    const terrain = new Uint8Array(12 * 10);
    terrain[5 * 12 + 6] = 13; // recovery fortress under sandbag
    const s = parseState(file)!;
    const sandbag = s.enemies[0];
    const chippers = selectSafeChippers(s, terrain, sandbag, 0, undefined, 15);
    expect(chippers.length).toBeGreaterThanOrEqual(1);
    // Heavy chipper (slot 2) must be included to drive sandbag <= 20% before enemy-turn +20% regen
    expect(chippers.some((c) => c.slot === 2)).toBe(true);
  });

  it('Macro 5a-bis emits an optional boss-sparing evade plan alongside pure Macro 5a when a low-HP victory boss coexists with non-bosses', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 65;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 12;
    ds[0xe199] = 40;
    ds[0x3ad5] = 0b111; // slots 0, 1, 2
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 5, 6, 0, 8, 900, 7); // 유비 healthy
    putU(1, 1, 6, 6, 6, 10, 1100, 7); // 관우 adjacent to low-HP boss
    putU(2, 2, 6, 5, 6, 10, 1100, 7); // 장비 adjacent to low-HP boss
    putU(15, 10, 7, 6, 0, 10, 200, 2); // victory boss at 20% HP (<45%)
    putU(16, 11, 12, 6, 0, 10, 900, 1); // remaining non-boss enemy

    const terrain = new Uint8Array(16 * 12);
    const s = parseState(file)!;
    const tmap = buildTacticalMap(s, terrain);
    const intel: StageIntel = {
      duels: [],
      adjEvents: [],
      treasures: [],
      ambushes: [],
      mapSwitches: [],
      victoryOfficer: 10,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      routVictoryOnly: false,
      exits: [],
      preferredVictory: 'combat-team-exp',
    };
    const plans = buildMacroPlans(s, terrain, tmap, EVOLVED_STRATEGY, false, false, intel, 15, 0);
    const pureEvade = plans.find((p) => p.label === '유비 대피 + 전선 교전');
    const spareEvade = plans.find((p) => p.label === '유비 대피 + 보스 보존 교전');
    expect(pureEvade).toBeDefined();
    expect(spareEvade).toBeDefined();
    // Fighters in 5a-bis must redirect to non-boss slot 16 instead of executing low-HP boss slot 15
    const o1 = spareEvade!.orders.find((o) => o.slot === 1)!;
    const o2 = spareEvade!.orders.find((o) => o.slot === 2)!;
    expect(o1.target).toBe(16);
    expect(o2.target).toBe(16);
  });

  it('Macro 5e and Macro 9 steer CLASS_SUPPLY healers toward wounded frontliners instead of drifting away', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 66;
    const ds = file.subarray(1);
    ds[0xe194] = 16;
    ds[0xe195] = 12;
    ds[0xe198] = 4;
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b111;
    const lt = 0x4510;
    ds.fill(0xff, lt, lt + 36 * CLASS_COUNT);
    ds[lt + 24 * CLASS_COUNT + 11] = 1; // CLASS_SUPPLY knows #24 HP heal
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      ds[r + 0xd] = mp;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 80;
      ds[o + 0x19] = 80;
      ds[o + 0x1a] = 80;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 5, 5, 0, 12, 1200, 10, 7); // 유비 healthy
    putU(1, 1, 2, 5, 11, 12, 1100, 30, 7); // 손건 CLASS_SUPPLY west of squad
    putU(2, 2, 8, 5, 6, 12, 550, 10, 7); // wounded frontliner (<50% HP) east at (8,5)
    putU(15, 10, 13, 5, 1, 12, 1200, 0, 1); // mobile enemy east

    const terrain = new Uint8Array(16 * 12);
    // Attractive forest west of 손건 at (0,5) that would previously lure 손건 away from wounded ally
    terrain[5 * 16 + 0] = 3;
    const s = parseState(file)!;
    const tmap = buildTacticalMap(s, terrain);
    const plans = buildMacroPlans(s, terrain, tmap, EVOLVED_STRATEGY, false, false, undefined, 15, 0);
    const fortPlan = plans.find((p) => p.label === '요새·길목 방어선 구축');
    const coverPlan = plans.find((p) => p.label === '고방어 지형 전개');
    expect(fortPlan).toBeDefined();
    expect(coverPlan).toBeDefined();
    const oFort = fortPlan!.orders.find((o) => o.slot === 1)!;
    const oCover = coverPlan!.orders.find((o) => o.slot === 1)!;
    expect(oFort.tx).toBeGreaterThan(2);
    expect(oCover.tx).toBeGreaterThan(2);
  });

  it('Macro 12a routEscapeWindow prioritizes emergency escape and keeps non-crisis escorts fighting when exit corridor is open', () => {
    const file = new Uint8Array(STATE_SIZE);
    file[0] = 67;
    const ds = file.subarray(1);
    ds[0xe194] = 20;
    ds[0xe195] = 20;
    ds[0xe198] = 22; // turn 23/30 -> remaining=7
    ds[0xe199] = 30;
    ds[0x3ad5] = 0b11111; // 5 allies (non-crisis vs 5 enemies)
    const putU = (slot: number, off: number, x: number, y: number, cls: number, lv: number, hp: number, mode: number) => {
      const r = 0xe2a2 + slot * 14;
      ds[r] = off;
      ds[r + 3] = x;
      ds[r + 4] = y;
      ds[r + 5] = 0xff;
      ds[r + 9] = 2;
      ds[r + 0xb] = mode;
      ds[r + 0xc] = 100;
      const o = 0x7a94 + off * 0x2c;
      ds[o + 0x18] = 85;
      ds[o + 0x19] = 85;
      ds[o + 0x1a] = 75;
      ds[o + 0x1e] = hp & 0xff;
      ds[o + 0x1f] = hp >> 8;
      ds[o + 0x20] = cls;
      ds[o + 0x21] = lv;
      for (let k = 0; k < 8; k++) ds[o + 0x23 + k] = 0xff;
    };
    putU(0, 0, 8, 4, 0, 14, 1400, 7); // 유비 north of enemies, open feasible path to exit (2,0)
    putU(1, 1, 12, 12, 6, 15, 1600, 7);
    putU(2, 2, 13, 12, 6, 15, 1600, 7);
    putU(3, 3, 11, 12, 0, 14, 1400, 7);
    putU(4, 4, 12, 13, 0, 14, 1400, 7);
    // 5 enemies south at y=16..18 (exit corridor north-west to (2,0) is completely clear!)
    putU(15, 10, 12, 17, 0, 14, 1400, 3);
    putU(16, 11, 13, 17, 0, 14, 1400, 3);
    putU(17, 12, 11, 17, 0, 14, 1400, 3);
    putU(18, 13, 12, 18, 0, 14, 1400, 3);
    putU(19, 14, 14, 17, 0, 14, 1400, 3);

    const terrain = new Uint8Array(20 * 20);
    terrain[4 * 20 + 10] = 13; // fortress east of 유비 so Macro 5a (defense) and Macro 12a (exit sprint) differ
    const s = parseState(file)!;
    const tmap = buildTacticalMap(s, terrain);
    const intel: StageIntel = {
      duels: [],
      adjEvents: [],
      treasures: [],
      ambushes: [],
      mapSwitches: [],
      victoryOfficer: null,
      defeatOfficer: 0,
      combatVictoryBonusExp: 50,
      hasCombatVictory: true,
      routVictoryOnly: true,
      exits: [{ officer: 0, x1: 2, y1: 0, x2: 2, y2: 0, teamBonusExp: 50 }],
      preferredVictory: 'combat-team-exp',
    };
    const snap = buildSnapshot(s, terrain, undefined, intel);
    const plans = buildMacroPlans(s, terrain, tmap, EVOLVED_STRATEGY, true, true, intel, NONE, 0, snap.exitDistMap, snap.exitTarget, snap.routDistMap);
    const escIdx = plans.findIndex((p) => p.label === '비상 탈출 돌파');
    expect(escIdx).toBeGreaterThanOrEqual(0);
    expect(escIdx).toBeLessThanOrEqual(3); // promoted near front of plans during routEscapeWindow
    const escPlan = plans[escIdx];
    const oLiu = escPlan.orders.find((o) => o.slot === 0)!;
    const oGuan = escPlan.orders.find((o) => o.slot === 1)!;
    expect(oLiu.mode).toBe(MODE_MOVE_ONLY);
    expect(oLiu.tx + oLiu.ty).toBeLessThan(8 + 4); // 유비 moves toward exit (2,0)
    expect(oGuan.mode).toBe(MODE_ATTACK); // non-crisis escort keeps fighting instead of passive 0-kill retreat
  });
});


