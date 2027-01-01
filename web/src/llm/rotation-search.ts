// Axis 3: Deterministic Legal Action-Order (Rotation) Search.
//
// Exploits the 100% deterministic MAIN.EXE LCG RNG lawfully: changing which ally acts 1st..Nth
// on the exact same legal actions shifts RNG draw offsets for attacks, counterattacks, #18 morale
// drops (Zombie creation: morale===0 && !Confused), #15 confuse rolls, and nextWeather — in <2ms!
//
// Hard Safety Invariants (formally verified in tla/ThreeAxis1599Protocol.tla):
//   1. ONLY tests strictly non-blocking legal permutations (no unit steps on an unmoved ally).
//   2. NEVER regresses VIP deaths, total ally deaths, VIP worst HP (within 2%), early exit,
//      unintended boss kill, ending duel, or unintended ambush.
//   3. Can legally rescue 1-death turns into 0-death turns AND maximize weighted EXP / Zombie creation.

import { DirectKind, type DirectAction } from '../direct';
import type { AiState } from '../engine/battle/ai';
import { Status, UNIT_SLOTS } from '../engine/battle/types';

export interface RotationVerifySummary {
  valid: boolean;
  vipDeaths: number;
  vipWorstHpPct: number;
  totalAllyDeaths: number;
  expAvg: number;
  killsAvg: number;
  bossKilledInSim: boolean;
  triggeredEndingDuel: boolean;
  triggeredExit: boolean;
  triggeredAmbush: boolean;
}

export interface RotationSearchOpts {
  /** Maximum distinct legal permutations to evaluate (including baseline; default 7). */
  maxRotations?: number;
  /** Optional priority slot ordering (highest EXP urgency first). */
  prioritySlots?: readonly number[];
  /** Optional lightweight 1-seed exact probe returning Zombie count & Rain status after the turn. */
  probeOutcome?: (actions: DirectAction[]) => { cleanZombies: number; weatherIsRain: boolean } | null;
  /** True when active fire casters benefit from avoiding Rain on next turn. */
  fireCastersActive?: boolean;
}

export interface RotationSearchResult<T extends RotationVerifySummary> {
  actions: DirectAction[];
  ver: T;
  improved: boolean;
  testedCount: number;
  reason: string;
}

/** True iff executing `seq` in order never steps onto a tile occupied by a not-yet-moved unit. */
export function isNonBlockingRotation(ai: AiState, seq: readonly DirectAction[]): boolean {
  const pos = new Map<number, number>();
  for (let s = 0; s < UNIT_SLOTS; s++) {
    const u = ai.units[s];
    if (u && u.status === Status.Field) pos.set(s, u.y * ai.width + u.x);
  }
  for (const a of seq) {
    const dk = a.destY * ai.width + a.destX;
    for (const [os, ok] of pos) {
      if (os !== a.slot && ok === dk) return false;
    }
    pos.set(a.slot, dk);
  }
  return true;
}

/** Generates up to `maxCount` distinct, strictly non-blocking legal action-order permutations. */
export function generateLegalRotations(
  ai: AiState,
  base: readonly DirectAction[],
  maxCount = 7,
  prioritySlots?: readonly number[],
): DirectAction[][] {
  if (base.length <= 1) return [[...base]];
  const out: DirectAction[][] = [];
  const seen = new Set<string>();

  const tryPush = (perm: DirectAction[]) => {
    if (out.length >= maxCount) return;
    const key = perm.map((a) => a.slot).join(',');
    if (seen.has(key)) return;
    if (!isNonBlockingRotation(ai, perm)) return;
    seen.add(key);
    out.push(perm);
  };

  // 0) Always preserve baseline as candidate #0
  const baseKey = base.map((a) => a.slot).join(',');
  seen.add(baseKey);
  out.push([...base]);

  // 1) Full reverse order (maximally shifts RNG draw offsets for all combat/debuffs!)
  tryPush([...base].reverse());

  // 2) Tactics/Debuffs (#18/#19/#20/#15) first vs last (directly shifts Zombie morale-drop RNG!)
  const debuffsFirst = [...base].sort((a, b) => {
    const da = a.kind === DirectKind.Tactic && a.id >= 15 && a.id <= 20 ? 0 : 1;
    const db = b.kind === DirectKind.Tactic && b.id >= 15 && b.id <= 20 ? 0 : 1;
    return da - db;
  });
  tryPush(debuffsFirst);

  const attacksFirst = [...base].sort((a, b) => {
    const aa = a.kind === DirectKind.Attack ? 0 : a.kind === DirectKind.Tactic ? 1 : 2;
    const ab = b.kind === DirectKind.Attack ? 0 : b.kind === DirectKind.Tactic ? 1 : 2;
    return aa - ab;
  });
  tryPush(attacksFirst);

  // 3) Cyclic shifts +1, +2, +3 (cheap legal phase shifts when units don't block each other)
  for (const shift of [1, 2, 3]) {
    if (shift < base.length) {
      tryPush([...base.slice(shift), ...base.slice(0, shift)]);
    }
  }

  // 4) Priority climbers first (or adjacent pairwise swaps on active combat/tactic slots)
  if (prioritySlots && prioritySlots.length > 0) {
    const pRank = new Map<number, number>();
    prioritySlots.forEach((s, i) => pRank.set(s, i));
    tryPush(
      [...base].sort((a, b) => (pRank.get(a.slot) ?? 99) - (pRank.get(b.slot) ?? 99)),
    );
  }

  // 5) Pairwise swaps of non-Wait actions if we still have room
  for (let i = 0; i < base.length - 1 && out.length < maxCount; i++) {
    if (base[i].kind === DirectKind.Wait && base[i + 1].kind === DirectKind.Wait) continue;
    const sw = [...base];
    const tmp = sw[i];
    sw[i] = sw[i + 1];
    sw[i + 1] = tmp;
    tryPush(sw);
  }

  return out;
}

