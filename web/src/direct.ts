// Classic DOS Format v3 Direct-Action protocol shared by aiblob.asm, aibridge.ts,
// the tactical planner, and the headless battle/campaign simulator.
//
// Wire format (AIORDER.BIN, 3 + count * 6 bytes, max 93 bytes):
//   byte 0: seq (1..127, matching AISTATE.BIN)
//   byte 1: 0xfe (Format v3 magic)
//   byte 2: count (0..15)
//   bytes 3..3+count*6-1: ordered records of 6 bytes each:
//     +0: slot (0..14, execution order = index in this array)
//     +1: destX
//     +2: destY
//     +3: kind (0=WAIT, 1=ATTACK, 2=TACTIC, 3=ITEM, 4=PASS, 5=AUTO)
//     +4: id (tacticId 0..35 for TACTIC; itemIdx 0..7 for ITEM/PASS; else 0)
//     +5: targetSlot (0..44, or 0xff for WAIT / area heal)

import type { AiState } from './engine/battle/ai';
import {
  attack,
  castTactic,
  healingItemSpec,
  useHealingItem,
  useTacticBookItem,
  type CombatState,
} from './engine/battle/combat';
import { floodMove, rebuildUnitMap, sideOf, unitAt, unitsInRange } from './engine/battle/hex';
import { castableTactics, movePoints } from './engine/battle/rules';
import {
  AiMode,
  CLASS_RANGE,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_COUNT,
  TACTIC_MP,
  TACTIC_POWER,
  UNIT_SLOTS,
  UnitFlag,
} from './engine/battle/types';

export const DIRECT_MAGIC = 0xfe;
export const DIRECT_REC_SIZE = 6;
export const DIRECT_MAX_COUNT = PLAYER_SLOTS;

export const enum DirectKind {
  Wait = 0,
  Attack = 1,
  Tactic = 2,
  Item = 3,
  Pass = 4,
  Auto = 5,
}

export interface DirectAction {
  slot: number;
  destX: number;
  destY: number;
  kind: DirectKind;
  /** tacticId (0..35) for Tactic; officer item index (0..7) for Item/Pass; 0 otherwise. */
  id: number;
  /** Target slot (0..44), or NONE (0xff) for Wait / area heal. */
  target: number;
  /** Human-readable Korean log description. */
  text: string;
}

/** Encodes a Format v3 Direct-Action AIORDER.BIN packet (3 + count*6 bytes, <= 93 B). */
export function directOrderFile(seq: number, actions: readonly DirectAction[]): Uint8Array {
  const seen = new Set<number>();
  const clean: DirectAction[] = [];
  for (const a of actions) {
    if (!Number.isInteger(a.slot) || a.slot < 0 || a.slot >= PLAYER_SLOTS) continue;
    if (seen.has(a.slot)) continue;
    seen.add(a.slot);
    clean.push(a);
    if (clean.length >= DIRECT_MAX_COUNT) break;
  }
  const out = new Uint8Array(3 + clean.length * DIRECT_REC_SIZE);
  out[0] = seq & 0xff;
  out[1] = DIRECT_MAGIC;
  out[2] = clean.length;
  let off = 3;
  for (const a of clean) {
    out[off++] = a.slot & 0xff;
    out[off++] = a.destX & 0xff;
    out[off++] = a.destY & 0xff;
    out[off++] = a.kind & 0xff;
    out[off++] = a.id & 0xff;
    out[off++] = a.target & 0xff;
  }
  return out;
}

/** Decodes a Format v3 packet for verification/testing, or returns null if not v3. */
export function parseDirectOrderFile(pkt: Uint8Array): { seq: number; actions: Omit<DirectAction, 'text'>[] } | null {
  if (pkt.length < 3 || pkt[1] !== DIRECT_MAGIC) return null;
  const count = pkt[2];
  if (count > DIRECT_MAX_COUNT || pkt.length !== 3 + count * DIRECT_REC_SIZE) return null;
  const actions: Omit<DirectAction, 'text'>[] = [];
  for (let i = 0; i < count; i++) {
    const o = 3 + i * DIRECT_REC_SIZE;
    actions.push({
      slot: pkt[o],
      destX: pkt[o + 1],
      destY: pkt[o + 2],
      kind: pkt[o + 3] as DirectKind,
      id: pkt[o + 4],
      target: pkt[o + 5],
    });
  }
  return { seq: pkt[0], actions };
}

/**
 * Computes exact legal reachable cells for `slot` using MAIN.EXE's 1cb6:c9bc(flags=0)
 * ZOC-respecting flood fill (zero RNG draws). Returns the distance grid (0xff = unreachable).
 */
export function computeReachGrid(ai: AiState, slot: number): Uint8Array {
  const u = ai.units[slot];
  const o = ai.officers[u.officer];
  const mp = u.flags & UnitFlag.Scripted ? 100 : movePoints(o, ai.items);
  const grid = new Uint8Array(ai.width * ai.height).fill(NONE);
  if (u.status !== Status.Field) return grid;
  floodMove(ai, u, [u.x, u.y], grid, { flags: 0, maxCost: mp });
  return grid;
}

/**
 * Executes a single DirectAction with exact parity to `aiblob.asm`'s `direct_exec` + `MAIN.EXE` `ce50`.
 * Returns true if handled directly, or false when `aiblob.asm` would fall back to original `ce50` (`AX = 0`).
 */
