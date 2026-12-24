// Real-time multi-turn risk-averse lookahead planner for hero-rea.
//
// Modular architecture:
//  - planner/snapshot.ts   : battlefield snapshots, distance maps, 5-state BattlePhase & 5-tier lexicographic comparators
//  - planner/value.ts      : lightweight learned residual end-of-horizon board evaluator
//  - planner/rollout.ts    : exact battle-engine multi-turn rollout simulation & Classic DOS action executors
//  - planner/candidates.ts : per-unit tactic, item, and order candidate generators
//  - planner/macros.ts     : squad-level tactical macro plan builders for Stage A screening
//  - planner/beam.ts       : exact-engine actionOrder sequential beam search for multi-unit coordination
//  - planner/search.ts     : iterative deepening (Depth 1->4), coordinate ascent, pair/LNS search & 17-seed shootout

export {
  BATTLE_PHASE_LABEL,
  classifyBattlePhase,
  compareRollout,
  compareRolloutTiers,
  DEFAULT_VERIFY_SEEDS,
  isBetterRollout,
  makeRolloutSummary,
  planKey,
  planSignature,
  type BattlePhase,
  type CandidatePlan,
  type PlannerOptions,
  type PlanResult,
  type RolloutSummary,
} from './planner/snapshot';
export { sequentialBeamSearch, type SequentialBeamOptions } from './planner/beam';
export {
  evaluateHorizonState,
  evaluateHorizonValue,
  extractHorizonFeatures,
  getActiveHorizonWeights,
  HORIZON_FEATURE_KEYS,
  LEARNED_HORIZON_WEIGHTS,
  setRuntimeHorizonWeights,
  type HorizonContext,
  type HorizonFeatureKey,
  type HorizonFeatures,
  type HorizonWeights,
} from './planner/value';
export { applyDirectItem, applyDirectTactic, evaluatePlanCandidates } from './planner/rollout';
export { planTurn } from './planner/search';
