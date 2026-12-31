// Direct-Action Tactical Battle Planner Entry Point (Classic DOS Format v3, Rust/WASM engine).
// 100% general (zero hardcoded stages, officers, or coordinates).

import { DirectKind } from './direct';
import { NONE } from './engine/battle/types';
import type { BattleState } from './commander';
import { planDirectTurnWasm } from './wasmplanner';
import type { DirectPhase, DirectPlanOptions, DirectPlanResult, MacroDirectiveKind } from './planner/types';

export type { DirectPhase, DirectPlanOptions, DirectPlanResult, MacroDirectiveKind };

/**
 * Plans a complete Format v3 direct-action turn using the Rust/WASM MAIN.EXE planner.
 * Falls back to a safe wait-in-place packet only if WASM has not finished async init on the main thread.
 */
export function planDirectTurn(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult {
  const wasmRes = planDirectTurnWasm(bs, mapTerrain, options);
  if (wasmRes) return wasmRes;

  return {
    actions: bs.ours.map((u) => ({
      slot: u.slot,
      destX: u.x,
      destY: u.y,
      kind: DirectKind.Wait,
      id: 0,
      target: NONE,
      text: '현위치 대기',
    })),
    phase: 'COMBAT',
    expectedExp: 0,
    sandbagSlot: NONE,
    summary: `[직접지휘] WASM 초기화 대기 (${bs.ours.length}부대 현위치 대기)`,
  };
}
