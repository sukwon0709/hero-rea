// Recursive self-evolving strategy optimizer for hero-rea.
//
// Reuses the repository's exact TypeScript battle engine (engine/battle/*) to:
//   1. Simulate full multi-turn battles deterministically (simulateBattle).
//   2. Evolve Strategy + FarmingParams across generations via elitist (mu + lambda) ES
//      with adaptive decaying mutations (evolveStrategy).
//   3. Adapt live strategies recursively turn-by-turn and battle-by-battle from real
//      AISTATE.BIN snapshots (adaptFromTurn / recordBattleOutcome).

import {
  decide,
  decideActions,
  DEFAULT_FARMING_PARAMS,
  FARMING_STRATEGY,
  hasMpOverflowRisk,
  type BattleState,
  type BattleUnit,
  type FarmingParams,
  type FocusRule,
  type Strategy,
  type TacticOrder,
  FOCUS_RULES,
  TACTIC_ORDERS,
} from './commander';
import { actionOrder, aiTakeTurn, createAiState, rebuildUnitMap } from './engine/battle/ai';
import { castTactic, unitLeaves } from './engine/battle/combat';
import { gainExp, maxHp, maxMp, nextWeather, regenerate, Rng, setMorale, tryCure, type ItemLookup } from './engine/battle/rules';
import {
  CLASS_BAND,
  CLASS_COUNT,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_COUNT,
  TERRAIN_BARRACKS,
  TERRAIN_FOREST,
  TERRAIN_FORTRESS,
  TERRAIN_VILLAGE,
  UNIT_SLOTS,
  UnitFlag,
  newUnit,
  type Officer,
  type Unit,
} from './engine/battle/types';

export interface ScenarioUnit {
  slot: number;
  name: string;
  x: number;
  y: number;
  cls: number;
  level: number;
  exp?: number;
  lead: number;
  force: number;
  intel: number;
  items?: number[];
  mp?: number;
  mode?: number;
}

export interface BattleScenario {
  id: string;
  name: string;
  width: number;
  height: number;
  turnLimit: number;
  victoryBonusExp: number;
  weather: number;
  terrain: Uint8Array;
  learn: Uint8Array;
  units: ScenarioUnit[];
  leaderSlot: number;
}

export interface SimMetrics {
  won: boolean;
  timeout: boolean;
  turnsUsed: number;
  turnLimit: number;
  totalExp: number;
  totalLevels: number;
  tacticExp: number;
  survivors: number;
  totalPlayerUnits: number;
  mpOverflowCount: number;
  commanderHpRatio: number;
  fitness: number;
}

export interface EvalResult {
  avgFitness: number;
  winRate: number;
  avgExp: number;
  avgLevels: number;
  avgTurns: number;
  avgSurvivors: number;
  totalOverflows: number;
}

export interface GenerationLog {
  gen: number;
  bestFitness: number;
  avgFitness: number;
  winRate: number;
  avgExp: number;
  avgLevels: number;
  avgTurns: number;
  bestStrategy: Strategy;
}

export interface EvolutionResult {
  bestStrategy: Strategy;
  baseline: EvalResult;
  best: EvalResult;
  history: GenerationLog[];
  improved: boolean;
}

export interface EvolutionOptions {
  generations?: number;
  population?: number;
  elites?: number;
  seeds?: number[];
  rngSeed?: number;
  scenarios?: BattleScenario[];
}

export interface TurnSnapshot {
  turn: number;
  turnLimit: number;
  totalExp: number;
  oursCount: number;
  enemiesCount: number;
  commanderHpRatio: number;
}

export interface LearningMemory {
  battlesPlayed: number;
  wins: number;
  timeouts: number;
  stalledTurns: number;
  lastSnapshot: TurnSnapshot | null;
  bestWinExp: number;
  notes: string[];
}

export function createLearningMemory(): LearningMemory {
  return {
    battlesPlayed: 0,
    wins: 0,
    timeouts: 0,
    stalledTurns: 0,
    lastSnapshot: null,
    bestWinExp: 0,
    notes: [],
  };
}

