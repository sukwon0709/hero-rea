// Recursive self-evolving strategy optimizer for hero-rea.
//
// Reuses the repository's exact TypeScript battle engine (engine/battle/*) to:
//   1. Simulate full multi-turn battles deterministically across diverse scenarios & seeds.
//   2. Evolve Strategy + FarmingParams up to 8192 generations via elitist (mu + lambda) ES
//      with genome memoization caching, periodic hyper-mutation restarts, and a diverse niche
//      Hall of Fame archive (support-first / area-first / debuff-first / balanced).
//   3. Adapt live strategies recursively turn-by-turn and battle-by-battle from real
//      AISTATE.BIN snapshots (adaptFromTurn).

import {
  BAND_ROLES,
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_FARMING_PARAMS,
  FARMING_STRATEGY,
  FOCUS_RULES,
  hasMpOverflowRisk,
  LEADER_ROLES,
  MID_COMBAT_MODES,
  TACTIC_ORDERS,
  TERRAIN_SENSES,
  type BandRole,
  type BattleState,
  type BattleUnit,
  type FarmingParams,
  type FocusRule,
  type ItemAction,
  type LeaderRole,
  type PreMove,
  type MidCombatMode,
  type Order,
  type Strategy,
  type TacticAction,
  type TacticOrder,
  type TerrainSense,
} from './commander';
import { actionOrder, aiTakeTurn, createAiState, rebuildUnitMap } from './engine/battle/ai';
import { castTactic, unitLeaves, useHealingItem } from './engine/battle/combat';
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
  leaderAlive: boolean;
  leaderMinHpRatio: number;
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
  leaderDeaths: number;
  leaderMinHpRatio: number;
}

export interface GenerationLog {
  gen: number;
  bestFitness: number;
  avgFitness: number;
  winRate: number;
  avgExp: number;
  avgLevels: number;
  avgTurns: number;
  uniqueEvaluated: number;
  cacheHits: number;
  bestStrategy: Strategy;
}

export interface NicheEntry {
  key: string;
  eval: EvalResult;
  strategy: Strategy;
}

export interface EvolutionResult {
  bestStrategy: Strategy;
  baseline: EvalResult;
  best: EvalResult;
  history: GenerationLog[];
  hallOfFame: NicheEntry[];
  generationsRun: number;
  uniqueEvaluated: number;
  cacheHits: number;
  stoppedReason: 'max-generations' | 'converged' | 'aborted';
  improved: boolean;
}

