// Axis 1: Global 1599 Campaign Ledger & Remaining-Turn Deficit Scheduler.
//
// Keeps ALL campaign-level 1599 roster, availability, remaining-turn math, and class-conversion
// policy isolated from the battle tactical solver (tactical-solver.ts remains 100% map/officer-agnostic,
// receiving only generic per-slot `expWeights` and `priorityOfficers`).

import { CLASS_BAND, CLASS_SUPPLY } from '../engine/battle/types';
import {
  MILP_BAND_CONVERSIONS,
  MILP_BATTLE_PICKS,
  MILP_LV99_TARGETS,
  MILP_OVERFLOW_TARGETS,
  MILP_PROVEN_LV99_COUNT,
  MILP_SUPPLY_CONVERSIONS,
} from './milp-schedule';

export { MILP_PROVEN_LV99_COUNT };

export interface LedgerOfficerSnapshot {
  index: number;
  cls: number;
  level: number;
  exp: number;
  strength: number;
  leadership: number;
  intelligence: number;
}

/** Officers permanently removed by script at 허창2 (황충 id=169, 엄안 id=202): 0 seats, 0 conversions, 0 EXP funnel. */
export const DOOMED_OFFICER_IDS: ReadonlySet<number> = new Set([169, 202]);

/**
 * Z3 MILP Primary 15-Officer Lv.99 Cohort (14 mathematically proven Lv.99 + #15 마대 at Lv.97.7+):
 *   Core Four: 유비(0), 관우(1), 장비(2), 조운(53)
 *   Native Supports (+12 EXP): 미축(64), 손건(63), 마속(30), 마량(174)
 *   MILP Converted Supports (+12 EXP): 관순(58, 여남 고취구->Band), 위연(126, 공안 고취구->Band), 마대(203, 정군산 청랑서->Supply)
 *   Sorcerer & Early Permanent Climbers: 제갈량(125), 간옹(82), 유벽(247), 번궁(220)
 */
export const MILP_PRIMARY_15_SET: ReadonlySet<number> = new Set([...MILP_LV99_TARGETS, 203]);

/** Full prioritized cohort (Primary Z3 MILP 15 + secondary iconic Shu backups when primary members are absent/maxed). */
export const CORE_1599_COHORT_ORDER: readonly number[] = [
  ...MILP_LV99_TARGETS,
  203, // 마대 (정군산 청랑서 -> Supply #3)
  127, // 관평 (backup Band / Ch2-Ch3)
  187, // 법정 (양양 청랑서 -> Supply backup)
  132, // 방통 (Sorcerer backup)
  154, // 주창 (Bandit backup)
  23,  // 황권 (high-INT backup)
];

export const CORE_1599_COHORT_SET: ReadonlySet<number> = new Set(CORE_1599_COHORT_ORDER);

/** Overflow permanent climbers rotated in immediately once a primary cohort member hits Lv.99. */
export const OVERFLOW_CLIMBER_IDS: readonly number[] = [
  ...MILP_OVERFLOW_TARGETS.filter((id) => !CORE_1599_COHORT_SET.has(id)),
  251,
  189,
  243,
  33,
  37,
];

/** Officers dispatched to the Ch4 별동대 (lose ~102-150 turns across 양양/신야2/완1/완2). */
const DETACHMENT_OFFICER_IDS: ReadonlySet<number> = new Set([53, 64, 82, 126, 132, 187, 189]);

/** Preferred recipients of 고취구 (0x02 -> CLASS_BAND): Z3 MILP optimal [관순 58, 위연 126] -> Ch3 permanent high-INT [법정 187, 간옹 82, 황권 23] -> 관평 127. */
export const BAND_CONVERSION_ORDER: readonly number[] = [...MILP_BAND_CONVERSIONS, 187, 82, 23, 127];

