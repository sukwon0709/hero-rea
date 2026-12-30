// Dedicated Web Worker for non-blocking Rust/WASM Direct-Action tactical planning (Classic DOS Format v3).

import type { BattleState } from './commander';
import { planDirectTurn, type DirectPlanResult } from './directplanner';
import type { StageIntel } from './stageintel';

export interface PlannerWorkerRequest {
  kind: 'plan';
  id: number;
  state: BattleState;
  terrain: Uint8Array | null;
  itemTable?: { value: number; type: number; name?: string }[] | null;
  stageIntel?: StageIntel | null;
}

export interface PlannerWorkerResponse {
  id: number;
  directResult?: DirectPlanResult;
  error?: string;
}

self.onmessage = (ev: MessageEvent<PlannerWorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.kind === 'plan') {
      const items = req.itemTable ? (itemId: number) => req.itemTable![itemId] : undefined;
      const directResult = planDirectTurn(req.state, req.terrain, {
        items,
        stageIntel: req.stageIntel,
        allowFarm: true,
        verifySafety: true,
      });
      self.postMessage({ id: req.id, directResult } satisfies PlannerWorkerResponse);
      return;
    }
  } catch (err) {
    self.postMessage({
      id: req.id,
      error: err instanceof Error ? err.message : String(err),
    } satisfies PlannerWorkerResponse);
  }
};
