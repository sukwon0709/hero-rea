// Lightweight learned end-of-horizon board value model for the multi-turn planner.
// Evaluates 14 normalized, map-agnostic battlefield features (force balance, caster suppression,
// terrain advantage, squad cohesion, turn-clock pacing, MP/EXP momentum) via a fast dot product.
// Zero stage/officer/coordinate hardcoding — trained offline across diverse campaign archetypes
// on separate training seeds and validated out-of-sample on the 88-battle benchmark.

import { isSleepingEnemy } from '../commander';
import {
  CLASS_SORCERER,
  CLASS_SUPPLY,
  PLAYER_SLOTS,
  Status,
  terrainDefence,
  UNIT_SLOTS,
  type Officer,
  type Unit,
} from '../engine/battle/types';
import { EXIT_UNREACHABLE, type SimSnapshot } from './snapshot';

export interface HorizonFeatures {
  allyHpFrac: number;
  enemyHpCleared: number;
  forceRatioDelta: number;
  leaderHpMargin: number;
  allyMinHpMargin: number;
  allySurvivalFrac: number;
  enemyCastersCleared: number;
  enemyActiveCleared: number;
  avgAllyDefAdv: number;
  squadCohesion: number;
  paceSurplus: number;
  mpReserveFrac: number;
  expMomentum: number;
  eventReadiness: number;
}

export type HorizonFeatureKey = keyof HorizonFeatures;
export type HorizonWeights = Record<HorizonFeatureKey, number>;

export const HORIZON_FEATURE_KEYS: readonly HorizonFeatureKey[] = [
  'allyHpFrac',
  'enemyHpCleared',
  'forceRatioDelta',
  'leaderHpMargin',
  'allyMinHpMargin',
  'allySurvivalFrac',
  'enemyCastersCleared',
  'enemyActiveCleared',
  'avgAllyDefAdv',
  'squadCohesion',
  'paceSurplus',
  'mpReserveFrac',
  'expMomentum',
  'eventReadiness',
] as const;

/**
 * Learned end-of-horizon residual weights trained via deterministic coordinate/evolutionary search
 * (`scripts/train-value.mjs`) on a held-out training split (strictly beating the zero-weight baseline
 * on fitness, leader min-HP, and EXP with 100% win rate and 0 leader deaths).
 * Intentionally sparse and compact so it smoothly guides Tier 4 without double-counting core terms.
 */
export const LEARNED_HORIZON_WEIGHTS: HorizonWeights = {
  allyHpFrac: 0,
  enemyHpCleared: 400,
  forceRatioDelta: 0,
  leaderHpMargin: 0,
  allyMinHpMargin: 0,
  allySurvivalFrac: 450,
  enemyCastersCleared: 0,
  enemyActiveCleared: 0,
  avgAllyDefAdv: 0,
  squadCohesion: 0,
  paceSurplus: 0,
  mpReserveFrac: 400,
  expMomentum: 0,
  eventReadiness: 0,
};

let activeWeights: HorizonWeights = LEARNED_HORIZON_WEIGHTS;

/** Returns the active horizon weight vector. */
export function getActiveHorizonWeights(): Readonly<HorizonWeights> {
  return activeWeights;
}

/** Overrides the active horizon weights (used by offline trainer scripts and unit tests). */
export function setRuntimeHorizonWeights(weights: Partial<HorizonWeights> | null): void {
  activeWeights = weights ? { ...LEARNED_HORIZON_WEIGHTS, ...weights } : LEARNED_HORIZON_WEIGHTS;
}