export function executeDirectUnit(
  ai: AiState,
  cs: CombatState,
  action: DirectAction,
  onLeave: (slot: number) => void,
  onAfterUnit?: (slot: number) => void,
): boolean {
  const slot = action.slot;
  if (slot < 0 || slot >= PLAYER_SLOTS) return false;
  const u = ai.units[slot];
  if (!u || u.status !== Status.Field) return false;
  if (u.flags & (UnitFlag.Acted | UnitFlag.Confused | UnitFlag.Scripted)) return false;
  if (action.kind === DirectKind.Auto) return false;

  const { destX, destY } = action;
  if (destX < 0 || destY < 0 || destX >= ai.width || destY >= ai.height) return false;

  // Step 1: Validate destination occupancy & ZOC-respecting BFS reachability (matches bd7e + c9bc(0) + c772).
  const moving = destX !== u.x || destY !== u.y;
  if (moving) {
    if (unitAt(ai, destX, destY) !== NONE) return false;
    const grid = computeReachGrid(ai, slot);
    if (grid[destY * ai.width + destX] === NONE) return false;
  }

  // Apply native move (matches 1cb6:c3f4).
  if (moving) {
    u.x = destX;
    u.y = destY;
    u.flags |= UnitFlag.Moved;
    rebuildUnitMap(ai);
  }

  // Step 2: Execute post-move action.
  const finishWait = () => {
    u.mode = AiMode.MoveNoAttack;
    u.target = NONE;
    u.tx = NONE;
    if (!moving) u.flags |= UnitFlag.Acted;
  };

  if (action.kind === DirectKind.Wait) {
    finishWait();
  } else if (action.kind === DirectKind.Attack) {
    const t = action.target;
    const tu = t >= PLAYER_SLOTS && t < UNIT_SLOTS ? ai.units[t] : undefined;
    if (!tu || tu.status !== Status.Field) {
      finishWait();
    } else {
      u.mode = AiMode.AttackNearest;
      u.target = t;
      const o = ai.officers[u.officer];
      const inRange = unitsInRange(ai, u, CLASS_RANGE[o.cls], u.x, u.y, false);
      if (inRange.includes(t)) {
        const hit = attack(cs, slot, t);
        for (const left of hit.left) onLeave(left);
      } else {
        finishWait();
      }
    }
  } else if (action.kind === DirectKind.Tactic) {
    const tid = action.id;
    const t = action.target;
    const o = ai.officers[u.officer];
    const castable = castableTactics(o, u.mp, ai.learn);
    const validTarget =
      tid >= 30
        ? true
        : tid >= 21
          ? t >= 0 && t < PLAYER_SLOTS && ai.units[t]?.status === Status.Field
          : t >= PLAYER_SLOTS && t < UNIT_SLOTS && ai.units[t]?.status === Status.Field;
    if (tid < 0 || tid >= TACTIC_COUNT || TACTIC_MP[tid] > u.mp || !castable.includes(tid) || !validTarget) {
      finishWait();
    } else {
      const rangeOk =
        tid >= 30
          ? true
          : unitsInRange(ai, u, TACTIC_POWER[tid] | 0x80, u.x, u.y, tid >= 21).includes(t);
      if (!rangeOk) {
        finishWait();
      } else {
        u.mode = AiMode.AttackNearest;
        const res = castTactic(cs, slot, tid, tid >= 30 ? NONE : t);
        if (res.ok) {
          for (const left of res.left) onLeave(left);
        } else {
          finishWait();
        }
      }
    }
  } else if (action.kind === DirectKind.Item) {
    const o = ai.officers[u.officer];
    const idx = action.id;
    const itemId = idx >= 0 && idx < o.items.length ? o.items[idx] : NONE;
    if (itemId === NONE) {
      finishWait();
    } else if (healingItemSpec(itemId)) {
      const res = useHealingItem(cs, slot, idx, action.target);
      if (!res.ok) finishWait();
    } else if (itemId >= 0x22 && itemId <= 0x2a) {
      const res = useTacticBookItem(cs, slot, idx, action.target, false);
      if (res.ok) {
        for (const left of res.left) onLeave(left);
      } else {
        finishWait();
      }
    } else {
      finishWait();
    }
  } else if (action.kind === DirectKind.Pass) {
    const o = ai.officers[u.officer];
    const idx = action.id;
    const t = action.target;
    const tu = t >= 0 && t < PLAYER_SLOTS && t !== slot ? ai.units[t] : undefined;
    const itemId = idx >= 0 && idx < o.items.length ? o.items[idx] : NONE;
    if (
      itemId !== NONE &&
      tu &&
      tu.status === Status.Field &&
      sideOf(t) === sideOf(slot) &&
      Math.abs(u.x - tu.x) + Math.abs(u.y - tu.y) === 1
    ) {
      const to = ai.officers[tu.officer];
      const freeIdx = to.items.indexOf(NONE);
      if (freeIdx >= 0) {
        to.items[freeIdx] = itemId;
        o.items[idx] = NONE;
        u.flags |= UnitFlag.Acted;
      } else {
        finishWait();
      }
    } else {
      finishWait();
    }
  } else {
    finishWait();
  }

  if (onAfterUnit && (u.flags & (UnitFlag.Acted | UnitFlag.Moved))) {
    onAfterUnit(slot);
  }
  return true;
}
