// Dedicated Web Worker for non-blocking Direct-Action tactical planning (Classic DOS Format v3).

import type { BattleState } from './commander';
import { planDirectTurn, type DirectPlanResult } from './directplanner';
import type { StageIntel } from './stageintel';

export interface PlannerWorkerRequest {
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
    const items = req.itemTable ? (itemId: number) => req.itemTable![itemId] : undefined;
    const directResult = planDirectTurn(req.state, req.terrain, {
      items,
      stageIntel: req.stageIntel,
      allowFarm: true,
      verifySafety: true,
    });
    const msg: PlannerWorkerResponse = { id: req.id, directResult };
    self.postMessage(msg);
  } catch (e) {
    const msg: PlannerWorkerResponse = { id: req.id, error: e instanceof Error ? e.message : String(e) };
    self.postMessage(msg);
  }
};