function makeLearnTable(): Uint8Array {
  const t = new Uint8Array(TACTIC_COUNT * CLASS_COUNT).fill(0xff);
  const set = (tactic: number, cls: number, lvl: number) => {
    t[tactic * CLASS_COUNT + cls] = lvl;
  };
  // Common EXP-farming tactics across support/caster classes
  for (const cls of [12, 18]) {
    set(21, cls, 1); // single morale heal
    set(24, cls, 1); // single HP heal
    set(27, cls, 8); // both
    set(30, cls, 10); // area morale heal
    set(33, cls, 12); // area HP heal
  }
  for (const cls of [15, 0, 1, 2]) {
    set(15, cls, 1); // confusion
    set(18, cls, 1); // morale drop
  }
  for (const cls of [15]) {
    set(0, cls, 1); // fire
    set(24, cls, 3); // heal
    set(30, cls, 6); // area morale heal
    set(33, cls, 10); // area HP heal
  }
  set(24, 14, 1); // martial artist self/ally heal
  return t;
}

function makeTerrain(w: number, h: number, marks: [number, number, number][]): Uint8Array {
  const t = new Uint8Array(w * h);
  for (const [x, y, v] of marks) if (x >= 0 && y >= 0 && x < w && y < h) t[y * w + x] = v;
  return t;
}

