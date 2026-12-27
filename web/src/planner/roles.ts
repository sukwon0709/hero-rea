// Dynamic per-unit tactical role assignment and shared squad geometry (100% general, zero hardcoding).
//
// Roles:
//   - VIP       : defeat-condition unit (must survive; sprints safe corridor in ESCAPE, screened behind front in combat)
//   - BREACHER  : top healthy high-durability frontliners (pull passive garrisons, occupy castle gates, ZOC-screen VIP)
//   - BURST_DPS : ranged attackers, offensive tacticians, and agile strikers (focus-fire shared target from safe range)
//   - SUPPORT   : bands, supply wagons, and heal/control specialists (follow breachers, emergency-heal VIP/tanks, confuse threats)

import { onRecoveryTerrain } from '../engine/battle/ai';
import { neighbour, unitAt } from '../engine/battle/hex';
import {
  attackPower,
  castableTactics,
  defencePower,
  healKind,
  maxHp,
  movePoints,
} from '../engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  Status,
  UnitFlag,
  moveCost,
} from '../engine/battle/types';
import { distanceMapTo } from './context';
import {
  manhattan,
  type BattleContext,
  type TacticalPolicy,
  type ThreatMaps,
  type WorkingState,
} from './types';

export type UnitRole = 'VIP' | 'BREACHER' | 'BURST_DPS' | 'SUPPORT';

export interface SquadRolePlan {
  roles: Map<number, UnitRole>;
  /** Top healthy frontliners designated to breach passive garrisons, hold 1-tile gates, or ZOC-screen VIP. */
  breachers: Set<number>;
  /** Single primary enemy target for coordinated focus-fire across BREACHER + BURST_DPS units. */
  focusTargetSlot: number;
  /** Generalized pull-edge distance map for breachers: prefers cellEnemyCount===1, falls back to ===2 on dense garrisons. */
  breachEdgeDist: Uint16Array | null;
  /** Max enemy count allowed on the breach pull edge (1 when single-pull tiles exist, 2 on overlapping passive garrisons). */
  breachEdgeMaxAttackers: number;
  /** Enemies currently threatening or rapidly closing on VIP (sorted closest-first), for ZOC interception. */
  vipPursuers: number[];
  /** Threat-penalized escape distance map specifically for VIP to route around dense enemy clusters. */
  vipSafeEscapeDist: Uint16Array | null;
  /** Adjacent melee tile indices around a recovery-tile boss (for healthy breacher rotation on 1-tile gates). */
  bossGateTiles: Set<number>;
  /** Centroid of active breachers so SUPPORT units stay right behind the assault line. */
  breacherAnchor: [number, number] | null;
}

/**
 * Computes dynamic per-unit roles and shared tactical geometry for the current turn state.
 * Purely derived from live unit stats, class capabilities, terrain, and enemy threat maps.
 */
