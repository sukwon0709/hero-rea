// Dedicated Web Worker for non-blocking multi-turn lookahead planning (up to 5s/turn).
// Keeps DOSBox rendering and audio smooth while planner.ts runs 2..6 ply rollouts.

import type { BattleState, Strategy } from './commander';
import { planTurn, type PlanResult } from './planner';
import type { StageIntel } from './stageintel';

export interface PlannerWorkerRequest {
  id: number;
  state: BattleState;
  terrain: Uint8Array | null;
  strategy: Strategy;
  budgetMs: number;
  maxDepth?: number;
  itemTable?: { value: number; type: number; name?: string }[] | null;
  stageIntel?: StageIntel | null;
}

export interface PlannerWorkerResponse {
  id: number;
  result?: PlanResult;
  error?: string;
}

self.onmessage = (ev: MessageEvent<PlannerWorkerRequest>) => {
  const { id, state, terrain, strategy, budgetMs, maxDepth, itemTable, stageIntel } = ev.data;
  try {
    const items = itemTable ? (itemId: number) => itemTable[itemId] : undefined;
    const result = planTurn(state, terrain, strategy, { budgetMs, maxDepth, items, stageIntel });
    const msg: PlannerWorkerResponse = { id, result };
    self.postMessage(msg);
  } catch (e) {
    const msg: PlannerWorkerResponse = { id, error: e instanceof Error ? e.message : String(e) };
    self.postMessage(msg);
  }
};