/** Three representative multi-unit scenarios (skirmish, siege, and intel=94 Lv.99 cap trap). */
export const DEFAULT_BENCHMARKS: BattleScenario[] = (() => {
  const learn = makeLearnTable();
  return [
    {
      id: 'skirmish',
      name: '초원 소규모전',
      width: 12,
      height: 12,
      turnLimit: 20,
      victoryBonusExp: 30,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(12, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [3, 8, TERRAIN_FORTRESS],
        [8, 5, TERRAIN_FOREST],
        [9, 5, TERRAIN_FORTRESS],
        [5, 6, TERRAIN_BARRACKS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 5, cls: 0, level: 8, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관우', x: 4, y: 4, cls: 6, level: 8, lead: 95, force: 97, intel: 78 },
        { slot: 2, name: '군악대', x: 3, y: 6, cls: 12, level: 8, lead: 65, force: 40, intel: 78 },
        { slot: 3, name: '주술사', x: 2, y: 6, cls: 15, level: 8, lead: 60, force: 45, intel: 86 },
        { slot: 15, name: '적대장', x: 9, y: 5, cls: 1, level: 9, lead: 76, force: 74, intel: 55 },
        { slot: 16, name: '적보병1', x: 7, y: 4, cls: 0, level: 6, lead: 55, force: 58, intel: 40 },
        { slot: 17, name: '적보병2', x: 7, y: 6, cls: 0, level: 6, lead: 55, force: 58, intel: 40 },
        { slot: 18, name: '적궁병', x: 8, y: 6, cls: 3, level: 6, lead: 52, force: 55, intel: 42 },
      ],
    },
    {
      id: 'siege',
      name: '요새 공성전',
      width: 14,
      height: 12,
      turnLimit: 24,
      victoryBonusExp: 40,
      weather: 1,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(14, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [4, 7, TERRAIN_BARRACKS],
        [6, 5, TERRAIN_FOREST],
        [6, 6, TERRAIN_FOREST],
        [10, 5, TERRAIN_FORTRESS],
        [11, 6, TERRAIN_VILLAGE],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 5, cls: 1, level: 15, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '장비', x: 4, y: 4, cls: 14, level: 15, lead: 86, force: 99, intel: 35 },
        { slot: 2, name: '군악대', x: 3, y: 6, cls: 12, level: 15, lead: 68, force: 42, intel: 80 },
        { slot: 3, name: '수송대', x: 2, y: 6, cls: 18, level: 15, lead: 70, force: 40, intel: 75 },
        { slot: 4, name: '주술사', x: 3, y: 4, cls: 15, level: 15, lead: 65, force: 45, intel: 88 },
        { slot: 15, name: '적총대장', x: 10, y: 5, cls: 7, level: 16, lead: 84, force: 82, intel: 60 },
        { slot: 16, name: '적창병1', x: 8, y: 4, cls: 1, level: 12, lead: 60, force: 62, intel: 45 },
        { slot: 17, name: '적창병2', x: 8, y: 6, cls: 1, level: 12, lead: 60, force: 62, intel: 45 },
        { slot: 18, name: '적연노병', x: 9, y: 4, cls: 4, level: 12, lead: 55, force: 60, intel: 45 },
        { slot: 19, name: '적기병', x: 9, y: 6, cls: 6, level: 12, lead: 62, force: 66, intel: 42 },
      ],
    },
    {
      id: 'cap_trap',
      name: 'Lv.98 지력94 함정전',
      width: 12,
      height: 12,
      turnLimit: 18,
      victoryBonusExp: 50,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(12, 12, [
        [2, 5, TERRAIN_VILLAGE],
        [4, 6, TERRAIN_FORTRESS],
        [8, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 4, y: 5, cls: 2, level: 98, exp: 80, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '책사94', x: 3, y: 5, cls: 15, level: 98, exp: 45, lead: 70, force: 45, intel: 94 },
        { slot: 2, name: '군악대', x: 3, y: 6, cls: 12, level: 40, exp: 10, lead: 68, force: 42, intel: 80 },
        { slot: 15, name: '최종보스', x: 8, y: 5, cls: 8, level: 60, lead: 80, force: 80, intel: 65 },
        { slot: 16, name: '호위1', x: 7, y: 4, cls: 2, level: 45, lead: 70, force: 72, intel: 50 },
        { slot: 17, name: '호위2', x: 7, y: 6, cls: 5, level: 45, lead: 65, force: 70, intel: 48 },
      ],
    },
  ];
})();

const NO_ITEMS: ItemLookup = () => undefined;

function toBattleState(
  units: Unit[],
  officers: Officer[],
  names: string[],
  sc: BattleScenario,
  turn: number,
): BattleState {
  const ours: BattleUnit[] = [];
  const enemies: BattleUnit[] = [];
  const bySlot = new Map<number, BattleUnit>();
  for (const u of units) {
    if (u.status !== Status.Field) continue;
    const o = officers[u.officer];
    const bu: BattleUnit = {
      slot: u.slot,
      officer: u.officer,
      name: names[u.officer] ?? `장수${u.officer}`,
      x: u.x,
      y: u.y,
      target: u.target,
      tx: u.tx,
      ty: u.ty,
      mode: u.mode,
      morale: u.morale,
      troops: o.hp,
      maxTroops: maxHp(o),
      cls: o.cls,
      level: o.level,
      exp: o.exp,
      intel: o.intel,
      mp: u.mp,
      flags: u.flags,
    };
    bySlot.set(u.slot, bu);
    if (u.slot < PLAYER_SLOTS) ours.push(bu);
    else enemies.push(bu);
  }
  return {
    seq: 1,
    map: 0,
    turn,
    turnLimit: sc.turnLimit,
    width: sc.width,
    height: sc.height,
    ours,
    enemies,
    bySlot,
    playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
    leader: sc.leaderSlot,
    learnTable: sc.learn,
  };
}

function calcFitness(m: Omit<SimMetrics, 'fitness'>): number {
  return (
    (m.won ? 10000 : 0) +
    m.survivors * 450 +
    m.totalLevels * 320 +
    m.totalExp * 1.6 +
    (m.won ? Math.min(m.turnsUsed, m.turnLimit - 1) * 12 : 0) -
    m.mpOverflowCount * 5000 -
    (m.timeout ? 2500 : 0) -
    (!m.won ? Math.round(m.commanderHpRatio * 1200) : 0)
  );
}

/** Runs one full deterministic battle using the real hero-rea battle rules and AI. */
export function simulateBattle(scenario: BattleScenario, strategy: Strategy, seed = 7): SimMetrics {
  const rng = new Rng(seed);
  const units: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, i) => newUnit(i));
  const officers: Officer[] = [];
  const names: string[] = [];
  const officerIds: number[] = [];
  const initTotal = new Map<number, number>();
  const playerSlots: number[] = [];

  scenario.units.forEach((su, idx) => {
    const o: Officer = {
      lead: su.lead,
      force: su.force,
      intel: su.intel,
      hp: 0,
      cls: su.cls,
      level: su.level,
      exp: su.exp ?? 0,
      items: su.items ? [...su.items] : new Array(8).fill(0xff),
    };
    o.hp = maxHp(o);
    officers.push(o);
    names.push(su.name);
    officerIds.push(idx);

    const u = units[su.slot];
    u.officer = idx;
    u.x = su.x;
    u.y = su.y;
    u.status = Status.Field;
    u.flags = UnitFlag.Visible;
    u.morale = 100;
    u.mp = su.mp ?? (maxMp(o) & 0xff);
    u.mode = su.mode ?? (su.slot < PLAYER_SLOTS ? 7 : 1);

    if (su.slot < PLAYER_SLOTS) {
      playerSlots.push(su.slot);
      initTotal.set(su.slot, o.level * 100 + o.exp);
    }
  });

  const field = {
    width: scenario.width,
    height: scenario.height,
    terrain: scenario.terrain.slice(),
    unitAt: new Uint8Array(scenario.width * scenario.height).fill(NONE),
    units,
    officers,
  };
  rebuildUnitMap(field);

  const aiState = createAiState(field, rng, NO_ITEMS, scenario.learn, scenario.weather);
  const state = Object.assign(aiState, { closeup: false, officerIds });

  const leaderInitOfficer = units[scenario.leaderSlot].officer;
  const commanderSlot = 15;
  const commanderInitMax = units[commanderSlot].status === Status.Field ? maxHp(officers[units[commanderSlot].officer]) : 1;

  let won = false;
  let lost = false;
  let timeout = false;
  let tacticExp = 0;
  let turn = 0;

  const checkBattleEnd = () => {
    const aliveEnemies = units.slice(PLAYER_SLOTS).filter((u) => u.status === Status.Field);
    const cmdDead = units[commanderSlot].status !== Status.Field;
    if (aliveEnemies.length === 0 || cmdDead) won = true;
    if (units[scenario.leaderSlot].status !== Status.Field) lost = true;
  };

  const runRegen = (isPlayer: boolean) => {
    const lo = isPlayer ? 0 : PLAYER_SLOTS;
    const hi = isPlayer ? PLAYER_SLOTS : UNIT_SLOTS;
    for (let i = lo; i < hi; i++) {
      const u = units[i];
      const onField = u.status === Status.Field;
      const o = onField ? officers[u.officer] : { lead: 50, hp: 0, cls: 0, level: 1, exp: 0, force: 0, intel: 0, items: [] };
      const terrain = onField ? state.terrain[u.y * state.width + u.x] : 0;
      const bandLvl = onField && o.cls === CLASS_BAND ? o.level : undefined;
      const r = regenerate(rng, o, u.morale, onField, terrain, bandLvl);
      if (!onField) continue;
      o.hp = r.hp;
      if (r.morale !== null) setMorale(rng, u, o.lead, r.morale);
      if (r.bandMp > 0) {
        for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
          const nx = u.x + dx;
          const ny = u.y + dy;
          if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height) continue;
          const adjSlot = state.unitAt[ny * state.width + nx];
          if (adjSlot !== NONE && adjSlot < PLAYER_SLOTS) {
            const adjU = units[adjSlot];
            const adjMax = maxMp(officers[adjU.officer]) & 0xff;
            adjU.mp = Math.min(adjMax, adjU.mp + r.bandMp);
          }
        }
      }
      tryCure(rng, u, o.lead);
    }
  };

  while (turn < scenario.turnLimit && !won && !lost) {
    state.weather = nextWeather(rng, state.weather);
    for (const u of units) u.flags &= ~(UnitFlag.Moved | UnitFlag.Acted);

    // Player pass
    runRegen(true);
    const bs = toBattleState(units, officers, names, scenario, turn);
    const orders = decide(bs, state.terrain, strategy);
    for (const o of orders) {
      const u = units[o.slot];
      if (u.status !== Status.Field) continue;
      u.target = o.target;
      u.tx = o.tx;
      u.ty = o.ty;
      u.mode = o.mode;
    }

    const actions = decideActions(bs, strategy, orders);
    for (const a of actions) {
      const u = units[a.slot];
      if (u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
      const before = officers[u.officer].level * 100 + officers[u.officer].exp;
      const res = castTactic(state, a.slot, a.tactic, a.target);
      for (const leftSlot of res.left) unitLeaves(state, leftSlot);
      const after = officers[u.officer].level * 100 + officers[u.officer].exp;
      tacticExp += Math.max(0, after - before);
      checkBattleEnd();
      if (won || lost) break;
    }

    if (!won && !lost) {
      for (const slot of actionOrder(state, true)) {
        const u = units[slot];
        if (u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
        const out = aiTakeTurn(state, u);
        if (out?.hit) for (const leftSlot of out.hit.left) unitLeaves(state, leftSlot);
        if (out?.cast) for (const leftSlot of out.cast.left) unitLeaves(state, leftSlot);
        checkBattleEnd();
        if (won || lost) break;
      }
    }

    // Enemy pass
    if (!won && !lost) {
      runRegen(false);
      for (const slot of actionOrder(state, false)) {
        const u = units[slot];
        if (u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
        const out = aiTakeTurn(state, u);
        if (out?.hit) for (const leftSlot of out.hit.left) unitLeaves(state, leftSlot);
        if (out?.cast) for (const leftSlot of out.cast.left) unitLeaves(state, leftSlot);
        checkBattleEnd();
        if (won || lost) break;
      }
    }

    turn++;
  }

  if (!won && !lost) {
    timeout = true;
    lost = true;
  }

  // Victory bonus EXP to all surviving player units on the field (docs/BATTLE.md 4a30)
  if (won && scenario.victoryBonusExp > 0) {
    for (const slot of playerSlots) {
      const u = units[slot];
      if (u.status !== Status.Field) continue;
      const o = officers[u.officer];
      gainExp(o, officerIds[u.officer], o.exp + scenario.victoryBonusExp);
    }
  }

  let totalExp = 0;
  let totalLevels = 0;
  let survivors = 0;
  let mpOverflowCount = 0;
  for (const slot of playerSlots) {
    const u = units[slot];
    const o = officers[u.officer];
    if (u.status === Status.Field) survivors++;
    const startVal = initTotal.get(slot) ?? 0;
    const endVal = o.level * 100 + o.exp;
    totalExp += Math.max(0, endVal - startVal);
    totalLevels += Math.max(0, o.level - Math.floor(startVal / 100));
    if (o.intel === 94 && o.level >= 99) mpOverflowCount++;
  }

  const commanderHpRatio =
    units[commanderSlot].status === Status.Field
      ? Math.max(0, officers[units[commanderSlot].officer].hp / commanderInitMax)
      : 0;

  // Keep lint-friendly reference for leader check
  void leaderInitOfficer;

  const base: Omit<SimMetrics, 'fitness'> = {
    won,
    timeout,
    turnsUsed: turn,
    turnLimit: scenario.turnLimit,
    totalExp,
    totalLevels,
    tacticExp,
    survivors,
    totalPlayerUnits: playerSlots.length,
    mpOverflowCount,
    commanderHpRatio,
  };
  return { ...base, fitness: calcFitness(base) };
}

/** Evaluates a strategy across multiple scenarios and RNG seeds. */
export function evaluateStrategy(
  strategy: Strategy,
  scenarios: BattleScenario[] = DEFAULT_BENCHMARKS,
  seeds: number[] = [7, 19],
): EvalResult {
  let fitness = 0;
  let wins = 0;
  let exp = 0;
  let levels = 0;
  let turns = 0;
  let survivors = 0;
  let overflows = 0;
  let count = 0;
  for (const sc of scenarios) {
    for (const seed of seeds) {
      const m = simulateBattle(sc, strategy, seed);
      fitness += m.fitness;
      if (m.won) wins++;
      exp += m.totalExp;
      levels += m.totalLevels;
      turns += m.turnsUsed;
      survivors += m.survivors;
      overflows += m.mpOverflowCount;
      count++;
    }
  }
  const d = Math.max(1, count);
  return {
    avgFitness: Math.round(fitness / d),
    winRate: wins / d,
    avgExp: Math.round(exp / d),
    avgLevels: Number((levels / d).toFixed(2)),
    avgTurns: Number((turns / d).toFixed(1)),
    avgSurvivors: Number((survivors / d).toFixed(2)),
    totalOverflows: overflows,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function cloneStrategy(st: Strategy): Strategy {
  return {
    ...st,
    farmingParams: { ...(st.farmingParams ?? DEFAULT_FARMING_PARAMS) },
    units: st.units.map((u) => ({ ...u })),
    rules: st.rules.map((r) => ({ ...r, when: r.when.map((c) => ({ ...c })), units: r.units.map((u) => ({ ...u })) })),
    ignored: [...st.ignored],
  };
}

function mutateStrategy(parent: Strategy, rng: Rng, scale: number): Strategy {
  const s = cloneStrategy(parent);
  const fp = s.farmingParams!;
  const step = (mag: number) => (rng.rand(201) / 100 - 1) * mag * scale;

  s.farming = true;
  if (rng.rand(100) < 60) s.retreatAt = Number(clamp(s.retreatAt + step(0.22), 0.15, 0.75).toFixed(2));
  if (rng.rand(100) < 60) s.leaderRetreatAt = Number(clamp(s.leaderRetreatAt + step(0.22), 0.25, 0.85).toFixed(2));
  if (rng.rand(100) < 55) s.chaseRange = Math.round(clamp(s.chaseRange + step(6), 3, 20));
  if (rng.rand(100) < 55) fp.spareEnemies = Math.round(clamp(fp.spareEnemies + step(2), 1, 4));
  if (rng.rand(100) < 60) fp.finishTurns = Math.round(clamp(fp.finishTurns + step(3), 1, 8));
  if (rng.rand(100) < 35) fp.tacticOrder = TACTIC_ORDERS[rng.rand(TACTIC_ORDERS.length)] as TacticOrder;
  if (rng.rand(100) < 25) s.focus = FOCUS_RULES[rng.rand(FOCUS_RULES.length)] as FocusRule;
  return s;
}

function formatSummary(st: Strategy, res: EvalResult): string {
  const fp = st.farmingParams ?? DEFAULT_FARMING_PARAMS;
  return `진화 전략: 승률 ${Math.round(res.winRate * 100)}%, 평균 +${res.avgExp} EXP (+${res.avgLevels} Lv) · 적보존 ${fp.spareEnemies}기 / 마무리 ${fp.finishTurns}턴 / 책략 ${fp.tacticOrder}`;
}

/**
 * Runs an elitist (mu + lambda) evolutionary optimization loop with decaying mutation scale.
 * Pure, deterministic, fast (runs comfortably inside a browser button click).
 */
export function evolveStrategy(seedStrategy: Strategy = FARMING_STRATEGY, opts: EvolutionOptions = {}): EvolutionResult {
  const generations = opts.generations ?? 10;
  const population = opts.population ?? 8;
  const elites = Math.max(1, Math.min(opts.elites ?? 2, population - 1));
  const seeds = opts.seeds ?? [7, 19];
  const scenarios = opts.scenarios ?? DEFAULT_BENCHMARKS;
  const rng = new Rng(opts.rngSeed ?? 2026);

  const seed = cloneStrategy({ ...seedStrategy, farming: true });
  const baseline = evaluateStrategy(seed, scenarios, seeds);

  let pool: { strategy: Strategy; eval: EvalResult }[] = [{ strategy: seed, eval: baseline }];
  while (pool.length < population) {
    const m = mutateStrategy(seed, rng, 1.0);
    pool.push({ strategy: m, eval: evaluateStrategy(m, scenarios, seeds) });
  }
  pool.sort((a, b) => b.eval.avgFitness - a.eval.avgFitness);

  const history: GenerationLog[] = [];
  let globalBest = pool[0];

  for (let gen = 1; gen <= generations; gen++) {
    const scale = Math.max(0.25, 1 - (gen - 1) / Math.max(1, generations));
    const next = pool.slice(0, elites);
    while (next.length < population) {
      const parent = next[rng.rand(elites)].strategy;
      const child = mutateStrategy(parent, rng, scale);
      next.push({ strategy: child, eval: evaluateStrategy(child, scenarios, seeds) });
    }
    next.sort((a, b) => b.eval.avgFitness - a.eval.avgFitness);
    pool = next;
    if (pool[0].eval.avgFitness > globalBest.eval.avgFitness) globalBest = pool[0];

    const avgFit = Math.round(pool.reduce((a, p) => a + p.eval.avgFitness, 0) / pool.length);
    history.push({
      gen,
      bestFitness: globalBest.eval.avgFitness,
      avgFitness: avgFit,
      winRate: globalBest.eval.winRate,
      avgExp: globalBest.eval.avgExp,
      avgLevels: globalBest.eval.avgLevels,
      avgTurns: globalBest.eval.avgTurns,
      bestStrategy: cloneStrategy(globalBest.strategy),
    });
  }

  const bestStrategy = cloneStrategy(globalBest.strategy);
  bestStrategy.summary = formatSummary(bestStrategy, globalBest.eval);
  return {
    bestStrategy,
    baseline,
    best: globalBest.eval,
    history,
    improved: globalBest.eval.avgFitness > baseline.avgFitness,
  };
}

/**
 * Online recursive feedback loop for Classic mode: compares consecutive AISTATE.BIN snapshots
 * and gently mutates the live Strategy whenever units retreat, EXP stalls, or turns run tight.
 */
export function adaptFromTurn(
  s: BattleState,
  current: Strategy,
  memory: LearningMemory,
): { strategy: Strategy; memory: LearningMemory; notes: string[] } {
  const mem: LearningMemory = { ...memory, notes: [...memory.notes] };
  const notes: string[] = [];
  if (!current.farming) return { strategy: current, memory: mem, notes };

  const st = cloneStrategy(current);
  const fp: FarmingParams = st.farmingParams ?? { ...DEFAULT_FARMING_PARAMS };
  st.farmingParams = fp;

  const cmd = s.enemies.find((e) => e.slot === PLAYER_SLOTS);
  const snap: TurnSnapshot = {
    turn: s.turn,
    turnLimit: s.turnLimit,
    totalExp: s.ours.reduce((acc, u) => acc + u.level * 100 + u.exp, 0),
    oursCount: s.ours.length,
    enemiesCount: s.enemies.length,
    commanderHpRatio: cmd && cmd.maxTroops ? cmd.troops / cmd.maxTroops : 0,
  };

  const prev = mem.lastSnapshot;
  // Detect a new battle starting (turn dropped back down) -> record previous battle outcome!
  if (prev && snap.turn < prev.turn) {
    mem.battlesPlayed++;
    const likelyTimeout = prev.turnLimit > 0 && prev.turn + 1 >= prev.turnLimit && prev.enemiesCount > 0;
    if (likelyTimeout) {
      mem.timeouts++;
      if (fp.finishTurns < 8) {
        fp.finishTurns++;
        notes.push(`지난 전투 시간초과 감지 → 마무리 시작을 ${fp.finishTurns}턴 전으로 앞당김`);
      }
    } else {
      mem.wins++;
      const spared = prev.turnLimit > 0 ? prev.turnLimit - (prev.turn + 1) : 0;
      if (spared >= 5 && fp.finishTurns > 2) {
        fp.finishTurns--;
        notes.push(`지난 전투 여유 승리(${spared}턴 남음) → 더 오래 파밍하도록 마무리 ${fp.finishTurns}턴 전으로 조정`);
      }
      if (prev.totalExp > mem.bestWinExp) mem.bestWinExp = prev.totalExp;
    }
    mem.stalledTurns = 0;
  } else if (prev && snap.turn > prev.turn) {
    const expGain = snap.totalExp - prev.totalExp;
    const lostUnits = Math.max(0, prev.oursCount - snap.oursCount);

    // 1) Ally retreated -> become more defensive automatically
    if (lostUnits > 0) {
      const nextRetreat = Number(clamp(st.retreatAt + 0.05, 0.2, 0.75).toFixed(2));
      const nextLeader = Number(clamp(st.leaderRetreatAt + 0.05, 0.3, 0.85).toFixed(2));
      if (nextRetreat !== st.retreatAt || nextLeader !== st.leaderRetreatAt) {
        st.retreatAt = nextRetreat;
        st.leaderRetreatAt = nextLeader;
        notes.push(`아군 ${lostUnits}부대 퇴각 감지 → 후퇴 기준 상향 (${Math.round(st.retreatAt * 100)}% / 유비 ${Math.round(st.leaderRetreatAt * 100)}%)`);
      }
    }

    // 2) EXP stalled while enemies remain -> rotate tactic priority
    if (expGain <= 0 && snap.enemiesCount <= fp.spareEnemies && s.ours.some((u) => u.level < 99 && !hasMpOverflowRisk(u))) {
      mem.stalledTurns++;
      if (mem.stalledTurns >= 2) {
        const idx = TACTIC_ORDERS.indexOf(fp.tacticOrder);
        fp.tacticOrder = TACTIC_ORDERS[(idx + 1) % TACTIC_ORDERS.length];
        mem.stalledTurns = 0;
        notes.push(`2턴 연속 EXP 정체 → 책략 우선순위를 '${fp.tacticOrder}'로 전환`);
      }
    } else {
      mem.stalledTurns = 0;
    }

    // 3) Boss still healthy while turns run low -> accelerate finish cutoff
    const remaining = snap.turnLimit > 0 ? snap.turnLimit - (snap.turn + 1) : Infinity;
    if (remaining <= fp.finishTurns + 2 && snap.commanderHpRatio > 0.65 && fp.finishTurns < 8) {
      fp.finishTurns++;
      notes.push(`남은 ${remaining}턴·적 대장 ${Math.round(snap.commanderHpRatio * 100)}% → 마무리 기준을 ${fp.finishTurns}턴 전으로 상향`);
    }
  }

  mem.lastSnapshot = snap;
  if (notes.length) {
    mem.notes = [...notes, ...mem.notes].slice(0, 20);
  }
  return { strategy: st, memory: mem, notes };
}