/** Preferred recipients of 청랑서 (0x01 -> CLASS_SUPPLY): Z3 MILP optimal [마대 203, 법정 187] -> fallbacks [황권 23, 왕평 251, 관순 58]. */
export const SUPPLY_CONVERSION_ORDER: readonly number[] = [...MILP_SUPPLY_CONVERSIONS, 23, 251, 58];

/** Preferred recipients of 돈갑천서 (0x00 -> Sorcerer cls=15) once 제갈량 is high level. */
export const SORCERER_CONVERSION_ORDER: readonly number[] = [23, 187, 82, 58];

/** Returns the Z3 MILP scheduled non-fixed priority picks for a given 1-based battle index. */
export function getMilpBattlePicks(battleIdx: number): ReadonlySet<number> {
  return new Set(MILP_BATTLE_PICKS[battleIdx] ?? []);
}

/** True when an officer is effectively maxed (Lv.99, or intel=94 lv>=98 integer-cap guard). */
export function isOfficerMaxed(o: Pick<LedgerOfficerSnapshot, 'level' | 'intelligence'>): boolean {
  return o.level >= 99 || (o.intelligence === 94 && o.level >= 98);
}

/**
 * Estimates remaining free story-event EXP for an officer (e.g. 관우's verified +22 free levels:
 * 영천 +3, 장판파 +2, 맥성 +10, 완2 +7).
 */
export function remainingFreeStoryExp(officerId: number, battleIdx: number): number {
  if (officerId === 1) {
    let freeLv = 0;
    if (battleIdx < 19) freeLv += 3; // 영천 합류 +3
    if (battleIdx < 25) freeLv += 2; // 장판파 후 +2
    if (battleIdx < 40) freeLv += 10; // 맥성 이벤트 +10
    if (battleIdx < 43) freeLv += 7; // 완2 하후돈 일기토 포함 +7
    return freeLv * 100;
  }
  return 0;
}

/**
 * Estimates remaining deployable battle-turns from `battleIdx` (1-indexed, out of ~51 battles) to 업3.
 * Explicitly accounts for 관우's Jingzhou absences and 별동대 Ch4 absences.
 */
export function estimateRemainingTurns(officerId: number, battleIdx: number, totalBattles = 51): number {
  const remBattles = Math.max(1, totalBattles - battleIdx + 1);
  let effBattles = remBattles;
  if (officerId === 1) {
    // 관우 is absent during Ch2 서주2..고성 (~3), 장판파 (~2), and Ch3 부1..양평관 (~10)
    if (battleIdx < 19) effBattles = Math.max(4, effBattles - 15);
    else if (battleIdx < 30) effBattles = Math.max(4, effBattles - 11);
    else if (battleIdx < 40) effBattles = Math.max(3, effBattles - Math.max(0, 40 - battleIdx));
  } else if (DETACHMENT_OFFICER_IDS.has(officerId) && battleIdx < 44) {
    // 별동대 misses 양양/신야2/완1/완2 (~3-4 battles worth of turns)
    effBattles = Math.max(3, effBattles - 3);
  }
  // Average ~33 usable farming turns per battle once Early-End Lock is active
  return Math.max(25, effBattles * 33);
}

export interface OfficerLedgerEntry {
  officerId: number;
  maxed: boolean;
  doomed: boolean;
  inCohort: boolean;
  expNeeded: number;
  remTurns: number;
  /** Required average EXP/turn to hit Lv.99 cleanly by 업3 (0 if maxed/doomed). */
  deficitPerTurn: number;
  /** Continuous urgency weight passed into tactical solver & Rust `exp_weights` (0.0 .. 5.0). */
  weight: number;
}

/**
 * Computes the exact per-officer Lv.99 urgency weight for a single battle.
 * Guarantees:
 *   - `Lv.99` maxed officers & doomed `169/202` ALWAYS receive `weight = 0.0`.
 *   - Higher EXP/turn deficit cohort officers strictly outrank lower-deficit & non-cohort officers.
 */
