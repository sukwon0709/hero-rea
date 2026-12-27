// Dedicated Web Worker for non-blocking Direct-Action tactical planning (Classic DOS Format v3).
// Supports both single-worker full planning ('plan') and bit-exact multi-worker Stage 2 parallelization
// ('stage1' -> parallel 'verify-cached' / 'verify' across pool -> 'finalize').

import type { BattleState } from './commander';
import {
  evaluateFinalistInSession,
  evaluateFinalistStandalone,
  finalizeDirectTurn,
  planDirectTurn,
  planDirectTurnStage1,
  type DirectPlanResult,
  type DirectTurnSession,
  type FinalistVerifyResult,
  type FinalistVerifyTask,
} from './directplanner';
import type { StageIntel } from './stageintel';

export type PlannerWorkerRequest =
  | {
      kind: 'plan';
      id: number;
      state: BattleState;
      terrain: Uint8Array | null;
      itemTable?: { value: number; type: number; name?: string }[] | null;
      stageIntel?: StageIntel | null;
    }
  | {
      kind: 'stage1';
      id: number;
      token: number;
      state: BattleState;
      terrain: Uint8Array | null;
      itemTable?: { value: number; type: number; name?: string }[] | null;
      stageIntel?: StageIntel | null;
    }
  | {
      kind: 'verify-cached';
      id: number;
      token: number;
      task: FinalistVerifyTask;
    }
  | {
      kind: 'verify';
      id: number;
      state: BattleState;
      terrain: Uint8Array | null;
      itemTable?: { value: number; type: number; name?: string }[] | null;
      stageIntel?: StageIntel | null;
      task: FinalistVerifyTask;
    }
  | {
      kind: 'finalize';
      id: number;
      token: number;
      results: FinalistVerifyResult[];
    };

export interface PlannerWorkerResponse {
  id: number;
  directResult?: DirectPlanResult;
  stage1Done?: boolean;
  tasks?: FinalistVerifyTask[];
  verifyResult?: FinalistVerifyResult;
  error?: string;
}

let cachedToken = -1;
let cachedSession: DirectTurnSession | null = null;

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

    if (req.kind === 'stage1') {
      const items = req.itemTable ? (itemId: number) => req.itemTable![itemId] : undefined;
      const outcome = planDirectTurnStage1(req.state, req.terrain, {
        items,
        stageIntel: req.stageIntel,
        allowFarm: true,
        verifySafety: true,
      });
      if (outcome.done) {
        cachedToken = -1;
        cachedSession = null;
        self.postMessage({ id: req.id, stage1Done: true, directResult: outcome.result } satisfies PlannerWorkerResponse);
      } else {
        cachedToken = req.token;
        cachedSession = outcome.session;
        self.postMessage({ id: req.id, stage1Done: false, tasks: outcome.tasks } satisfies PlannerWorkerResponse);
      }
      return;
    }

    if (req.kind === 'verify-cached') {
      if (!cachedSession || cachedToken !== req.token) {
        throw new Error('stale stage1 session');
      }
      const verifyResult = evaluateFinalistInSession(cachedSession, req.task);
      self.postMessage({ id: req.id, verifyResult } satisfies PlannerWorkerResponse);
      return;
    }

    if (req.kind === 'verify') {
      const items = req.itemTable ? (itemId: number) => req.itemTable![itemId] : undefined;
      const verifyResult = evaluateFinalistStandalone(
        req.state,
        req.terrain,
        {
          items,
          stageIntel: req.stageIntel,
          allowFarm: true,
          verifySafety: true,
        },
        req.task,
      );
      self.postMessage({ id: req.id, verifyResult } satisfies PlannerWorkerResponse);
      return;
    }

    if (req.kind === 'finalize') {
      if (!cachedSession || cachedToken !== req.token) {
        throw new Error('stale stage1 session');
      }
      const session = cachedSession;
      cachedToken = -1;
      cachedSession = null;
      const directResult = finalizeDirectTurn(session, req.results);
      self.postMessage({ id: req.id, directResult } satisfies PlannerWorkerResponse);
      return;
    }
  } catch (e) {
    cachedToken = -1;
    cachedSession = null;
    self.postMessage({
      id: req.id,
      error: e instanceof Error ? e.message : String(e),
    } satisfies PlannerWorkerResponse);
  }
};