export function buildSquadRolePlan(
  work: WorkingState,
  ctx: BattleContext,
  policy: TacticalPolicy,
  ourSlots: readonly number[],
  enemySlots: readonly number[],
  threatState: ThreatMaps,
  goalDistForVip: Uint16Array | null,
): SquadRolePlan {
  const { ai, cs } = work;
  const roles = new Map<number, UnitRole>();
  const breachers = new Set<number>();

  // 1) Classify every actable ally into VIP / SUPPORT / BREACHER / BURST_DPS
  const frontCandidates: { slot: number; tankScore: number; hpRatio: number }[] = [];

  for (const s of ourSlots) {
    const u = ai.units[s];
    if (u.status !== Status.Field) continue;
    if (ctx.isVipSlot(ai, cs, s)) {
      roles.set(s, 'VIP');
      continue;
    }
    const o = ai.officers[u.officer];
    const mhp = Math.max(1, maxHp(o));
    const hpRatio = o.hp / mhp;
    const isBand = o.cls === CLASS_BAND;
    const isSupply = o.cls === CLASS_SUPPLY;
    const atkRange = CLASS_RANGE[o.cls];
    const castable = castableTactics(o, u.mp, ai.learn);
    const hasHealCast = castable.some((tid) => tid >= 21 && (healKind(tid) & 1) !== 0);
    const hasOffCast = castable.some((tid) => tid <= 14);

    if (isBand || isSupply || (o.cls === 15 && hasHealCast && !hasOffCast)) {
      roles.set(s, 'SUPPORT');
      continue;
    }

    // Pure ranged units (archers/crossbowmen/catapults) or low-DEF pure casters default to BURST_DPS
    const isMelee = atkRange === 0 || atkRange === 1;
    const def = defencePower(o, u.morale, ai.items);
    const atk = attackPower(o, u.morale, ai.items);
    if (!isMelee || (o.cls === 15 && hasOffCast)) {
      roles.set(s, hasHealCast && !hasOffCast ? 'SUPPORT' : 'BURST_DPS');
      continue;
    }

    // Melee combatant: rank durability & counter-combat power for BREACHER eligibility
    const isCounter = CLASS_ATTACK_TYPE[o.cls] === 0;
    const tankScore = o.hp * 0.75 + def * 2.6 + atk * 0.65 + (isCounter ? 200 : 0);
    frontCandidates.push({ slot: s, tankScore, hpRatio });
    roles.set(s, 'BURST_DPS');
  }

  frontCandidates.sort((a, b) => {
    const aHealthy = a.hpRatio >= 0.56 ? 1 : 0;
    const bHealthy = b.hpRatio >= 0.56 ? 1 : 0;
    if (aHealthy !== bHealthy) return bHealthy - aHealthy;
    return b.tankScore - a.tankScore;
  });

  // Designate 1-3 breachers depending on squad size and mode (more screens in ESCAPE / large late-game squads)
  const desiredBreachers = policy.escapeMode
    ? Math.min(frontCandidates.length, Math.max(2, Math.ceil(frontCandidates.length * 0.65)))
    : Math.min(frontCandidates.length, ourSlots.length >= 10 ? 3 : ourSlots.length >= 5 ? 2 : 1);

  for (let i = 0; i < desiredBreachers; i++) {
    const c = frontCandidates[i];
    if (c.hpRatio >= 0.42 || i === 0) {
      roles.set(c.slot, 'BREACHER');
      breachers.add(c.slot);
    }
  }

  // Also promote dedicated strategists with heal/confusion when squad has >= 4 units and few supports
  for (const s of ourSlots) {
    if (roles.get(s) !== 'BURST_DPS') continue;
    const u = ai.units[s];
    const o = ai.officers[u.officer];
    if (o.cls === 15) {
      const castable = castableTactics(o, u.mp, ai.learn);
      const hasHeal = castable.some((tid) => tid >= 24 && (healKind(tid) & 1) !== 0);
      const hasOff = castable.some((tid) => tid <= 14);
      if (hasHeal && !hasOff) roles.set(s, 'SUPPORT');
    }
  }

  // 2) Breacher anchor centroid (for SUPPORT close-follow)
  let breacherAnchor: [number, number] | null = null;
  if (breachers.size > 0) {
    let bx = 0;
    let by = 0;
    let cnt = 0;
    for (const bs of breachers) {
      const bu = ai.units[bs];
      if (bu.status === Status.Field) {
        bx += bu.x;
        by += bu.y;
        cnt++;
      }
    }
    if (cnt > 0) breacherAnchor = [Math.round(bx / cnt), Math.round(by / cnt)];
  }

  // 3) VIP pursuers list (for ZOC interception in ESCAPE and bodyguard screening in combat)
  const vipPursuers: number[] = [];
  const lu = ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field ? ai.units[ctx.leaderSlot] : null;
  if (lu) {
    const scoredPursuers: { slot: number; dist: number }[] = [];
    for (const es of enemySlots) {
      const eu = ai.units[es];
      if (eu.status !== Status.Field || (eu.flags & UnitFlag.Confused)) continue;
      const eo = ai.officers[eu.officer];
      const d = manhattan(lu.x, lu.y, eu.x, eu.y);
      const reach = (eu.mode === 2 ? 0 : movePoints(eo, ai.items)) + (CLASS_RANGE[eo.cls] >= 2 ? 2 : 1);
      if (d <= Math.max(7, reach + 2)) {
        scoredPursuers.push({ slot: es, dist: d - (d <= reach ? 3 : 0) });
      }
    }
    scoredPursuers.sort((a, b) => a.dist - b.dist);
    for (const p of scoredPursuers.slice(0, 5)) vipPursuers.push(p.slot);
  }

  // 4) Threat-penalized VIP safe escape corridor map (routes around dense enemy clusters & ambushes)
  let vipSafeEscapeDist: Uint16Array | null = null;
  if (policy.escapeMode && ctx.escapeCoords.length > 0 && lu) {
    const lo = ai.officers[lu.officer];
    const vMt = CLASS_MOVE_TYPE[lo.cls] ?? 0;
    const W = ai.width;
    const H = ai.height;
    const vipExtra = new Uint8Array(W * H);
    for (const idx of ctx.ambushCells) vipExtra[idx] = Math.min(5, vipExtra[idx] + 3);
    for (let i = 0; i < W * H; i++) {
      const cnt = threatState.cellEnemyCount[i];
      if (cnt > 0) vipExtra[i] = Math.min(5, vipExtra[i] + Math.min(3, cnt));
    }
    // Gently penalize enemy-adjacent ZOC tiles so VIP skirts around pursuers without turning away from the exit
    for (const es of enemySlots) {
      const eu = ai.units[es];
      if (eu.status !== Status.Field) continue;
      for (let d = 0; d < 4; d++) {
        const nb = neighbour(ai, eu.x, eu.y, d);
        if (!nb) continue;
        const ni = nb[1] * W + nb[0];
        vipExtra[ni] = Math.min(5, vipExtra[ni] + 2);
      }
    }
    for (const ec of ctx.escapeCells) vipExtra[ec] = 0;
    vipSafeEscapeDist = distanceMapTo(ai, ctx.escapeCoords, vMt, false, vipExtra);
  }

  // 5) Shared primary focus-fire target (focusTargetSlot):
  //    Pick ONE enemy that maximizes coordinated burst deletion (blocks exit in ESCAPE, boss in FINISH,
  //    or closest damaged / frontline gatekeeper reachable by multiple allies).
  let focusTargetSlot = NONE;
  if (enemySlots.length > 0 && !policy.farmMode) {
    let bestFoeScore = -1e9;
    const vipGoalD = lu && goalDistForVip ? goalDistForVip[lu.y * ai.width + lu.x] : 0xffff;
    for (const es of enemySlots) {
      if (policy.protectBoss && es === ctx.bossSlot) continue;
      const eu = ai.units[es];
      if (eu.status !== Status.Field) continue;
      const eo = ai.officers[eu.officer];
      const em = Math.max(1, maxHp(eo));
      const missingRatio = Math.max(0, 1 - eo.hp / em);

      // Count how many allies can realistically threaten this foe this turn
      let alliesInReach = 0;
      let minAllyDist = 99;
      for (const os of ourSlots) {
        if (ctx.isVipSlot(ai, cs, os)) continue;
        const ou = ai.units[os];
        const oo = ai.officers[ou.officer];
        if (oo.cls === CLASS_BAND || oo.cls === CLASS_SUPPLY) continue;
        const d = manhattan(ou.x, ou.y, eu.x, eu.y);
        if (d < minAllyDist) minAllyDist = d;
        const r = movePoints(oo, ai.items) + (CLASS_RANGE[oo.cls] >= 2 ? 2 : 1);
        if (d <= r) alliesInReach++;
      }

      let fs = alliesInReach * 220 + missingRatio * 340 - minAllyDist * 28;
      if (eo.hp <= 600) fs += 180;
      if (eo.cls === CLASS_SUPPLY || eo.cls === CLASS_BAND || eo.cls === 15) fs += 160;
      if (policy.focusBoss && es === ctx.bossSlot) fs += 550;
      if (es === ctx.bossSlot && onRecoveryTerrain(ai, eu.x, eu.y) && enemySlots.length <= 4) fs += 450;
      if (policy.escapeMode && lu) {
        const dVip = manhattan(eu.x, eu.y, lu.x, lu.y);
        const foeGoalD = goalDistForVip ? goalDistForVip[eu.y * ai.width + eu.x] : 0xffff;
        if (dVip <= 5) fs += 380;
        if (foeGoalD <= vipGoalD + 1) fs += 420; // blocking the exit corridor!
      }
      if (fs > bestFoeScore) {
        bestFoeScore = fs;
        focusTargetSlot = es;
      }
    }
  }

  // 6) Generalized breach pull-edge map for BREACHERs:
  //    Prefers single-pull tiles (cellEnemyCount === 1); if none exist on a passive overlapping garrison
  //    (e.g. dense fortress walls/bridges), automatically falls back to cellEnemyCount === 2!
  let breachEdgeDist: Uint16Array | null = null;
  let breachEdgeMaxAttackers = 1;
  if ((policy.baitOneMode || (ctx.nearbyChargingEnemies === 0 && !policy.escapeMode && !policy.kiteMode && !policy.farmMode)) && breachers.size > 0) {
    const primaryBreacher = [...breachers][0];
    const bu = ai.units[primaryBreacher];
    const bMt = CLASS_MOVE_TYPE[ai.officers[bu.officer].cls] ?? 0;
    const edge1: [number, number][] = [];
    const edge2: [number, number][] = [];
    for (let y = 0; y < ai.height; y++) {
      for (let x = 0; x < ai.width; x++) {
        const idx = y * ai.width + x;
        const cnt = threatState.cellEnemyCount[idx];
        if (cnt !== 1 && cnt !== 2) continue;
        if (moveCost(bMt, ai.terrain[idx]) >= 100) continue;
        if (ctx.ambushCells.has(idx) && enemySlots.length >= 2) continue;
        const occ = unitAt(ai, x, y);
        if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
        if (cnt === 1) edge1.push([x, y]);
        else edge2.push([x, y]);
      }
    }
    if (edge1.length > 0) {
      breachEdgeDist = distanceMapTo(ai, edge1, bMt, false);
      breachEdgeMaxAttackers = 1;
    } else if (edge2.length > 0 && ctx.nearbyChargingEnemies === 0) {
      breachEdgeDist = distanceMapTo(ai, edge2, bMt, false);
      breachEdgeMaxAttackers = 2;
    }
  }

  // 7) Recovery-tile boss / gate tiles for clean breacher rotation (prevents weak/wounded units clogging 1-tile gates)
  const bossGateTiles = new Set<number>();
  if (
    !policy.escapeMode &&
    !policy.farmMode &&
    ctx.bossSlot !== NONE &&
    ai.units[ctx.bossSlot]?.status === Status.Field &&
    (enemySlots.length <= 4 || policy.focusBoss)
  ) {
    const bUnit = ai.units[ctx.bossSlot];
    if (onRecoveryTerrain(ai, bUnit.x, bUnit.y)) {
      for (let d = 0; d < 4; d++) {
        const nb = neighbour(ai, bUnit.x, bUnit.y, d);
        if (nb) bossGateTiles.add(nb[1] * ai.width + nb[0]);
      }
    }
  }

  return {
    roles,
    breachers,
    focusTargetSlot,
    breachEdgeDist,
    breachEdgeMaxAttackers,
    vipPursuers,
    vipSafeEscapeDist,
    bossGateTiles,
    breacherAnchor,
  };
}