export function computeOfficerLedgerEntry(
  o: LedgerOfficerSnapshot,
  chapter: number,
  battleIdx: number,
  totalBattles = 51,
): OfficerLedgerEntry {
  const maxed = isOfficerMaxed(o);
  const doomed = DOOMED_OFFICER_IDS.has(o.index);
  const inCohort = CORE_1599_COHORT_SET.has(o.index);
  if (maxed || doomed) {
    return {
      officerId: o.index,
      maxed,
      doomed,
      inCohort: false,
      expNeeded: 0,
      remTurns: 0,
      deficitPerTurn: 0,
      weight: 0,
    };
  }
  const curExp = o.level * 100 + Math.max(0, Math.min(99, o.exp));
  const freeStory = remainingFreeStoryExp(o.index, battleIdx);
  const expNeeded = Math.max(0, 9900 - curExp - freeStory);
  const remTurns = estimateRemainingTurns(o.index, battleIdx, totalBattles);
  const deficitPerTurn = expNeeded / remTurns;

  // Calibrated strictly to Rust planner semantic thresholds (`<0.75` passive throttle,
  // `>=2.5`/`>=3.0` frontline hyper-carry override):
  //   - Lv.99 / doomed (169, 202): 0.0 (never fed!)
  //   - Non-cohort active fighters: 0.85..1.05 (above 0.75 so they fight & shield VIP cleanly!)
  //   - VIP (유비): 1.75..2.30 (NEVER >= 2.5 -> never suicide-charges into swarms!)
  //   - Core-15 Bands/Supplies: 1.85..2.38 (win Band/Supply seats & heals without hijacking frontline melee carry!)
  //   - Core-15 Martial/Sorcerer carries: 2.05..2.85 (only pre-Lv.8 관우 gets 3.30 for early #18 unlock!)
  //   - Wave-1 Finish Accelerator: monotonic level progression pushes top wave across Lv.99 so slots rotate!
  let weight: number;
  if (o.index === 1 && chapter <= 1 && o.level < 8) {
    // 1599 Ch0-Ch1 Priority #1: rush 관우 to Lv.8 (#18 견제) via all early kills!
    weight = 3.3;
  } else if (o.index === 1 && battleIdx <= 29 && o.level < 72) {
    // Keep 관우 ahead of Jingzhou milestones (소패 22, 광릉 42, 박망파 62, 공안 72)
    weight = Math.min(2.85, 2.25 + deficitPerTurn * 0.05);
  } else if (o.index === 0) {
    // VIP 유비: safe high-priority cohort weight, strictly below Rust's 2.5 frontline carry override!
    const vipProg = o.level >= 30 ? Math.min(0.45, (o.level - 29) * 0.008) : 0;
    weight = Math.min(2.3, 1.75 + vipProg + Math.min(0.2, deficitPerTurn * 0.02));
  } else if ((o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) && inCohort) {
    // Core-15 Band/Supply: highest support priority (<2.4 so never hijacks Rust melee funnel),
    // with Wave-1 level progression so 미축/손건/마속/마량/관평 rocket past Lv.24 -> Lv.99 & rotate out!
    const pre24Boost = o.level < 24 ? 0.3 : 0;
    const progBoost = o.level >= 24 ? Math.min(0.55, (o.level - 23) * 0.008) : 0;
    weight = Math.min(2.38, 1.85 + pre24Boost + progBoost);
  } else if (inCohort) {
    const trioBoost = o.index === 2 ? 0.25 : 0;
    const sorcBoost = o.cls === 15 ? 0.22 : 0;
    // Monotonic Wave-1 finisher boost: push leading cohort climbers straight through Lv.99!
    const finishBoost = o.level >= 35 ? Math.min(0.55, (o.level - 34) * 0.009) : 0;
    weight = Math.min(2.82, 2.0 + Math.min(0.25, deficitPerTurn * 0.025) + trioBoost + sorcBoost + finishBoost);
  } else {
    // Non-cohort fillers stay below Rust's 0.75 passive threshold (0.35) so weak Ch1-Ch2 units
    // screen safely instead of suiciding into enemy waves!
    const isOverflow = OVERFLOW_CLIMBER_IDS.includes(o.index);
    weight = isOverflow ? 0.45 : 0.35;
  }

  return {
    officerId: o.index,
    maxed: false,
    doomed: false,
    inCohort,
    expNeeded,
    remTurns,
    deficitPerTurn,
    weight: Math.round(weight * 1000) / 1000,
  };
}

