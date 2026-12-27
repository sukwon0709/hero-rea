// Tactical policy portfolio and single-turn plan generation (shared across roots & beam continuations).

import { DirectKind, computeReachGrid, executeDirectUnit, type DirectAction } from '../direct';
import { onRecoveryTerrain } from '../engine/battle/ai';
import { healingItemSpec, healUseful, unitLeaves } from '../engine/battle/combat';
import { neighbour, sideOf, terrainAt, unitAt, unitsInRange } from '../engine/battle/hex';
import {
  attackPower,
  castableTactics,
  combatExp,
  defencePower,
  healKind,
  maxHp,
  maxMp,
  movePoints,
  physicalDamage,
  setMorale,
  tacticTerrainOk,
} from '../engine/battle/rules';
import {
  AiMode,
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  Status,
  TACTIC_MP,
  TACTIC_POWER,
  UnitFlag,
  WEATHER_TYPE,
  moveCost,
  terrainDefence,
  type Unit,
} from '../engine/battle/types';
import {
  cellIncomingThreat,
  cloneWorkingState,
  computeEnemyThreatMaps,
  distanceMapTo,
  expectedTacticDamage,
  getActableOurs,
  getAliveEnemies,
  reachableTilesFromGrid,
} from './context';
import { buildSquadRolePlan } from './roles';
import {
  manhattan,
  tdiv,
  type BattleContext,
  type PolicyId,
  type ScoredCandidate,
  type TacticalPolicy,
  type ThreatMaps,
  type WorkingState,
} from './types';

export function makePolicyById(
  id: PolicyId,
  ctx: BattleContext,
  enemyCount: number,
  ourCount: number,
): TacticalPolicy {
  const bossSafeToProtect =
    ctx.allowFarmNow &&
    !ctx.npcThreatensBoss &&
    !ctx.bossActivelyCharging &&
    ctx.bossSlot !== NONE &&
    ctx.remTurns > ctx.finishBuffer + 2 &&
    enemyCount > 1 &&
    ourCount >= 3;

  switch (id) {
    case 'TERRAIN_PHALANX':
      return {
        id: 'TERRAIN_PHALANX',
        phase: 'COMBAT',
        label: '지형방어·각개격파',
        protectBoss: bossSafeToProtect,
        focusBoss: false,
        threatWeight: 0.48,
        crowdPenalty: 1450,
        terrainWeight: 6.2,
        marchWeight: 14,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.46,
      };
    case 'BAIT_ONE':
      return {
        id: 'BAIT_ONE',
        phase: 'COMBAT',
        label: '단독유인·각개격파',
        protectBoss: bossSafeToProtect,
        focusBoss: false,
        threatWeight: 0.45,
        crowdPenalty: 1600,
        terrainWeight: 6.0,
        marchWeight: 26,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: true,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.44,
      };
    case 'ASSAULT':
      return {
        id: 'ASSAULT',
        phase: 'COMBAT',
        label: '교전·집중격파',
        protectBoss: bossSafeToProtect,
        focusBoss: false,
        threatWeight: 0.18,
        crowdPenalty: 700,
        terrainWeight: 2.6,
        marchWeight: 34,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: false,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.42,
      };
    case 'REGROUP_HEAL':
      return {
        id: 'REGROUP_HEAL',
        phase: 'COMBAT',
        label: '재정비·회복후퇴',
        protectBoss: false,
        focusBoss: false,
        threatWeight: 1.25,
        crowdPenalty: 1900,
        terrainWeight: 5.5,
        marchWeight: 0,
        kiteMode: true,
        healShuttleMode: true,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.56,
      };
    case 'BOSS_STRIKE': {
      const urgentBoss = ctx.remTurns <= ctx.finishBuffer + 3 || ctx.bossActivelyCharging;
      return {
        id: 'BOSS_STRIKE',
        phase: 'FINISH',
        label: '마무리·보스집중',
        protectBoss: false,
        focusBoss: true,
        threatWeight: urgentBoss ? 0.06 : 0.22,
        crowdPenalty: urgentBoss ? 180 : 720,
        terrainWeight: urgentBoss ? 1.2 : 2.4,
        marchWeight: urgentBoss ? 165 : 65,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: false,
        farmMode: false,
        escapeMode: false,
        allowRiskyFinish: urgentBoss,
        beanHpThresh: urgentBoss ? 0.36 : 0.46,
      };
    }
    case 'FARM':
      return {
        id: 'FARM',
        phase: 'FARM',
        label: '육성·경험치',
        protectBoss: true,
        focusBoss: false,
        threatWeight: 0.45,
        crowdPenalty: 1000,
        terrainWeight: 2.8,
        marchWeight: 10,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: true,
        escapeMode: false,
        allowRiskyFinish: false,
        beanHpThresh: 0.42,
      };
    case 'ESCAPE':
      return {
        id: 'ESCAPE',
        phase: 'ESCAPE',
        label: '탈출돌파',
        protectBoss: false,
        focusBoss: false,
        threatWeight: 0.55,
        crowdPenalty: 900,
        terrainWeight: 2.2,
        marchWeight: 220,
        kiteMode: false,
        healShuttleMode: false,
        baitOneMode: false,
        avoidBadTrade: true,
        farmMode: false,
        escapeMode: true,
        allowRiskyFinish: false,
        beanHpThresh: 0.56,
      };
  }
}

export function buildPortfolioPolicies(
  ctx: BattleContext,
  enemyCount: number,
  ourCount: number,
): TacticalPolicy[] {
  const policies: TacticalPolicy[] = [
    makePolicyById('TERRAIN_PHALANX', ctx, enemyCount, ourCount),
    makePolicyById('ASSAULT', ctx, enemyCount, ourCount),
    makePolicyById('REGROUP_HEAL', ctx, enemyCount, ourCount),
  ];
  if (enemyCount >= 2 && ourCount >= 2) {
    policies.push(makePolicyById('BAIT_ONE', ctx, enemyCount, ourCount));
  }
  if (ctx.bossSlot !== NONE) {
    policies.push(makePolicyById('BOSS_STRIKE', ctx, enemyCount, ourCount));
  }
  const canFarmNow =
    ctx.allowFarmNow &&
    !ctx.paceTight &&
    ctx.remTurns > ctx.finishBuffer + 1 &&
    ctx.sandbagSlot !== NONE &&
    (enemyCount <= 2 ||
      (enemyCount <= 4 && ctx.nearbyChargingEnemies === 0 && (ctx.hasBandUnit || ctx.hasAreaHealNow || ctx.hasFarmTacticNow)));
  if (canFarmNow) {
    policies.push(makePolicyById('FARM', ctx, enemyCount, ourCount));
  }
  return policies;
}

// ============================================================================
// 4. Clean Parameterized Squad Plan Generator
// ============================================================================

