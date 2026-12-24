// Dedicated Web Worker for non-blocking multi-turn lookahead planning (up to 30s/turn).
// Supports both full portfolio search ('plan') and parallel multi-seed verification ('eval').

import type { BattleState, Strategy } from './commander';
import {
  evaluatePlanCandidates,
  planTurn,
  type CandidatePlan,
  type PlanResult,
  type RolloutSummary,
} from './planner';
import type { StageIntel } from './stageintel';

export interface PlannerWorkerPlanRequest {
  kind?: 'plan';
  id: number;
  state: BattleState;
  terrain: Uint8Array | null;
  strategy: Strategy;
  budgetMs: number;
  maxDepth?: number;
  itemTable?: { value: number; type: number; name?: string }[] | null;
  stageIntel?: StageIntel | null;
  portfolioVariant?: number;
  skipFinalShootout?: boolean;
  priorityOfficers?: number[];
}

export interface PlannerWorkerEvalRequest {
  kind: 'eval';
  id: number;
  state: BattleState;
  terrain: Uint8Array | null;
  strategy: Strategy;
  candidates: CandidatePlan[];
  depth: number;
  seeds: number[];
  itemTable?: { value: number; type: number; name?: string }[] | null;
  stageIntel?: StageIntel | null;
  priorityOfficers?: number[];
}

export type PlannerWorkerRequest = PlannerWorkerPlanRequest | PlannerWorkerEvalRequest;

export interface PlannerWorkerResponse {
  id: number;
  result?: PlanResult;
  summaries?: RolloutSummary[];
  error?: string;
}

self.onmessage = (ev: MessageEvent<PlannerWorkerRequest>) => {
  const req = ev.data;
  try {
    const items = req.itemTable ? (itemId: number) => req.itemTable![itemId] : undefined;
    if (req.kind === 'eval') {
      const summaries = evaluatePlanCandidates(
        req.state,
        req.terrain,
        req.strategy,
        req.candidates,
        req.depth,
        req.seeds,
        { items, stageIntel: req.stageIntel, priorityOfficers: req.priorityOfficers },
      );
      const msg: PlannerWorkerResponse = { id: req.id, summaries };
      self.postMessage(msg);
      return;
    }
    const result = planTurn(req.state, req.terrain, req.strategy, {
      budgetMs: req.budgetMs,
      maxDepth: req.maxDepth,
      items,
      stageIntel: req.stageIntel,
      portfolioVariant: req.portfolioVariant,
      skipFinalShootout: req.skipFinalShootout,
      priorityOfficers: req.priorityOfficers,
    });
    const msg: PlannerWorkerResponse = { id: req.id, result };
    self.postMessage(msg);
  } catch (e) {
    const msg: PlannerWorkerResponse = { id: req.id, error: e instanceof Error ? e.message : String(e) };
    self.postMessage(msg);
  }
};