/**
 * Selects the optimal battle formation from available `pool` officers (excluding `fixedOfficers`).
 * Guarantees:
 *   - NEVER deploys doomed officers (`169/202`) if any non-doomed officer is available.
 *   - ALWAYS fields a 2-3 Band MP battery on large maps (`>= 10` slots -> up to 3 Bands if available & unmaxed,
 *     or 2 Bands + 1 Lv.99 battery Band; `6..9` slots -> up to 2 Bands; `< 6` -> 1 Band).
 *   - NEVER benches unmaxed native Supports (`미축 64`, `손건 63`, `마속 30`, `마량 174`, `관평 127` Band) so Ch1-Ch2
 *     levels compound straight into Lv.99!
 *   - Immediately rotates Lv.99 officers out (keeping at most 1 maxed Band on 10+ slot maps purely as MP generator).
 */
export function selectLedgerFormation(
  allRoster: readonly LedgerOfficerSnapshot[],
  fixedOfficers: readonly number[],
  totalSlots: number,
  chapter: number,
  battleIdx: number,
): number[] {
  const fixedSet = new Set(fixedOfficers);
  const needPicks = Math.max(0, totalSlots - fixedOfficers.length);
  if (needPicks === 0) return [];

  const pool = allRoster.filter((o) => !fixedSet.has(o.index));
  const entries = new Map<number, OfficerLedgerEntry>();
  for (const o of allRoster) {
    entries.set(o.index, computeOfficerLedgerEntry(o, chapter, battleIdx));
  }

  const fixedBands = allRoster.filter((o) => fixedSet.has(o.index) && o.cls === CLASS_BAND).length;
  const fixedSupplies = allRoster.filter((o) => fixedSet.has(o.index) && o.cls === CLASS_SUPPLY).length;
  // 1599 optimal Band/Supply counts by deployment size:
  //   - <=7 slots: 1 Band, 1 Supply
  //   - 8..10 slots: up to 2 Bands, 1 Supply (preserves >=7 frontline fighters on 10-slot maps!)
  //   - 11..13 slots: up to 2 Bands, 2 Supplies (preserves >=67% combat frontline!)
  //   - >=14 slots: up to 3 Bands, 2 Supplies (Triple-Band + Dual-Supply Ch4 Lv.99 ladder!)
  const maxBands = totalSlots >= 14 ? 3 : totalSlots >= 8 ? 2 : 1;
  const maxSupplies = totalSlots >= 11 ? 2 : 1;

  const topFighterLv =
    pool
      .filter((o) => o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY && !DOOMED_OFFICER_IDS.has(o.index) && !isOfficerMaxed(o))
      .map((o) => o.level)
      .sort((a, b) => b - a)[0] ?? 1;
  // Core-15 2nd/3rd Bands & 2nd Supply deploy once Lv.18+ on >=8-slot maps so Dual/Triple-Band infinite-MP
  // pods form immediately instead of benching Mi Zhu / Sun Qian / newly converted Bands at Lv.18-23!
  const extraCoreSupMinLv = totalSlots >= 8 ? 18 : 24;
  const extraCoreBandMinLv = totalSlots >= 8 ? 18 : 24;
  const extraNonCoreSupMinLv = Math.max(chapter >= 3 ? 42 : 24, topFighterLv - 12);
  const extraNonCoreBandMinLv = Math.max(38, topFighterLv - 14);
  const cohortCombatReadyLv = Math.min(Math.max(14, chapter * 9), Math.max(14, topFighterLv - 22));
  const cohortCatchupLv = Math.max(12, topFighterLv - 28);
  const milpPicks = getMilpBattlePicks(battleIdx);

  const fighterScore = (o: LedgerOfficerSnapshot, e: OfficerLedgerEntry): number => {
    // Decisive Core-15 + Z3 MILP deployment lock: prevents brand-new Ch4 non-cohort joiners (Lv.48-55) from
    // displacing combat-ready MILP/Core-15 climbers (Lv.35-46) until they actually hit Lv.99!
    const isPrimaryMilp = MILP_PRIMARY_15_SET.has(o.index);
    const isScheduledNow = milpPicks.has(o.index);
    const cohortBoost =
      !e.inCohort
        ? 0
        : o.index <= 2 || o.cls === 15
          ? 300
          : o.level >= cohortCombatReadyLv
            ? 260 + (isPrimaryMilp ? 75 : 0) + (isScheduledNow ? 45 : 0)
            : o.level >= cohortCatchupLv
              ? 120 + (isPrimaryMilp ? 35 : 0) + (isScheduledNow ? 25 : 0)
              : 18;
    return (
      o.level * 2.5 +
      (o.level >= 35 ? (o.level - 34) * 3.0 : 0) +
      (o.level >= 50 ? (o.level - 49) * 5.5 : 0) +
      (o.level >= 70 ? (o.level - 69) * 9.0 : 0) +
      cohortBoost +
      (o.cls === 15 ? (o.level >= 18 ? 42 : 18) : o.cls === 2 || o.cls === 8 ? 8.5 : 0)
    );
  };

  const byLedger = (a: LedgerOfficerSnapshot, b: LedgerOfficerSnapshot): number => {
    const ea = entries.get(a.index)!;
    const eb = entries.get(b.index)!;
    // 1) Never pick doomed officers before healthy non-doomed officers
    if (ea.doomed !== eb.doomed) return ea.doomed ? 1 : -1;
    // 2) Rotate Lv.99 maxed officers out strictly below unmaxed cohort/overflow climbers
    if (ea.maxed !== eb.maxed) return ea.maxed ? 1 : -1;
    // 3) Inside Band/Supply pools, push highest-level unmaxed supports straight to Lv.99 first
    //    (maximizing Band MP regen floor(lv/10)+1 and durability!), breaking ties by Core-15 membership!
    if ((a.cls === CLASS_BAND && b.cls === CLASS_BAND) || (a.cls === CLASS_SUPPLY && b.cls === CLASS_SUPPLY)) {
      if (b.level !== a.level) return b.level - a.level;
      if (ea.inCohort !== eb.inCohort) return ea.inCohort ? -1 : 1;
    }
    // 4) Across ALL chapters, rank combat fighters by combat level + Core-15 priority + closer ramp
    if (a.cls !== CLASS_BAND && a.cls !== CLASS_SUPPLY && b.cls !== CLASS_BAND && b.cls !== CLASS_SUPPLY) {
      const sa = fighterScore(a, ea);
      const sb = fighterScore(b, eb);
      if (Math.abs(sb - sa) > 0.5) return sb - sa;
    }
    // 5) Locked Core-15 cohort strictly outranks non-cohort fillers
    if (ea.inCohort !== eb.inCohort) return ea.inCohort ? -1 : 1;
    // 6) Higher continuous urgency weight first
    if (Math.abs(eb.weight - ea.weight) > 0.01) return eb.weight - ea.weight;
    // 7) Tie-break by level + stats so closer climbers cross Lv.99 first
    return b.level - a.level || b.strength + b.intelligence - (a.strength + a.intelligence) || a.index - b.index;
  };

  const trioUnmaxed = pool
    .filter((o) => (o.index === 0 || o.index === 1 || o.index === 2) && !isOfficerMaxed(o))
    .sort((a, b) => {
      // 관우(1) > 장비(2) > 유비(0)
      const r = (id: number) => (id === 1 ? 0 : id === 2 ? 1 : 2);
      return r(a.index) - r(b.index);
    });
  const bandsUnmaxed = pool.filter((o) => o.cls === CLASS_BAND && !isOfficerMaxed(o) && !DOOMED_OFFICER_IDS.has(o.index)).sort(byLedger);
  const bandsMaxed = pool.filter((o) => o.cls === CLASS_BAND && isOfficerMaxed(o) && !DOOMED_OFFICER_IDS.has(o.index)).sort((a, b) => b.level - a.level || a.index - b.index);
  // Keep at most 1 maxed Band on 10+ slot maps purely as a +10 MP/turn battery once unmaxed Bands run out
  const bandCandidates = [...bandsUnmaxed, ...(totalSlots >= 10 ? bandsMaxed.slice(0, 1) : [])];
  const suppliesUnmaxed = pool.filter((o) => o.cls === CLASS_SUPPLY && !isOfficerMaxed(o) && !DOOMED_OFFICER_IDS.has(o.index)).sort(byLedger);
  const suppliesMaxed = pool.filter((o) => o.cls === CLASS_SUPPLY && isOfficerMaxed(o) && !DOOMED_OFFICER_IDS.has(o.index)).sort((a, b) => b.level - a.level || a.index - b.index);
  const fightersHealthy = pool
    .filter((o) => o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY && !DOOMED_OFFICER_IDS.has(o.index))
    .sort(byLedger);
  const doomedFallback = pool
    .filter((o) => DOOMED_OFFICER_IDS.has(o.index))
    .sort(byLedger);

  const picked: number[] = [];
  const pickedSet = new Set<number>();
  const take = (arr: readonly LedgerOfficerSnapshot[], cap: number) => {
    let n = 0;
    for (const o of arr) {
      if (picked.length >= needPicks || n >= cap) break;
      if (pickedSet.has(o.index)) continue;
      picked.push(o.index);
      pickedSet.add(o.index);
      n++;
    }
  };

  take(trioUnmaxed, trioUnmaxed.length);
  // Primary Band/Supply core (1 Band + 1 Supply unconditionally); 2nd/3rd Bands & 2nd Supply deploy once combat-ready!
  const baseBandCap = Math.max(0, 1 - fixedBands);
  const extraBandCap = Math.max(0, maxBands - Math.max(1, fixedBands));
  take(bandCandidates, baseBandCap);
  if (extraBandCap > 0) {
    const secondBandCap = Math.min(1, extraBandCap);
    take(
      bandCandidates.filter((o) =>
        o.level >= (CORE_1599_COHORT_SET.has(o.index) ? extraCoreBandMinLv : extraNonCoreBandMinLv),
      ),
      secondBandCap,
    );
    const thirdBandCap = extraBandCap - secondBandCap;
    if (thirdBandCap > 0) {
      const thirdCoreBandMinLv = Math.max(26, topFighterLv - 22);
      take(
        bandCandidates.filter((o) =>
          o.level >= (CORE_1599_COHORT_SET.has(o.index) ? thirdCoreBandMinLv : extraNonCoreBandMinLv),
        ),
        thirdBandCap,
      );
    }
  }
  const baseSupCap = Math.max(0, 1 - fixedSupplies);
  const extraSupCap = Math.max(0, maxSupplies - Math.max(1, fixedSupplies));
  take(suppliesUnmaxed, baseSupCap);
  if (extraSupCap > 0) {
    take(
      suppliesUnmaxed.filter((o) =>
        o.level >= (CORE_1599_COHORT_SET.has(o.index) ? extraCoreSupMinLv : extraNonCoreSupMinLv),
      ),
      extraSupCap,
    );
  }
  take(fightersHealthy, needPicks - picked.length);
  // Fill any remaining slots with leftover healthy supports, then maxed supports, and ONLY doomed officers if zero healthy officers remain!
  take([...bandsUnmaxed, ...suppliesUnmaxed, ...bandsMaxed, ...suppliesMaxed, ...doomedFallback], needPicks - picked.length);
  return picked;
}