export interface EvolutionOptions {
  generations?: number;
  population?: number;
  elites?: number;
  patience?: number;
  restartEvery?: number;
  seeds?: number[];
  rngSeed?: number;
  scenarios?: BattleScenario[];
  onProgress?: (log: GenerationLog) => void;
  signal?: AbortSignal;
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

export const DEFAULT_SEEDS = [7, 19, 31, 47, 83, 101, 137, 193];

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
    set(5, cls, 1); // water / 탁류
    set(6, cls, 6); // stronger water / 탁류
    set(10, cls, 4); // rock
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

/** Ten diverse multi-unit tactical scenarios covering clearing, farming, terrain, rain ambush, double-band, choke point, low-level power leveling, Lv.98 cap trap, tactic-terrain trap, and static castle siege (Hold/Wait defenders). */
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
    {
      id: 'river_ambush',
      name: '우천 숲 기습전',
      width: 13,
      height: 11,
      turnLimit: 22,
      victoryBonusExp: 45,
      weather: 4, // rain
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(13, 11, [
        [1, 5, TERRAIN_VILLAGE],
        [3, 4, TERRAIN_FOREST],
        [3, 6, TERRAIN_FOREST],
        [5, 5, TERRAIN_BARRACKS],
        [7, 4, TERRAIN_FOREST],
        [7, 6, TERRAIN_FOREST],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 4, y: 5, cls: 1, level: 22, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '조운', x: 5, y: 4, cls: 7, level: 22, lead: 92, force: 96, intel: 76 },
        { slot: 2, name: '군악대', x: 3, y: 5, cls: 12, level: 20, lead: 66, force: 40, intel: 80 },
        { slot: 3, name: '주술사', x: 4, y: 6, cls: 15, level: 22, lead: 65, force: 42, intel: 90 },
        { slot: 4, name: '위연', x: 5, y: 6, cls: 1, level: 21, lead: 82, force: 90, intel: 55 },
        { slot: 15, name: '매복대장', x: 10, y: 5, cls: 4, level: 24, lead: 78, force: 76, intel: 62 },
        { slot: 16, name: '매복병1', x: 7, y: 3, cls: 10, level: 19, lead: 62, force: 66, intel: 45 },
        { slot: 17, name: '매복병2', x: 7, y: 7, cls: 10, level: 19, lead: 62, force: 66, intel: 45 },
        { slot: 18, name: '적궁병1', x: 9, y: 4, cls: 4, level: 18, lead: 56, force: 58, intel: 45 },
        { slot: 19, name: '적궁병2', x: 9, y: 6, cls: 4, level: 18, lead: 56, force: 58, intel: 45 },
      ],
    },
    {
      id: 'double_band',
      name: '쌍군악대 배터리전',
      width: 14,
      height: 12,
      turnLimit: 26,
      victoryBonusExp: 50,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(14, 12, [
        [2, 5, TERRAIN_FORTRESS],
        [4, 5, TERRAIN_BARRACKS],
        [3, 7, TERRAIN_VILLAGE],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 4, y: 5, cls: 1, level: 18, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '군악대1', x: 3, y: 5, cls: 12, level: 22, lead: 68, force: 40, intel: 82 },
        { slot: 2, name: '군악대2', x: 4, y: 6, cls: 12, level: 22, lead: 68, force: 40, intel: 82 },
        { slot: 3, name: '수송대', x: 3, y: 6, cls: 18, level: 18, lead: 72, force: 42, intel: 78 },
        { slot: 4, name: '주술사1', x: 3, y: 4, cls: 15, level: 18, lead: 62, force: 40, intel: 88 },
        { slot: 5, name: '주술사2', x: 4, y: 4, cls: 15, level: 18, lead: 62, force: 40, intel: 88 },
        { slot: 15, name: '수비대장', x: 10, y: 5, cls: 1, level: 20, lead: 82, force: 78, intel: 55 },
        { slot: 16, name: '수비병1', x: 8, y: 4, cls: 1, level: 17, lead: 60, force: 60, intel: 42 },
        { slot: 17, name: '수비병2', x: 8, y: 6, cls: 1, level: 17, lead: 60, force: 60, intel: 42 },
        { slot: 18, name: '수비병3', x: 9, y: 5, cls: 3, level: 17, lead: 55, force: 58, intel: 42 },
      ],
    },
    {
      id: 'boss_gauntlet',
      name: '고레벨 보스 결전',
      width: 14,
      height: 12,
      turnLimit: 24,
      victoryBonusExp: 60,
      weather: 2,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(14, 12, [
        [2, 5, TERRAIN_FORTRESS],
        [4, 4, TERRAIN_VILLAGE],
        [5, 7, TERRAIN_BARRACKS],
        [9, 5, TERRAIN_FOREST],
        [11, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 4, y: 5, cls: 2, level: 35, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관우', x: 5, y: 4, cls: 8, level: 35, lead: 95, force: 97, intel: 78 },
        { slot: 2, name: '장비', x: 5, y: 6, cls: 14, level: 35, lead: 86, force: 99, intel: 35 },
        { slot: 3, name: '군악대', x: 3, y: 5, cls: 12, level: 32, lead: 70, force: 44, intel: 82 },
        { slot: 4, name: '수송대', x: 3, y: 6, cls: 18, level: 32, lead: 72, force: 42, intel: 78 },
        { slot: 5, name: '제갈량', x: 4, y: 6, cls: 15, level: 35, lead: 90, force: 38, intel: 99 },
        { slot: 15, name: '대보스', x: 11, y: 5, cls: 8, level: 38, lead: 90, force: 92, intel: 72 },
        { slot: 16, name: '친위1', x: 9, y: 4, cls: 8, level: 32, lead: 75, force: 78, intel: 55 },
        { slot: 17, name: '친위2', x: 9, y: 6, cls: 8, level: 32, lead: 75, force: 78, intel: 55 },
        { slot: 18, name: '투석1', x: 10, y: 3, cls: 5, level: 30, lead: 62, force: 70, intel: 50 },
        { slot: 19, name: '투석2', x: 10, y: 7, cls: 5, level: 30, lead: 62, force: 70, intel: 50 },
      ],
    },
    {
      id: 'mountain_pass',
      name: '협곡 방어전',
      width: 14,
      height: 11,
      turnLimit: 24,
      victoryBonusExp: 45,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(14, 11, [
        [2, 5, TERRAIN_FORTRESS],
        [4, 5, TERRAIN_BARRACKS],
        [6, 3, TERRAIN_FOREST],
        [6, 4, TERRAIN_FOREST],
        [6, 6, TERRAIN_FOREST],
        [6, 7, TERRAIN_FOREST],
        [10, 5, TERRAIN_FORTRESS],
        [8, 5, TERRAIN_VILLAGE],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 5, cls: 1, level: 24, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '장비', x: 5, y: 5, cls: 14, level: 24, lead: 86, force: 99, intel: 35 },
        { slot: 2, name: '황충', x: 4, y: 4, cls: 4, level: 24, lead: 84, force: 94, intel: 60 },
        { slot: 3, name: '군악대', x: 3, y: 6, cls: 12, level: 22, lead: 68, force: 42, intel: 82 },
        { slot: 4, name: '수송대', x: 2, y: 6, cls: 18, level: 22, lead: 70, force: 40, intel: 78 },
        { slot: 15, name: '협곡장수', x: 10, y: 5, cls: 7, level: 25, lead: 82, force: 82, intel: 58 },
        { slot: 16, name: '돌격기병1', x: 8, y: 4, cls: 7, level: 21, lead: 64, force: 68, intel: 45 },
        { slot: 17, name: '돌격기병2', x: 8, y: 6, cls: 7, level: 21, lead: 64, force: 68, intel: 45 },
        { slot: 18, name: '적노병', x: 9, y: 5, cls: 4, level: 21, lead: 58, force: 62, intel: 46 },
      ],
    },
    {
      id: 'low_level_power',
      name: '저레벨 급성장전',
      width: 12,
      height: 11,
      turnLimit: 26,
      victoryBonusExp: 35,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(12, 11, [
        [2, 5, TERRAIN_VILLAGE],
        [4, 5, TERRAIN_BARRACKS],
        [7, 3, TERRAIN_FOREST],
        [7, 7, TERRAIN_FOREST],
        [9, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 5, cls: 0, level: 6, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관평', x: 4, y: 4, cls: 0, level: 5, lead: 72, force: 76, intel: 55 },
        { slot: 2, name: '군악대', x: 3, y: 6, cls: 12, level: 16, lead: 68, force: 42, intel: 80 },
        { slot: 3, name: '수송대', x: 2, y: 6, cls: 18, level: 16, lead: 70, force: 40, intel: 78 },
        { slot: 4, name: '책사', x: 4, y: 6, cls: 15, level: 6, lead: 62, force: 40, intel: 86 },
        { slot: 15, name: '토벌대장', x: 9, y: 5, cls: 1, level: 12, lead: 74, force: 70, intel: 52 },
        { slot: 16, name: '도적1', x: 7, y: 4, cls: 10, level: 8, lead: 54, force: 58, intel: 40 },
        { slot: 17, name: '도적2', x: 7, y: 6, cls: 10, level: 8, lead: 54, force: 58, intel: 40 },
      ],
    },
    {
      id: 'tactic_marsh',
      name: '탁류·화계 지형 함정전',
      width: 14,
      height: 11,
      turnLimit: 24,
      victoryBonusExp: 45,
      weather: 4, // rain (+25% water/탁류 dmg on terrain 0/4)
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(14, 11, [
        [2, 5, TERRAIN_FORTRESS],
        [4, 4, TERRAIN_VILLAGE],
        [4, 6, TERRAIN_BARRACKS],
        [5, 3, TERRAIN_FOREST],
        [5, 5, 6], // wasteland
        [6, 4, 4], // river/shallows (탁류)
        [6, 5, 4],
        [6, 6, 4],
        [7, 4, 6], // wasteland
        [7, 5, 6],
        [7, 6, 6],
        [8, 3, TERRAIN_FORTRESS],
        [8, 7, TERRAIN_BARRACKS],
        [10, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 5, cls: 1, level: 18, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관우', x: 4, y: 5, cls: 7, level: 18, lead: 95, force: 97, intel: 78 },
        { slot: 2, name: '조운', x: 3, y: 4, cls: 7, level: 18, lead: 92, force: 96, intel: 76 },
        { slot: 3, name: '군악대', x: 2, y: 5, cls: 12, level: 18, lead: 68, force: 42, intel: 80 },
        { slot: 4, name: '수송대', x: 3, y: 6, cls: 18, level: 18, lead: 70, force: 40, intel: 78 },
        { slot: 15, name: '책사대장', x: 10, y: 5, cls: 15, level: 20, lead: 78, force: 45, intel: 90 },
        { slot: 16, name: '적술사1', x: 8, y: 4, cls: 15, level: 18, lead: 62, force: 42, intel: 86 },
        { slot: 17, name: '적술사2', x: 8, y: 6, cls: 15, level: 18, lead: 62, force: 42, intel: 86 },
        { slot: 18, name: '적창병1', x: 9, y: 4, cls: 1, level: 16, lead: 60, force: 64, intel: 45 },
        { slot: 19, name: '적궁병', x: 9, y: 6, cls: 4, level: 16, lead: 56, force: 60, intel: 45 },
      ],
    },
    {
      id: 'static_castle',
      name: '부동 성채 공성전',
      width: 20,
      height: 14,
      turnLimit: 18,
      victoryBonusExp: 50,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(20, 14, [
        [2, 5, TERRAIN_VILLAGE],
        [2, 7, TERRAIN_VILLAGE],
        [7, 5, TERRAIN_FOREST],
        [7, 7, TERRAIN_FOREST],
        [9, 6, TERRAIN_FOREST],
        [10, 4, 4],
        [10, 8, 4],
        [11, 6, TERRAIN_VILLAGE],
        [13, 5, TERRAIN_BARRACKS],
        [13, 7, TERRAIN_BARRACKS],
        [15, 5, TERRAIN_FORTRESS],
        [15, 7, TERRAIN_FORTRESS],
        [16, 6, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 6, cls: 1, level: 16, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관우', x: 4, y: 5, cls: 7, level: 16, lead: 95, force: 97, intel: 78 },
        { slot: 2, name: '장비', x: 4, y: 7, cls: 7, level: 16, lead: 85, force: 98, intel: 45 },
        { slot: 3, name: '군악대', x: 2, y: 6, cls: 12, level: 15, lead: 68, force: 42, intel: 80 },
        { slot: 4, name: '주술사', x: 3, y: 7, cls: 15, level: 16, lead: 62, force: 42, intel: 88 },
        { slot: 15, name: '적성주', x: 16, y: 6, cls: 1, level: 17, lead: 78, force: 74, intel: 60, mode: 2 },
        { slot: 16, name: '성문창병1', x: 13, y: 5, cls: 1, level: 14, lead: 60, force: 64, intel: 45, mode: 3 },
        { slot: 17, name: '성문창병2', x: 13, y: 7, cls: 1, level: 14, lead: 60, force: 64, intel: 45, mode: 3 },
        { slot: 18, name: '성벽궁병1', x: 15, y: 5, cls: 4, level: 14, lead: 56, force: 62, intel: 45, mode: 2 },
        { slot: 19, name: '성벽궁병2', x: 15, y: 7, cls: 4, level: 14, lead: 56, force: 62, intel: 45, mode: 2 },
      ],
    },
  ];
})();

/** Additional tactical stress-test scenarios for piecemeal defeat (각개격파) and chokepoint defense (지형 길목 방어). */
export const TACTICAL_BENCHMARKS: BattleScenario[] = (() => {
  const learn = makeLearnTable();
  const riverWall: [number, number, number][] = [];
  for (let y = 0; y < 12; y++) {
    if (y !== 5 && y !== 6) riverWall.push([7, y, 5]); // impassable deep river wall leaving 2-tile bridge at (7,5)-(7,6)
  }
  return [
    {
      id: 'mixed_aggro_ambush',
      name: '혼합 어그로 각개격파',
      width: 18,
      height: 12,
      turnLimit: 24,
      victoryBonusExp: 50,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(18, 12, [
        [3, 5, TERRAIN_FORTRESS],
        [4, 4, TERRAIN_VILLAGE],
        [4, 6, TERRAIN_VILLAGE],
        [5, 3, TERRAIN_FOREST],
        [5, 7, TERRAIN_FOREST],
        [5, 5, TERRAIN_BARRACKS],
        [10, 5, TERRAIN_FOREST],
        [13, 4, TERRAIN_FORTRESS],
        [13, 6, TERRAIN_FORTRESS],
        [14, 5, TERRAIN_FORTRESS],
      ]),
      units: [
        { slot: 0, name: '유비', x: 3, y: 5, cls: 1, level: 15, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관우', x: 4, y: 4, cls: 7, level: 15, lead: 95, force: 97, intel: 78 },
        { slot: 2, name: '장비', x: 4, y: 6, cls: 7, level: 15, lead: 85, force: 98, intel: 45 },
        { slot: 3, name: '군악대', x: 2, y: 5, cls: 12, level: 14, lead: 68, force: 42, intel: 80 },
        { slot: 4, name: '주술사', x: 3, y: 6, cls: 15, level: 15, lead: 62, force: 42, intel: 88 },
        // Sleeping garrison (WAIT/HOLD) waiting far east — waking them while fighting vanguard is fatal!
        { slot: 15, name: '적본대장', x: 14, y: 5, cls: 1, level: 17, lead: 84, force: 82, intel: 65, mode: 2 },
        { slot: 16, name: '대기호위1', x: 12, y: 4, cls: 7, level: 15, lead: 76, force: 80, intel: 50, mode: 3 },
        { slot: 17, name: '대기호위2', x: 12, y: 6, cls: 7, level: 15, lead: 76, force: 80, intel: 50, mode: 3 },
        { slot: 18, name: '대기궁병', x: 13, y: 5, cls: 4, level: 15, lead: 68, force: 74, intel: 50, mode: 3 },
        // Actively charging vanguard (mode 1 = AttackNearest)
        { slot: 19, name: '선봉기병1', x: 8, y: 4, cls: 6, level: 13, lead: 66, force: 72, intel: 45, mode: 1 },
        { slot: 20, name: '선봉기병2', x: 8, y: 6, cls: 6, level: 13, lead: 66, force: 72, intel: 45, mode: 1 },
        { slot: 21, name: '선봉보병', x: 9, y: 5, cls: 0, level: 13, lead: 64, force: 68, intel: 45, mode: 1 },
      ],
    },
    {
      id: 'bridge_chokepoint',
      name: '요새·다리 길목 방어전',
      width: 16,
      height: 12,
      turnLimit: 24,
      victoryBonusExp: 50,
      weather: 0,
      learn,
      leaderSlot: 0,
      terrain: makeTerrain(16, 12, [
        ...riverWall,
        [6, 5, TERRAIN_FORTRESS],
        [6, 6, TERRAIN_FORTRESS],
        [5, 5, TERRAIN_VILLAGE],
        [5, 6, TERRAIN_FOREST],
        [8, 5, 4], // shallow river on east bridge approach
        [8, 6, 4],
      ]),
      units: [
        { slot: 0, name: '유비', x: 5, y: 5, cls: 1, level: 15, lead: 91, force: 75, intel: 64 },
        { slot: 1, name: '관우', x: 6, y: 5, cls: 7, level: 16, lead: 95, force: 97, intel: 78 },
        { slot: 2, name: '장비', x: 6, y: 6, cls: 7, level: 16, lead: 85, force: 98, intel: 45 },
        { slot: 3, name: '군악대', x: 4, y: 5, cls: 12, level: 14, lead: 68, force: 42, intel: 80 },
        // Outnumbered 4 vs 7 charging across the bridge!
        { slot: 15, name: '적대장', x: 12, y: 5, cls: 1, level: 16, lead: 80, force: 78, intel: 60, mode: 1 },
        { slot: 16, name: '적기병1', x: 9, y: 5, cls: 6, level: 13, lead: 66, force: 72, intel: 45, mode: 1 },
        { slot: 17, name: '적기병2', x: 9, y: 6, cls: 6, level: 13, lead: 66, force: 72, intel: 45, mode: 1 },
        { slot: 18, name: '적보병1', x: 10, y: 4, cls: 1, level: 13, lead: 64, force: 68, intel: 45, mode: 1 },
        { slot: 19, name: '적보병2', x: 10, y: 7, cls: 1, level: 13, lead: 64, force: 68, intel: 45, mode: 1 },
        { slot: 20, name: '적궁병1', x: 11, y: 5, cls: 4, level: 13, lead: 60, force: 66, intel: 45, mode: 1 },
        { slot: 21, name: '적궁병2', x: 11, y: 6, cls: 4, level: 13, lead: 60, force: 66, intel: 45, mode: 1 },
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
  weather: number,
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
      lead: o.lead,
      force: o.force,
      intel: o.intel,
      mp: u.mp,
      flags: u.flags,
      items: [...o.items],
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
    weather,
  };
}

/** Fitness tuned for: NEVER let 유비 die, clear battles, maximize Levels & EXP gained, keep survivors, zero overflows. */
function calcFitness(m: Omit<SimMetrics, 'fitness'>): number {
  return (
    (m.won ? 15000 : 0) +
    (m.leaderAlive ? Math.round(m.leaderMinHpRatio * 800) : -60000) +
    m.survivors * 500 +
    m.totalLevels * 900 +
    m.totalExp * 6.0 +
    (m.won ? Math.min(m.turnsUsed, m.turnLimit - 1) * 14 : 0) -
    m.mpOverflowCount * 10000 -
    (m.timeout ? 4000 : 0) -
    (!m.won ? Math.round(m.commanderHpRatio * 1500) : 0)
  );
}

/** Runs one full deterministic battle using the real hero-rea battle rules and AI. */
export function simulateBattle(
  scenario: BattleScenario,
  strategy: Strategy,
  seed = 7,
  decider?: (
    bs: BattleState,
    terrain: Uint8Array,
    st: Strategy,
  ) => { orders: Order[]; actions: TacticAction[]; itemActions?: ItemAction[]; preMoves?: PreMove[] },
): SimMetrics {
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

  const commanderSlot = 15;
  const commanderInitMax = units[commanderSlot].status === Status.Field ? maxHp(officers[units[commanderSlot].officer]) : 1;

  let won = false;
  let lost = false;
  let timeout = false;
  let tacticExp = 0;
  let turn = 0;
  let leaderMinHpRatio = 1;

  const updateLeaderHp = () => {
    const lu = units[scenario.leaderSlot];
    if (lu.status !== Status.Field) {
      leaderMinHpRatio = 0;
      return;
    }
    const lo = officers[lu.officer];
    const lm = maxHp(lo);
    if (lm > 0) leaderMinHpRatio = Math.min(leaderMinHpRatio, Math.max(0, lo.hp / lm));
  };

  const checkBattleEnd = () => {
    updateLeaderHp();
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
    const bs = toBattleState(units, officers, names, scenario, turn, state.weather);
    const picked = decider ? decider(bs, state.terrain, strategy) : null;
    const orders = picked ? picked.orders : decide(bs, state.terrain, strategy);
    for (const o of orders) {
      const u = units[o.slot];
      if (u.status !== Status.Field) continue;
      u.target = o.target;
      u.tx = o.tx;
      u.ty = o.ty;
      u.mode = o.mode;
    }

    const preMoves = picked?.preMoves ?? [];
    for (const pm of preMoves) {
      const u = units[pm.slot];
      if (!u || pm.slot < 0 || pm.slot >= PLAYER_SLOTS) continue;
      if (u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
      if (pm.x < 0 || pm.y < 0 || pm.x >= state.width || pm.y >= state.height) continue;
      if (u.x === pm.x && u.y === pm.y) continue;
      const destIdx = pm.y * state.width + pm.x;
      if (state.unitAt[destIdx] !== NONE) continue;
      const oldIdx = u.y * state.width + u.x;
      if (state.unitAt[oldIdx] === u.slot) state.unitAt[oldIdx] = NONE;
      u.x = pm.x;
      u.y = pm.y;
      state.unitAt[destIdx] = u.slot;
      u.flags |= UnitFlag.Moved;
    }

    const actions = picked ? picked.actions : decideActions(bs, strategy, orders);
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

    const itemActions = picked?.itemActions ?? decideItemActions(bs, orders, actions);
    if (!won && !lost) {
      for (const ia of itemActions) {
        useHealingItem(state, ia.slot, ia.itemIdx, ia.target);
      }
      updateLeaderHp();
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

  const leaderAlive = units[scenario.leaderSlot].status === Status.Field;
  if (!leaderAlive) leaderMinHpRatio = 0;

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
    leaderAlive,
    leaderMinHpRatio,
  };
  return { ...base, fitness: calcFitness(base) };
}

/** Evaluates a strategy across scenarios and RNG seeds. */
export function evaluateStrategy(
  strategy: Strategy,
  scenarios: BattleScenario[] = DEFAULT_BENCHMARKS,
  seeds: number[] = DEFAULT_SEEDS,
): EvalResult {
  let fitness = 0;
  let wins = 0;
  let exp = 0;
  let levels = 0;
  let turns = 0;
  let survivors = 0;
  let overflows = 0;
  let leaderDeaths = 0;
  let leaderMinHp = 0;
  let count = 0;
  for (const sc of scenarios) {
    for (const seed of seeds) {
      const m = simulateBattle(sc, strategy, seed);
      fitness += m.fitness;
      if (m.won) wins++;
      if (!m.leaderAlive) leaderDeaths++;
      leaderMinHp += m.leaderMinHpRatio;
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
    leaderDeaths,
    leaderMinHpRatio: Number((leaderMinHp / d).toFixed(2)),
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function fpOf(st: Strategy): Required<FarmingParams> {
  return { ...DEFAULT_FARMING_PARAMS, ...(st.farmingParams ?? {}) };
}

/** Discrete canonical genome key for fast memoized evaluation across thousands of generations. */
export function genomeKey(st: Strategy): string {
  const fp = fpOf(st);
  return [
    st.focus,
    st.chaseRange,
    Math.round(st.retreatAt * 20),
    Math.round(st.leaderRetreatAt * 20),
    fp.spareEnemies,
    fp.finishTurns,
    fp.tacticOrder,
    fp.bandRole,
    Math.round(fp.bossMargin * 20),
    fp.allowEarlyFarm ? 1 : 0,
    fp.midCombat,
    fp.leaderRole,
    fp.terrainSense,
  ].join('|');
}

function nicheKey(st: Strategy): string {
  const fp = fpOf(st);
  return `${fp.terrainSense}|${fp.leaderRole}|${fp.midCombat}|${fp.tacticOrder}`;
}

function cloneStrategy(st: Strategy): Strategy {
  return {
    ...st,
    farmingParams: fpOf(st),
    units: st.units.map((u) => ({ ...u })),
    rules: st.rules.map((r) => ({ ...r, when: r.when.map((c) => ({ ...c })), units: r.units.map((u) => ({ ...u })) })),
    ignored: [...st.ignored],
  };
}

function quantize(v: number, step = 0.05): number {
  return Number((Math.round(v / step) * step).toFixed(2));
}

function randomStrategy(base: Strategy, rng: Rng): Strategy {
  const s = cloneStrategy(base);
  s.farming = true;
  s.focus = FOCUS_RULES[rng.rand(FOCUS_RULES.length)] as FocusRule;
  s.chaseRange = 1 + rng.rand(24);
  s.retreatAt = quantize(rng.rand(16) * 0.05);
  s.leaderRetreatAt = quantize(0.35 + rng.rand(12) * 0.05);
  s.farmingParams = {
    spareEnemies: 1 + rng.rand(4),
    finishTurns: 1 + rng.rand(8),
    tacticOrder: TACTIC_ORDERS[rng.rand(TACTIC_ORDERS.length)] as TacticOrder,
    bandRole: BAND_ROLES[rng.rand(BAND_ROLES.length)] as BandRole,
    bossMargin: quantize(0.15 + rng.rand(8) * 0.05),
    allowEarlyFarm: rng.rand(2) === 1,
    midCombat: MID_COMBAT_MODES[rng.rand(MID_COMBAT_MODES.length)] as MidCombatMode,
    leaderRole: LEADER_ROLES[rng.rand(LEADER_ROLES.length)] as LeaderRole,
    terrainSense: TERRAIN_SENSES[rng.rand(TERRAIN_SENSES.length)] as TerrainSense,
  };
  return s;
}

function mutateStrategy(parent: Strategy, rng: Rng, scale: number): Strategy {
  const s = cloneStrategy(parent);
  const fp = fpOf(s);
  const step = (mag: number) => (rng.rand(201) / 100 - 1) * mag * scale;

  s.farming = true;
  if (rng.rand(100) < 60) s.retreatAt = quantize(clamp(s.retreatAt + step(0.25), 0, 0.75));
  if (rng.rand(100) < 60) s.leaderRetreatAt = quantize(clamp(s.leaderRetreatAt + step(0.2), 0.35, 0.9));
  if (rng.rand(100) < 55) s.chaseRange = Math.round(clamp(s.chaseRange + step(8), 1, 24));
  if (rng.rand(100) < 55) fp.spareEnemies = Math.round(clamp(fp.spareEnemies + step(2.5), 1, 4));
  if (rng.rand(100) < 60) fp.finishTurns = Math.round(clamp(fp.finishTurns + step(3.5), 1, 8));
  if (rng.rand(100) < 40) fp.tacticOrder = TACTIC_ORDERS[rng.rand(TACTIC_ORDERS.length)] as TacticOrder;
  if (rng.rand(100) < 35) fp.bandRole = BAND_ROLES[rng.rand(BAND_ROLES.length)] as BandRole;
  if (rng.rand(100) < 40) fp.bossMargin = quantize(clamp(fp.bossMargin + step(0.2), 0.15, 0.5));
  if (rng.rand(100) < 35) fp.allowEarlyFarm = !fp.allowEarlyFarm;
  if (rng.rand(100) < 40) fp.midCombat = MID_COMBAT_MODES[rng.rand(MID_COMBAT_MODES.length)] as MidCombatMode;
  if (rng.rand(100) < 40) fp.leaderRole = LEADER_ROLES[rng.rand(LEADER_ROLES.length)] as LeaderRole;
  if (rng.rand(100) < 45) fp.terrainSense = TERRAIN_SENSES[rng.rand(TERRAIN_SENSES.length)] as TerrainSense;
  if (rng.rand(100) < 30) s.focus = FOCUS_RULES[rng.rand(FOCUS_RULES.length)] as FocusRule;
  s.farmingParams = fp;
  return s;
}

function formatSummary(st: Strategy, res: EvalResult): string {
  const fp = fpOf(st);
  return `진화 전략: 승률 ${Math.round(res.winRate * 100)}%, 유비사망 ${res.leaderDeaths}건, 평균 +${res.avgExp} EXP (+${res.avgLevels} Lv) · 지형 ${fp.terrainSense} / 유비 ${fp.leaderRole} / 교전 ${fp.midCombat} / 적보존 ${fp.spareEnemies}기 / 마무리 ${fp.finishTurns}턴`;
}

interface EvolutionRunnerState {
  gen: number;
  maxGen: number;
  population: number;
  elites: number;
  patience: number;
  restartEvery: number;
  stagnant: number;
  rng: Rng;
  scenarios: BattleScenario[];
  seeds: number[];
  cache: Map<string, EvalResult>;
  cacheHits: number;
  hall: Map<string, NicheEntry>;
  pool: { strategy: Strategy; eval: EvalResult }[];
  baseline: EvalResult;
  globalBest: { strategy: Strategy; eval: EvalResult };
  history: GenerationLog[];
  seedBase: Strategy;
}

function createRunner(seedStrategy: Strategy, opts: EvolutionOptions): EvolutionRunnerState {
  const maxGen = Math.max(1, opts.generations ?? 64);
  const population = Math.max(4, opts.population ?? 12);
  const elites = Math.max(1, Math.min(opts.elites ?? 3, population - 1));
  const patience = opts.patience ?? Math.max(60, Math.min(800, Math.floor(maxGen / 4)));
  const restartEvery = opts.restartEvery ?? 40;
  const seeds = opts.seeds ?? DEFAULT_SEEDS;
  const scenarios = opts.scenarios ?? DEFAULT_BENCHMARKS;
  const rng = new Rng(opts.rngSeed ?? 2026);
  const cache = new Map<string, EvalResult>();
  const hall = new Map<string, NicheEntry>();
  const seedBase = cloneStrategy({ ...seedStrategy, farming: true });

  const state: EvolutionRunnerState = {
    gen: 0,
    maxGen,
    population,
    elites,
    patience,
    restartEvery,
    stagnant: 0,
    rng,
    scenarios,
    seeds,
    cache,
    cacheHits: 0,
    hall,
    pool: [],
    baseline: { avgFitness: 0, winRate: 0, avgExp: 0, avgLevels: 0, avgTurns: 0, avgSurvivors: 0, totalOverflows: 0, leaderDeaths: 0, leaderMinHpRatio: 1 },
    globalBest: { strategy: seedBase, eval: { avgFitness: -Infinity, winRate: 0, avgExp: 0, avgLevels: 0, avgTurns: 0, avgSurvivors: 0, totalOverflows: 0, leaderDeaths: 0, leaderMinHpRatio: 1 } },
    history: [],
    seedBase,
  };

  const ev = evalCached(state, seedBase);
  state.baseline = ev;
  state.globalBest = { strategy: cloneStrategy(seedBase), eval: ev };
  state.pool.push({ strategy: seedBase, eval: ev });

  // Seed diverse initial population covering tacticOrder, midCombat, leaderRole, terrainSense, and bandRole niches
  for (let i = 0; i < TACTIC_ORDERS.length && state.pool.length < population; i++) {
    const s = cloneStrategy(seedBase);
    s.leaderRetreatAt = Math.max(0.5, s.leaderRetreatAt);
    s.farmingParams = {
      ...fpOf(s),
      tacticOrder: TACTIC_ORDERS[i],
      midCombat: MID_COMBAT_MODES[i % MID_COMBAT_MODES.length],
      bandRole: BAND_ROLES[i % BAND_ROLES.length],
      leaderRole: LEADER_ROLES[i % LEADER_ROLES.length],
      terrainSense: TERRAIN_SENSES[i % TERRAIN_SENSES.length],
      allowEarlyFarm: i % 2 === 1,
    };
    state.pool.push({ strategy: s, eval: evalCached(state, s) });
  }
  while (state.pool.length < population) {
    const r = randomStrategy(seedBase, rng);
    state.pool.push({ strategy: r, eval: evalCached(state, r) });
  }
  state.pool.sort((a, b) => b.eval.avgFitness - a.eval.avgFitness);
  if (state.pool[0].eval.avgFitness > state.globalBest.eval.avgFitness) state.globalBest = state.pool[0];
  return state;
}

function evalCached(rs: EvolutionRunnerState, st: Strategy): EvalResult {
  const k = genomeKey(st);
  const hit = rs.cache.get(k);
  if (hit) {
    rs.cacheHits++;
    return hit;
  }
  const ev = evaluateStrategy(st, rs.scenarios, rs.seeds);
  rs.cache.set(k, ev);
  const nk = nicheKey(st);
  const prev = rs.hall.get(nk);
  if (!prev || ev.avgFitness > prev.eval.avgFitness) {
    rs.hall.set(nk, { key: nk, eval: ev, strategy: cloneStrategy(st) });
  }
  return ev;
}

function stepGeneration(rs: EvolutionRunnerState): GenerationLog {
  rs.gen++;
  const hyper = rs.stagnant > 0 && rs.stagnant % rs.restartEvery === 0;
  const scale = hyper ? 1.0 : Math.max(0.2, 1 - (rs.gen - 1) / Math.max(1, rs.maxGen));
  const next = rs.pool.slice(0, rs.elites);

  while (next.length < rs.population) {
    const child =
      hyper && next.length >= rs.elites + 1
        ? randomStrategy(rs.seedBase, rs.rng)
        : rs.rng.rand(100) < 18
          ? randomStrategy(rs.seedBase, rs.rng)
          : mutateStrategy(next[rs.rng.rand(rs.elites)].strategy, rs.rng, scale);
    next.push({ strategy: child, eval: evalCached(rs, child) });
  }
  next.sort((a, b) => b.eval.avgFitness - a.eval.avgFitness);
  rs.pool = next;

  if (rs.pool[0].eval.avgFitness > rs.globalBest.eval.avgFitness) {
    rs.globalBest = { strategy: cloneStrategy(rs.pool[0].strategy), eval: rs.pool[0].eval };
    rs.stagnant = 0;
  } else {
    rs.stagnant++;
  }

  const avgFit = Math.round(rs.pool.reduce((a, p) => a + p.eval.avgFitness, 0) / rs.pool.length);
  const log: GenerationLog = {
    gen: rs.gen,
    bestFitness: rs.globalBest.eval.avgFitness,
    avgFitness: avgFit,
    winRate: rs.globalBest.eval.winRate,
    avgExp: rs.globalBest.eval.avgExp,
    avgLevels: rs.globalBest.eval.avgLevels,
    avgTurns: rs.globalBest.eval.avgTurns,
    uniqueEvaluated: rs.cache.size,
    cacheHits: rs.cacheHits,
    bestStrategy: cloneStrategy(rs.globalBest.strategy),
  };
  rs.history.push(log);
  return log;
}

function finalizeResult(
  rs: EvolutionRunnerState,
  stoppedReason: EvolutionResult['stoppedReason'],
): EvolutionResult {
  const bestStrategy = cloneStrategy(rs.globalBest.strategy);
  bestStrategy.summary = formatSummary(bestStrategy, rs.globalBest.eval);
  const hallOfFame = [...rs.hall.values()].sort((a, b) => b.eval.avgFitness - a.eval.avgFitness);
  return {
    bestStrategy,
    baseline: rs.baseline,
    best: rs.globalBest.eval,
    history: rs.history,
    hallOfFame,
    generationsRun: rs.gen,
    uniqueEvaluated: rs.cache.size,
    cacheHits: rs.cacheHits,
    stoppedReason,
    improved: rs.globalBest.eval.avgFitness > rs.baseline.avgFitness,
  };
}

/** Synchronous evolution (ideal for CLI, Node, and Vitest). Supports up to 8192+ generations with memoization & plateau early stop. */
export function evolveStrategy(seedStrategy: Strategy = FARMING_STRATEGY, opts: EvolutionOptions = {}): EvolutionResult {
  const rs = createRunner(seedStrategy, opts);
  let reason: EvolutionResult['stoppedReason'] = 'max-generations';
  while (rs.gen < rs.maxGen) {
    if (opts.signal?.aborted) {
      reason = 'aborted';
      break;
    }
    const log = stepGeneration(rs);
    opts.onProgress?.(log);
    if (rs.patience > 0 && rs.stagnant >= rs.patience) {
      reason = 'converged';
      break;
    }
  }
  return finalizeResult(rs, reason);
}

/** Non-blocking chunked evolution for the browser UI (yields to the event loop between chunks). */
export async function evolveStrategyAsync(
  seedStrategy: Strategy = FARMING_STRATEGY,
  opts: EvolutionOptions & { chunkSize?: number } = {},
): Promise<EvolutionResult> {
  const rs = createRunner(seedStrategy, opts);
  const chunkSize = Math.max(1, opts.chunkSize ?? 8);
  let reason: EvolutionResult['stoppedReason'] = 'max-generations';
  while (rs.gen < rs.maxGen) {
    if (opts.signal?.aborted) {
      reason = 'aborted';
      break;
    }
    let lastLog: GenerationLog | null = null;
    for (let i = 0; i < chunkSize && rs.gen < rs.maxGen; i++) {
      lastLog = stepGeneration(rs);
      if (rs.patience > 0 && rs.stagnant >= rs.patience) {
        reason = 'converged';
        break;
      }
    }
    if (lastLog) opts.onProgress?.(lastLog);
    if (reason !== 'max-generations') break;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return finalizeResult(rs, reason);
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
  const fp: Required<FarmingParams> = fpOf(st);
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
  if (prev && snap.turn < prev.turn) {
    mem.battlesPlayed++;
    const likelyTimeout = prev.turnLimit > 0 && prev.turn + 1 >= prev.turnLimit && prev.enemiesCount > 0;
    if (likelyTimeout) {
      mem.timeouts++;
      if (fp.finishTurns < 10) {
        fp.finishTurns++;
        notes.push(`지난 전투 시간초과 감지 → 마무리 시작을 ${fp.finishTurns}턴 전으로 앞당김`);
      }
    } else {
      mem.wins++;
      const spared = prev.turnLimit > 0 ? prev.turnLimit - (prev.turn + 1) : 0;
      if (spared >= 6 && fp.finishTurns > 4) {
        fp.finishTurns--;
        notes.push(`지난 전투 여유 승리(${spared}턴 남음) → 더 오래 파밍하도록 마무리 ${fp.finishTurns}턴 전으로 조정`);
      }
      // Gently decay temporary panic retreat ratchets after winning a battle so one hard stage
      // never leaves allies permanently fleeing at high HP for the rest of the campaign!
      if (st.retreatAt > 0.42) {
        st.retreatAt = quantize(Math.max(0.4, st.retreatAt - 0.05));
      }
      if (st.leaderRetreatAt > 0.68) {
        st.leaderRetreatAt = quantize(Math.max(0.65, st.leaderRetreatAt - 0.05));
      }
      if (prev.totalExp > mem.bestWinExp) mem.bestWinExp = prev.totalExp;
    }
    // Always cap any stale/over-ratcheted retreat thresholds on a new battle so fighters don't freeze at 74% HP.
    if (st.retreatAt > 0.5) st.retreatAt = 0.5;
    if (st.leaderRetreatAt > 0.75) st.leaderRetreatAt = 0.75;
    mem.stalledTurns = 0;
  } else if (prev && snap.turn > prev.turn) {
    const expGain = snap.totalExp - prev.totalExp;
    const lostUnits = Math.max(0, prev.oursCount - snap.oursCount);
    const leaderUnit = s.bySlot.get(s.leader);
    const leaderHp = leaderUnit && leaderUnit.maxTroops ? leaderUnit.troops / leaderUnit.maxTroops : 1;

    if (leaderHp < 0.45 && fp.leaderRole !== 'evasive') {
      fp.leaderRole = 'evasive';
      st.leaderRetreatAt = Math.max(st.leaderRetreatAt, 0.72);
      notes.push(`유비 위기(${Math.round(leaderHp * 100)}%) → 'evasive' 절대 보호 및 후퇴 기준 ${Math.round(st.leaderRetreatAt * 100)}%로 상향`);
    } else if (leaderHp < 0.65 && (fp.leaderRole === 'normal' || st.leaderRetreatAt < 0.65)) {
      if (fp.leaderRole === 'normal') fp.leaderRole = 'safe-rear';
      st.leaderRetreatAt = Math.max(st.leaderRetreatAt, 0.65);
      notes.push(`유비 HP 주의(${Math.round(leaderHp * 100)}%) → 후방 보호('${fp.leaderRole}')·후퇴 ${Math.round(st.leaderRetreatAt * 100)}%로 강화`);
    }

    if (lostUnits > 0) {
      const nextRetreat = quantize(clamp(st.retreatAt + 0.05, 0.2, 0.5));
      const nextLeader = quantize(clamp(st.leaderRetreatAt + 0.05, 0.5, 0.75));
      if (nextRetreat !== st.retreatAt || nextLeader !== st.leaderRetreatAt) {
        st.retreatAt = nextRetreat;
        st.leaderRetreatAt = nextLeader;
        notes.push(`아군 ${lostUnits}부대 퇴각 감지 → 후퇴 기준 상향 (${Math.round(st.retreatAt * 100)}% / 유비 ${Math.round(st.leaderRetreatAt * 100)}%)`);
      }
    }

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

    const remaining = snap.turnLimit > 0 ? snap.turnLimit - (snap.turn + 1) : Infinity;
    if (remaining <= fp.finishTurns + 3 && snap.commanderHpRatio > 0.65 && fp.finishTurns < 10) {
      fp.finishTurns++;
      notes.push(`남은 ${remaining}턴·적 대장 ${Math.round(snap.commanderHpRatio * 100)}% → 마무리 기준을 ${fp.finishTurns}턴 전으로 상향`);
    }
  }

  mem.lastSnapshot = snap;
  if (notes.length) mem.notes = [...notes, ...mem.notes].slice(0, 20);
  return { strategy: st, memory: mem, notes };
}