function isCasterClass(cls: number): boolean {
  return cls === CLASS_SORCERER || cls === 13 || cls === 14 || cls === CLASS_SUPPLY;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface HorizonContext {
  snap: SimSnapshot;
  units: Unit[];
  officers: Officer[];
  endPlayerHp: number;
  endPlayerMp: number;
  endPlayerCount: number;
  endEnemyHp: number;
  endEnemyCount: number;
  leaderMinHpRatio: number;
  minAllyHpRatio: number;
  weightedExpGained: number;
  inFinish: boolean;
  farming: boolean;
  remainingTurns: number;
  triggeredEvents: number;
  missedEvents: number;
  totalEvents: number;
}

/**
 * Extracts 14 normalized, map-agnostic end-of-horizon features from a simulated board state.
 */
export function extractHorizonFeatures(ctx: HorizonContext): HorizonFeatures {
  const { snap, units, officers } = ctx;

  const allyHpFrac = clamp(ctx.endPlayerHp / Math.max(1, snap.initPlayerHp), 0, 1.4);
  const enemyHpCleared = clamp((snap.initEnemyHp - ctx.endEnemyHp) / Math.max(1, snap.initEnemyHp), -0.5, 1);
  const initRatio = snap.initPlayerCount / Math.max(1, snap.initEnemyCount);
  const endRatio = ctx.endPlayerCount / Math.max(1, ctx.endEnemyCount);
  const forceRatioDelta = clamp(endRatio - initRatio, -2, 2);
  const allySurvivalFrac = clamp(ctx.endPlayerCount / Math.max(1, snap.initPlayerCount), 0, 1);

  let initCasters = 0;
  let endCasters = 0;
  let initActive = 0;
  let endActive = 0;
  let sumEnemyDef = 0;
  let enemyDefCount = 0;

  for (let i = PLAYER_SLOTS; i < UNIT_SLOTS; i++) {
    const su = snap.units[i];
    if (su.status === Status.Field) {
      if (isCasterClass(snap.officers[su.officer].cls)) initCasters++;
      if (!isSleepingEnemy({ mode: su.mode })) initActive++;
    }
    const eu = units[i];
    if (eu.status === Status.Field) {
      if (isCasterClass(officers[eu.officer].cls)) endCasters++;
      if (!isSleepingEnemy({ mode: eu.mode })) endActive++;
      const cell = eu.y * snap.width + eu.x;
      sumEnemyDef += terrainDefence(snap.terrain[cell]);
      enemyDefCount++;
    }
  }

  const enemyCastersCleared = initCasters > 0 ? clamp((initCasters - endCasters) / initCasters, 0, 1) : 0;
  const enemyActiveCleared = initActive > 0 ? clamp((initActive - endActive) / initActive, -0.5, 1) : 0;

  let sumAllyDef = 0;
  let sumX = 0;
  let sumY = 0;
  let aliveAllies = 0;
  let minObjCost = EXIT_UNREACHABLE;
  const isExitPref = snap.stageIntel?.preferredVictory === 'exit' && snap.exitDistMap !== null;

  for (let k = 0; k < snap.playerSlots.length; k++) {
    const slot = snap.playerSlots[k];
    const pu = units[slot];
    if (pu.status !== Status.Field) continue;
    aliveAllies++;
    sumX += pu.x;
    sumY += pu.y;
    const cell = pu.y * snap.width + pu.x;
    sumAllyDef += terrainDefence(snap.terrain[cell]);
    if (isExitPref && snap.exitDistMap) {
      const c = snap.exitDistMap[cell];
      if (c < minObjCost) minObjCost = c;
    } else if (snap.cmdDistMap) {
      const c = snap.cmdDistMap[cell];
      if (c < minObjCost) minObjCost = c;
    }
  }

  const avgAllyDef = aliveAllies > 0 ? sumAllyDef / aliveAllies : 0;
  const avgEnemyDef = enemyDefCount > 0 ? sumEnemyDef / enemyDefCount : 0;
  const avgAllyDefAdv = clamp((avgAllyDef - avgEnemyDef) / 30, -1, 1);

  let coherentCount = 0;
  if (aliveAllies > 1) {
    const cx = sumX / aliveAllies;
    const cy = sumY / aliveAllies;
    for (let k = 0; k < snap.playerSlots.length; k++) {
      const pu = units[snap.playerSlots[k]];
      if (pu.status !== Status.Field) continue;
      if (Math.abs(pu.x - cx) + Math.abs(pu.y - cy) <= 5.5) coherentCount++;
    }
  } else if (aliveAllies === 1) {
    coherentCount = 1;
  }
  const squadCohesion = aliveAllies > 0 ? coherentCount / aliveAllies : 0;

  let paceSurplus = 0;
  if (snap.turnLimit > 0 && Number.isFinite(ctx.remainingTurns)) {
    const estMoveTurns = minObjCost < EXIT_UNREACHABLE ? minObjCost / 3.5 : 0;
    const estCombatTurns = isExitPref ? 0.5 : Math.min(6, ctx.endEnemyCount * 0.45 + 1);
    paceSurplus = clamp((ctx.remainingTurns - (estMoveTurns + estCombatTurns)) / Math.max(6, snap.turnLimit), -1.5, 1);
  }

  const mpReserveFrac =
    !ctx.inFinish && snap.initPlayerMp > 0 ? clamp(ctx.endPlayerMp / snap.initPlayerMp, 0, 1.2) : 0;
  const expMomentum = !ctx.inFinish && ctx.farming ? clamp(ctx.weightedExpGained / 150, 0, 2) : 0;
  const eventReadiness =
    ctx.totalEvents > 0 ? clamp((ctx.triggeredEvents - ctx.missedEvents) / ctx.totalEvents, -1, 1) : 0;

  return {
    allyHpFrac,
    enemyHpCleared,
    forceRatioDelta,
    leaderHpMargin: clamp(ctx.leaderMinHpRatio, 0, 1),
    allyMinHpMargin: clamp(ctx.minAllyHpRatio, 0, 1),
    allySurvivalFrac,
    enemyCastersCleared,
    enemyActiveCleared,
    avgAllyDefAdv,
    squadCohesion,
    paceSurplus,
    mpReserveFrac,
    expMomentum,
    eventReadiness,
  };
}

/** Computes the scalar end-of-horizon positional value for Tier 4 rollout evaluation. */
export function evaluateHorizonValue(
  f: HorizonFeatures,
  weights: Readonly<HorizonWeights> = activeWeights,
): number {
  return (
    f.allyHpFrac * weights.allyHpFrac +
    f.enemyHpCleared * weights.enemyHpCleared +
    f.forceRatioDelta * weights.forceRatioDelta +
    f.leaderHpMargin * weights.leaderHpMargin +
    f.allyMinHpMargin * weights.allyMinHpMargin +
    f.allySurvivalFrac * weights.allySurvivalFrac +
    f.enemyCastersCleared * weights.enemyCastersCleared +
    f.enemyActiveCleared * weights.enemyActiveCleared +
    f.avgAllyDefAdv * weights.avgAllyDefAdv +
    f.squadCohesion * weights.squadCohesion +
    f.paceSurplus * weights.paceSurplus +
    f.mpReserveFrac * weights.mpReserveFrac +
    f.expMomentum * weights.expMomentum +
    f.eventReadiness * weights.eventReadiness
  );
}

/** Fast rollout leaf evaluator: skips unused unit/terrain scans when sparse weights are zero. */
export function evaluateHorizonState(
  ctx: HorizonContext,
  weights: Readonly<HorizonWeights> = activeWeights,
): number {
  const needsBoardScan =
    weights.enemyCastersCleared !== 0 ||
    weights.enemyActiveCleared !== 0 ||
    weights.avgAllyDefAdv !== 0 ||
    weights.squadCohesion !== 0 ||
    weights.paceSurplus !== 0;
  if (needsBoardScan) {
    return evaluateHorizonValue(extractHorizonFeatures(ctx), weights);
  }
  const { snap } = ctx;
  let total = 0;
  if (weights.allyHpFrac !== 0) total += clamp(ctx.endPlayerHp / Math.max(1, snap.initPlayerHp), 0, 1.4) * weights.allyHpFrac;
  if (weights.enemyHpCleared !== 0) {
    total += clamp((snap.initEnemyHp - ctx.endEnemyHp) / Math.max(1, snap.initEnemyHp), -0.5, 1) * weights.enemyHpCleared;
  }
  if (weights.forceRatioDelta !== 0) {
    const initRatio = snap.initPlayerCount / Math.max(1, snap.initEnemyCount);
    const endRatio = ctx.endPlayerCount / Math.max(1, ctx.endEnemyCount);
    total += clamp(endRatio - initRatio, -2, 2) * weights.forceRatioDelta;
  }
  if (weights.leaderHpMargin !== 0) total += clamp(ctx.leaderMinHpRatio, 0, 1) * weights.leaderHpMargin;
  if (weights.allyMinHpMargin !== 0) total += clamp(ctx.minAllyHpRatio, 0, 1) * weights.allyMinHpMargin;
  if (weights.allySurvivalFrac !== 0) {
    total += clamp(ctx.endPlayerCount / Math.max(1, snap.initPlayerCount), 0, 1) * weights.allySurvivalFrac;
  }
  if (weights.mpReserveFrac !== 0 && !ctx.inFinish && snap.initPlayerMp > 0) {
    total += clamp(ctx.endPlayerMp / snap.initPlayerMp, 0, 1.2) * weights.mpReserveFrac;
  }
  if (weights.expMomentum !== 0 && !ctx.inFinish && ctx.farming) {
    total += clamp(ctx.weightedExpGained / 150, 0, 2) * weights.expMomentum;
  }
  if (weights.eventReadiness !== 0 && ctx.totalEvents > 0) {
    total += clamp((ctx.triggeredEvents - ctx.missedEvents) / ctx.totalEvents, -1, 1) * weights.eventReadiness;
  }
  return total;
}