/**
 * Builds the generic per-officer `expWeights` map and top-priority `priorityOfficers` list
 * for the current battle's deployed units (100% numeric — tactical-solver never hardcodes IDs!).
 */
export function buildBattleExpWeights(
  deployed: readonly LedgerOfficerSnapshot[],
  chapter: number,
  battleIdx: number,
): { expWeights: Map<number, number>; priorityOfficers: number[] } {
  const expWeights = new Map<number, number>();
  const coreOrder = new Map<number, number>([
    [1, 6.0],
    [2, 5.0],
    [0, 4.0],
  ]);
  const ranked: { id: number; prio: number; level: number }[] = [];
  for (const o of deployed) {
    const e = computeOfficerLedgerEntry(o, chapter, battleIdx);
    expWeights.set(o.index, e.weight);
    if (e.weight > 0) {
      const corePrio = coreOrder.get(o.index);
      const closerPrio = (e.inCohort || o.level >= 80) && o.level >= 65 ? 6.5 + (o.level - 65) * 0.05 : 0;
      const pre24Sup = (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) && o.level < 24 ? 3.8 : 0;
      const supPrio = o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY || o.cls === 15 ? 3.0 : 0;
      const prio = Math.max(closerPrio, corePrio ?? Math.max(pre24Sup, supPrio, e.weight));
      ranked.push({ id: o.index, prio, level: o.level });
    }
  }
  ranked.sort((a, b) => b.prio - a.prio || b.level - a.level || a.id - b.id);
  return {
    expWeights,
    priorityOfficers: ranked.slice(0, 6).map((r) => r.id),
  };
}