export function generatePolicyPlan(
  srcWork: WorkingState,
  ctx: BattleContext,
  policy: TacticalPolicy,
  sharedBaseThreat?: ThreatMaps,
): { actions: DirectAction[]; expectedExp: number; sandbagSlot: number } {
  const work = cloneWorkingState(srcWork, 12345);
  const { ai, cs, controllable, officerNames } = work;
  const nameOf = (slot: number) => officerNames[ai.units[slot]?.officer] || `부대#${slot}`;

  const ourSlots = getActableOurs(ai, controllable);
  const enemySlots = getAliveEnemies(ai);
  if (ourSlots.length === 0) return { actions: [], expectedExp: 0, sandbagSlot: NONE };

  const sandbagSlot =
    policy.farmMode && ctx.sandbagSlot !== NONE && ai.units[ctx.sandbagSlot]?.status === Status.Field
      ? ctx.sandbagSlot
      : NONE;

  // Build primary navigation goals for this policy
  const primaryGoals: [number, number][] = [];
  if (policy.escapeMode && ctx.escapeCoords.length > 0) {
    primaryGoals.push(...ctx.escapeCoords);
  } else if (policy.focusBoss && ctx.bossSlot !== NONE && ai.units[ctx.bossSlot]?.status === Status.Field) {
    primaryGoals.push([ai.units[ctx.bossSlot].x, ai.units[ctx.bossSlot].y]);
  } else if (enemySlots.length === 0 && ctx.ambushList.length > 0) {
    for (const az of ctx.ambushList) {
      const stepX = Math.max(1, Math.trunc((az.x2 - az.x1 + 1) / 5));
      const stepY = Math.max(1, Math.trunc((az.y2 - az.y1 + 1) / 5));
      for (let y = az.y1; y <= az.y2; y += stepY) {
        for (let x = az.x1; x <= az.x2; x += stepX) {
          primaryGoals.push([x, y]);
        }
      }
      primaryGoals.push([Math.trunc((az.x1 + az.x2) / 2), Math.trunc((az.y1 + az.y2) / 2)]);
    }
  } else {
    const nonProt = enemySlots.filter((s) => s !== sandbagSlot && !(policy.protectBoss && s === ctx.bossSlot));
    const goalSlots = nonProt.length > 0 ? nonProt : enemySlots;
    for (const es of goalSlots) primaryGoals.push([ai.units[es].x, ai.units[es].y]);
  }
  const allEnemyGoals: [number, number][] = enemySlots.map((es) => [ai.units[es].x, ai.units[es].y]);

  let escapeExtraCost: Uint8Array | undefined;
  if (policy.escapeMode) {
    escapeExtraCost = new Uint8Array(ai.width * ai.height);
    for (const idx of ctx.ambushCells) escapeExtraCost[idx] = Math.min(4, escapeExtraCost[idx] + 3);
    for (const es of enemySlots) {
      const eu = ai.units[es];
      if (eu.status !== Status.Field) continue;
      const rad = 2;
      for (let dy = -rad; dy <= rad; dy++) {
        const ey = eu.y + dy;
        if (ey < 0 || ey >= ai.height) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const ex = eu.x + dx;
          if (ex < 0 || ex >= ai.width) continue;
          const md = Math.abs(dx) + Math.abs(dy);
          if (md > rad) continue;
          const idx = ey * ai.width + ex;
          escapeExtraCost[idx] = Math.min(3, escapeExtraCost[idx] + (md <= 1 ? 2 : 1));
        }
      }
    }
    for (const ec of ctx.escapeCells) escapeExtraCost[ec] = 0;
  }

  const goalDistCache = new Map<number, Uint16Array>();
  const anyEnemyDistCache = new Map<number, Uint16Array>();
  const unblockedDistCache = new Map<number, Uint16Array>();
  const getGoalDistForUnit = (unit: Unit): Uint16Array | null => {
    if (primaryGoals.length === 0) return null;
    const mt = CLASS_MOVE_TYPE[ai.officers[unit.officer]?.cls ?? 0] ?? 0;
    const uIdx = unit.y * ai.width + unit.x;
    let map = goalDistCache.get(mt);
    if (!map) {
      map = distanceMapTo(ai, primaryGoals, mt, false, escapeExtraCost);
      goalDistCache.set(mt, map);
    }
    if (map[uIdx] < 0xffff) return map;
    if (!policy.escapeMode && allEnemyGoals.length > 0) {
      let anyMap = anyEnemyDistCache.get(mt);
      if (!anyMap) {
        anyMap = distanceMapTo(ai, allEnemyGoals, mt, false);
        anyEnemyDistCache.set(mt, anyMap);
      }
      if (anyMap[uIdx] < 0xffff) return anyMap;
    }
    let unb = unblockedDistCache.get(mt);
    if (!unb) {
      unb = distanceMapTo(ai, primaryGoals, mt, true);
      unblockedDistCache.set(mt, unb);
    }
    return unb;
  };

  // Band & caster tracking for `+` cross MP loop
  const bandSlots = new Set<number>(ourSlots.filter((s) => ai.officers[ai.units[s].officer].cls === CLASS_BAND));
  const casterSlots = new Set<number>(
    ourSlots.filter((s) => {
      const o = ai.officers[ai.units[s].officer];
      if (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY) return true;
      return castableTactics(o, maxMp(o), ai.learn).some((t) => t >= 15 || t <= 14);
    }),
  );

  // Surgical BAIT_ONE single-puller: 1 durable non-VIP tank or nearby winning duelist steps onto
  // cellEnemyCount===1 while ALL other allies stage at cellEnemyCount===0 right behind to 1-turn-kill!
  let baitSlot = NONE;
  let baitEdgeDist: Uint16Array | null = null;
  const initThreat = sharedBaseThreat ?? computeEnemyThreatMaps(ai, enemySlots);
  if (policy.baitOneMode) {
    const combatNonVip = ourSlots
      .filter((s) => {
        if (ctx.isVipSlot(ai, cs, s)) return false;
        const o = ai.officers[ai.units[s].officer];
        return o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY;
      })
      .sort((a, b) => {
        const ua = ai.units[a];
        const ub = ai.units[b];
        const oa = ai.officers[ua.officer];
        const ob = ai.officers[ub.officer];
        const aDuel = ctx.activeDuels.some(
          (d) =>
            d.allySlot === a &&
            !d.endsBattle &&
            d.givesDuelExp &&
            ai.units[d.enemySlot]?.status === Status.Field &&
            manhattan(ua.x, ua.y, ai.units[d.enemySlot].x, ai.units[d.enemySlot].y) <= movePoints(oa, ai.items) + 4,
        );
        const bDuel = ctx.activeDuels.some(
          (d) =>
            d.allySlot === b &&
            !d.endsBattle &&
            d.givesDuelExp &&
            ai.units[d.enemySlot]?.status === Status.Field &&
            manhattan(ub.x, ub.y, ai.units[d.enemySlot].x, ai.units[d.enemySlot].y) <= movePoints(ob, ai.items) + 4,
        );
        if (aDuel !== bDuel) return aDuel ? -1 : 1;
        const aScore = oa.hp * 0.7 + defencePower(oa, ua.morale, ai.items) * 2.5 + (CLASS_ATTACK_TYPE[oa.cls] === 0 ? 180 : 0);
        const bScore = ob.hp * 0.7 + defencePower(ob, ub.morale, ai.items) * 2.5 + (CLASS_ATTACK_TYPE[ob.cls] === 0 ? 180 : 0);
        return bScore - aScore;
      });
    const healthyBait = combatNonVip.filter((s) => {
      const o = ai.officers[ai.units[s].officer];
      return o.hp * 100 >= maxHp(o) * 52;
    });
    baitSlot = (healthyBait[0] ?? combatNonVip[0]) ?? NONE;
    if (baitSlot !== NONE) {
      const bu = ai.units[baitSlot];
      const bMt = CLASS_MOVE_TYPE[ai.officers[bu.officer].cls] ?? 0;
      const singlePullCoords: [number, number][] = [];
      for (let y = 0; y < ai.height; y++) {
        for (let x = 0; x < ai.width; x++) {
          const idx = y * ai.width + x;
          if (initThreat.cellEnemyCount[idx] !== 1) continue;
          if (moveCost(bMt, ai.terrain[idx]) >= 100) continue;
          if (ctx.ambushCells.has(idx) && enemySlots.length >= 2) continue;
          const occ = unitAt(ai, x, y);
          if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
          singlePullCoords.push([x, y]);
        }
      }
      if (singlePullCoords.length > 0) {
        baitEdgeDist = distanceMapTo(ai, singlePullCoords, bMt, false);
      }
    }
  }

  // Farm tank slot (takes 1 controlled scratch when everyone is 100% HP/morale in FARM)
  let farmTankSlot = NONE;
  let squadNeedsFarmScratch = false;
  const sandbagDistCache = new Map<number, Uint16Array>();
  const getSandbagDist = (unit: Unit): Uint16Array | null => {
    if (sandbagSlot === NONE || ai.units[sandbagSlot].status !== Status.Field) return null;
    const mt = CLASS_MOVE_TYPE[ai.officers[unit.officer]?.cls ?? 0] ?? 0;
    let m = sandbagDistCache.get(mt);
    if (!m) {
      const su = ai.units[sandbagSlot];
      m = distanceMapTo(ai, [[su.x, su.y]], mt, false);
      sandbagDistCache.set(mt, m);
    }
    return m;
  };
  if (policy.farmMode && sandbagSlot !== NONE && (ctx.hasBandUnit || ctx.hasHealTactic)) {
    const anyHurt = ourSlots.some((s) => {
      const u = ai.units[s];
      const o = ai.officers[u.officer];
      return o.hp < maxHp(o) || u.morale < 98;
    });
    squadNeedsFarmScratch = !anyHurt;
    const tankCands = ourSlots
      .filter((s) => {
        if (ctx.isVipSlot(ai, cs, s)) return false;
        const o = ai.officers[ai.units[s].officer];
        return o.cls !== CLASS_BAND && o.hp >= 480;
      })
      .sort((a, b) => {
        const oa = ai.officers[ai.units[a].officer];
        const ob = ai.officers[ai.units[b].officer];
        const aNoC = CLASS_ATTACK_TYPE[oa.cls] !== 0 ? 1 : 0;
        const bNoC = CLASS_ATTACK_TYPE[ob.cls] !== 0 ? 1 : 0;
        return bNoC - aNoC || ob.hp - oa.hp;
      });
    farmTankSlot = tankCands[0] ?? NONE;
  }

  // Compute local VIP combat escort centroid
  const getVipEscort = (vipUnit: Unit, vipGoalDist: Uint16Array | null) => {
    const nonVip = ourSlots
      .filter((s) => !ctx.isVipSlot(ai, cs, s) && ai.units[s].status === Status.Field)
      .filter((s) => {
        const c = ai.officers[ai.units[s].officer].cls;
        return c !== CLASS_BAND && c !== CLASS_SUPPLY;
      })
      .map((s) => {
        const au = ai.units[s];
        const ao = ai.officers[au.officer];
        return { au, healthy: ao.hp >= maxHp(ao) * 0.45, d: manhattan(vipUnit.x, vipUnit.y, au.x, au.y) };
      })
      .sort((a, b) => (a.healthy !== b.healthy ? (a.healthy ? -1 : 1) : a.d - b.d));
    const group = nonVip.filter((x) => x.d <= 8).slice(0, 3);
    const chosen = group.length > 0 ? group : nonVip.slice(0, 2);
    if (chosen.length === 0) return null;
    let sx = 0;
    let sy = 0;
    let frontDist = 999;
    for (const g of chosen) {
      sx += g.au.x;
      sy += g.au.y;
      if (vipGoalDist) {
        const gd = vipGoalDist[g.au.y * ai.width + g.au.x];
        if (gd < frontDist) frontDist = gd;
      }
    }
    const cxRaw = sx / chosen.length;
    const cyRaw = sy / chosen.length;
    let cx = Math.round(cxRaw);
    let cy = Math.round(cyRaw);
    // Offset VIP anchor 2 tiles BEHIND our frontline (away from the nearest enemy cluster), never in the melee centroid!
    const nearFoes = getAliveEnemies(ai)
      .map((es) => ({ eu: ai.units[es], d: manhattan(cx, cy, ai.units[es].x, ai.units[es].y) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 4);
    if (nearFoes.length > 0 && nearFoes[0].d <= 9) {
      let ex = 0;
      let ey = 0;
      for (const nf of nearFoes) {
        ex += nf.eu.x;
        ey += nf.eu.y;
      }
      ex /= nearFoes.length;
      ey /= nearFoes.length;
      const dx = cxRaw - ex;
      const dy = cyRaw - ey;
      const len = Math.hypot(dx, dy);
      if (len > 0.25) {
        cx = Math.max(1, Math.min(ai.width - 2, Math.round(cxRaw + (dx / len) * 2.2)));
        cy = Math.max(1, Math.min(ai.height - 2, Math.round(cyRaw + (dy / len) * 2.2)));
      }
    }
    return { cx, cy, frontDist, allWounded: chosen.every((g) => !g.healthy) };
  };

  const plannedActions: DirectAction[] = [];
  const actedSlots = new Set<number>();
  let totalExpectedExp = 0;
  let threatState = initThreat;
  const reachGridCache = new Map<number, Uint8Array>();
  const getReachTiles = (slot: number): [number, number][] => {
    let grid = reachGridCache.get(slot);
    if (!grid) {
      grid = computeReachGrid(ai, slot);
      reachGridCache.set(slot, grid);
    }
    return reachableTilesFromGrid(ai, slot, grid);
  };
  const remainingUnacted = () => ourSlots.filter((s) => !actedSlots.has(s) && ai.units[s].status === Status.Field);

  const escapeRolePlan = policy.escapeMode
    ? buildSquadRolePlan(
        work,
        ctx,
        policy,
        ourSlots,
        enemySlots,
        threatState,
        ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field
          ? getGoalDistForUnit(ai.units[ctx.leaderSlot])
          : null,
      )
    : null;
  const switchDistCache = new Map<string, Uint16Array>();
  const getSwitchDist = (unit: Unit, sx: number, sy: number): Uint16Array => {
    const mt = CLASS_MOVE_TYPE[ai.officers[unit.officer]?.cls ?? 0] ?? 0;
    const key = `${mt}:${sx},${sy}`;
    let m = switchDistCache.get(key);
    if (!m) {
      m = distanceMapTo(ai, [[sx, sy]], mt, false);
      switchDistCache.set(key, m);
    }
    return m;
  };

  const triggersEarlyEscape = (slot: number, x: number, y: number): boolean => {
    if (policy.escapeMode || !ctx.hasMultipleVictory) return false;
    return ctx.canUnitTriggerExit(ai, cs, slot) && ctx.escapeCells.has(y * ai.width + x);
  };

  const triggersDeferredEndingDuel = (slot: number, x: number, y: number, aliveEnemyCount: number): boolean => {
    if (policy.focusBoss || ctx.activeDuels.length === 0) return false;
    const oid = cs.officerIds?.[ai.units[slot].officer] ?? -1;
    for (const d of ctx.activeDuels) {
      const eu = ai.units[d.enemySlot];
      if (eu.status !== Status.Field) continue;
      if (!d.endsBattle) continue;
      const stillFarming = policy.farmMode && ctx.remTurns > ctx.finishBuffer + 1;
      if (d.priority && !stillFarming) continue;
      const shouldDefer = stillFarming || (policy.protectBoss && aliveEnemyCount > 1);
      if (!shouldDefer) continue;
      const aOid = cs.officerIds?.[ai.units[d.allySlot].officer] ?? -1;
      if (oid === aOid && manhattan(x, y, eu.x, eu.y) === 1) return true;
    }
    return false;
  };

  const maxSteps = ourSlots.length;
  for (let step = 0; step < maxSteps; step++) {
    const unacted = remainingUnacted();
    if (unacted.length === 0) break;
    const aliveEnemies = getAliveEnemies(ai);

    // Combat squad centroid (non-Band/non-Supply) so mobile support packs follow the frontline instead of freezing at spawn
    let combatAnchorX = 0;
    let combatAnchorY = 0;
    let combatAnchorCnt = 0;
    for (const s of ourSlots) {
      const au = ai.units[s];
      if (au.status !== Status.Field) continue;
      const ao = ai.officers[au.officer];
      if (ao.cls === CLASS_BAND || ao.cls === CLASS_SUPPLY) continue;
      const w = ctx.isVipSlot(ai, cs, s) ? 2 : 1;
      combatAnchorX += au.x * w;
      combatAnchorY += au.y * w;
      combatAnchorCnt += w;
    }
    const combatAnchor =
      combatAnchorCnt > 0
        ? { x: Math.round(combatAnchorX / combatAnchorCnt), y: Math.round(combatAnchorY / combatAnchorCnt) }
        : null;

    // Precompute ally healing needs once per step
    const allyNeedsHeal = new Map<number, { missingHp: number; hpRatio: number; confused: boolean; inDanger: boolean }>();
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const au = ai.units[s];
      if (au.status !== Status.Field) continue;
      const ao = ai.officers[au.officer];
      const mhp = maxHp(ao);
      const thr = cellIncomingThreat(ai, au, ao, au.x, au.y, threatState.enemyReach, undefined, threatState.cellEnemyCount);
      allyNeedsHeal.set(s, {
        missingHp: Math.max(0, mhp - ao.hp),
        hpRatio: mhp > 0 ? ao.hp / mhp : 1,
        confused: (au.flags & UnitFlag.Confused) !== 0,
        inDanger: thr.totalDmg >= ao.hp * (ctx.isVipSlot(ai, cs, s) ? 0.62 : 0.85),
      });
    }

    let chosenBest: ScoredCandidate | null = null;
    let chosenPriority = -1e9;

    for (const slot of unacted) {
      const u = ai.units[slot];
      const o = ai.officers[u.officer];
      const wExp = ctx.expWeights.get(slot) ?? 1.0;
      const vip = ctx.isVipSlot(ai, cs, slot);
      const canTriggerExit = ctx.canUnitTriggerExit(ai, cs, slot);
      const isSoloVip = vip && unacted.length === 1 && ourSlots.length === 1;
      const tiles = getReachTiles(slot);
      const castable = castableTactics(o, u.mp, ai.learn);
      const atkRange = CLASS_RANGE[o.cls];
      const atk = attackPower(o, u.morale, ai.items);
      const isBand = o.cls === CLASS_BAND;
      const isSupply = o.cls === CLASS_SUPPLY;
      const isSupportCaster = isBand || isSupply || o.cls === 15;
      const isCounterClass = CLASS_ATTACK_TYPE[o.cls] === 0;
      const hpRatio = maxHp(o) > 0 ? o.hp / maxHp(o) : 1;
      const unitGoalDist =
        vip && policy.escapeMode && !ctx.anyAllyExit && escapeRolePlan?.vipSafeEscapeDist
          ? escapeRolePlan.vipSafeEscapeDist
          : getGoalDistForUnit(u);
      const supportLaggingBehind =
        (isBand || isSupply) &&
        bandSlots.size > 0 &&
        !policy.farmMode &&
        !policy.escapeMode &&
        combatAnchor !== null &&
        manhattan(u.x, u.y, combatAnchor.x, combatAnchor.y) > 5;
      const myDistGoal = unitGoalDist ? unitGoalDist[u.y * ai.width + u.x] : 0;
      const vipEscort = vip && !policy.escapeMode ? getVipEscort(u, unitGoalDist) : null;
      const sandbagDist = policy.farmMode ? getSandbagDist(u) : null;
      const myDistSb = sandbagDist ? sandbagDist[u.y * ai.width + u.x] : 0xffff;

      // Nearest enemy distance from current tile (for KITE / REGROUP_HEAL withdrawal gradient)
      let curNearestEnemy = 999;
      if (policy.kiteMode && aliveEnemies.length > 0) {
        for (const es of aliveEnemies) {
          const d = manhattan(u.x, u.y, ai.units[es].x, ai.units[es].y);
          if (d < curNearestEnemy) curNearestEnemy = d;
        }
      }

      // Safe recovery tile map: in REGROUP_HEAL (healShuttleMode), shuttle battered units across the ENTIRE map!
      const hasOwnHpItem = o.items.some((id) => {
        const h = healingItemSpec(id);
        return Boolean(h && !h.area && (h.kind & 1) !== 0);
      });
      const wantRecTile =
        !policy.escapeMode &&
        ctx.allRecCoords.length > 0 &&
        (policy.healShuttleMode
          ? hpRatio < 0.80
          : !policy.focusBoss && !hasOwnHpItem && !ctx.hasHealTactic && hpRatio < 0.62);
      let recDistMap: Uint16Array | null = null;
      let myRecDist = 0xffff;
      if (wantRecTile) {
        const safeRec = ctx.allRecCoords.filter(([rx, ry]) => {
          const idx = ry * ai.width + rx;
          const occ = unitAt(ai, rx, ry);
          return threatState.cellEnemyCount[idx] === 0 && (occ === NONE || occ === slot);
        });
        if (safeRec.length > 0) {
          recDistMap = distanceMapTo(ai, safeRec, u, false);
          myRecDist = recDistMap[u.y * ai.width + u.x];
        }
      }

      // Desired duel for this unit
      const desiredDuel = ctx.activeDuels.find((d) => {
        if (d.allySlot !== slot) return false;
        const eu = ai.units[d.enemySlot];
        if (eu.status !== Status.Field) return false;
        if (d.priority) return !(d.endsBattle && policy.farmMode && ctx.remTurns > ctx.finishBuffer + 1);
        if (d.endsBattle) return policy.focusBoss || aliveEnemies.length <= 1;
        return d.givesDuelExp;
      });

      const reservedForDuel = (es: number): boolean => {
        if (ctx.remTurns <= 2) return false;
        return ctx.activeDuels.some((d) => {
          if (d.enemySlot !== es || (!d.givesDuelExp && !d.isDefect && !d.isMapUnlock) || d.allySlot === slot) return false;
          if (policy.focusBoss && !d.isDefect && !d.isMapUnlock && ctx.remTurns <= 3) return false;
          const au = ai.units[d.allySlot];
          const maxD = d.isMapUnlock ? 999 : d.isDefect ? 16 : 7;
          return au.status === Status.Field && !(au.flags & UnitFlag.Confused) && manhattan(au.x, au.y, ai.units[es].x, ai.units[es].y) <= maxD;
        });
      };

      const betterFinisherExists = (es: number, targetHp?: number): boolean => {
        if (policy.focusBoss) return false;
        const eu = ai.units[es];
        const eo = ai.officers[eu.officer];
        const needHp = targetHp ?? eo.hp;
        const myKillExp = combatExp(true, o.level, eo.level, true, es) * wExp;
        const eTerr = terrainAt(ai, eu.x, eu.y);
        const eDef = defencePower(eo, eu.morale, ai.items);
        for (const other of unacted) {
          if (other === slot) continue;
          const ou = ai.units[other];
          const oo = ai.officers[ou.officer];
          const oRange = CLASS_RANGE[oo.cls];
          if (oRange === NONE || oo.cls === CLASS_BAND || oo.cls === CLASS_SUPPLY) continue;
          const oW = ctx.expWeights.get(other) ?? 1.0;
          if (combatExp(true, oo.level, eo.level, true, es) * oW <= myKillExp + 6) continue;
          if (manhattan(ou.x, ou.y, eu.x, eu.y) > movePoints(oo, ai.items) + (oRange >= 2 ? 2 : 1)) continue;
          const oDmg = physicalDamage({
            attack: attackPower(oo, ou.morale, ai.items),
            defence: eDef,
            attackerClass: oo.cls,
            defenderClass: eo.cls,
            defenderTerrain: eTerr,
            defenderHp: needHp,
            counter: false,
          });
          if (oDmg >= needHp * 0.85) return true;
        }
        return false;
      };

      const myOfficer = cs.officerIds?.[u.officer] ?? u.officer;
      const myTreasure = ctx.treasures.find((tr) => {
        if (tr.whoOfficer !== null && myOfficer !== tr.whoOfficer) return false;
        return tr.isSwitch || unitAt(ai, tr.x, tr.y) === NONE || (u.x === tr.x && u.y === tr.y);
      });

      // Band `+` cross MP loop positioning bonus
      const bandBonusAt = (x: number, y: number): number => {
        if (policy.escapeMode || (policy.focusBoss && !isBand && !isSupply)) return 0;
        const mul = policy.farmMode ? 2.0 : isSupportCaster ? 1.0 : 0.3;
        let b = 0;
        if (isBand) {
          let adjCasters = 0;
          let adjBand = false;
          for (let d = 0; d < 4; d++) {
            const n = neighbour(ai, x, y, d);
            if (!n) continue;
            const v = unitAt(ai, n[0], n[1]);
            if (v !== NONE && v !== slot && v < PLAYER_SLOTS && casterSlots.has(v)) {
              adjCasters++;
              const vu = ai.units[v];
              const vo = ai.officers[vu.officer];
              const mpMissing = Math.max(0, maxMp(vo) - vu.mp);
              if (vo.cls === CLASS_BAND) {
                adjBand = true;
                b += 260;
              } else if (vo.cls === CLASS_SUPPLY || vo.cls === 15) {
                b += mpMissing > 0 ? 220 : 160;
              } else {
                b += mpMissing > 0 ? 110 : 55;
              }
            }
          }
          if (adjCasters >= 2) b += adjCasters * 45;
          if (!adjBand && bandSlots.size >= 2) {
            let bestGain = 0;
            for (const bsSlot of bandSlots) {
              if (bsSlot === slot) continue;
              const bu = ai.units[bsSlot];
              if (bu.status !== Status.Field) continue;
              const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
              const dNow = manhattan(x, y, bu.x, bu.y);
              if (dNow < dPrev && dNow >= 1) bestGain = Math.max(bestGain, (dPrev - dNow) * 95);
            }
            b += bestGain;
          } else if (adjCasters < 2) {
            let bestGain = 0;
            for (const csSlot of casterSlots) {
              if (csSlot === slot) continue;
              const cu = ai.units[csSlot];
              if (cu.status !== Status.Field) continue;
              const co = ai.officers[cu.officer];
              const prio = co.cls === CLASS_SUPPLY || co.cls === 15 ? 72 : 34;
              const dPrev = manhattan(u.x, u.y, cu.x, cu.y);
              const dNow = manhattan(x, y, cu.x, cu.y);
              if (dNow < dPrev && dNow >= 1) bestGain = Math.max(bestGain, (dPrev - dNow) * prio);
            }
            b += bestGain;
          }
        } else if (casterSlots.has(slot) && bandSlots.size > 0) {
          const mpMissing = Math.max(0, maxMp(o) - u.mp);
          const lowMp = u.mp < maxMp(o) * 0.72;
          let adjBand = false;
          let minPrev = 999;
          let minNow = 999;
          for (const bsSlot of bandSlots) {
            if (bsSlot === slot) continue;
            const bu = ai.units[bsSlot];
            if (bu.status !== Status.Field) continue;
            const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
            const dNow = manhattan(x, y, bu.x, bu.y);
            if (dNow === 1) {
              adjBand = true;
              if (isSupply) b += mpMissing > 0 ? 340 : 250;
              else if (o.cls === 15) b += lowMp ? 320 : 180;
              else if (policy.farmMode) b += mpMissing > 0 ? 190 : 140;
              else b += mpMissing > 0 ? 95 : 42;
            }
            if (dPrev < minPrev) minPrev = dPrev;
            if (dNow < minNow) minNow = dNow;
          }
          if (!adjBand && (policy.farmMode || isSupply || (o.cls === 15 && lowMp) || mpMissing >= 12) && minNow < minPrev) {
            b += (minPrev - minNow) * (isSupply ? 92 : o.cls === 15 ? 75 : policy.farmMode ? 68 : 22);
          }
        }
        return Math.round(b * mul);
      };

      const isBaiter = policy.baitOneMode && slot === baitSlot;
      const myBaitDist = isBaiter && baitEdgeDist ? baitEdgeDist[u.y * ai.width + u.x] : 0xffff;
      const leaderForZoc =
        policy.escapeMode && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field
          ? ai.units[ctx.leaderSlot]
          : null;
      const candidates: ScoredCandidate[] = [];

      for (const [tx, ty] of tiles) {
        if (triggersEarlyEscape(slot, tx, ty)) continue;
        if (triggersDeferredEndingDuel(slot, tx, ty, aliveEnemies.length)) continue;

        const tidx = ty * ai.width + tx;
        const tDef = terrainDefence(ai.terrain[tidx]);
        const isRecTile = onRecoveryTerrain(ai, tx, ty);
        const thr = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, undefined, threatState.cellEnemyCount);

        let isZocIntercept = false;
        if (
          policy.escapeMode &&
          !vip &&
          !ctx.anyAllyExit &&
          leaderForZoc &&
          escapeRolePlan &&
          escapeRolePlan.vipPursuers.length > 0 &&
          manhattan(tx, ty, leaderForZoc.x, leaderForZoc.y) <= 5
        ) {
          for (const ps of escapeRolePlan.vipPursuers) {
            const pu = ai.units[ps];
            if (pu.status !== Status.Field) continue;
            const dMe = manhattan(tx, ty, pu.x, pu.y);
            if (dMe === 1 && dMe < manhattan(leaderForZoc.x, leaderForZoc.y, pu.x, pu.y)) {
              isZocIntercept = true;
              break;
            }
          }
        }

        const effThreat = thr.totalDmg * (vip ? 1.25 : 1.0) * (thr.attackers >= 2 ? 1.1 : 1.0);
        const lethalRatio = vip
          ? policy.escapeMode
            ? hpRatio < 0.50
              ? 0.65
              : 0.85
            : hpRatio < 0.65
              ? 0.50
              : 0.60
          : policy.allowRiskyFinish
            ? 1.15
            : 0.92;
        const safeAfterHit = o.hp - effThreat;
        const vipSingleMult = policy.escapeMode ? 1.20 : 1.75;
        const isLethalTile =
          effThreat >= o.hp * lethalRatio ||
          (vip && thr.maxSingleHit * vipSingleMult >= o.hp) ||
          (vip && u.morale < 35 && (thr.attackers > 0 || thr.hasControlTactic));

        let posScore = 0;
        let lethalPen = 0;
        let vipThreatPen = 0;
        if (isLethalTile) {
          lethalPen = vip
            ? 14000 + effThreat * 4
            : policy.escapeMode && isZocIntercept
              ? Math.round((4500 + effThreat * 2) * 0.15)
              : policy.allowRiskyFinish
                ? 380 + effThreat * 0.4
                : 4500 + effThreat * 2;
          posScore -= lethalPen;
        } else {
          if (vip && thr.hasControlTactic) posScore -= hpRatio < 0.6 ? 1500 : 650;
          if (vip && thr.attackers >= 2) {
            vipThreatPen = policy.escapeMode ? 900 + (thr.attackers - 2) * 450 : 2400 + (thr.attackers - 2) * 900;
            posScore -= vipThreatPen;
          } else if (vip && thr.attackers >= 1 && ourSlots.length >= 3 && !policy.escapeMode) {
            vipThreatPen = 1150;
            posScore -= vipThreatPen;
          }

          if (thr.totalDmg > 0) {
            const dmgMul = vip ? (policy.escapeMode ? 0.35 : 0.65) : isBand || isSupply ? 0.45 : isBaiter ? 0.12 : policy.threatWeight;
            posScore -= thr.totalDmg * dmgMul;
            if (!vip && thr.attackers >= 2) {
              const extraAtk = thr.attackers - 1;
              posScore -= extraAtk * (isBaiter ? 1900 : policy.crowdPenalty);
            }
            if (u.morale < (vip ? 46 : 34)) posScore -= (vip ? 55 : 22) * (46 - u.morale);
            // Controlled scratch for farm tank
            if (policy.farmMode && slot === farmTankSlot && squadNeedsFarmScratch && thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.42) {
              posScore += 520;
            }
            // Surgical BAIT_ONE: baiter pulls EXACTLY 1 enemy onto high-def/recovery tile; everyone else stays at 0 threat!
            if (isBaiter) {
              if (thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.45) {
                posScore += 920 + tDef * 8 + (isRecTile ? 300 : 0);
              }
            } else if (policy.baitOneMode) {
              posScore -= 2400 + thr.totalDmg * 0.8;
            } else if (!policy.kiteMode && isCounterClass && thr.attackers === 1 && safeAfterHit >= maxHp(o) * 0.48) {
              posScore += 55 + tDef * 2.0;
            }
          } else {
            if (vip && aliveEnemies.length >= 2 && !policy.escapeMode) posScore += 360;
            if (policy.kiteMode) posScore += 280;
            if (policy.baitOneMode && !isBaiter) posScore += 460;
            if (!policy.focusBoss && hpRatio < (vip ? 0.68 : 0.45)) posScore += 240;
          }
        }

        if (isZocIntercept && policy.escapeMode) {
          posScore += 1450;
        }

        // Surgical BAIT_ONE geometry: baiter marches toward single-pull edge; squad stages 2-3 tiles behind baiter!
        if (policy.baitOneMode && baitSlot !== NONE && ai.units[baitSlot]?.status === Status.Field) {
          if (isBaiter && thr.attackers === 0 && baitEdgeDist && myBaitDist < 0xffff && baitEdgeDist[tidx] < 0xffff) {
            posScore += (myBaitDist - baitEdgeDist[tidx]) * 115;
          } else if (!isBaiter && thr.attackers === 0) {
            const bu = ai.units[baitSlot];
            const dPrev = manhattan(u.x, u.y, bu.x, bu.y);
            const dNow = manhattan(tx, ty, bu.x, bu.y);
            if (dNow >= 2 && dNow <= 3) posScore += 220;
            else if (dNow === 1) posScore += 80;
            else if (dNow < dPrev) posScore += (dPrev - dNow) * 75;
          }
        }

        // Terrain defense & recovery tiles
        posScore += tDef * (thr.attackers > 0 ? policy.terrainWeight : policy.terrainWeight * 0.4);
        if (isRecTile && (hpRatio < 0.9 || u.morale < 75)) posScore += hpRatio < 0.6 ? 380 : 160;

        // Ambush avoidance & officer-specific ambush/switch/exit non-blocking
        const matchesZeroEnemyAmbush =
          aliveEnemies.length === 0 &&
          ctx.ambushList.some((az) => az.officer == null || az.officer === 0x400 || myOfficer === az.officer);
        const blocksZeroEnemyAmbush =
          aliveEnemies.length === 0 && ctx.ambushList.length > 0 && !matchesZeroEnemyAmbush;
        if (aliveEnemies.length === 0 && ctx.ambushList.length > 0) {
          for (const az of ctx.ambushList) {
            const dx = tx < az.x1 ? az.x1 - tx : tx > az.x2 ? tx - az.x2 : 0;
            const dy = ty < az.y1 ? az.y1 - ty : ty > az.y2 ? ty - az.y2 : 0;
            const dBox = dx + dy;
            if (dBox === 0) {
              const matches = az.officer == null || az.officer === 0x400 || myOfficer === az.officer;
              posScore += matches ? 6000 : -6000;
            } else if (blocksZeroEnemyAmbush && dBox <= 2) {
              posScore -= dBox === 1 ? 2200 : 1200;
            }
          }
        } else if (ctx.ambushCells.has(tidx) && aliveEnemies.length >= 2 && !policy.focusBoss) {
          const activeWave = ctx.nearbyChargingEnemies >= 1;
          posScore -= policy.escapeMode ? (vip ? 60 : 2400) : vip ? 2800 : activeWave ? 1800 : 320;
        }
        if (!canTriggerExit && ctx.escapeCells.has(tidx)) posScore -= 6000;
        if (
          ctx.treasures.some(
            (tr) => tr.isSwitch && tr.whoOfficer !== null && tr.whoOfficer !== myOfficer && tr.x === tx && tr.y === ty,
          )
        ) {
          posScore -= 4500;
        }

        // VIP dead-end pocket avoidance (<= 1 passable exit)
        if (vip && aliveEnemies.length >= 2 && !(policy.escapeMode && ctx.escapeCells.has(tidx))) {
          const vMt = CLASS_MOVE_TYPE[o.cls] ?? 0;
          let exits = 0;
          for (let d = 0; d < 4; d++) {
            const nb = neighbour(ai, tx, ty, d);
            if (!nb) continue;
            if (moveCost(vMt, ai.terrain[nb[1] * ai.width + nb[0]]) >= 100) continue;
            const occ = unitAt(ai, nb[0], nb[1]);
            if (occ >= PLAYER_SLOTS && occ !== NONE) continue;
            exits++;
          }
          if (exits <= 1) posScore -= 520;
        }

        // Squad cohesion (tight phalanx prevents squad splitting into isolated halves!)
        let nearAllies = 0;
        if (!policy.escapeMode && aliveEnemies.length >= 2) {
          for (const os of ourSlots) {
            if (os === slot) continue;
            const ou = ai.units[os];
            if (ou.status === Status.Field && manhattan(tx, ty, ou.x, ou.y) <= 3) nearAllies++;
          }
          const cohW = policy.healShuttleMode || policy.kiteMode ? 115 : policy.id === 'TERRAIN_PHALANX' ? 75 : 34;
          posScore += Math.min(3, nearAllies) * cohW;
        }

        // Map-edge anti-pinning guard (never back ourselves into a non-exit map boundary wall with enemies nearby!)
        if (
          !isRecTile &&
          !ctx.escapeCells.has(tidx) &&
          aliveEnemies.length >= 2 &&
          (tx <= 0 || tx >= ai.width - 1 || ty <= 0 || ty >= ai.height - 1)
        ) {
          posScore -= vip ? (policy.escapeMode ? 780 : 620) : 320;
        }

        // Band `+` cross bonus (scaled down if lagging >5 tiles behind combat frontline without advancing!)
        if (supportLaggingBehind && combatAnchor) {
          const dFrontPrev = manhattan(u.x, u.y, combatAnchor.x, combatAnchor.y);
          const dFrontNow = manhattan(tx, ty, combatAnchor.x, combatAnchor.y);
          posScore += (dFrontPrev - dFrontNow) * 145;
          posScore += Math.round(bandBonusAt(tx, ty) * (dFrontNow < dFrontPrev ? 0.85 : 0.2));
        } else {
          posScore += bandBonusAt(tx, ty);
        }

        // REGROUP_HEAL cohesive withdrawal & full-map recovery-village shuttle (never scatter radially!)
        if (policy.kiteMode && aliveEnemies.length > 0 && (nearAllies >= 1 || ourSlots.length <= 2)) {
          let minE = 999;
          for (const es of aliveEnemies) {
            const d = manhattan(tx, ty, ai.units[es].x, ai.units[es].y);
            if (d < minE) minE = d;
          }
          if (minE > curNearestEnemy && curNearestEnemy <= 5) {
            posScore += Math.min(3, minE - curNearestEnemy) * (vip ? 65 : 35);
          }
        }
        const recMaxDist = policy.healShuttleMode ? 0xfffe : 10;
        if (wantRecTile && recDistMap && thr.totalDmg === 0 && myRecDist <= recMaxDist && recDistMap[tidx] < 0xffff) {
          const recStepW = policy.healShuttleMode ? 115 : 65;
          posScore += (myRecDist - recDistMap[tidx]) * recStepW;
          if (isRecTile) posScore += policy.healShuttleMode ? 580 : 320;
        }

        // FARM positioning (sandbag proximity & avoiding accidental counter-kill on fragile sandbag)
        if (policy.farmMode && sandbagSlot !== NONE && ai.units[sandbagSlot].status === Status.Field) {
          const su = ai.units[sandbagSlot];
          const so = ai.officers[su.officer];
          const sbOnRec = onRecoveryTerrain(ai, su.x, su.y);
          if (isCounterClass && manhattan(tx, ty, su.x, su.y) === 1) {
            const ourCounter = physicalDamage({
              attack: atk,
              defence: defencePower(so, su.morale, ai.items),
              attackerClass: o.cls,
              defenderClass: so.cls,
              defenderTerrain: terrainAt(ai, su.x, su.y),
              defenderHp: so.hp,
              counter: true,
            });
            if (Math.ceil(ourCounter * 1.5) >= so.hp * (sbOnRec ? 0.85 : 0.55)) posScore -= 1800;
          }
          if (sandbagDist && myDistSb < 0xffff && sandbagDist[tidx] < 0xffff) {
            const sbProg = myDistSb - sandbagDist[tidx];
            const dSb = manhattan(tx, ty, su.x, su.y);
            if (slot === farmTankSlot && squadNeedsFarmScratch && safeAfterHit >= maxHp(o) * 0.42) {
              posScore += sbProg * 125;
            } else if (isBand && thr.totalDmg === 0) {
              if (myDistSb > 3) posScore += sbProg * 52;
              if (dSb >= 2 && dSb <= 3) posScore += 75;
            } else if (sbOnRec && !isBand && !isSupply && atkRange >= 2 && dSb >= 2) {
              if (myDistSb > 2) posScore += sbProg * 65;
              if (dSb === 2 && thr.totalDmg === 0) posScore += 110;
            } else if (!isBand && !isSupply && castable.some((t) => t >= 15 && t <= 17) && dSb >= 2 && thr.totalDmg === 0) {
              if (myDistSb > 2) posScore += sbProg * 60;
              if (dSb === 2) posScore += 95;
            }
          }
        }

        // Objective movement (VIP rear-guard vs ESCAPE escort vs Dijkstra march)
        let vipFrontPen = 0;
        const hasPendingMapUnlockDuel = ctx.activeDuels.some(
          (d) => d.isMapUnlock && ai.units[d.enemySlot]?.status === Status.Field,
        );
        const mySwitchReady = Boolean(myTreasure?.isSwitch && !hasPendingMapUnlockDuel);
        const pursuingPriorityObj = Boolean(
          (desiredDuel?.isDefect && aliveEnemies.length <= 3 && !policy.farmMode) ||
            ((desiredDuel?.isMapUnlock || mySwitchReady) && ctx.nearbyChargingEnemies <= 1),
        );
        if (vip && !policy.escapeMode && !isSoloVip && !pursuingPriorityObj && vipEscort && aliveEnemies.length >= 1) {
          const dPrev = manhattan(u.x, u.y, vipEscort.cx, vipEscort.cy);
          const dNow = manhattan(tx, ty, vipEscort.cx, vipEscort.cy);
          // In BOSS_STRIKE, VIP stays safely behind non-VIP finishers (never suicide-marches into boss crossfire!)
          if (policy.focusBoss) {
            if (thr.totalDmg === 0) posScore += 480;
            if (dPrev > 6) posScore += (dPrev - dNow) * 70;
          } else {
            // Strongly pull separated VIP (>5 tiles) back toward escorts so VIP never flees alone into an empty corner!
            posScore += (dPrev - dNow) * (dPrev > 5 ? 135 : 34);
            if (unitGoalDist && unitGoalDist[tidx] < vipEscort.frontDist && vipEscort.frontDist < 999 && (ourSlots.length >= 3 || thr.totalDmg > 0)) {
              vipFrontPen = 620;
              posScore -= vipFrontPen;
            }
          }
        } else if (policy.escapeMode && !vip && !ctx.anyAllyExit && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot].status === Status.Field) {
          const lu = ai.units[ctx.leaderSlot];
          const dPrev = manhattan(u.x, u.y, lu.x, lu.y);
          const dNow = manhattan(tx, ty, lu.x, lu.y);
          // Breakout wedge: escorts advance down the escape corridor AHEAD of VIP to smash blockades,
          // while staying within escort range of VIP (never drifting far off-axis).
          if (unitGoalDist && unitGoalDist[tidx] < 0xffff && myDistGoal < 0xffff) {
            const prog = myDistGoal - unitGoalDist[tidx];
            const vipDistGoal = unitGoalDist[lu.y * ai.width + lu.x];
            const aheadOfVip = vipDistGoal < 0xffff && unitGoalDist[tidx] <= vipDistGoal;
            posScore += prog * (dNow <= 6 ? 150 : 70);
            if (aheadOfVip && dNow <= 5) posScore += 140;
          }
          if (dNow <= 4) posScore += 110;
          else if (dPrev > 5) posScore += (dPrev - dNow) * 55;
        } else if (policy.marchWeight > 0 && unitGoalDist && unitGoalDist[tidx] < 0xffff && myDistGoal < 0xffff) {
          const prog = myDistGoal - unitGoalDist[tidx];
          const supportHold = (isBand || isSupply) && bandSlots.size > 0 && !policy.escapeMode && !supportLaggingBehind;
          const mw = matchesZeroEnemyAmbush
            ? 260
            : blocksZeroEnemyAmbush
              ? 0
              : policy.escapeMode
                ? vip || ctx.anyAllyExit
                  ? 360
                  : 130
                : supportHold
                  ? myDistGoal > 7
                    ? 16
                    : 4
                  : isBaiter
                    ? baitEdgeDist
                      ? 18
                      : 85
                    : policy.baitOneMode
                      ? 8
                      : policy.marchWeight;
          posScore += prog * mw;
        }

        if (policy.escapeMode && canTriggerExit && ctx.escapeCells.has(tidx)) posScore += 15000;

        // Treasure pickup & MAP_CHIP switch (drawbridge / castle gate trigger, Dijkstra-guided around walls!)
        if (myTreasure && tx === myTreasure.x && ty === myTreasure.y && safeAfterHit > 0) {
          posScore += mySwitchReady ? 6000 : myTreasure.isSwitch ? 120 : 1400;
        } else if (mySwitchReady && myTreasure && !policy.escapeMode) {
          const swMap = getSwitchDist(u, myTreasure.x, myTreasure.y);
          const dPrev = swMap[u.y * ai.width + u.x];
          const dNow = swMap[tidx];
          if (dPrev < 0xffff && dNow < dPrev && safeAfterHit > o.hp * (vip ? 0.45 : 0.3)) {
            posScore += (dPrev - dNow) * 260;
          }
        } else if (myTreasure && !myTreasure.isSwitch && !vip && !isBand && !isSupply && !policy.kiteMode && !policy.escapeMode && !ctx.paceTight && manhattan(u.x, u.y, myTreasure.x, myTreasure.y) <= 8) {
          const dPrev = manhattan(u.x, u.y, myTreasure.x, myTreasure.y);
          const dNow = manhattan(tx, ty, myTreasure.x, myTreasure.y);
          if (dNow < dPrev && safeAfterHit > o.hp * 0.45) posScore += (dPrev - dNow) * 115;
        }

        // Desired duel / defect recruitment adjacency
        let triggersDuelOnWait = false;
        if (desiredDuel) {
          const eu = ai.units[desiredDuel.enemySlot];
          if (eu.status === Status.Field) {
            const dNow = manhattan(tx, ty, eu.x, eu.y);
            const thrWithout =
              dNow === 1 && (desiredDuel.givesDuelExp || desiredDuel.isDefect || desiredDuel.priority)
                ? cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, new Set([desiredDuel.enemySlot]))
                : thr;
            const effWithoutDuel = thrWithout.totalDmg * (vip ? 1.25 : 1.0);
            const safeForVipDuel =
              !vip ||
              (desiredDuel.isDefect && effWithoutDuel < o.hp * 0.55) ||
              (desiredDuel.priority && effWithoutDuel < o.hp * 0.55) ||
              effThreat < o.hp * 0.52;
            if (dNow === 1 && safeForVipDuel) {
              triggersDuelOnWait = desiredDuel.givesDuelExp || desiredDuel.isDefect || desiredDuel.priority;
              if (triggersDuelOnWait) {
                if (lethalPen > 0 && (desiredDuel.endsBattle || effWithoutDuel < o.hp * lethalRatio)) posScore += lethalPen;
                if (vip && vipThreatPen > 0 && effWithoutDuel < o.hp * 0.45 && thrWithout.attackers <= 1) posScore += vipThreatPen;
              }
              posScore += desiredDuel.isDefect ? 4200 : desiredDuel.priority ? 3800 : 2500;
            } else if (safeForVipDuel && !policy.kiteMode) {
              posScore += (manhattan(u.x, u.y, eu.x, eu.y) - dNow) * (desiredDuel.isMapUnlock ? 190 : desiredDuel.isDefect ? 170 : 75);
            }
          }
        }

        // --- Candidate 1: WAIT ---
        const waitIdlePen =
          !triggersDuelOnWait && !isRecTile && !policy.farmMode && !policy.kiteMode && thr.totalDmg > 0 && hpRatio < 0.72
            ? 280
            : 0;
        candidates.push({
          action: {
            slot,
            destX: tx,
            destY: ty,
            kind: DirectKind.Wait,
            id: 0,
            target: NONE,
            text: triggersDuelOnWait
              ? `일기토/전향 유도 (${tx},${ty})`
              : tx === u.x && ty === u.y
                ? '현위치 대기'
                : `이동 (${tx},${ty})`,
          },
          score: posScore - waitIdlePen,
          expectedExp:
            desiredDuel &&
            manhattan(tx, ty, ai.units[desiredDuel.enemySlot].x, ai.units[desiredDuel.enemySlot].y) === 1 &&
            desiredDuel.givesDuelExp
              ? 100
              : 0,
          expectedDmg: 0,
          killsTarget: false,
          targetSlot: NONE,
          isChipSetup: false,
        });

        // --- Candidate 2: PHYSICAL ATTACK ---
        if (atkRange !== NONE && !isBand && !isSupply) {
          const targets = unitsInRange(ai, u, atkRange, tx, ty, false);
          for (const es of targets) {
            // Never physically attack an adjacent desiredDuel target: WAIT fires 8ad2 immediately with
            // zero counterattack damage and zero risk of killing the target before the duel/defection runs!
            if (triggersDuelOnWait && desiredDuel && es === desiredDuel.enemySlot) continue;
            const eu = ai.units[es];
            const eo = ai.officers[eu.officer];
            const dmg = physicalDamage({
              attack: atk,
              defence: defencePower(eo, eu.morale, ai.items),
              attackerClass: o.cls,
              defenderClass: eo.cls,
              defenderTerrain: terrainAt(ai, eu.x, eu.y),
              defenderHp: eo.hp,
              counter: false,
            });
            const kills = dmg >= eo.hp;
            const isProtected =
              (policy.protectBoss && es === ctx.bossSlot) ||
              (policy.farmMode && (es === sandbagSlot || aliveEnemies.length <= 1));

            if (kills && isProtected) continue;
            if (policy.escapeMode && vip && !kills) continue;
            if (kills && reservedForDuel(es)) continue;
            if (
              !kills &&
              ctx.remTurns > 3 &&
              ctx.activeDuels.some(
                (d) =>
                  (d.isDefect || d.isMapUnlock) &&
                  d.enemySlot === es &&
                  d.allySlot !== slot &&
                  ai.units[d.allySlot].status === Status.Field,
              ) &&
              eo.hp - dmg < maxHp(eo) * 0.45
            ) {
              continue;
            }

            const sbIsRec = onRecoveryTerrain(ai, eu.x, eu.y);
            const minKeepHp =
              es === ctx.bossSlot && ctx.alliedNpcCount > 0 && policy.protectBoss
                ? Math.max(380, Math.trunc(maxHp(eo) * 0.45))
                : sbIsRec
                  ? Math.max(240, Math.trunc(maxHp(eo) * 0.32))
                  : Math.max(380, Math.trunc(maxHp(eo) * 0.55));
            if (isProtected && eo.hp - Math.ceil(dmg * 1.55) < minKeepHp) continue;

            let counterDmg = 0;
            if (!kills && CLASS_ATTACK_TYPE[eo.cls] === 0 && !(eu.flags & UnitFlag.Confused)) {
              const rawC = physicalDamage({
                attack: attackPower(eo, eu.morale, ai.items),
                defence: defencePower(o, u.morale, ai.items),
                attackerClass: eo.cls,
                defenderClass: o.cls,
                defenderTerrain: ai.terrain[tidx],
                defenderHp: o.hp,
                counter: true,
              });
              counterDmg = rawC * Math.min(1, eo.force / 150);
              if (rawC >= o.hp * (vip ? (isSoloVip && policy.focusBoss ? 0.96 : 0.65) : policy.allowRiskyFinish ? 1.05 : 0.95)) {
                continue;
              }
              if (vip && !(isSoloVip && policy.focusBoss) && rawC + effThreat >= o.hp * 0.88) continue;
            }

            const rawExp = combatExp(true, o.level, eo.level, kills, es);
            const eMissingRatio = maxHp(eo) > 0 ? Math.max(0, 1 - eo.hp / maxHp(eo)) : 0;
            const highPrioEnemy = !isProtected && (eo.cls === CLASS_SUPPLY || eo.cls === CLASS_BAND || eo.cls === 15);
            let sc = posScore + rawExp * 24 * wExp - counterDmg * 0.55;
            if (policy.avoidBadTrade && !kills && !isProtected && isCounterClass && tDef < 15 && counterDmg + effThreat > dmg * 1.15) {
              sc -= Math.round((counterDmg + effThreat - dmg) * 0.9 + 260);
            }
            if (!isProtected && eMissingRatio > 0.05) {
              sc += Math.round(eMissingRatio * 750) + (eo.hp <= 550 ? 280 : 0);
            }
            if (highPrioEnemy) sc += kills ? 340 : 240;

            if (policy.escapeMode && !vip && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field) {
              const lu = ai.units[ctx.leaderSlot];
              const dVip = manhattan(eu.x, eu.y, lu.x, lu.y);
              const vipGd = unitGoalDist ? unitGoalDist[lu.y * ai.width + lu.x] : 0xffff;
              const foeGd = unitGoalDist ? unitGoalDist[eu.y * ai.width + eu.x] : 0xffff;
              if (dVip <= 6 && foeGd <= vipGd + 2) {
                sc += kills ? 650 : 380;
              }
            }

            if (kills) {
              const winsBattleNow = aliveEnemies.length <= 1 || (es === ctx.bossSlot && !ctx.routVictoryOnly);
              const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, new Set([es]), threatState.cellEnemyCount);
              const effWithout = thrWithout.totalDmg * (vip ? 1.25 : 1.0) * (thrWithout.attackers >= 2 ? 1.1 : 1.0);
              if (lethalPen > 0 && (winsBattleNow || effWithout < o.hp * lethalRatio)) sc += lethalPen;
              if (vip && (winsBattleNow || thrWithout.attackers === 0)) {
                sc += vipThreatPen + vipFrontPen + (o.level < 14 ? 550 : 200);
              }
              if (winsBattleNow && !isProtected) sc += 5500;
              if (!policy.focusBoss && !winsBattleNow && aliveEnemies.length <= 3 && betterFinisherExists(es)) sc -= 320;
              else sc += 920 + (es === ctx.bossSlot && policy.focusBoss ? 2800 : 0);
              if (policy.focusBoss && es !== ctx.bossSlot) sc += 380;
            } else {
              const hpAfter = eo.hp - dmg;
              if (!isProtected && hpAfter > 0 && hpAfter <= 380 && o.level >= eo.level && betterFinisherExists(es, hpAfter)) {
                sc += 210;
              }
              if (policy.focusBoss && es === ctx.bossSlot) sc += 880 + dmg * 0.7;
              else if (policy.focusBoss) sc += 320 + dmg * 0.35;
              else if (!isProtected) sc += 100 + dmg * 0.16;

              if (policy.farmMode && es === sandbagSlot && effThreat < o.hp * lethalRatio) {
                sc += sbIsRec ? (atkRange >= 2 ? 420 : 280) : ctx.hasBandUnit || ctx.hasAreaHealNow || ctx.hasFarmTacticNow ? -280 : 120;
              }
            }

            candidates.push({
              action: {
                slot,
                destX: tx,
                destY: ty,
                kind: DirectKind.Attack,
                id: 0,
                target: es,
                text: `${nameOf(es)} 공격${kills ? '(격파)' : ''}`,
              },
              score: sc,
              expectedExp: rawExp,
              expectedDmg: dmg,
              killsTarget: kills,
              targetSlot: es,
              isChipSetup: !kills && !isProtected && eo.hp - dmg > 0 && eo.hp - dmg <= 380 && o.level >= eo.level,
            });
          }
        }

        // --- Candidate 3: TACTICS ---
        for (const tid of castable) {
          const power = TACTIC_POWER[tid];
          if (tid <= 14) {
            const elem = tdiv(tid, 5);
            if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
            const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
            for (const es of targets) {
              const eu = ai.units[es];
              if (!tacticTerrainOk(elem, terrainAt(ai, eu.x, eu.y))) continue;
              const hitList: number[] = [es];
              if (tid % 5 >= 3) {
                for (let d = 0; d < 4; d++) {
                  const n = neighbour(ai, eu.x, eu.y, d);
                  if (!n || !tacticTerrainOk(elem, terrainAt(ai, n[0], n[1]))) continue;
                  const v = unitAt(ai, n[0], n[1]);
                  if (v !== NONE && !sideOf(v)) hitList.push(v);
                }
              }
              let sumExp = 0;
              let sumDmg = 0;
              let killsAny = false;
              let violatesProtect = false;
              const killedSlots: number[] = [];
              for (const hs of hitList) {
                const hu = ai.units[hs];
                const ho = ai.officers[hu.officer];
                const est = expectedTacticDamage(o, ho, elem, power, terrainAt(ai, hu.x, hu.y), ai.weather, 2);
                const kills = est.dmg >= ho.hp;
                const isProt =
                  (policy.protectBoss && hs === ctx.bossSlot) ||
                  (policy.farmMode && (hs === sandbagSlot || aliveEnemies.length <= 1));
                const protFloor = onRecoveryTerrain(ai, hu.x, hu.y)
                  ? Math.max(240, Math.trunc(maxHp(ho) * 0.32))
                  : Math.max(380, Math.trunc(maxHp(ho) * 0.55));
                if ((isProt && (kills || ho.hp - Math.ceil(est.dmg * 1.35) < protFloor)) || (kills && reservedForDuel(hs))) {
                  violatesProtect = true;
                  break;
                }
                sumExp += combatExp(true, o.level, ho.level, kills, hs) * est.hitChance;
                sumDmg += est.dmg * est.hitChance;
                if (kills) {
                  killsAny = true;
                  killedSlots.push(hs);
                }
              }
              if (violatesProtect || sumExp < 1) continue;
              let sc = posScore + sumExp * 23 * wExp + sumDmg * 0.28 - TACTIC_MP[tid] * 1.4;
              if (hitList.length >= 2) sc += (hitList.length - 1) * 260;
              if (killsAny) {
                const killSet = new Set(killedSlots);
                const winsBattleNow =
                  killedSlots.length >= aliveEnemies.length || (killSet.has(ctx.bossSlot) && !ctx.routVictoryOnly);
                const thrWithout = cellIncomingThreat(ai, u, o, tx, ty, threatState.enemyReach, killSet);
                if (lethalPen > 0 && (winsBattleNow || thrWithout.totalDmg < o.hp * lethalRatio)) sc += lethalPen;
                if (winsBattleNow) sc += 5200;
                if (policy.focusBoss && killSet.has(ctx.bossSlot)) sc += 2600;
              } else if (policy.focusBoss && hitList.includes(ctx.bossSlot)) {
                sc += 650 + sumDmg * 0.55;
              }
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Tactic,
                  id: tid,
                  target: es,
                  text: `책략#${tid} → ${nameOf(es)}${hitList.length > 1 ? `(${hitList.length}기)` : ''}`,
                },
                score: sc,
                expectedExp: sumExp,
                expectedDmg: sumDmg,
                killsTarget: killsAny,
                targetSlot: es,
                isChipSetup: !killsAny,
              });
            }
          } else if (tid <= 20) {
            if (policy.focusBoss) continue;
            if (policy.escapeMode && (vip || tid > 17)) continue;
            const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
            const escLeader =
              policy.escapeMode && ctx.leaderSlot !== NONE && ai.units[ctx.leaderSlot]?.status === Status.Field
                ? ai.units[ctx.leaderSlot]
                : null;
            for (const es of targets) {
              const eu = ai.units[es];
              const isProt =
                (policy.protectBoss && es === ctx.bossSlot) ||
                (policy.farmMode && (es === sandbagSlot || aliveEnemies.length <= 1));
              if (isProt && tid >= 18 && ((eu.flags & UnitFlag.Confused) || eu.morale < 65)) continue;
              if (policy.farmMode && es === sandbagSlot && tid <= 17 && !ctx.hasAreaHealNow && squadNeedsFarmScratch && !(eu.flags & UnitFlag.Confused)) continue;
              if (tid <= 17 && (eu.flags & UnitFlag.Confused) && !policy.farmMode) continue;
              if (policy.escapeMode) {
                if (!escLeader || manhattan(eu.x, eu.y, escLeader.x, escLeader.y) > 6) continue;
              }
              let sc = posScore + 8 * 22 * wExp - TACTIC_MP[tid] * 1.6;
              if (vip && thr.totalDmg === 0) sc += vipFrontPen + (o.level < 40 ? 180 : 60);
              if (policy.escapeMode) {
                sc += 520;
              } else {
                if (!policy.farmMode && tid <= 17 && !(eu.flags & UnitFlag.Confused)) sc += 150;
                if (!policy.farmMode && tid >= 18 && aliveEnemies.length >= 6) sc -= 160;
                if (policy.farmMode) sc += 260;
              }
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Tactic,
                  id: tid,
                  target: es,
                  text: `${tid <= 17 ? '혼란' : '견제'}#${tid} → ${nameOf(es)}`,
                },
                score: sc,
                expectedExp: 8,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: es,
                isChipSetup: false,
              });
            }
          } else if (tid <= 29) {
            const hKind = healKind(tid);
            if (policy.escapeMode && (hKind & 1) === 0) continue;
            if (policy.focusBoss && !isBand && !isSupply && (hKind & 1) === 0) continue;
            const rawExp = isBand || isSupply ? 12 : 8;
            const allies = unitsInRange(ai, u, power | 0x80, tx, ty, true);
            for (const as of allies) {
              const au = ai.units[as];
              const ao = ai.officers[au.officer];
              if (!healUseful(hKind, ao, au.morale, (au.flags & UnitFlag.Confused) !== 0)) continue;
              const need = allyNeedsHeal.get(as);
              const aoHpRatio = ao.hp / Math.max(1, maxHp(ao));
              const aoConfused = (au.flags & UnitFlag.Confused) !== 0;
              const isEmergency = Boolean(
                need && (((hKind & 1) && (need.inDanger || need.hpRatio < 0.60)) || ((hKind & 2) && (need.confused || au.morale < 42))),
              );
              if (policy.escapeMode && !isEmergency) continue;
              if (policy.focusBoss && !isBand && !isSupply && !isEmergency) continue;
              if (ctx.paceTight && !isEmergency) {
                const hpNeeded = (hKind & 1) !== 0 && aoHpRatio < (isBand || isSupply ? 0.90 : 0.84);
                const moraleNeeded = (hKind & 2) !== 0 && (aoConfused || au.morale < 78);
                if (!hpNeeded && !moraleNeeded) continue;
              }
              if (!policy.farmMode && !isBand && !isSupply && !vip && aliveEnemies.length >= 3 && (hKind & 1) === 0 && !isEmergency && (thr.totalDmg > 0 ? au.morale >= 72 : au.morale >= 96)) {
                continue;
              }
              const healExpMult = ctx.paceTight ? 6 : policy.farmMode ? 32 : isBand || isSupply || vip ? 24 : 18;
              let sc = posScore + rawExp * healExpMult * wExp - TACTIC_MP[tid] * 1.5;
              if (need) {
                if ((hKind & 1) && need.inDanger) sc += ctx.isVipSlot(ai, cs, as) ? 4500 : 1800;
                else if ((hKind & 1) && need.hpRatio < 0.65) sc += 320 + (1 - need.hpRatio) * 350;
                else if (hKind & 1) sc += (1 - need.hpRatio) * 80;
                if ((hKind & 2) && need.confused) sc += 480;
                else if (hKind & 2) sc += (100 - au.morale) * 2;
              }
              if (TACTIC_MP[tid] <= 6) sc += 55;
              if (!ctx.paceTight && policy.farmMode && (tid === 21 || tid === 24)) sc += 85;
              if (!ctx.paceTight && policy.farmMode && hKind === 3) sc -= 90;
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Tactic,
                  id: tid,
                  target: as,
                  text: `지원#${tid} → ${nameOf(as)}`,
                },
                score: sc,
                expectedExp: rawExp,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: as,
                isChipSetup: false,
              });
            }
          } else {
            const sub = (tid - 30) % 3;
            const hKind = healKind(tid);
            if (policy.escapeMode && (hKind & 1) === 0) continue;
            if (policy.focusBoss && !isBand && !isSupply && (hKind & 1) === 0) continue;
            const allies = unitsInRange(ai, u, sub | 0x80, tx, ty, true);
            let usefulCount = 0;
            let dangerSaved = 0;
            let urgentAny = false;
            for (const as of allies) {
              const au = ai.units[as];
              const ao = ai.officers[au.officer];
              const aoConfused = (au.flags & UnitFlag.Confused) !== 0;
              if (healUseful(hKind, ao, au.morale, aoConfused)) {
                const need = allyNeedsHeal.get(as);
                const aoHpRatio = ao.hp / Math.max(1, maxHp(ao));
                const urgent = Boolean(need && (need.inDanger || need.hpRatio < 0.58 || need.confused));
                if (urgent) urgentAny = true;
                if ((hKind & 1) && need?.inDanger) dangerSaved += ctx.isVipSlot(ai, cs, as) ? 4500 : 1600;
                const meaningfulUnderPace =
                  urgent ||
                  ((hKind & 1) !== 0 && aoHpRatio < 0.84) ||
                  ((hKind & 2) !== 0 && (aoConfused || au.morale < 75));
                if (!ctx.paceTight || meaningfulUnderPace) {
                  usefulCount++;
                }
              }
            }
            if (policy.escapeMode && !urgentAny) continue;
            if (policy.focusBoss && !isBand && !isSupply && !urgentAny) continue;
            const canFarmArea =
              !ctx.paceTight && allies.length > 0 && (policy.farmMode || (isSupportCaster && thr.totalDmg === 0));
            if (usefulCount > 0 || canFarmArea) {
              const areaExpMult = ctx.paceTight ? 6 : policy.farmMode ? 31 : usefulCount > 0 ? 24 : 22;
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Tactic,
                  id: tid,
                  target: NONE,
                  text: `광역지원#${tid}(${usefulCount || allies.length}기)`,
                },
                score:
                  posScore +
                  8 * areaExpMult * wExp +
                  usefulCount * 55 +
                  dangerSaved -
                  TACTIC_MP[tid] * 1.4 -
                  (usefulCount === 0 ? 30 : 0),
                expectedExp: 8,
                expectedDmg: 0,
                killsTarget: false,
                targetSlot: NONE,
                isChipSetup: false,
              });
            }
          }
        }

        // --- Candidate 4: ITEMS (Healing beans/barley/rice/liquor & Tactic books) ---
        for (let itemIdx = 0; itemIdx < o.items.length; itemIdx++) {
          const itemId = o.items[itemIdx];
          if (itemId === NONE) continue;
          const hSpec = healingItemSpec(itemId);
          if (hSpec) {
            if (hSpec.area) {
              const allies = unitsInRange(ai, u, hSpec.rangeShape, tx, ty, true);
              let dangerCount = 0;
              let vipSaved = false;
              for (const as of allies) {
                if (!controllable.has(as) && !ctx.isVipSlot(ai, cs, as)) continue;
                const need = allyNeedsHeal.get(as);
                if (need && (hSpec.kind & 1) && (need.inDanger || need.hpRatio < policy.beanHpThresh)) {
                  dangerCount++;
                  if (ctx.isVipSlot(ai, cs, as)) vipSaved = true;
                }
              }
              if (dangerCount >= 2 || vipSaved) {
                candidates.push({
                  action: { slot, destX: tx, destY: ty, kind: DirectKind.Item, id: itemIdx, target: NONE, text: `도구 ${hSpec.defaultName}` },
                  score: posScore + (vipSaved ? 4200 : 1400) + dangerCount * 220,
                  expectedExp: 0,
                  expectedDmg: 0,
                  killsTarget: false,
                  targetSlot: NONE,
                  isChipSetup: false,
                });
              }
            } else {
              const allies = unitsInRange(ai, u, hSpec.rangeShape, tx, ty, true);
              for (const as of allies) {
                if (!controllable.has(as) && !ctx.isVipSlot(ai, cs, as)) continue;
                if (as !== slot && !ctx.isVipSlot(ai, cs, as) && isLethalTile) continue;
                const au = ai.units[as];
                const ao = ai.officers[au.officer];
                const need = allyNeedsHeal.get(as);
                if (!need || !healUseful(hSpec.kind, ao, au.morale, need.confused)) continue;
                const alreadyActed = actedSlots.has(as) || as === slot;
                const asVip = ctx.isVipSlot(ai, cs, as);
                const critHp = need.hpRatio < (asVip ? Math.max(0.55, policy.beanHpThresh) : policy.beanHpThresh);
                const beanWasteGuard = (hSpec.kind & 1) !== 0 && hSpec.power >= 400 && !need.inDanger && !asVip && need.missingHp < 260;
                const urgentHp = !beanWasteGuard && (hSpec.kind & 1) !== 0 && (critHp || (alreadyActed && need.inDanger && need.hpRatio < 0.76));
                const urgentMorale = (hSpec.kind & 2) !== 0 && ((need.confused && need.hpRatio >= 0.45) || (au.morale < 34 && need.hpRatio >= 0.45));
                if (!urgentHp && !urgentMorale) continue;
                const healBonus = asVip && (need.inDanger || critHp) ? 4400 : alreadyActed && need.inDanger ? 1750 : 620;
                candidates.push({
                  action: {
                    slot,
                    destX: tx,
                    destY: ty,
                    kind: DirectKind.Item,
                    id: itemIdx,
                    target: as,
                    text: `${hSpec.defaultName} → ${nameOf(as)}`,
                  },
                  score: posScore + healBonus,
                  expectedExp: 0,
                  expectedDmg: 0,
                  killsTarget: false,
                  targetSlot: as,
                  isChipSetup: false,
                });
              }
            }
          } else if (itemId >= 0x22 && itemId <= 0x2a) {
            if (policy.escapeMode && vip) continue;
            const d = itemId - 0x22;
            const elem = 2 - tdiv(d, 3);
            const power = d % 3;
            if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
            const targets = unitsInRange(ai, u, power | 0x80, tx, ty, false);
            for (const es of targets) {
              const eu = ai.units[es];
              const eo = ai.officers[eu.officer];
              const eTerr = terrainAt(ai, eu.x, eu.y);
              if (!tacticTerrainOk(elem, eTerr)) continue;
              const est = expectedTacticDamage(o, eo, elem, power, eTerr, ai.weather, 3);
              const kills = est.dmg >= eo.hp;
              const isProt =
                (policy.protectBoss && es === ctx.bossSlot) ||
                (policy.farmMode && (es === sandbagSlot || aliveEnemies.length <= 1));
              if (isProt && (kills || eo.hp - est.dmg < 240)) continue;
              const rawExp = combatExp(true, o.level, eo.level, kills, es);
              if (rawExp < 12 && !kills && !policy.focusBoss) continue;
              candidates.push({
                action: {
                  slot,
                  destX: tx,
                  destY: ty,
                  kind: DirectKind.Item,
                  id: itemIdx,
                  target: es,
                  text: `책략서#${itemId} → ${nameOf(es)}`,
                },
                score: posScore + rawExp * 20 * wExp + (kills ? 180 : 0) + (vip && thr.totalDmg === 0 ? vipFrontPen + 220 : 0) - 65,
                expectedExp: rawExp,
                expectedDmg: est.dmg,
                killsTarget: kills,
                targetSlot: es,
                isChipSetup: !kills,
              });
            }
          }
        }
      }

      if (candidates.length === 0) continue;
      let best = candidates[0];
      for (let i = 1; i < candidates.length; i++) {
        if (candidates[i].score > best.score) best = candidates[i];
      }

      // Clean action execution order: emergency heals -> corridor-clearing escape vanguard -> threatened VIP escape -> chippers -> highest-EXP finishers -> wait
      let orderPrio = best.score;
      const vipThreatenedNow = vip && threatState.cellEnemyCount[u.y * ai.width + u.x] > 0;
      const leaderNow = ctx.leaderSlot !== NONE ? ai.units[ctx.leaderSlot] : null;
      const vipDistNow =
        policy.escapeMode && leaderNow?.status === Status.Field && unitGoalDist
          ? unitGoalDist[leaderNow.y * ai.width + leaderNow.x]
          : 0xffff;
      const destGoalDist = unitGoalDist ? unitGoalDist[best.action.destY * ai.width + best.action.destX] : 0xffff;
      const vipImmediateExit =
        canTriggerExit && policy.escapeMode && ctx.escapeCells.has(best.action.destY * ai.width + best.action.destX);
      const vacatingAmbushCorridor =
        aliveEnemies.length === 0 &&
        ctx.ambushList.length > 0 &&
        !ctx.ambushList.some((az) => az.officer == null || az.officer === 0x400 || myOfficer === az.officer) &&
        ctx.ambushList.some((az) => {
          const dx = u.x < az.x1 ? az.x1 - u.x : u.x > az.x2 ? u.x - az.x2 : 0;
          const dy = u.y < az.y1 ? az.y1 - u.y : u.y > az.y2 ? u.y - az.y2 : 0;
          return dx + dy <= 2;
        });
      const vipMoveNow =
        leaderNow?.status === Status.Field ? movePoints(ai.officers[leaderNow.officer], ai.items) : 4;
      const blockingVipCone =
        policy.escapeMode &&
        !vip &&
        !ctx.anyAllyExit &&
        leaderNow?.status === Status.Field &&
        myDistGoal < 0xffff &&
        vipDistNow < 0xffff &&
        myDistGoal < vipDistNow &&
        manhattan(u.x, u.y, leaderNow.x, leaderNow.y) <= vipMoveNow + 2 &&
        (destGoalDist < myDistGoal || best.action.destX !== u.x || best.action.destY !== u.y);
      const clearingBlockerForVip =
        policy.escapeMode &&
        !vip &&
        !ctx.anyAllyExit &&
        leaderNow?.status === Status.Field &&
        best.killsTarget &&
        manhattan(u.x, u.y, leaderNow.x, leaderNow.y) <= vipMoveNow + 3;
      if (vipImmediateExit) orderPrio += 35_000;
      else if (vacatingAmbushCorridor) orderPrio = 25_000;
      else if (clearingBlockerForVip) orderPrio = 24_500;
      else if (blockingVipCone) orderPrio = 24_000 - Math.min(2500, myDistGoal * 15);
      else if (policy.escapeMode && vip && !ctx.anyAllyExit) orderPrio = 19_000;
      else if (best.action.kind === DirectKind.Item && best.score >= 1200) orderPrio += 5000;
      else if (best.action.kind === DirectKind.Tactic && best.action.id >= 21 && best.score >= 1400) orderPrio += 4800;
      else if (vipThreatenedNow && best.action.kind === DirectKind.Wait) orderPrio += 3800;
      else if (policy.farmMode && best.action.kind === DirectKind.Tactic && (best.action.id === 21 || best.action.id === 24)) orderPrio += 1500;
      else if (best.isChipSetup && !policy.focusBoss) orderPrio += 1200;
      else if (best.killsTarget) orderPrio += 650 + Math.round(wExp * 260);
      else if (best.action.kind === DirectKind.Wait) orderPrio -= 400;

      if (orderPrio > chosenPriority) {
        chosenPriority = orderPrio;
        chosenBest = best;
      }
    }

    if (!chosenBest) break;
    const act = chosenBest.action;
    plannedActions.push(act);
    actedSlots.add(act.slot);
    totalExpectedExp += chosenBest.expectedExp;

    let enemyDied = false;
    executeDirectUnit(ai, cs, act, (leftSlot) => {
      unitLeaves(ai, leftSlot);
      if (leftSlot >= PLAYER_SLOTS) enemyDied = true;
    });
    if (enemyDied) {
      reachGridCache.clear();
      threatState = computeEnemyThreatMaps(ai, getAliveEnemies(ai));
    } else if (act.kind === DirectKind.Pass) {
      reachGridCache.clear();
    }
  }

  return { actions: plannedActions, expectedExp: totalExpectedExp, sandbagSlot };
}

// ============================================================================
// 5. Composable Single-Turn Exact Engine Step & Pure 5-Term Evaluator
// ============================================================================

export function actionSignature(acts: readonly DirectAction[]): string {
  let s = '';
  for (const a of acts) {
    s += `${a.slot}:${a.destX},${a.destY},${a.kind},${a.id},${a.target}|`;
  }
  return s;
}