/**
 * Evaluates legal non-blocking rotations of `baseActions` and returns the strictly safest,
 * highest-value legal execution order (never regresses VIP/ally safety or early-end locks!).
 */
export function optimizeActionRotation<T extends RotationVerifySummary>(
  ai: AiState,
  baseActions: readonly DirectAction[],
  baseVer: T,
  verifyFn: (actions: DirectAction[]) => T,
  opts: RotationSearchOpts = {},
): RotationSearchResult<T> {
  const maxRotations = opts.maxRotations ?? 7;
  // Skip trivial wait-only turns (all Wait -> identical RNG draw sequence!)
  const hasRngAction = baseActions.some(
    (a) => a.kind === DirectKind.Attack || a.kind === DirectKind.Tactic || a.kind === DirectKind.Item,
  );
  if (!hasRngAction || baseActions.length <= 1 || maxRotations <= 1) {
    return { actions: [...baseActions], ver: baseVer, improved: false, testedCount: 1, reason: '' };
  }

  const perms = generateLegalRotations(ai, baseActions, maxRotations, opts.prioritySlots);
  if (perms.length <= 1) {
    return { actions: [...baseActions], ver: baseVer, improved: false, testedCount: 1, reason: '' };
  }

  let bestActs = perms[0];
  let bestVer = baseVer;
  const baseProbe = opts.probeOutcome ? opts.probeOutcome(bestActs) : null;
  let bestZombies = baseProbe?.cleanZombies ?? 0;
  let bestRain = Boolean(opts.fireCastersActive && baseProbe?.weatherIsRain);

  const scoreVer = (v: T, zombies: number, rainPen: boolean): number => {
    return (
      -v.vipDeaths * 100_000 -
      v.totalAllyDeaths * 10_000 +
      zombies * 500 +
      v.expAvg * 14 +
      v.killsAvg * 30 +
      v.vipWorstHpPct * 0.6 -
      (rainPen ? 25 : 0)
    );
  };

  let bestScore = scoreVer(bestVer, bestZombies, bestRain);
  let improved = false;
  let bestReason = '';

  for (let i = 1; i < perms.length; i++) {
    const cand = perms[i];
    const ver = verifyFn(cand);
    // HARD ZERO-REGRESSION SAFETY GATE (mirrors TLA+ Inv_RotationPreservesSafetyAndNonBlocking!)
    if (!ver.valid) continue;
    if (ver.vipDeaths > bestVer.vipDeaths) continue;
    if (ver.vipDeaths === bestVer.vipDeaths && ver.totalAllyDeaths > bestVer.totalAllyDeaths) continue;
    if (ver.vipDeaths === bestVer.vipDeaths && ver.totalAllyDeaths === bestVer.totalAllyDeaths && ver.vipWorstHpPct + 2 < bestVer.vipWorstHpPct) {
      continue;
    }
    if (ver.bossKilledInSim && !baseVer.bossKilledInSim) continue;
    if (ver.triggeredExit && !baseVer.triggeredExit) continue;
    if (ver.triggeredEndingDuel && !baseVer.triggeredEndingDuel) continue;
    if (ver.triggeredAmbush && !baseVer.triggeredAmbush) continue;

    const probe = opts.probeOutcome ? opts.probeOutcome(cand) : null;
    const z = probe?.cleanZombies ?? 0;
    const rainPen = Boolean(opts.fireCastersActive && probe?.weatherIsRain);
    const sc = scoreVer(ver, z, rainPen);

    if (sc > bestScore + 1.5) {
      const rescued = ver.vipDeaths < bestVer.vipDeaths || ver.totalAllyDeaths < bestVer.totalAllyDeaths;
      const madeZombie = z > bestZombies;
      bestActs = cand;
      bestVer = ver;
      bestZombies = z;
      bestRain = rainPen;
      bestScore = sc;
      improved = true;
      bestReason = rescued
        ? `rot#${i} rescue(dead ${baseVer.totalAllyDeaths}->${ver.totalAllyDeaths})`
        : madeZombie
          ? `rot#${i} +zombie(${z})`
          : `rot#${i} exp(+${Math.round(ver.expAvg - baseVer.expAvg)})`;
    }
  }

  return {
    actions: bestActs,
    ver: bestVer,
    improved,
    testedCount: perms.length,
    reason: bestReason,
  };
}