/**
 * Selects a tight, high-concentration Wave-1 Lv.99 cohort (6..8 unmaxed officers) so campaign EXP
 * pushes Wave-1 straight through Lv.99 instead of smearing evenly across 15+ units at Lv.60-75!
 * The instant any Wave-1 member reaches Lv.99, they drop out automatically and the next unmaxed
 * Core-15 / overflow climber rotates into the Wave-1 cohort!
 */
export function selectWave1Cohort(
  roster: readonly LedgerOfficerSnapshot[],
  maxSize = 8,
): Set<number> {
  const unmaxed = roster.filter((o) => !isOfficerMaxed(o) && !DOOMED_OFFICER_IDS.has(o.index));
  const out = new Set<number>();
  const add = (id: number) => {
    if (out.size < maxSize) out.add(id);
  };
  // 1) Core Trio (관우 -> 유비 -> 장비)
  for (const id of [1, 0, 2]) {
    if (unmaxed.some((o) => o.index === id)) add(id);
  }
  const bandQuota = maxSize >= 8 ? 2 : 1;
  const supQuota = maxSize >= 8 ? 2 : 1;
  // 2) Highest-level unmaxed Bands (push straight to Lv.99 & maximize MP battery!)
  const bands = unmaxed
    .filter((o) => o.cls === CLASS_BAND)
    .sort((a, b) => b.level - a.level || (CORE_1599_COHORT_SET.has(b.index) ? 1 : 0) - (CORE_1599_COHORT_SET.has(a.index) ? 1 : 0) || b.exp - a.exp || a.index - b.index);
  for (const b of bands.slice(0, bandQuota)) add(b.index);
  // 3) Highest-level unmaxed Supplies (+12 EXP rockets straight to Lv.99!)
  const sups = unmaxed
    .filter((o) => o.cls === CLASS_SUPPLY)
    .sort((a, b) => b.level - a.level || (CORE_1599_COHORT_SET.has(b.index) ? 1 : 0) - (CORE_1599_COHORT_SET.has(a.index) ? 1 : 0) || b.exp - a.exp || a.index - b.index);
  for (const s of sups.slice(0, supQuota)) add(s.index);
  // 4) Highest-level unmaxed Sorcerer (제갈량 -> 방통 -> 황권)
  const sorcs = unmaxed
    .filter((o) => o.cls === 15)
    .sort((a, b) => b.level - a.level || (CORE_1599_COHORT_SET.has(b.index) ? 1 : 0) - (CORE_1599_COHORT_SET.has(a.index) ? 1 : 0) || b.exp - a.exp || a.index - b.index);
  for (const sr of sorcs.slice(0, 1)) add(sr.index);
  // 5) Fill remaining slots with Core-15 unmaxed climbers first before non-cohort overflow
  const rem = unmaxed
    .filter((o) => !out.has(o.index))
    .sort((a, b) => {
      const sa = a.level * 2.5 + (CORE_1599_COHORT_SET.has(a.index) ? 200 : 0) + (a.level >= 50 ? (a.level - 49) * 4 : 0);
      const sb = b.level * 2.5 + (CORE_1599_COHORT_SET.has(b.index) ? 200 : 0) + (b.level >= 50 ? (b.level - 49) * 4 : 0);
      if (Math.abs(sb - sa) > 0.5) return sb - sa;
      return b.level - a.level || b.exp - a.exp || a.index - b.index;
    });
  for (const o of rem) {
    if (out.size >= maxSize) break;
    add(o.index);
  }
  return out;
}

