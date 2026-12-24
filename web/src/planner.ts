// Real-time multi-turn risk-averse lookahead planner for hero-rea.
//
// Modular architecture:
//  - planner/snapshot.ts   : battlefield snapshots, distance maps, shared tactical helpers & canonical planSignature
//  - planner/rollout.ts    : exact battle-engine multi-turn rollout simulation & risk-averse scoring
//  - planner/candidates.ts : per-unit tactic/item/order candidates & prioritized macro team plans
//  - planner/search.ts     : iterative deepening (Depth 1->4), coordinate ascent, pair/LNS search & 17-seed shootout

export {
  DEFAULT_VERIFY_SEEDS,
  planSignature,
  type CandidatePlan,
  type PlannerOptions,
  type PlanResult,
  type RolloutSummary,
} from './planner/snapshot';
export { evaluatePlanCandidates } from './planner/rollout';
export { planTurn } from './planner/search';