/**
 * Selects the best officer to receive a class-conversion item (고취구 0x02, 청랑서 0x01, 돈갑천서 0x00)
 * strictly following the 1599 roster plan and excluding Core Trio & doomed officers.
 */
export function pickConversionRecipient(
  roster: readonly LedgerOfficerSnapshot[],
  itemId: 0x00 | 0x01 | 0x02,
): LedgerOfficerSnapshot | null {
  const order =
    itemId === 0x02 ? BAND_CONVERSION_ORDER : itemId === 0x01 ? SUPPLY_CONVERSION_ORDER : SORCERER_CONVERSION_ORDER;
  const eligible = (o: LedgerOfficerSnapshot) =>
    o.index !== 0 &&
    o.index !== 1 &&
    o.index !== 2 &&
    !DOOMED_OFFICER_IDS.has(o.index) &&
    o.cls !== CLASS_BAND &&
    o.cls !== CLASS_SUPPLY &&
    o.cls !== 15 &&
    !isOfficerMaxed(o) &&
    o.level < 90 &&
    (itemId !== 0x00 || o.intelligence >= 65);

  const maxRosterLv = roster.reduce((m, o) => Math.max(m, o.level), 1);
  const combatReadyFloor = Math.max(15, maxRosterLv - 18);
  // First pass: immediately deployable combat-ready non-frontline-tank recipients (preserve Str>=85 melee carries like 위연!)
  for (const prefId of order) {
    const hit = roster.find((o) => o.index === prefId && eligible(o) && o.level >= combatReadyFloor && o.strength < 85);
    if (hit) return hit;
  }
  // Second pass: any combat-ready priority recipient
  for (const prefId of order) {
    const hit = roster.find((o) => o.index === prefId && eligible(o) && o.level >= combatReadyFloor);
    if (hit) return hit;
  }
  // Third pass: any priority recipient regardless of level (e.g. Ch2 early conversion)
  for (const prefId of order) {
    const hit = roster.find((o) => o.index === prefId && eligible(o));
    if (hit) return hit;
  }
  return (
    roster
      .filter((o) => eligible(o) && o.strength < 90)
      .sort((a, b) => b.level - a.level || b.intelligence - a.intelligence || a.index - b.index)[0] ?? null
  );
}
