// Per-unit action/order candidate generation and orthogonal team macro plan builders.

import {
  classReach,
  classTerrainBonus,
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_FARMING_PARAMS,
  EVOLVED_STRATEGY,
  findGuaranteedPhysicalKill,
  hasMpOverflowRisk,
  isSleepingEnemy,
  itemDisplayName,
  minEnemyDist,
  MODE_ATTACK,
  MODE_HOLD,
  MODE_MOVE,
  MODE_MOVE_ONLY,
  MODE_WAIT,
  reachableCells,
  RECOVERY,
  type BattleState,
  type BattleUnit,
  type ItemAction,
  type Order,
  type Strategy,
  type TacticAction,
  type TacticalMap,
} from '../commander';
import { healingItemSpec, healUseful } from '../engine/battle/combat';
import { rangeCells, type Field } from '../engine/battle/hex';
import { castableTactics, healKind, maxMp, tacticTerrainOk, type ItemLookup } from '../engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE,
  CLASS_MOVE_TYPE,
  CLASS_SORCERER,
  CLASS_SUPPLY,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  resistsTactics,
  TACTIC_MP,
  TACTIC_POWER,
  TERRAIN_FOREST,
  terrainDefence,
  UnitFlag,
  WEATHER_TYPE,
} from '../engine/battle/types';
import { tacticBookSpec } from '../level99';
import {
  hasImminentTurnAmbush,
  isBattleEndingEvent,
  isEventDeferred,
  isInAmbushZone,
  isInExitZone,
  isInTreasureZone,
  type StageIntel,
} from '../stageintel';
import {
  canCastHpHeal,
  computeBossDuelDist,
  computeDynamicFinishTurns,
  computeFarmResources,
  dist,
  ENEMY_COMMANDER,
  EXIT_UNREACHABLE,
  findPriorityWoundedAlly,
  isCombatCrisis,
  isThreatenedBySlot,
  needsExp,
  pickBossMarchOrder,
  pickSafeSupportStep,
  pickWalkableExitGoal,
  planSignature,
  ratio,
  safeOrders,
  squadRearCentroid,
  type CandidatePlan,
} from './snapshot';

/** Builds candidate single-unit tactics (emergency heal, threat confusion, farming +12/+8). */
export function unitTacticChoices(
  s: BattleState,
  u: BattleUnit,
  order: Order,
  strategy: Strategy,
  terrain: Uint8Array | null = null,
  items?: ItemLookup,
  vipSlot: number = NONE,
  suppressExpFarm: boolean = false,
): (TacticAction | null)[] {
  const out: (TacticAction | null)[] = [null];
  if (order.mode === MODE_MOVE_ONLY || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) return out;
  if (hasMpOverflowRisk(u)) return out;
  const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
  if (!avail.length) return out;

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS);
  const inShape = (shape: number, wantAllies: boolean) => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, wantAllies).map(([x, y]) => y * s.width + x));
    return (wantAllies ? allies : s.enemies).filter((t) => cells.has(t.y * s.width + t.x));
  };
  const canHeal = (t: BattleUnit, tactic: number) =>
    healUseful(
      healKind(tactic),
      { cls: t.cls, level: t.level, hp: t.troops } as Parameters<typeof healUseful>[1],
      t.morale,
      (t.flags & UnitFlag.Confused) !== 0,
    );

  const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
  const fp = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  const inActiveFight = s.enemies.length > fp.spareEnemies;
  // If this fighter can guaranteed 1-hit physical-kill an enemy right now (0 MP, 0 counterattack, full kill EXP),
  // prefer melee kill over low-value buff/debuff tactics!
  const meleeKillHere = !isSupport ? findGuaranteedPhysicalKill(s, u, u.x, u.y, terrain, items) : null;

  const seen = new Set<string>();
  const push = (a: TacticAction | null) => {
    if (!a) return;
    const k = `${a.tactic}:${a.target}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(a);
    }
  };

  // 1) HP heal on 유비, separate VIP, or lowest-HP ally
  const hpHeals = avail.filter((t) => t >= 24 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  const leader = s.bySlot.get(s.leader);
  const vip = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  for (const pUnit of [leader, vip]) {
    if (pUnit && ratio(pUnit) < 0.85) {
      for (const t of hpHeals) {
        if (inShape(TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === pUnit.slot) && canHeal(pUnit, t)) {
          const exp = isSupport ? 12 : 8;
          push({ slot: u.slot, tactic: t, target: pUnit.slot, exp, text: `${u.name}: [선견 치유] #${t} → ${pUnit.name} (+${exp} EXP)` });
          break;
        }
      }
    }
  }
  const hurt = allies.filter((a) => ratio(a) < 0.75).sort((a, b) => ratio(a) - ratio(b))[0];
  if (hurt) {
    for (const t of hpHeals) {
      if (inShape(TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === hurt.slot) && canHeal(hurt, t)) {
        const exp = isSupport ? 12 : 8;
        push({ slot: u.slot, tactic: t, target: hurt.slot, exp, text: `${u.name}: [선견 치유] #${t} → ${hurt.name} (+${exp} EXP)` });
        break;
      }
    }
  }

  // 1b) Confusion cure in ALL modes (prioritize confused 유비/VIP first, then any confused ally!)
  const confusedTargets = allies
    .filter((a) => (a.flags & UnitFlag.Confused) !== 0)
    .sort(
      (a, b) =>
        (b.slot === s.leader || b.slot === vipSlot ? 1 : 0) - (a.slot === s.leader || a.slot === vipSlot ? 1 : 0) ||
        ratio(a) - ratio(b),
    );
  if (confusedTargets.length) {
    const singleCures = avail
      .filter((t) => t >= 21 && t <= 29 && (healKind(t) & 2) !== 0)
      .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    for (const ct of confusedTargets) {
      for (const t of singleCures) {
        if (inShape(TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === ct.slot) && canHeal(ct, t)) {
          const exp = isSupport ? 12 : 8;
          push({ slot: u.slot, tactic: t, target: ct.slot, exp, text: `${u.name}: [선견 혼란 해제] #${t} → ${ct.name} (+${exp} EXP)` });
          break;
        }
      }
    }
    const areaCures = avail
      .filter((t) => t >= 30 && t <= 35 && (healKind(t) & 2) !== 0)
      .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    for (const t of areaCures) {
      if (inShape(((t - 30) % 3) | 0x80, true).some((a) => (a.flags & UnitFlag.Confused) !== 0)) {
        push({ slot: u.slot, tactic: t, target: u.slot, exp: 8, text: `${u.name}: [선견 광역 혼란 해제] #${t} (+8 EXP)` });
        break;
      }
    }
  }

  // 2) Confusion on closest/most dangerous unconfused enemy (skip confusing an enemy we can already 1-hit melee-kill!)
  const confs = avail.filter((t) => t >= 15 && t <= 17).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  for (const t of confs) {
    const targets = inShape(TACTIC_POWER[t] | 0x80, false)
      .filter((e) => (e.flags & UnitFlag.Confused) === 0 && (!meleeKillHere || e.slot !== meleeKillHere.slot))
      .sort((a, b) => (b.cls === CLASS_SORCERER ? 1 : 0) - (a.cls === CLASS_SORCERER ? 1 : 0) || (leader ? dist(a, leader) - dist(b, leader) : 0));
    if (targets.length) {
      push({ slot: u.slot, tactic: t, target: targets[0].slot, exp: 8, text: `${u.name}: [선견 혼란] #${t} → ${targets[0].name} (+8 EXP)` });
      break;
    }
  }

  // 2b) Morale-drop tactics (#18 견제 / #19 도발 / #20 위압) — used by cavalry, infantry, bandits & casters:
  //     Always grants +8 EXP, drops enemy morale (can rout low-morale foes cleanly in active combat),
  //     and during late-battle safe farming guards e.morale > 45 so we never accidentally rout the last spared enemy!
  //     When suppressExpFarm (inFinish) is active, combat units ONLY cast morale-drop when it instantly routs a target!
  const moraleDrops = avail.filter((t) => t >= 18 && t <= 20).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  if (moraleDrops.length && !meleeKillHere) {
    const myReach = classReach(u.cls);
    for (const t of moraleDrops) {
      const routThresh = t === 18 ? 20 : t === 19 ? 40 : 75;
      const targets = inShape(TACTIC_POWER[t] | 0x80, false)
        .filter((e) => (inActiveFight ? e.morale > 0 : e.morale > 45))
        .sort((a, b) => {
          if (inActiveFight) {
            const aRout = a.morale <= routThresh ? 1 : 0;
            const bRout = b.morale <= routThresh ? 1 : 0;
            if (aRout !== bRout) return bRout - aRout;
            const aRanged = dist(u, a) > myReach ? 1 : 0;
            const bRanged = dist(u, b) > myReach ? 1 : 0;
            if (aRanged !== bRanged) return bRanged - aRanged;
          }
          return (
            (b.cls === CLASS_SORCERER ? 1 : 0) - (a.cls === CLASS_SORCERER ? 1 : 0) ||
            b.morale - a.morale ||
            dist(u, a) - dist(u, b)
          );
        });
      if (targets.length) {
        const tgt = targets[0];
        if (suppressExpFarm && !isSupport && tgt.morale > routThresh) continue;
        // During active combat, only offer morale drop if it can rout cleanly, targets an out-of-melee-reach enemy,
        // or the caster is a support/caster or farming (avoid cluttering frontline melee turn when standing adjacent)
        if (!inActiveFight || tgt.morale <= routThresh || dist(u, tgt) > myReach || strategy.farming) {
          push({
            slot: u.slot,
            tactic: t,
            target: tgt.slot,
            exp: 8,
            text: `${u.name}: [선견 견제] #${t} → ${tgt.name} (+8 EXP)`,
          });
          break;
        }
      }
    }
  }

  // 3) Guaranteed +8 EXP area heal / +12 support heal when farming:
  //    During active combat (or inFinish/suppressExpFarm), never let frontline melee heroes (관우/장비) skip marching/attacking to cast +8 EXP 격려!
  const allowFrontlineMoraleFarm =
    isSupport ||
    (!suppressExpFarm && (!inActiveFight || (!meleeKillHere && (u.cls === CLASS_SORCERER || minEnemyDist(s, u) > 2))));
  if (strategy.farming && needsExp(u)) {
    const areaHeals = avail.filter((t) => t >= 30 && t <= 35).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    if (areaHeals.length && allowFrontlineMoraleFarm) {
      push({ slot: u.slot, tactic: areaHeals[0], target: u.slot, exp: 8, text: `${u.name}: [선견 광역] #${areaHeals[0]} (+8 EXP)` });
    }
    const moraleHeals = avail.filter((t) => t >= 21 && t <= 23).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    for (const t of moraleHeals) {
      const candidates = inShape(TACTIC_POWER[t] | 0x80, true).filter((a) => canHeal(a, t));
      const needy = allowFrontlineMoraleFarm
        ? candidates[0]
        : candidates.find((a) => (a.flags & UnitFlag.Confused) !== 0);
      if (needy) {
        const exp = isSupport ? 12 : 8;
        push({ slot: u.slot, tactic: t, target: needy.slot, exp, text: `${u.name}: [선견 격려] #${t} → ${needy.name} (+${exp} EXP)` });
        break;
      }
    }
  }

  return out;
}

/** Builds candidate healing & non-lethal tactic-book item uses for a single unit during coordinate ascent (always includes null = conserve). */
export function unitItemChoices(
  s: BattleState,
  u: BattleUnit,
  vipSlot: number = NONE,
  tmap?: TacticalMap,
  terrain?: Uint8Array | null,
  farming: boolean = false,
  inFinish: boolean = false,
): (ItemAction | null)[] {
  const out: (ItemAction | null)[] = [null];
  if ((u.flags & (UnitFlag.Confused | UnitFlag.Acted)) !== 0) return out;
  const inv = u.items;
  if (
    !inv ||
    !inv.some(
      (id) => id !== NONE && (healingItemSpec(id) !== null || (farming && !inFinish && tacticBookSpec(id) !== null)),
    )
  ) {
    return out;
  }

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS);
  const leader = s.bySlot.get(s.leader);
  const vip = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const inShape = (shape: number) => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, true).map(([x, y]) => y * s.width + x));
    return allies.filter((a) => cells.has(a.y * s.width + a.x));
  };
  const usefulOn = (t: BattleUnit, kind: number) =>
    healUseful(
      kind,
      { cls: t.cls, level: t.level, hp: t.troops } as Parameters<typeof healUseful>[1],
      t.morale,
      (t.flags & UnitFlag.Confused) !== 0,
    );
  const needsProactiveHpHeal = (a: BattleUnit) => {
    if (ratio(a) < 0.72) return true;
    if (!tmap || a.troops >= a.maxTroops * 0.92) return false;
    const inc = tmap.incomingDamageAt(a, a.x, a.y, a.y * s.width + a.x);
    return inc >= a.troops * 0.75;
  };

  // Deduplicate by itemId + target so multiple identical 콩 only generate one choice.
  const seen = new Set<string>();
  const push = (a: ItemAction) => {
    const k = `${a.itemId}:${a.target}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(a);
    }
  };

  for (let idx = 0; idx < inv.length; idx++) {
    const id = inv[idx];
    const spec = healingItemSpec(id);
    if (!spec) continue;
    const name = itemDisplayName(s, id);
    const inRange = inShape(spec.rangeShape);
    if (!inRange.length) continue;

    if (spec.area) {
      const hurt = inRange.filter((a) => (spec.kind === 1 ? needsProactiveHpHeal(a) : (a.flags & UnitFlag.Confused) !== 0 || a.morale < 50));
      const pHurt = [leader, vip].some((p) => p && hurt.some((a) => a.slot === p.slot && ratio(p) < 0.74));
      if (hurt.length >= 2 || pHurt) {
        push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: u.slot,
          text: `${u.name}: [선견 광역 도구] ${name} (${hurt.length}부대)`,
        });
      }
      continue;
    }

    // 1) 유비 & separate VIP HP/confusion recovery if in range and needed
    for (const pUnit of [leader, vip]) {
      if (pUnit && inRange.some((a) => a.slot === pUnit.slot) && usefulOn(pUnit, spec.kind)) {
        const needHp = (spec.kind & 1) !== 0 && (ratio(pUnit) < 0.78 || needsProactiveHpHeal(pUnit));
        const needCure = (spec.kind & 2) !== 0 && ((pUnit.flags & UnitFlag.Confused) !== 0 || pUnit.morale < 55);
        if (needHp || needCure) {
          const missing = Math.max(0, pUnit.maxTroops - pUnit.troops);
          const eff = needHp ? `+${Math.min(spec.baseHp, missing)} HP` : '사기·혼란 회복';
          const tag = pUnit.slot === s.leader ? '선견 유비 도구' : '선견 VIP 도구';
          push({
            slot: u.slot,
            itemIdx: idx,
            itemId: id,
            target: pUnit.slot,
            text: `${u.name}: [${tag}] ${name} → ${pUnit.name} (${eff})`,
          });
        }
      }
    }

    // 2) Lowest-HP or lethally-exposed ally (or self) — rollout decides whether spending the item beats conserving it
    if (spec.kind & 1) {
      const hurt = inRange
        .filter((a) => needsProactiveHpHeal(a) && usefulOn(a, spec.kind))
        .sort((a, b) => ratio(a) - ratio(b))[0];
      if (hurt) {
        const missing = Math.max(0, hurt.maxTroops - hurt.troops);
        push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: hurt.slot,
          text: `${u.name}: [선견 회복 도구] ${name} → ${hurt.name} (+${Math.min(spec.baseHp, missing)} HP)`,
        });
      }
    }

    // 3) Confused ally in range
    if (spec.kind & 2) {
      const conf = inRange.find((a) => (a.flags & UnitFlag.Confused) !== 0 && usefulOn(a, spec.kind));
      if (conf) {
        push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: conf.slot,
          text: `${u.name}: [선견 혼란 도구] ${name} → ${conf.name}`,
        });
      }
    }
  }

  // 4) Non-lethal offensive tactic book chip farming (0x22..0x2a: 초열서/소용돌이서/낙석서, +4..+16 EXP on idle turns)
  if (farming && !inFinish && needsExp(u) && !hasMpOverflowRisk(u) && s.enemies.length > 0) {
    const rain = WEATHER_TYPE[s.weather ?? 0] === RAIN;
    const bookEntries: { idx: number; id: number; element: 0 | 1 | 2; power: 0 | 1 | 2; rangeShape: number }[] = [];
    for (let idx = 0; idx < inv.length; idx++) {
      const id = inv[idx];
      const bSpec = tacticBookSpec(id);
      if (!bSpec) continue;
      if (bSpec.element === 0 && rain) continue;
      bookEntries.push({ idx, id, element: bSpec.element, power: bSpec.power, rangeShape: bSpec.rangeShape });
    }
    // Prefer cheapest book tier first (초열서/소용돌이서/낙석서) so rare high-tier books are conserved
    bookEntries.sort((a, b) => a.power - b.power);
    let addedBook = false;
    for (const b of bookEntries) {
      if (addedBook) break;
      const cells = new Set(rangeCells(gridField, u.x, u.y, b.rangeShape, false).map(([x, y]) => y * s.width + x));
      const validFoes = s.enemies
        .filter((e) => {
          if (e.troops <= 2) return false;
          if (s.enemies.length === 1 && ratio(e) < 0.35) return false;
          const eIdx = e.y * s.width + e.x;
          if (!cells.has(eIdx)) return false;
          const eTerr = terrain ? (terrain[eIdx] ?? 0) : 0;
          return tacticTerrainOk(b.element, eTerr);
        })
        .sort((a, b2) => b2.level - a.level || b2.troops - a.troops);
      const tgt = validFoes[0];
      if (!tgt) continue;
      const name = itemDisplayName(s, b.id);
      push({
        slot: u.slot,
        itemIdx: b.idx,
        itemId: b.id,
        target: tgt.slot,
        text: `${u.name}: [선견 병법서] ${name} → ${tgt.name}`,
      });
      addedBook = true;
    }
  }

  return out;
}

/**
 * Finds the safest reachable tile from which `u` can heal, cure confusion, or feed a healing item to a
 * wounded/confused leader, VIP, or critical ally who is currently out of cast/item range.
 */
function findRescueApproachCell(
  s: BattleState,
  u: BattleUnit,
  terrain: Uint8Array,
  tmap: TacticalMap,
  occupied: Set<number>,
  vipSlot: number,
): { x: number; y: number } | null {
  if ((u.flags & (UnitFlag.Confused | UnitFlag.Acted)) !== 0) return null;
  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((a) => a.slot < PLAYER_SLOTS && a.slot !== u.slot);
  const leader = s.bySlot.get(s.leader);
  const vip = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;

  const shapes: { shape: number; kind: number }[] = [];
  if (!hasMpOverflowRisk(u)) {
    const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
    const cures = avail.filter((t) => (healKind(t) & 2) !== 0).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    const hpHeals = avail.filter((t) => t >= 24 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    if (cures.length) shapes.push({ shape: TACTIC_POWER[cures[0]] | 0x80, kind: healKind(cures[0]) });
    if (hpHeals.length) shapes.push({ shape: TACTIC_POWER[hpHeals[0]] | 0x80, kind: healKind(hpHeals[0]) });
  }
  if (u.items) {
    let bestSpec: ReturnType<typeof healingItemSpec> = null;
    for (const id of u.items) {
      const spec = healingItemSpec(id);
      if (!spec || spec.area || (spec.kind & 1) === 0) continue;
      if (!bestSpec || (spec.kind === 1 && bestSpec.kind !== 1) || (spec.kind === bestSpec.kind && spec.power < bestSpec.power)) {
        bestSpec = spec;
      }
    }
    if (bestSpec) shapes.push({ shape: bestSpec.rangeShape, kind: bestSpec.kind });
  }
  if (!shapes.length) return null;

  const targets: BattleUnit[] = [];
  for (const prio of [leader, vip]) {
    if (!prio || prio.slot === u.slot) continue;
    if ((prio.flags & UnitFlag.Confused) !== 0 || ratio(prio) < 0.78) targets.push(prio);
  }
  const hurtAlly = allies
    .filter((a) => a.slot !== s.leader && a.slot !== vipSlot && (ratio(a) < 0.62 || (a.flags & UnitFlag.Confused) !== 0))
    .sort((a, b) => ratio(a) - ratio(b))[0];
  if (hurtAlly) targets.push(hurtAlly);
  if (!targets.length) return null;

  const cells = reachableCells(u, s, terrain, occupied, new Set()).filter((c) => c.x !== u.x || c.y !== u.y);
  if (!cells.length) return null;

  for (const tgt of targets) {
    const tgtConf = (tgt.flags & UnitFlag.Confused) !== 0;
    const tgtOff = { cls: tgt.cls, level: tgt.level, hp: tgt.troops } as Parameters<typeof healUseful>[1];
    for (const { shape, kind } of shapes) {
      if (tgtConf && (kind & 2) === 0 && ratio(tgt) >= 0.78) continue;
      if (!healUseful(kind, tgtOff, tgt.morale, tgtConf)) continue;
      if (rangeCells(gridField, u.x, u.y, shape, true).some(([x, y]) => x === tgt.x && y === tgt.y)) continue;

      let bestCell: { x: number; y: number; score: number } | null = null;
      for (const c of cells) {
        if (!rangeCells(gridField, c.x, c.y, shape, true).some(([x, y]) => x === tgt.x && y === tgt.y)) continue;
        const sc =
          Math.max(0, tmap.defAt(c.idx)) -
          tmap.attackersAt(c.x, c.y) * 18 -
          tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) * 1.4 +
          (RECOVERY.has(terrain[c.idx]) ? 20 : 0);
        if (!bestCell || sc > bestCell.score) bestCell = { x: c.x, y: c.y, score: sc };
      }
      if (bestCell) return { x: bestCell.x, y: bestCell.y };
    }
  }
  return null;
}

/**
 * Picks the best single enemy to focus-kill piecemeal (각개격파):
 * - Prefers mobile enemies first when mixed with sleeping WAIT/HOLD garrison.
 * - Prefers enemies isolated far from the rest of the enemy pack and reachable by our squad.
 */
function pickIsolatedVanguard(s: BattleState, victorySlot: number, avoidBoss: boolean): BattleUnit | null {
  if (!s.enemies.length || !s.ours.length) return null;
  const mobile = s.enemies.filter((e) => !isSleepingEnemy(e));
  let pool = mobile.length > 0 ? mobile : s.enemies;
  if (avoidBoss) {
    const nonBoss = pool.filter((e) => e.slot !== victorySlot);
    if (nonBoss.length > 0) pool = nonBoss;
  }
  const cx = s.ours.reduce((a, u) => a + u.x, 0) / s.ours.length;
  const cy = s.ours.reduce((a, u) => a + u.y, 0) / s.ours.length;
  const ourCenter = { x: cx, y: cy };

  let best: BattleUnit | null = null;
  let bestScore = -Infinity;
  for (const e of pool) {
    let minOtherEnemy = 10;
    let closeBuddies = 0;
    for (const o of s.enemies) {
      if (o.slot === e.slot) continue;
      const d = dist(e, o);
      if (d < minOtherEnemy) minOtherEnemy = d;
      if (d <= 3) closeBuddies++;
    }
    const ourDist = dist(ourCenter, e);
    const casterBonus = e.cls === CLASS_SORCERER && e.mp >= 4 ? 14 : 0;
    const score =
      Math.min(minOtherEnemy, 6) * 8 -
      closeBuddies * 7 -
      ourDist * 4.5 +
      (1 - ratio(e)) * 24 +
      casterBonus;
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return best;
}

/** Builds 6..16 diverse individual order choices for a single unit during coordinate ascent. */
export function unitOrderChoices(
  s: BattleState,
  u: BattleUnit,
  terrain: Uint8Array,
  tmap: TacticalMap,
  current: Order,
  occupied: Set<number>,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
  inFinish: boolean = false,
  farming: boolean = true,
  vipSlot: number = NONE,
  exitDistMap: Int16Array | null = null,
  exitTarget: { x: number; y: number } | null = null,
  cmdDistMap: Int16Array | null = null,
): Order[] {
  const choices: Order[] = [];
  const seen = new Set<string>();
  const add = (o: Order) => {
    const k = `${o.mode}:${o.target}:${o.tx},${o.ty}`;
    if (!seen.has(k)) {
      seen.add(k);
      choices.push(o);
    }
  };

  add(current);
  if (hasMpOverflowRisk(u)) return choices;

  const emptyClaimed = new Set<number>();
  const cells = reachableCells(u, s, terrain, occupied, emptyClaimed);

  const combatCrisis = isCombatCrisis(s.ours.length, s.enemies.length);

  // 0) Exit objective choices (always on escape-only stages, AND as emergency fallback in inFinish or squad crisis on dual-victory stages!)
  if ((stageIntel?.preferredVictory === 'exit' || inFinish || combatCrisis) && stageIntel && stageIntel.exits.length > 0) {
    const ex = stageIntel.exits[0];
    const isRunner = ex.officer === u.officer || (ex.officer === 0x400 && u.slot === s.leader);
    const cx = exitTarget ? exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const cy = exitTarget ? exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const exitCostAt = (x: number, y: number, idx: number) => {
      if (exitDistMap && exitDistMap[idx] < EXIT_UNREACHABLE) return exitDistMap[idx];
      return dist({ x, y }, { x: cx, y: cy });
    };
    const runnerUnreachable = Boolean(exitDistMap && exitDistMap[u.y * s.width + u.x] >= EXIT_UNREACHABLE);
    if (isRunner && cells.length && !runnerUnreachable) {
      const exitBest = cells
        .slice()
        .sort(
          (a, b) =>
            (isInExitZone(stageIntel, u.officer, b.x, b.y) ? 1 : 0) -
              (isInExitZone(stageIntel, u.officer, a.x, a.y) ? 1 : 0) ||
            exitCostAt(a.x, a.y, a.idx) - exitCostAt(b.x, b.y, b.idx) ||
            tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y),
        )[0];
      if (exitBest) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: exitBest.x,
          ty: exitBest.y,
          text: `${u.name}: ${stageIntel.preferredVictory !== 'exit' ? '비상 탈출 이동' : '탈출 지점 신속 이동'} (${exitBest.x},${exitBest.y})`,
        });
        add({
          slot: u.slot,
          mode: MODE_MOVE,
          target: NONE,
          tx: exitBest.x,
          ty: exitBest.y,
          text: `${u.name}: 탈출 지점 교전 이동 (${exitBest.x},${exitBest.y})`,
        });
      }
      // Also emit direct native pathfinding toward (cx, cy) so MAIN.EXE floodMove routes cleanly around obstacles.
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: cx,
        ty: cy,
        text: `${u.name}: ${stageIntel.preferredVictory !== 'exit' ? '비상 탈출 직행' : '탈출 지점 직행'} (${cx},${cy})`,
      });
    } else if (stageIntel.preferredVictory === 'exit' && cells.length) {
      const escortRetreat = cells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          -exitCostAt(x.x, x.y, x.idx) * 12 -
          tmap.attackersAt(x.x, x.y) * 20 +
          Math.max(0, tmap.defAt(x.idx)) * 1.4;
        return sc(c) > sc(best) ? c : best;
      });
      if (escortRetreat.x !== u.x || escortRetreat.y !== u.y) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: escortRetreat.x,
          ty: escortRetreat.y,
          text: `${u.name}: 탈출 동반 철수 (${escortRetreat.x},${escortRetreat.y})`,
        });
      }
    }
  }

  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
  const isProtected = u.slot === s.leader || u.slot === vipSlot;
  const mixedAggro = tmap.hasMobileEnemies && tmap.hasSleepingEnemies;
  const imminentReinforce = Boolean(hasImminentTurnAmbush(stageIntel, s.turn, 5));
  const isolateSleeping = !inFinish && (mixedAggro || imminentReinforce);

  const commander = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  const finishFighterCrunch =
    inFinish &&
    !isProtected &&
    !isSupport &&
    (remaining <= 6 || Boolean(commander && dist(u, commander) > Math.max(1, classReach(u.cls))));
  const nonBossAll = s.enemies.filter((e) => e.slot !== victorySlot);
  const sweepFirst = farming && !inFinish && nonBossAll.length >= 1;

  // Duel & Special Adjacency Event (persuasion/defection) awareness:
  // - If `u` is the actor for a READY duel/adjEvent, offer an explicit adjacent trigger candidate
  //   (sorted by survival/incoming damage — never dive a wounded duelist into a lethal 4-enemy pack!).
  // - If `u` is the actor for a DEFERRED duel/adjEvent (boss/ending event while other enemies remain),
  //   avoid stepping orthogonally adjacent prematurely!
  // - If `u` is NOT the actor for an active duel/adjEvent, avoid killing/focusing that rival!
  const deferredRivalsForMe: BattleUnit[] = [];
  const protectedDuelRivals = new Set<number>();
  let hasProtectedUnlockRival = false;
  const registerEvent = (
    ev: { actorOfficer: number; enemyOfficer: number; endsBattle?: boolean; removesCount?: number; routsOfficers?: number[]; unlocksMap?: boolean },
    label: string,
  ) => {
    const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
    if (!rival) return;
    const isMe = ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer;
    const deferred = isEventDeferred(ev, s, victorySlot, inFinish, farming, isolateSleeping);
    if (isMe && !deferred) {
      const endsNow = isBattleEndingEvent(ev, s, victorySlot);
      const safeAdjPool = cells.filter(
        (c) =>
          dist(c, rival) === 1 &&
          (inFinish || ev.unlocksMap || endsNow || tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.85),
      );
      const adj = safeAdjPool.sort(
        (a, b) =>
          tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx) ||
          Math.max(0, tmap.defAt(b.idx)) - Math.max(0, tmap.defAt(a.idx)),
      )[0];
      if (adj) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: adj.x,
          ty: adj.y,
          text: `${u.name}: ${label} 인접 돌입 (${adj.x},${adj.y})`,
        });
      } else {
        const enemiesNearRival = s.enemies.filter((e) => e.slot !== rival.slot && dist(e, rival) <= 3).length;
        const unsafeSoloDive =
          !inFinish && !ev.unlocksMap && (ratio(u) < 0.62 || (enemiesNearRival >= 3 && ratio(u) < 0.85));
        if (!unsafeSoloDive) {
          // Side-grunt-immune MODE_MOVE_ONLY sprint toward the duel rival so MAIN.EXE doesn't get distracted!
          const curDist = dist(u, rival);
          const closerCells = cells.filter((c) => dist(c, rival) < curDist);
          const safeCloser =
            inFinish || ev.unlocksMap
              ? closerCells
              : closerCells.filter(
                  (c) =>
                    tmap.attackersAt(c.x, c.y) <= 2 &&
                    tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
                );
          const marchStep = (safeCloser.length ? safeCloser : inFinish || ev.unlocksMap ? closerCells : []).sort(
            (a, b) =>
              dist(a, rival) - dist(b, rival) ||
              tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx),
          )[0];
          if (marchStep) {
            add({
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: marchStep.x,
              ty: marchStep.y,
              text: `${u.name}: ${label} 돌파 이동 (${marchStep.x},${marchStep.y})`,
            });
          }
          add({
            slot: u.slot,
            mode: MODE_MOVE,
            target: rival.slot,
            tx: rival.x,
            ty: rival.y,
            text: `${u.name}: ${label} 접근 → ${rival.name}`,
          });
        }
      }
    } else if (isMe && deferred) {
      deferredRivalsForMe.push(rival);
    } else if (!isMe) {
      protectedDuelRivals.add(rival.slot);
      if (ev.unlocksMap) hasProtectedUnlockRival = true;
    }
  };
  for (const d of stageIntel?.duels ?? []) registerEvent(d, '일기토');
  for (const ev of stageIntel?.adjEvents ?? []) registerEvent(ev, '특수 인접');
  const avoidDeferredDuel = (x: number, y: number) =>
    deferredRivalsForMe.some((r) => Math.abs(x - r.x) + Math.abs(y - r.y) === 1);

  // Treasure pickup candidate for eligible units when turns remain
  if (!inFinish && stageIntel?.treasures?.length && ratio(u) >= 0.55) {
    for (const tr of stageIntel.treasures) {
      if (tr.officer !== 0x400 && tr.officer !== u.officer) continue;
      const tcx = Math.floor((tr.x1 + tr.x2) / 2);
      const tcy = Math.floor((tr.y1 + tr.y2) / 2);
      if (dist(u, { x: tcx, y: tcy }) > 14) continue;
      const bestStep = cells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          (isInTreasureZone(stageIntel, u.officer, x.x, x.y) ? 400 : 0) -
          dist(x, { x: tcx, y: tcy }) * 14 -
          tmap.attackersAt(x.x, x.y) * 8;
        return sc(c) > sc(best) ? c : best;
      });
      if (bestStep.x !== u.x || bestStep.y !== u.y) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: bestStep.x,
          ty: bestStep.y,
          text: `${u.name}: 보물 회수 이동 (${bestStep.x},${bestStep.y})`,
        });
      }
    }
  }

  // If sweeping non-boss enemies and standing in range of a wounded enemy commander, offer a MODE_MOVE_ONLY
  // disengage toward remaining non-boss enemies so we don't accidentally kill the boss via counterattack/tactic!
  if (sweepFirst && commander && ratio(commander) < 0.55 && dist(u, commander) <= Math.max(2, classReach(u.cls))) {
    const nbTarget = nonBossAll.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
    const stepAway = cells
      .filter((c) => dist(c, commander) > Math.max(2, classReach(u.cls)) && !avoidDeferredDuel(c.x, c.y))
      .sort((a, b) => dist(a, nbTarget) - dist(b, nbTarget) + (tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y)) * 2)[0];
    if (stepAway) {
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: stepAway.x,
        ty: stepAway.y,
        text: `${u.name}: 보스 보존 이동 (${stepAway.x},${stepAway.y})`,
      });
    }
  }

  // During inFinish, emit a side-grunt-immune breakthrough march (MODE_MOVE_ONLY along walkable cmdDistMap)
  // or direct corridor-blocker strike so MAIN.EXE's evaluateCell (+70 side grunt phys > +30 approach) never stalls the boss rush!
  if (inFinish && commander && !isSupport && (!isProtected || ratio(u) >= 0.45)) {
    const march = pickBossMarchOrder(u, commander, s, terrain, occupied, new Set<number>(), cmdDistMap, '보스 집중 돌파');
    add(march);
  }

  // Active healer & band escort movement candidates:
  // Prevents 수송대/군악대 from camping 12 tiles away while 유비 or fighters are wounded or advancing!
  if ((u.cls === CLASS_SUPPLY || (u.cls !== CLASS_BAND && canCastHpHeal(u, s.learnTable))) && u.mp >= 4) {
    const hurtTgt = findPriorityWoundedAlly(s, vipSlot, u.slot);
    if (hurtTgt && dist(u, hurtTgt) > 2) {
      const healStep = pickSafeSupportStep(u, hurtTgt, s, terrain, occupied, emptyClaimed, tmap);
      if (healStep) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: healStep.x,
          ty: healStep.y,
          text: `${u.name}: 치유 합류 이동 (${healStep.x},${healStep.y})`,
        });
      }
    }
  }
  if (u.cls === CLASS_BAND) {
    const centroid = squadRearCentroid(s, u.slot);
    if (centroid && dist(u, centroid) > 3) {
      const bandStep = pickSafeSupportStep(u, centroid, s, terrain, occupied, emptyClaimed, tmap);
      if (bandStep) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: bandStep.x,
          ty: bandStep.y,
          text: `${u.name}: 군악대 합류 이동 (${bandStep.x},${bandStep.y})`,
        });
      }
    }
  }

  if (!finishFighterCrunch) {
    add({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 현위치 사수 대기` });
    if (!isProtected) {
      add({ slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 사정거리 진입 대기` });
    }
  }
  const bossCloserThanNonBoss =
    sweepFirst &&
    Boolean(commander) &&
    nonBossAll.length > 0 &&
    dist(u, commander!) <= Math.min(...nonBossAll.map((e) => dist(u, e)));
  const nearestFoe = s.enemies.length
    ? s.enemies.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a))
    : undefined;
  const nearestIsProtectedDuelRival =
    Boolean(nearestFoe && protectedDuelRivals.has(nearestFoe.slot)) &&
    (!inFinish || hasProtectedUnlockRival);
  const blockNearestAttack =
    deferredRivalsForMe.length > 0 ||
    bossCloserThanNonBoss ||
    nearestIsProtectedDuelRival ||
    (isProtected && ratio(u) < 0.72);
  if ((!isSupport || inFinish) && !blockNearestAttack) {
    add({ slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 가까운 적 교전` });
  }

  const mobilePool = s.enemies.filter((e) => !isSleepingEnemy(e));
  const basePool = isolateSleeping && mobilePool.length > 0 ? mobilePool : s.enemies;
  const nonBossBase = basePool.filter((e) => e.slot !== victorySlot);
  const activePool = sweepFirst && nonBossBase.length > 0 ? nonBossBase : basePool;
  const isolatedVanguard = pickIsolatedVanguard(s, victorySlot, sweepFirst || !inFinish);
  const sortedByDanger = activePool
    .slice()
    .sort(
      (a, b) =>
        (b.cls === CLASS_SORCERER && b.mp >= 4 ? 1 : 0) - (a.cls === CLASS_SORCERER && a.mp >= 4 ? 1 : 0) ||
        dist(u, a) - dist(u, b),
    );
  const weakest = activePool.reduce((a, e) => (ratio(e) + dist(u, e) * 0.08 < ratio(a) + dist(u, a) * 0.08 ? e : a));
  const nonBossWeakest = activePool
    .filter((e) => e.slot !== victorySlot)
    .sort((a, b) => ratio(a) + dist(u, a) * 0.08 - (ratio(b) + dist(u, b) * 0.08))[0];
  const bossBlocker = commander
    ? s.enemies
        .filter((e) => e.slot !== commander.slot && dist(e, commander) <= 2)
        .sort((a, b) => dist(u, a) - dist(u, b) || ratio(a) - ratio(b))[0]
    : undefined;
  const crisisBossKill = Boolean(commander && !protectedDuelRivals.has(commander.slot) && ratio(commander) <= 0.15);
  const focusList =
    isSupport && !inFinish
      ? []
      : inFinish
        ? [commander, bossBlocker, weakest, sortedByDanger[0]]
        : sweepFirst || isolateSleeping
          ? crisisBossKill
            ? [isolatedVanguard, sortedByDanger[0], nonBossWeakest, weakest, commander]
            : [isolatedVanguard, sortedByDanger[0], nonBossWeakest, weakest]
          : [isolatedVanguard, sortedByDanger[0], weakest, nonBossWeakest, commander];
  for (const foe of focusList) {
    if (!foe) continue;
    if (sweepFirst && foe.slot === victorySlot && !crisisBossKill) continue;
    if (protectedDuelRivals.has(foe.slot) && !finishFighterCrunch) continue;
    add({
      slot: u.slot,
      mode: MODE_MOVE,
      target: foe.slot,
      tx: foe.x,
      ty: foe.y,
      text: `${u.name}: ${foe.name} 집중 공격`,
    });
  }

  const avoidExitTrap =
    !inFinish && stageIntel?.preferredVictory === 'combat-team-exp' && stageIntel.exits.length > 0
      ? (x: number, y: number) => isInExitZone(stageIntel, u.officer, x, y)
      : () => false;
  const leader = s.bySlot.get(s.leader);
  const hasNonProtectedAlly = s.ours.some((a) => a.slot !== s.leader && a.slot !== vipSlot);
  const avoidAmbush =
    stageIntel?.ambushes?.length &&
    ((isProtected && hasNonProtectedAlly) || (!inFinish && ((leader && ratio(leader) < 0.75) || tmap.hasMobileEnemies)))
      ? (x: number, y: number) => isInAmbushZone(stageIntel, u.officer, x, y)
      : () => false;

  const myReach = classReach(u.cls);
  const closest = activePool.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
  const curDist = dist(u, closest);

  // 1) Guaranteed 1-hit physical kill candidate (0 MP, zero counterattack, full kill EXP — prefer over wasting tactics!)
  if (!isSupport && myReach > 0) {
    let bestKill: { c: { x: number; y: number; idx: number }; foe: BattleUnit; score: number } | null = null;
    for (const c of cells) {
      if (avoidExitTrap(c.x, c.y) || avoidAmbush(c.x, c.y) || avoidDeferredDuel(c.x, c.y)) continue;
      if (isolateSleeping && tmap.sleepingAttackersAt(c.x, c.y) > 0) continue;
      const foe = findGuaranteedPhysicalKill(s, u, c.x, c.y, terrain);
      if (!foe) continue;
      if (sweepFirst && foe.slot === victorySlot) continue;
      if (protectedDuelRivals.has(foe.slot)) continue;
      if (isolateSleeping && isSleepingEnemy(foe)) continue;
      const def = Math.max(0, tmap.defAt(c.idx));
      const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
      const atk = tmap.attackersAt(c.x, c.y);
      const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
      const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
      const sc =
        (foe.slot === victorySlot && inFinish ? 120 : 0) +
        (foe.cls === CLASS_SORCERER ? 65 : 0) +
        foe.level * 2 +
        def * 0.8 +
        clsAff * 0.6 -
        atk * 14 -
        haz * 1.2 -
        (inc >= u.troops ? 90 : inc * 0.04);
      if (!bestKill || sc > bestKill.score) bestKill = { c, foe, score: sc };
    }
    if (bestKill) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: bestKill.foe.slot,
        tx: bestKill.c.x,
        ty: bestKill.c.y,
        text: `${u.name}: 근접 마무리 처치 (${bestKill.c.x},${bestKill.c.y}) → ${bestKill.foe.name}`,
      });
    }
  }

  // 2) Offensive tactic firing positions (element-agnostic: 화계/수계/낙석 + native AoE multi-hit '+' cluster!)
  //    Positions the caster on high-DEF/safe ground within tactic range of an enemy standing on matching terrain!
  if (!isSupport && (u.flags & (UnitFlag.Confused | UnitFlag.Acted)) === 0) {
    const availOff = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).filter(
      (t) => t <= 14,
    );
    if (availOff.length > 0) {
      const gridField = { width: s.width, height: s.height } as Field;
      const rain = WEATHER_TYPE[s.weather ?? 0] === RAIN;
      let bestTac: { c: { x: number; y: number; idx: number }; foe: BattleUnit; elem: number; score: number } | null = null;
      let secondTac: { c: { x: number; y: number; idx: number }; foe: BattleUnit; elem: number; score: number } | null = null;
      let bestAoe: { c: { x: number; y: number; idx: number }; foe: BattleUnit; elem: number; hits: number; score: number } | null = null;
      for (const c of cells) {
        if (avoidExitTrap(c.x, c.y) || avoidAmbush(c.x, c.y) || avoidDeferredDuel(c.x, c.y)) continue;
        const sleepAtk = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) : 0;
        if (sleepAtk > 0) continue;
        // Skip recommending tactic firing from a cell where we already have a guaranteed 0-MP physical kill
        const physKill = findGuaranteedPhysicalKill(s, u, c.x, c.y, terrain);
        const def = Math.max(0, tmap.defAt(c.idx));
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const atk = tmap.attackersAt(c.x, c.y);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        let cellBestFoe: BattleUnit | null = null;
        let cellBestElem = 0;
        let cellBestVal = 0;
        let cellAoeFoe: BattleUnit | null = null;
        let cellAoeElem = 0;
        let cellAoeHits = 0;
        let cellAoeVal = 0;
        for (const t of availOff) {
          const elem = Math.trunc(t / 5);
          if (elem === 0 && rain) continue;
          const isAoe = t % 5 >= 3;
          const pw = TACTIC_POWER[t];
          const reachSet = new Set(rangeCells(gridField, c.x, c.y, pw | 0x80, false).map(([rx, ry]) => ry * s.width + rx));
          for (const foe of activePool) {
            if (physKill && foe.slot === physKill.slot && !isAoe) continue;
            if (sweepFirst && foe.slot === victorySlot) continue;
            if (protectedDuelRivals.has(foe.slot)) continue;
            const fIdx = foe.y * s.width + foe.x;
            if (!reachSet.has(fIdx)) continue;
            const fTerr = terrain[fIdx];
            if (!tacticTerrainOk(elem, fTerr)) continue;
            let est = (pw * 4 + elem + 2) * 100 + u.intel * 2 - foe.intel;
            if (resistsTactics(foe.cls)) est = Math.trunc(est / 2);
            if ((elem === 0 && fTerr === TERRAIN_FOREST) || (elem === 1 && rain)) est = Math.trunc(est * 1.25);
            const effDmg = Math.min(Math.max(40, est), foe.troops);
            // Count native '+' cross splash targets when tactic is AoE (대초열/대화룡/대탁류/대해일/대산사태/대산붕)
            let splashCount = 0;
            let unsafeSplash = false;
            if (isAoe) {
              for (const other of s.enemies) {
                if (other.slot === foe.slot || dist(other, foe) !== 1) continue;
                const oTerr = terrain[other.y * s.width + other.x];
                if (!tacticTerrainOk(elem, oTerr)) continue;
                if (protectedDuelRivals.has(other.slot) || (sweepFirst && other.slot === victorySlot)) {
                  unsafeSplash = true;
                  break;
                }
                splashCount++;
              }
              if (unsafeSplash) continue;
            }
            // Element-agnostic tactical value: damage + multi-hit EXP + kill bonus + ranged no-counter + DEF-bypass - MP cost
            const rangedNoCounter = dist(c, foe) > myReach ? 16 : 0;
            const defBypass = tmap.defAt(fIdx) >= 20 ? 12 : 0;
            const tacKill = effDmg >= foe.troops ? 26 : 0;
            const multiHitBonus = splashCount > 0 ? splashCount * 55 : 0;
            const val =
              effDmg * 0.22 * (1 + splashCount * 0.8) +
              multiHitBonus +
              rangedNoCounter +
              defBypass +
              tacKill +
              (foe.slot === victorySlot && inFinish ? 60 : 0) -
              TACTIC_MP[t] * 0.8;
            if (val > cellBestVal) {
              cellBestVal = val;
              cellBestFoe = foe;
              cellBestElem = elem;
            }
            if (isAoe && splashCount >= 1 && val > cellAoeVal) {
              cellAoeVal = val;
              cellAoeFoe = foe;
              cellAoeElem = elem;
              cellAoeHits = 1 + splashCount;
            }
          }
        }
        if (cellBestFoe) {
          const sc = cellBestVal + def * 1.1 + clsAff * 0.8 - atk * 14 - haz * 1.5;
          if (!bestTac || sc > bestTac.score) {
            secondTac = bestTac;
            bestTac = { c, foe: cellBestFoe, elem: cellBestElem, score: sc };
          } else if (!secondTac || sc > secondTac.score) {
            secondTac = { c, foe: cellBestFoe, elem: cellBestElem, score: sc };
          }
        }
        if (cellAoeFoe) {
          const scAoe = cellAoeVal + def * 1.1 + clsAff * 0.8 - atk * 14 - haz * 1.5;
          if (!bestAoe || scAoe > bestAoe.score) {
            bestAoe = { c, foe: cellAoeFoe, elem: cellAoeElem, hits: cellAoeHits, score: scAoe };
          }
        }
      }
      if (bestAoe) {
        const elemTag = bestAoe.elem === 1 ? '수계' : bestAoe.elem === 0 ? '화계' : '낙석';
        add({
          slot: u.slot,
          mode: MODE_MOVE,
          target: bestAoe.foe.slot,
          tx: bestAoe.c.x,
          ty: bestAoe.c.y,
          text: `${u.name}: ${elemTag} 광역 다중 책략 (${bestAoe.hits}부대) → ${bestAoe.foe.name}`,
        });
      }
      for (const pick of [bestTac, secondTac]) {
        if (!pick) continue;
        const elemTag = pick.elem === 1 ? '수계' : pick.elem === 0 ? '화계' : '낙석';
        add({
          slot: u.slot,
          mode: MODE_MOVE,
          target: pick.foe.slot,
          tx: pick.c.x,
          ty: pick.c.y,
          text: `${u.name}: ${elemTag} 책략 사격 (${pick.c.x},${pick.c.y}) → ${pick.foe.name}`,
        });
      }
    }
  }

  // 3) Class-exclusive terrain stronghold positioning:
  //    - MoveType 3 (산적·무도가·맹수계): claim +30% mountain ridge (impassable to all other move types)
  //    - MoveType 0 (보병·궁병·책사계) vs enemy cavalry (MoveType 1): claim +20% forest (impassable to cavalry)
  const myMt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  if (!inFinish && myMt === 3) {
    const mtnCells = cells
      .filter((c) => terrain[c.idx] === 2 && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y))
      .map((c) => {
        const dFront = dist(c, closest);
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 65 : 0;
        const atk = tmap.attackersAt(c.x, c.y);
        const canHit = myReach > 0 && minEnemyDist(s, c) <= myReach;
        const sc = (canHit ? 42 : 0) + (curDist - dFront) * 6 + 38 - atk * 6 - sleepPen;
        return { c, sc };
      })
      .sort((a, b) => b.sc - a.sc);
    if (mtnCells[0]) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: NONE,
        tx: mtnCells[0].c.x,
        ty: mtnCells[0].c.y,
        text: `${u.name}: 산지 거점 교전 (${mtnCells[0].c.x},${mtnCells[0].c.y}, 방어+30%)`,
      });
    }
  } else if (!inFinish && myMt === 0 && !isSupport && activePool.some((e) => (CLASS_MOVE_TYPE[e.cls] ?? 0) === 1)) {
    const forestCells = cells
      .filter((c) => terrain[c.idx] === TERRAIN_FOREST && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y))
      .map((c) => {
        const dFront = dist(c, closest);
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 65 : 0;
        const atk = tmap.attackersAt(c.x, c.y);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const canHit = myReach > 0 && minEnemyDist(s, c) <= myReach;
        const sc = (canHit ? 34 : 0) + (curDist - dFront) * 5 + 24 - atk * 8 - haz * 1.4 - sleepPen;
        return { c, sc };
      })
      .sort((a, b) => b.sc - a.sc);
    if (forestCells[0]) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: NONE,
        tx: forestCells[0].c.x,
        ty: forestCells[0].c.y,
        text: `${u.name}: 숲 거점 교전 (${forestCells[0].c.x},${forestCells[0].c.y}, 방어+20%)`,
      });
    }
  }

  // 3b) Counterattack EXP stronghold (CLASS_ATTACK_TYPE === 0 melee counter-capable fighters during safe farming):
  //     Hold a high-DEF tile in range of 1..2 melee foes so enemy-phase counterattacks generate +4..+8 extra EXP safely!
  if (
    farming &&
    !inFinish &&
    !isSupport &&
    !isProtected &&
    CLASS_ATTACK_TYPE[u.cls] === 0 &&
    needsExp(u) &&
    ratio(u) >= 0.72
  ) {
    const counterCell = cells
      .filter((c) => {
        if (avoidExitTrap(c.x, c.y) || avoidAmbush(c.x, c.y) || avoidDeferredDuel(c.x, c.y)) return false;
        if (isolateSleeping && tmap.sleepingAttackersAt(c.x, c.y) > 0) return false;
        const atk = tmap.attackersAt(c.x, c.y);
        if (atk < 1 || atk > 2) return false;
        if (tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) > 0) return false;
        if (tmap.incomingDamageAt(u, c.x, c.y, c.idx) >= u.troops * 0.42) return false;
        const def = Math.max(0, tmap.defAt(c.idx));
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        if (def < 15 && clsAff < 10) return false;
        return activePool.some(
          (e) =>
            !protectedDuelRivals.has(e.slot) &&
            !(sweepFirst && e.slot === victorySlot) &&
            classReach(e.cls) === 1 &&
            dist(c, e) <= (CLASS_MOVE[e.cls] ?? 4) + 1,
        );
      })
      .sort(
        (a, b) =>
          Math.max(0, tmap.defAt(b.idx)) +
          classTerrainBonus(u.cls, terrain[b.idx]) -
          (Math.max(0, tmap.defAt(a.idx)) + classTerrainBonus(u.cls, terrain[a.idx])) ||
          tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx),
      )[0];
    if (counterCell) {
      const def = Math.max(0, tmap.defAt(counterCell.idx));
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: counterCell.x,
        ty: counterCell.y,
        text: `${u.name}: 반격 거점 선점 (${counterCell.x},${counterCell.y}, 방어+${def}%)`,
      });
    }
  }

  // During inFinish, always offer top boss-closing attack positions so fighters surround and strike the boss directly!
  if (inFinish && commander && (!isSupport || ratio(u) >= 0.6)) {
    const curCmdDist = dist(u, commander);
    const bossCells = cells
      .filter((c) => (c.x !== u.x || c.y !== u.y) && !avoidAmbush(c.x, c.y) && dist(c, commander) <= curCmdDist)
      .map((c) => {
        const dCmd = dist(c, commander);
        const canHitBoss = myReach > 0 && dCmd <= myReach;
        const def = Math.max(0, tmap.defAt(c.idx));
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const atk = tmap.attackersAt(c.x, c.y);
        const score = (canHitBoss ? 48 : 0) + (curCmdDist - dCmd) * 14 + def * 0.6 + clsAff * 0.4 - haz * 0.8 - atk * 4;
        return { c, score, def };
      })
      .sort((a, b) => b.score - a.score);
    for (const pick of bossCells.slice(0, 2)) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: commander.slot,
        tx: pick.c.x,
        ty: pick.c.y,
        text: `${u.name}: 보스 포위 교전 (${pick.c.x},${pick.c.y}, 방어+${pick.def}%)`,
      });
    }
  }

  if (!isSupport || inFinish) {
    const attackScored = cells
      .filter((c) => (c.x !== u.x || c.y !== u.y) && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y) && !avoidDeferredDuel(c.x, c.y))
      .map((c) => {
        const def = Math.max(0, tmap.defAt(c.idx));
        const tAdv = tmap.terrainAdvantageAt(c.x, c.y, c.idx);
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const atk = tmap.attackersAt(c.x, c.y);
        const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
        const lethalPen = inc >= u.troops ? 85 : inc >= u.troops * 0.72 ? 32 : 0;
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 65 : 0;
        const ed = minEnemyDist(s, c);
        const canHit = myReach > 0 && ed <= myReach;
        const score =
          tAdv * 1.15 +
          clsAff * 0.9 +
          (canHit ? 14 : 0) +
          (curDist - dist(c, closest)) * 3.0 -
          haz * 1.3 -
          atk * 9 -
          lethalPen -
          sleepPen;
        return { c, score, def, haz, atk };
      })
      .sort((a, b) => b.score - a.score);

    for (const pick of attackScored.slice(0, finishFighterCrunch ? 1 : 2)) {
      add({
        slot: u.slot,
        mode: MODE_MOVE,
        target: NONE,
        tx: pick.c.x,
        ty: pick.c.y,
        text: `${u.name}: 선견 지형 교전 (${pick.c.x},${pick.c.y}, 방어+${pick.def}%)`,
      });
    }
  }

  if (!finishFighterCrunch) {
    const otherAllies = s.ours.filter((a) => a.slot !== u.slot);
    const curInc = tmap.incomingDamageAt(u, u.x, u.y, u.y * s.width + u.x);
    const needsRetreat = isProtected || isSupport || ratio(u) < 0.65 || curInc >= u.troops * 0.72;
    const healers = otherAllies.filter(
      (a) =>
        a.cls === CLASS_SUPPLY ||
        a.cls === CLASS_BAND ||
        a.cls === CLASS_SORCERER ||
        (a.items?.some((id) => id !== NONE && healingItemSpec(id) !== null) ?? false),
    );
    const exitZoneSafe = stageIntel?.exits.length ? stageIntel.exits[0] : null;
    const isExitRunnerSafe = Boolean(
      exitZoneSafe && (exitZoneSafe.officer === u.officer || (exitZoneSafe.officer === 0x400 && u.slot === s.leader)),
    );
    const curExitCostSafe =
      isExitRunnerSafe && exitDistMap && exitDistMap[u.y * s.width + u.x] < EXIT_UNREACHABLE
        ? exitDistMap[u.y * s.width + u.x]
        : null;
    const safeScored = cells
      .filter((c) => (c.x !== u.x || c.y !== u.y) && !avoidExitTrap(c.x, c.y) && !avoidAmbush(c.x, c.y) && !avoidDeferredDuel(c.x, c.y))
      .map((c) => {
        const def = Math.max(0, tmap.defAt(c.idx));
        const tAdv = tmap.terrainAdvantageAt(c.x, c.y, c.idx);
        const clsAff = classTerrainBonus(u.cls, terrain[c.idx]);
        const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
        const atk = tmap.attackersAt(c.x, c.y);
        const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
        const sleepPen = isolateSleeping ? tmap.sleepingAttackersAt(c.x, c.y) * 70 : 0;
        const ed = minEnemyDist(s, c);
        // Prevent leader/VIP from trapping themselves in a map corner with zero escape paths,
        // and keep retreating fighters cohesive with allies/healers instead of scattering to opposite corners!
        const isEdgeX = c.x === 0 || c.x === s.width - 1;
        const isEdgeY = c.y === 0 || c.y === s.height - 1;
        const cornerPen = isProtected && ed <= 6 ? (isEdgeX && isEdgeY ? 26 : isEdgeX || isEdgeY ? 10 : 0) : 0;
        const nearestAllyD = otherAllies.length ? Math.min(...otherAllies.map((a) => dist(c, a))) : 0;
        const cohesion = otherAllies.length ? (nearestAllyD <= 3 ? 12 : -(nearestAllyD - 3) * 5) : 0;
        const healerBonus =
          needsRetreat && healers.length
            ? Math.max(0, 16 - Math.min(...healers.map((h) => dist(c, h))) * 4)
            : 0;
        const exitBias =
          curExitCostSafe !== null && exitDistMap && exitDistMap[c.idx] < EXIT_UNREACHABLE
            ? (curExitCostSafe - exitDistMap[c.idx]) * 4.5
            : 0;
        const incPen = inc >= u.troops ? 95 : (inc / Math.max(1, u.troops)) * 55;
        const score =
          (atk === 0 ? 36 : -atk * 22) +
          (haz === 0 ? 18 : -haz * 1.6) -
          incPen +
          tAdv * 1.05 +
          clsAff * 0.7 +
          (RECOVERY.has(terrain[c.idx]) && needsRetreat ? 28 : 0) +
          healerBonus +
          exitBias -
          sleepPen -
          cornerPen +
          cohesion +
          (needsRetreat ? Math.min(ed, 7) * 5.5 : (curDist - dist(c, closest)) * 2.0);
        return { c, score, def, atk, haz, inc };
      })
      .sort((a, b) => b.score - a.score);

    for (const pick of safeScored.slice(0, 2)) {
      const tag =
        needsRetreat && !isProtected && !isSupport
          ? pick.atk === 0
            ? '선봉 안전 후퇴'
            : RECOVERY.has(terrain[pick.c.idx])
              ? '회복 지형 후퇴'
              : '위험 이탈 후퇴'
          : pick.atk === 0
            ? '사정거리 밖 선점'
            : RECOVERY.has(terrain[pick.c.idx])
              ? '안전 회복 이동'
              : '지형 길목 선점';
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: pick.c.x,
        ty: pick.c.y,
        text: `${u.name}: ${tag} (${pick.c.x},${pick.c.y})`,
      });
    }
  }

  // Controlled single-enemy bait/pull cell ONLY when no mobile enemies are active & no imminent reinforcements!
  if (!inFinish && !isolateSleeping && tmap.hasSleepingEnemies && !isProtected && !isSupport && ratio(u) >= 0.72) {
    const baitCell = cells
      .filter(
        (c) =>
          !avoidExitTrap(c.x, c.y) &&
          !avoidAmbush(c.x, c.y) &&
          !avoidDeferredDuel(c.x, c.y) &&
          (!sweepFirst || !isThreatenedBySlot(tmap, victorySlot, c.x, c.y, s.width)) &&
          tmap.attackersAt(c.x, c.y) === 1 &&
          tmap.elemHazardAt(c.x, c.y, c.idx, u.intel) === 0,
      )
      .sort((a, b) => tmap.terrainAdvantageAt(b.x, b.y, b.idx) - tmap.terrainAdvantageAt(a.x, a.y, a.idx))[0];
    if (baitCell) {
      add({
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: baitCell.x,
        ty: baitCell.y,
        text: `${u.name}: 1기 유인 낚시 (${baitCell.x},${baitCell.y})`,
      });
    }
  }

  return choices;
}

/** Generates a diverse set of macro team plans for Stage A screening. */
export function buildMacroPlans(
  s: BattleState,
  terrain: Uint8Array,
  tmap: TacticalMap,
  strategy: Strategy,
  staticDefenders: boolean,
  inFinish: boolean,
  stageIntel: StageIntel | null = null,
  victorySlot: number = ENEMY_COMMANDER,
  vipSlot: number = NONE,
  exitDistMap: Int16Array | null = null,
  exitTarget: { x: number; y: number } | null = null,
  cmdDistMap: Int16Array | null = null,
): CandidatePlan[] {
  const plans: CandidatePlan[] = [];
  const seen = new Set<string>();
  const push = (label: string, rawOrders: Order[], actions?: TacticAction[], itemActions?: ItemAction[]) => {
    const orders = safeOrders(s, rawOrders);
    const acts = actions ?? decideActions(s, strategy, orders, vipSlot);
    const items = itemActions ?? decideItemActions(s, orders, acts, vipSlot);
    const sig = planSignature(orders, acts, items, []);
    if (!seen.has(sig)) {
      seen.add(sig);
      plans.push({ label, orders, actions: acts, itemActions: items, preMoves: [] });
    }
  };

  const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
  const leader = s.bySlot.get(s.leader);
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const mixedAggroEarly = tmap.hasMobileEnemies && tmap.hasSleepingEnemies;
  const imminentReinforceEarly = Boolean(hasImminentTurnAmbush(stageIntel, s.turn, 2));
  const isolateSleepingEarly = !inFinish && (mixedAggroEarly || imminentReinforceEarly);

  // Precompute deferred battle-ending event rivals per ally slot BEFORE Macro #1 so NO macro plan
  // (not even Turn-1 base/evolved/cautious/evade) accidentally walks a duel/persuasion actor adjacent to the boss!
  const deferredRivalsBySlot = new Map<number, BattleUnit[]>();
  if (stageIntel) {
    for (const ev of [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])]) {
      if (!isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
      if (!rival) continue;
      for (const u of s.ours) {
        if (ev.actorOfficer === 0x400 || ev.actorOfficer === u.officer) {
          const list = deferredRivalsBySlot.get(u.slot) ?? [];
          list.push(rival);
          deferredRivalsBySlot.set(u.slot, list);
        }
      }
    }
  }
  const guardDeferredActor = (u: BattleUnit, proposed: Order): Order => {
    const rivals = deferredRivalsBySlot.get(u.slot);
    if (!rivals || !rivals.length) return proposed;
    const tgtUnit = proposed.target !== NONE ? s.bySlot.get(proposed.target) : undefined;
    const risky =
      proposed.mode === MODE_ATTACK ||
      (tgtUnit && rivals.some((r) => r.slot === tgtUnit.slot || dist(tgtUnit, r) <= 2)) ||
      (proposed.mode !== MODE_HOLD && proposed.mode !== MODE_WAIT && rivals.some((r) => dist({ x: proposed.tx, y: proposed.ty }, r) === 1));
    if (!risky) return proposed;
    const nonBossSafe = s.enemies.filter((e) => e.slot !== victorySlot && rivals.every((r) => e.slot !== r.slot && dist(e, r) >= 3));
    if (nonBossSafe.length > 0) {
      const foe = nonBossSafe.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
      return {
        slot: u.slot,
        mode: MODE_MOVE,
        target: foe.slot,
        tx: foe.x,
        ty: foe.y,
        text: `${u.name}: 보스 일기토 보존 · ${foe.name} 우회 소탕`,
      };
    }
    const uCells = reachableCells(u, s, terrain, occupied, new Set()).filter((c) => rivals.every((r) => dist(c, r) >= 2));
    if (uCells.length > 0) {
      const nonBossAny = s.enemies.filter((e) => e.slot !== victorySlot && rivals.every((r) => e.slot !== r.slot));
      const anchor = nonBossAny.length > 0 ? nonBossAny.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a)) : u;
      const best = uCells.reduce((a, c) =>
        dist(c, anchor) - Math.max(0, tmap.defAt(c.idx)) * 0.05 < dist(a, anchor) - Math.max(0, tmap.defAt(a.idx)) * 0.05 ? c : a,
      );
      if (best.x !== u.x || best.y !== u.y) {
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: best.x,
          ty: best.y,
          text: `${u.name}: 보스 일기토 보존 우회 (${best.x},${best.y})`,
        };
      }
    }
    return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 일기토 예약 대기` };
  };
  const guardAllDeferred = (orders: Order[]): Order[] => {
    if (!deferredRivalsBySlot.size) return orders;
    return orders.map((o) => {
      const u = s.bySlot.get(o.slot);
      return u ? guardDeferredActor(u, o) : o;
    });
  };
  const retreatWounded = (u: BattleUnit, claimed: Set<number>): Order => {
    const uCells = reachableCells(u, s, terrain, occupied, claimed);
    const safe = uCells.reduce((a, c) => {
      const sc = (x: { x: number; y: number; idx: number }) => {
        const atk = tmap.attackersAt(x.x, x.y);
        const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
        const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
        const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
        return (
          (atk === 0 ? 55 : -atk * 24) -
          (inc >= u.troops ? 120 : (inc / Math.max(1, u.troops)) * 65) -
          haz * 1.8 +
          tmap.terrainAdvantageAt(x.x, x.y, x.idx) +
          (RECOVERY.has(terrain[x.idx]) ? 32 : 0) +
          Math.min(minEnemyDist(s, x), 7) * 4 -
          sleepPen
        );
      };
      return sc(c) > sc(a) ? c : a;
    });
    claimed.add(safe.idx);
    if (safe.x === u.x && safe.y === u.y) {
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 부상 안전 대기` };
    }
    return {
      slot: u.slot,
      mode: MODE_MOVE_ONLY,
      target: NONE,
      tx: safe.x,
      ty: safe.y,
      text: `${u.name}: 부상 안전 철수 (${safe.x},${safe.y})`,
    };
  };

  // 1) Current strategy baseline (+ deferred-duel-safe & conserve-items variants)
  const baseOrders = decide(s, terrain, strategy);
  const baseActs = decideActions(s, strategy, baseOrders, vipSlot);
  const baseItems = decideItemActions(s, baseOrders, baseActs, vipSlot);
  if (deferredRivalsBySlot.size > 0) {
    push('기본 전략(일기토 보존)', guardAllDeferred(baseOrders));
  }
  push('기본 전략', baseOrders, baseActs, baseItems);
  if (baseItems.length > 0) {
    push('기본 전략(도구 절약)', baseOrders, baseActs, []);
  }

  // 2) Evolved champion baseline
  const evolvedOrders = guardAllDeferred(decide(s, terrain, EVOLVED_STRATEGY));
  push('진화 챔피언', evolvedOrders, decideActions(s, EVOLVED_STRATEGY, evolvedOrders, vipSlot));

  // 3) Terrain-cautious variant (skip during urgent finish push)
  if (!inFinish) {
    const cautiousSt: Strategy = {
      ...strategy,
      farming: true,
      farmingParams: { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}), terrainSense: 'cautious', leaderRole: 'safe-rear' },
    };
    const cautOrders = guardAllDeferred(decide(s, terrain, cautiousSt));
    push('신중 지형 선점', cautOrders, decideActions(s, cautiousSt, cautOrders));
  }

  // 4) All-Wait / Bait outside range (skip when enemies are static Hold/Wait defenders or in finish phase)
  if (!staticDefenders && !inFinish) {
    const baitOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      const atk = tmap.attackersAt(u.x, u.y);
      const haz = tmap.elemHazardAt(u.x, u.y, u.y * s.width + u.x, u.intel);
      if (atk === 0 && haz === 0) {
        return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 사정거리 밖 유인 대기` };
      }
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 진형 사수 대기` };
    });
    push('전원 유인 대기', baitOrders);
  }

  const combatCrisisMacro = isCombatCrisis(s.ours.length, s.enemies.length);

  // 5) Leader safe retreat + frontline attack nearest
  if (leader && s.ours.some((u) => u.slot === leader.slot)) {
    const avoidLeaderExit =
      !inFinish && !combatCrisisMacro && stageIntel?.preferredVictory === 'combat-team-exp' && stageIntel.exits.length > 0
        ? (x: number, y: number) => isInExitZone(stageIntel, leader.officer, x, y)
        : () => false;
    const hasEnemyElem = tmap.threats.some((th) => th.elems.length > 0);
    const evadeClaimed = new Set<number>();
    const pickSafeRetreat = (u: BattleUnit) => {
      const uCells = reachableCells(u, s, terrain, occupied, evadeClaimed);
      const safePool = u.slot === leader.slot ? uCells.filter((c) => !avoidLeaderExit(c.x, c.y)) : uCells;
      const pool = safePool.length ? safePool : uCells;
      const ex0 = stageIntel?.exits.length ? stageIntel.exits[0] : null;
      const isExitRunner = Boolean(
        ex0 && (ex0.officer === u.officer || (ex0.officer === 0x400 && u.slot === s.leader)),
      );
      const curExitCost =
        isExitRunner && exitDistMap && exitDistMap[u.y * s.width + u.x] < EXIT_UNREACHABLE
          ? exitDistMap[u.y * s.width + u.x]
          : null;
      const best = pool.reduce((b, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const ed = minEnemyDist(s, x);
          const isEdgeX = x.x === 0 || x.x === s.width - 1;
          const isEdgeY = x.y === 0 || x.y === s.height - 1;
          const cornerPen = ed <= 6 ? (isEdgeX && isEdgeY ? 30 : isEdgeX || isEdgeY ? 12 : 0) : 0;
          const immuneBonus = hasEnemyElem && resistsTactics(terrain[x.idx]) ? 24 : 0;
          const exitBias =
            curExitCost !== null && exitDistMap && exitDistMap[x.idx] < EXIT_UNREACHABLE
              ? (curExitCost - exitDistMap[x.idx]) * 4.5
              : 0;
          return (
            (tmap.attackersAt(x.x, x.y) === 0 ? 40 : -tmap.attackersAt(x.x, x.y) * 20) -
            tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 2.2 +
            immuneBonus +
            Math.max(0, tmap.defAt(x.idx)) +
            (RECOVERY.has(terrain[x.idx]) ? 25 : 0) +
            exitBias +
            Math.min(ed, 6) * 4 -
            cornerPen
          );
        };
        return sc(c) > sc(b) ? c : b;
      });
      evadeClaimed.add(best.idx);
      return best;
    };
    const evadeOrders: Order[] = s.ours.map((u) => {
      if (u.slot === leader.slot || u.slot === vipSlot) {
        const safest = pickSafeRetreat(u);
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: safest.x,
          ty: safest.y,
          text: `${u.name}: ${u.slot === leader.slot ? '유비' : 'VIP'} 안전 대피 (${safest.x},${safest.y})`,
        };
      }
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
        const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable) ? findPriorityWoundedAlly(s, vipSlot, u.slot) : null;
        if (hurt && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, evadeClaimed, tmap);
          if (step) {
            evadeClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
        if (u.cls === CLASS_BAND) {
          const centroid = squadRearCentroid(s, u.slot);
          if (centroid && dist(u, centroid) > 3) {
            const step = pickSafeSupportStep(u, centroid, s, terrain, occupied, evadeClaimed, tmap);
            if (step) {
              evadeClaimed.add(step.idx);
              return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 군악대 합류 이동 (${step.x},${step.y})` };
            }
          }
        }
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      if (!inFinish && ratio(u) < 0.48) return baseOrders.find((o) => o.slot === u.slot)!;
      if (inFinish) {
        const finCmd = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
        if (finCmd && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY) {
          return guardDeferredActor(u, {
            slot: u.slot,
            mode: MODE_MOVE,
            target: finCmd.slot,
            tx: finCmd.x,
            ty: finCmd.y,
            text: `${u.name}: 유비 엄호·보스 집중 → ${finCmd.name}`,
          });
        }
      }
      return guardDeferredActor(u, { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 전선 교전 (유비 엄호)` });
    });
    push('유비 대피 + 전선 교전', evadeOrders);
  }

  const fpMacro = { ...DEFAULT_FARMING_PARAMS, ...(strategy.farmingParams ?? {}) };
  const farmResMacro = computeFarmResources(s, terrain);
  const hasAreaAmbushMacro = Boolean(stageIntel?.ambushes?.some((a) => a.kind === 'area'));
  const hasUncollectedTreasure = !inFinish && Boolean(stageIntel?.treasures?.length);
  const cmd = victorySlot !== NONE ? (s.enemies.find((e) => e.slot === victorySlot) ?? null) : null;
  const hasFutureTurnAmbushMacro = Boolean(
    stageIntel?.ambushes?.some((a) => a.kind === 'turn' && (a.turn === 0 || a.turn > s.turn + 1)),
  );
  const fighterCountMacro = s.ours.filter(
    (u) => u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.55 && (u.flags & UnitFlag.Confused) === 0,
  ).length;
  const hasFarmResMacro =
    (farmResMacro.hasBand && farmResMacro.bandPotential > 0) ||
    (s.ours.length >= 2 && farmResMacro.farmableMp >= 12) ||
    farmResMacro.chipFarmReady;
  const bossDuelDistMacro = computeBossDuelDist(s, stageIntel, victorySlot);
  const dynFinishMacro = computeDynamicFinishTurns(
    cmd && s.ours.length ? s.ours.reduce((acc, u) => acc + dist(u, cmd), 0) / s.ours.length : 0,
    cmd && s.ours.length ? Math.min(...s.ours.map((u) => dist(u, cmd))) : 0,
    s.turnLimit,
    fpMacro.finishTurns,
    Boolean(cmd && RECOVERY.has(terrain[cmd.y * s.width + cmd.x])),
    hasAreaAmbushMacro,
    s.enemies.length <= 1 && !hasFutureTurnAmbushMacro,
    cmd ? ratio(cmd) : 1,
    fighterCountMacro,
    hasFarmResMacro,
    bossDuelDistMacro,
  );
  const vipUnitMacro = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const squadHealthyForFarm =
    (!leader || (ratio(leader) >= 0.72 && (leader.flags & UnitFlag.Confused) === 0)) &&
    (!vipUnitMacro || (ratio(vipUnitMacro) >= 0.72 && (vipUnitMacro.flags & UnitFlag.Confused) === 0)) &&
    !s.ours.some((u) => (u.flags & UnitFlag.Confused) !== 0 || ratio(u) < 0.55);
  const safeFarmAtTurn0 =
    strategy.farming &&
    !inFinish &&
    squadHealthyForFarm &&
    s.turnLimit > 0 &&
    remaining >= dynFinishMacro + 2 &&
    !hasAreaAmbushMacro &&
    !hasFutureTurnAmbushMacro &&
    !hasUncollectedTreasure &&
    !imminentReinforceEarly &&
    hasFarmResMacro &&
    s.enemies.length <= Math.max(1, fpMacro.spareEnemies);

  // 5b) Safe End-of-Battle EXP Farm Formation (supports 1..3 군악대 disjoint '+' crosses at safe dist-3
  //     so 4..12 allies fire #18/#15/#21/#24/#30 (+8/+12 EXP) simultaneously, plus safe fortress chipper!)
  if (safeFarmAtTurn0) {
    const bandUnits = s.ours.filter((u) => u.cls === CLASS_BAND);
    const bandSlotSet = new Set(bandUnits.map((b) => b.slot));
    const foe = s.enemies[0];
    const farmClaimed = new Set<number>();
    const foeIdx = foe ? foe.y * s.width + foe.x : -1;
    const foeOnRec = Boolean(foe && foe.mode === MODE_HOLD && foeIdx >= 0 && RECOVERY.has(terrain[foeIdx]));
    const hasBossEvent = Boolean(
      foe &&
        stageIntel &&
        [...(stageIntel.duels ?? []), ...(stageIntel.adjEvents ?? [])].some(
          (ev) => ev.enemyOfficer === foe.officer && isBattleEndingEvent(ev, s, victorySlot),
        ),
    );
    const anyDebuffFarmer = s.ours.some(
      (u) =>
        u.cls !== CLASS_BAND &&
        needsExp(u) &&
        !hasMpOverflowRisk(u) &&
        castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], Math.max(u.mp, 8), s.learnTable).some(
          (t) => t >= 15 && t <= 20,
        ),
    );
    const chipper =
      farmResMacro.chipFarmReady && foe && foeOnRec && ratio(foe) >= 0.65 && !hasBossEvent
        ? s.ours
            .filter(
              (u) =>
                u.slot !== s.leader &&
                u.slot !== vipSlot &&
                u.cls !== CLASS_BAND &&
                u.cls !== CLASS_SUPPLY &&
                !hasMpOverflowRisk(u) &&
                needsExp(u) &&
                ratio(u) >= 0.72 &&
                classReach(u.cls) > 0 &&
                !castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).some(
                  (t) => t >= 15 && t <= 35,
                ),
            )
            .sort((a, b) => a.level - b.level || dist(a, foe) - dist(b, foe))[0]
        : undefined;
    // Place all 1..3 군악대 anchors first, spreading additional bands >=3 tiles apart so '+' crosses never collide!
    const bandAnchorBySlot = new Map<number, { x: number; y: number; moved: boolean }>();
    const placedBandAnchors: { x: number; y: number }[] = [];
    for (let bi = 0; bi < bandUnits.length; bi++) {
      const b = bandUnits[bi];
      const wantCloserForDebuff = bi === 0 && Boolean(foe && isSleepingEnemy(foe) && anyDebuffFarmer && dist(b, foe) > 4);
      const tooClose = placedBandAnchors.some((p) => Math.abs(p.x - b.x) + Math.abs(p.y - b.y) <= 2);
      if (tmap.attackersAt(b.x, b.y) === 0 && !wantCloserForDebuff && !tooClose) {
        bandAnchorBySlot.set(b.slot, { x: b.x, y: b.y, moved: false });
        placedBandAnchors.push({ x: b.x, y: b.y });
        farmClaimed.add(b.y * s.width + b.x);
      } else {
        const bCells = reachableCells(b, s, terrain, occupied, farmClaimed);
        const safeB = bCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const diagAlign =
              wantCloserForDebuff && foe && dist(x, foe) === 3 && Math.abs(x.x - foe.x) <= 2 && Math.abs(x.y - foe.y) <= 2 ? 22 : 0;
            const sepBonus = placedBandAnchors.reduce((acc, p) => {
              const pd = Math.abs(p.x - x.x) + Math.abs(p.y - x.y);
              return acc + (pd >= 3 && pd <= 5 ? 34 : pd <= 2 ? -65 : -Math.max(0, pd - 6) * 4);
            }, 0);
            return (
              (tmap.attackersAt(x.x, x.y) === 0 ? 40 : -tmap.attackersAt(x.x, x.y) * 20) +
              Math.max(0, tmap.defAt(x.idx)) +
              diagAlign +
              sepBonus -
              (wantCloserForDebuff && foe ? Math.abs(dist(x, foe) - 3) * 14 : 0)
            );
          };
          return sc(c) > sc(a) ? c : a;
        });
        farmClaimed.add(safeB.idx);
        bandAnchorBySlot.set(b.slot, { x: safeB.x, y: safeB.y, moved: safeB.x !== b.x || safeB.y !== b.y });
        placedBandAnchors.push({ x: safeB.x, y: safeB.y });
      }
    }
    const bandCenterSet = new Set(placedBandAnchors.map((p) => p.y * s.width + p.x));
    const crossMap = new Map<number, [number, number]>();
    for (const p of placedBandAnchors) {
      for (const [x, y] of [
        [p.x, p.y - 1],
        [p.x + 1, p.y],
        [p.x, p.y + 1],
        [p.x - 1, p.y],
      ] as [number, number][]) {
        if (x < 0 || y < 0 || x >= s.width || y >= s.height) continue;
        const idx = y * s.width + x;
        if (bandCenterSet.has(idx)) continue;
        if (terrainDefence(terrain[idx]) === 0xff) continue;
        if (foe && Math.abs(x - foe.x) + Math.abs(y - foe.y) < 2) continue;
        crossMap.set(idx, [x, y]);
      }
    }
    const crossSpots = [...crossMap.values()];
    const farmOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (bandSlotSet.has(u.slot)) {
        const anc = bandAnchorBySlot.get(u.slot)!;
        return anc.moved
          ? { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: anc.x, ty: anc.y, text: `${u.name}: 군악대 안전 이동 (${anc.x},${anc.y})` }
          : { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 안전 파밍 중심` };
      }
      if (chipper && foe && u.slot === chipper.slot) {
        return {
          slot: u.slot,
          mode: MODE_MOVE,
          target: foe.slot,
          tx: foe.x,
          ty: foe.y,
          text: `${u.name}: 안전 요새 견제 파밍 → ${foe.name}`,
        };
      }
      if (placedBandAnchors.length > 0 && needsExp(u) && crossSpots.length > 0) {
        if (placedBandAnchors.some((p) => dist(u, p) === 1) && (!foe || dist(u, foe) >= 2)) {
          farmClaimed.add(u.y * s.width + u.x);
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 십자 파밍` };
        }
        const uCells = reachableCells(u, s, terrain, occupied, farmClaimed);
        const spot = crossSpots
          .map(([x, y]) => uCells.find((c) => c.x === x && c.y === y))
          .filter((c): c is { x: number; y: number; idx: number } => Boolean(c))
          .sort((a, b) => {
            if (!foe) return dist(a, u) - dist(b, u);
            const aDiag = Math.abs(a.x - foe.x) === 1 && Math.abs(a.y - foe.y) === 1 ? 0 : 1;
            const bDiag = Math.abs(b.x - foe.x) === 1 && Math.abs(b.y - foe.y) === 1 ? 0 : 1;
            return aDiag - bDiag || Math.abs(dist(a, foe) - 2) - Math.abs(dist(b, foe) - 2);
          })[0];
        if (spot) {
          farmClaimed.add(spot.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: spot.x,
            ty: spot.y,
            text: `${u.name}: 군악대 십자 파밍 합류 (${spot.x},${spot.y})`,
          };
        }
      }
      // If standing orthogonally adjacent to the spared enemy, step back 1 tile so neither enemy strikes nor our counterattacks kill it early
      if (foe && dist(u, foe) === 1) {
        const uCells = reachableCells(u, s, terrain, occupied, farmClaimed);
        const stepOut = uCells
          .filter((c) => dist(c, foe) >= 2)
          .sort((a, b) => tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y) || Math.max(0, tmap.defAt(b.idx)) - Math.max(0, tmap.defAt(a.idx)))[0];
        if (stepOut) {
          farmClaimed.add(stepOut.idx);
          return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: stepOut.x, ty: stepOut.y, text: `${u.name}: 보스 보존 파밍 (${stepOut.x},${stepOut.y})` };
        }
      }
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 안전 경험치 파밍` };
    });
    push('안전 경험치 파밍 진형', farmOrders);
  }

  // 5c) Coordinated Frontline Withdrawal & Tank Swap (promoted early so tight budgets always screen it!)
  if (!inFinish && s.ours.length >= 2) {
    const endangered = new Set<number>();
    for (const u of s.ours) {
      if (hasMpOverflowRisk(u)) continue;
      const idx = u.y * s.width + u.x;
      const inc = tmap.incomingDamageAt(u, u.x, u.y, idx);
      const isProt = u.slot === s.leader || u.slot === vipSlot;
      if (
        (isProt && (ratio(u) < 0.72 || inc >= u.troops * 0.65)) ||
        (!isProt && (ratio(u) < 0.62 || inc >= u.troops * 0.75))
      ) {
        endangered.add(u.slot);
      }
    }
    if (endangered.size > 0) {
      const swapClaimed = new Set<number>();
      const healers = s.ours.filter(
        (a) =>
          a.cls === CLASS_SUPPLY ||
          a.cls === CLASS_BAND ||
          a.cls === CLASS_SORCERER ||
          (a.items?.some((id) => id !== NONE && healingItemSpec(id) !== null) ?? false),
      );
      const retreatCenter = {
        x: leader ? leader.x : s.ours[0].x,
        y: leader ? leader.y : s.ours[0].y,
      };
      const swapOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const uCells = reachableCells(u, s, terrain, occupied, swapClaimed);
        const isProt = u.slot === s.leader || u.slot === vipSlot;
        if (endangered.has(u.slot) || isProt) {
          const safe = uCells.reduce((a, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const atk = tmap.attackersAt(x.x, x.y);
              const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
              const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
              const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
              const ed = minEnemyDist(s, x);
              const isEdgeX = x.x === 0 || x.x === s.width - 1;
              const isEdgeY = x.y === 0 || x.y === s.height - 1;
              const cornerPen = isProt && ed <= 6 ? (isEdgeX && isEdgeY ? 30 : isEdgeX || isEdgeY ? 12 : 0) : 0;
              const healNear = healers.length
                ? Math.max(0, 18 - Math.min(...healers.filter((h) => h.slot !== u.slot).map((h) => dist(x, h)), 8) * 4)
                : 0;
              return (
                (atk === 0 ? 55 : -atk * 24) -
                (inc >= u.troops ? 120 : (inc / Math.max(1, u.troops)) * 65) -
                haz * 1.8 +
                tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 1.1 +
                (RECOVERY.has(terrain[x.idx]) ? 32 : 0) +
                healNear +
                Math.min(ed, 7) * 5 -
                cornerPen -
                sleepPen
              );
            };
            return sc(c) > sc(a) ? c : a;
          });
          swapClaimed.add(safe.idx);
          if (safe.x === u.x && safe.y === u.y) {
            return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 교대 방어 대기` };
          }
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: safe.x,
            ty: safe.y,
            text: `${u.name}: 선봉 교대 안전 철수 (${safe.x},${safe.y})`,
          };
        }
        const isSupp = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        if (isSupp) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 회복 지원 대기` };
        }
        const screen = uCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const atk = tmap.attackersAt(x.x, x.y);
            const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
            const inc = tmap.incomingDamageAt(u, x.x, x.y, x.idx);
            const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 80 : 0;
            const lethalPen = inc >= u.troops ? 100 : (inc / Math.max(1, u.troops)) * 35;
            return (
              tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 1.4 +
              classTerrainBonus(u.cls, terrain[x.idx]) * 1.0 -
              haz * 1.5 -
              lethalPen -
              (atk >= 3 ? atk * 18 : atk * 4) -
              Math.abs(dist(x, retreatCenter) - 2) * 5 -
              sleepPen
            );
          };
          return sc(c) > sc(a) ? c : a;
        });
        swapClaimed.add(screen.idx);
        if (screen.x === u.x && screen.y === u.y) {
          return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 교대 엄호 사수` };
        }
        return {
          slot: u.slot,
          mode: tmap.attackersAt(screen.x, screen.y) === 0 ? MODE_MOVE_ONLY : MODE_MOVE,
          target: NONE,
          tx: screen.x,
          ty: screen.y,
          text: `${u.name}: 교대 길목 엄호 (${screen.x},${screen.y})`,
        };
      });
      push('선봉 교대·동시 철수', swapOrders);
    }
  }

  // 5d) Anti-Caster & Anti-Healer Blitz (promoted early so caster-heavy & boss-healer maps always screen it!)
  if (!inFinish) {
    const enemyCasters = s.enemies.filter(
      (e) =>
        (e.cls === CLASS_SUPPLY ||
          e.cls === CLASS_BAND ||
          (e.mp >= 4 &&
            (e.cls === CLASS_SORCERER ||
              castableTactics({ cls: e.cls, level: e.level } as Parameters<typeof castableTactics>[0], e.mp, s.learnTable).some(
                (t) => t <= 14,
              )))) &&
        (!isolateSleepingEarly || !isSleepingEnemy(e)),
    );
    const nonBossCasters = enemyCasters.filter((e) => e.slot !== victorySlot);
    const casterPool = strategy.farming && nonBossCasters.length > 0 ? nonBossCasters : enemyCasters;
    if (casterPool.length > 0) {
      const squadCenter = {
        x: s.ours.reduce((a, u) => a + u.x, 0) / Math.max(1, s.ours.length),
        y: s.ours.reduce((a, u) => a + u.y, 0) / Math.max(1, s.ours.length),
      };
      const primaryCaster = casterPool.reduce((a, e) => (dist(e, squadCenter) < dist(a, squadCenter) ? e : a));
      const blitzClaimed = new Set<number>();
      const blitzOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const isRear = u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
        if (isRear) {
          const uCells = reachableCells(u, s, terrain, occupied, blitzClaimed);
          const safe = uCells.reduce((a, c) => {
            const sc = (x: { x: number; y: number; idx: number }) => {
              const ed = minEnemyDist(s, x);
              const isEdge = x.x === 0 || x.x === s.width - 1 || x.y === 0 || x.y === s.height - 1;
              const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 90 : 0;
              return (
                (tmap.attackersAt(x.x, x.y) === 0 ? 48 : -tmap.attackersAt(x.x, x.y) * 28) -
                tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 2.2 +
                tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 1.1 +
                Math.min(ed, 6) * 4 -
                (isEdge ? 14 : 0) -
                sleepPen -
                dist(x, squadCenter) * 3.5
              );
            };
            return sc(c) > sc(a) ? c : a;
          });
          blitzClaimed.add(safe.idx);
          return safe.x === u.x && safe.y === u.y
            ? { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 안전 대기` }
            : { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: safe.x, ty: safe.y, text: `${u.name}: 책사 회피 안전 이동 (${safe.x},${safe.y})` };
        }
        if (ratio(u) < 0.48) return retreatWounded(u, blitzClaimed);
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: primaryCaster.slot,
          tx: primaryCaster.x,
          ty: primaryCaster.y,
          text: `${u.name}: 적 책사·치유사 ${primaryCaster.name} 우선 제압`,
        });
      });
      push(`책사·치유사 우선 제압(${primaryCaster.name})`, blitzOrders);
    }
  }

  // 5e) Fortify Terrain & Chokepoint Defensive Line (promoted early for tight-budget defensive staging!)
  if (!inFinish && (tmap.hasMobileEnemies || imminentReinforceEarly || s.enemies.length > s.ours.length)) {
    const fortClaimed = new Set<number>();
    const squadCenter = {
      x: s.ours.reduce((a, u) => a + u.x, 0) / Math.max(1, s.ours.length),
      y: s.ours.reduce((a, u) => a + u.y, 0) / Math.max(1, s.ours.length),
    };
    const fortOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      const isRear =
        u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || u.cls === CLASS_SORCERER;
      const uCells = reachableCells(u, s, terrain, occupied, fortClaimed);
      const best = uCells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const tAdv = tmap.terrainAdvantageAt(x.x, x.y, x.idx);
          const clsAff = classTerrainBonus(u.cls, terrain[x.idx]);
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
          const atk = tmap.attackersAt(x.x, x.y);
          const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 75 : 0;
          const cohesion = -dist(x, squadCenter) * 4.5;
          const isEdgeX = x.x === 0 || x.x === s.width - 1;
          const isEdgeY = x.y === 0 || x.y === s.height - 1;
          const cornerPen = isRear && minEnemyDist(s, x) <= 6 ? (isEdgeX && isEdgeY ? 30 : isEdgeX || isEdgeY ? 12 : 0) : 0;
          if (isRear) {
            return (atk === 0 ? 36 : -atk * 24) + tAdv * 1.1 + clsAff * 0.9 - haz * 2.0 - cornerPen - sleepPen + cohesion;
          }
          return tAdv * 1.45 + clsAff * 1.1 - haz * 1.5 - (atk >= 3 ? atk * 18 : atk * 5) - sleepPen + cohesion;
        };
        return sc(c) > sc(a) ? c : a;
      });
      fortClaimed.add(best.idx);
      if (best.x === u.x && best.y === u.y) {
        return {
          slot: u.slot,
          mode: isRear ? MODE_HOLD : MODE_WAIT,
          target: NONE,
          tx: u.x,
          ty: u.y,
          text: `${u.name}: 길목·고방어 지형 방어선 사수`,
        };
      }
      return {
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: best.x,
        ty: best.y,
        text: `${u.name}: 요새·길목 방어선 집결 (${best.x},${best.y})`,
      };
    });
    push('요새·길목 방어선 구축', fortOrders);
  }

  // 5f) Piecemeal Focus-Kill Isolated Vanguard (promoted early for multi-front isolation!)
  if (!inFinish && s.enemies.length >= 2) {
    const vanguard = pickIsolatedVanguard(s, victorySlot, Boolean(strategy.farming));
    if (vanguard) {
      const vgClaimed = new Set<number>();
      const vgOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, vgClaimed);
        if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if (ratio(u) < 0.48) return retreatWounded(u, vgClaimed);
        if (mixedAggroEarly && tmap.sleepingAttackersAt(vanguard.x, vanguard.y) > 0) {
          const uCells = reachableCells(u, s, terrain, occupied, vgClaimed).filter((c) => tmap.sleepingAttackersAt(c.x, c.y) === 0);
          if (uCells.length) {
            const safeStep = uCells.reduce((a, c) => {
              const sc = (x: { x: number; y: number; idx: number }) =>
                tmap.terrainAdvantageAt(x.x, x.y, x.idx) - dist(x, vanguard) * 6 - tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 1.4;
              return sc(c) > sc(a) ? c : a;
            });
            vgClaimed.add(safeStep.idx);
            return guardDeferredActor(u, {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: safeStep.x,
              ty: safeStep.y,
              text: `${u.name}: 대기 적 회피 · ${vanguard.name} 포위 준비`,
            });
          }
        }
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: vanguard.slot,
          tx: vanguard.x,
          ty: vanguard.y,
          text: `${u.name}: 선봉 ${vanguard.name} 각개격파 집중`,
        });
      });
      push(`각개격파 집중(${vanguard.name})`, vgOrders);
    }
  }

  // 6) Focus most dangerous enemy caster/healer/archer (skip during late finish crunch; prefer mobile threats when isolating!)
  const dangerousPool = isolateSleepingEarly
    ? s.enemies.filter((e) => !isSleepingEnemy(e))
    : s.enemies;
  const dangerous =
    inFinish && remaining <= 8
      ? undefined
      : dangerousPool
          .filter(
            (e) =>
              e.cls === CLASS_SORCERER ||
              e.cls === CLASS_SUPPLY ||
              e.cls === CLASS_BAND ||
              e.cls === 3 ||
              e.cls === 4 ||
              e.cls === 5,
          )
          .sort(
            (a, b) =>
              (b.cls === CLASS_SORCERER || b.cls === CLASS_SUPPLY ? 1 : 0) -
                (a.cls === CLASS_SORCERER || a.cls === CLASS_SUPPLY ? 1 : 0) || b.mp - a.mp,
          )[0];
  if (dangerous) {
    const focusClaimed = new Set<number>();
    const focusCaster: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, focusClaimed);
      if (!inFinish && ratio(u) < 0.48) return retreatWounded(u, focusClaimed);
      return guardDeferredActor(u, {
        slot: u.slot,
        mode: MODE_MOVE,
        target: dangerous.slot,
        tx: dangerous.x,
        ty: dangerous.y,
        text: `${u.name}: 위험 적 ${dangerous.name} 점사`,
      });
    });
    push(`위험 적(${dangerous.name}) 점사`, focusCaster);
  }

  // 7) Focus stage boss / enemy commander (ONLY during inFinish, non-farming, or once ALL non-boss enemies are routed
  //    AND no healthy finishing-duel/persuasion actor is waiting to finish the boss!)
  const nonBossAllCount = s.enemies.filter((e) => e.slot !== victorySlot).length;
  const hasHealthyBossEventActor = Boolean(
    cmd &&
      remaining > 4 &&
      [...(stageIntel?.duels ?? []), ...(stageIntel?.adjEvents ?? [])].some((ev) => {
        if (ev.enemyOfficer !== cmd.officer) return false;
        const actor =
          ev.actorOfficer === 0x400
            ? s.ours.find((u) => !hasMpOverflowRisk(u) && ratio(u) >= 0.45)
            : s.ours.find((u) => u.officer === ev.actorOfficer && !hasMpOverflowRisk(u) && ratio(u) >= 0.45);
        return Boolean(actor);
      }),
  );
  const allowBossRushMacro =
    Boolean(cmd) &&
    !hasHealthyBossEventActor &&
    !safeFarmAtTurn0 &&
    (inFinish || !strategy.farming || (nonBossAllCount === 0 && !isolateSleepingEarly && !hasUncollectedTreasure));
  if (cmd && allowBossRushMacro) {
    const focusCmd: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < (inFinish ? 0.55 : 0.65)) return baseOrders.find((o) => o.slot === u.slot)!;
      return { slot: u.slot, mode: MODE_MOVE, target: cmd.slot, tx: cmd.x, ty: cmd.y, text: `${u.name}: 적 대장 ${cmd.name} 집중` };
    });
    push('적 대장 집중', focusCmd);

    if (staticDefenders || inFinish) {
      const breachOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.55) return baseOrders.find((o) => o.slot === u.slot)!;
        const blockers = s.enemies.filter((e) => e.slot !== cmd.slot && dist(u, e) <= 4);
        if (!inFinish && blockers.length) {
          const weakestBlocker = blockers.reduce((a, e) => (ratio(e) + dist(u, e) * 0.1 < ratio(a) + dist(u, a) * 0.1 ? e : a));
          return {
            slot: u.slot,
            mode: MODE_MOVE,
            target: weakestBlocker.slot,
            tx: weakestBlocker.x,
            ty: weakestBlocker.y,
            text: `${u.name}: 성문 수비(${weakestBlocker.name}) 돌파`,
          };
        }
        return { slot: u.slot, mode: MODE_MOVE, target: cmd.slot, tx: cmd.x, ty: cmd.y, text: `${u.name}: 보스 돌파 → ${cmd.name}` };
      });
      push('성문·보스 돌파', breachOrders);
    }
  }

  // 8) All attack nearest (keep frail support units & critically wounded allies out of melee suicide outside inFinish)
  const atkClaimed = new Set<number>();
  const attackAll: Order[] = s.ours.map((u) => {
    if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
    if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
      return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
    }
    if (!inFinish && (u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, atkClaimed);
    if (!inFinish && ratio(u) < 0.48) return retreatWounded(u, atkClaimed);
    return guardDeferredActor(u, { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 가까운 적 교전` });
  });
  push('전원 근접 교전', attackAll);

  // 9) High-DEF & class-affinity cover advance (skip during late finish crunch so units don't camp on forests;
  //    strictly uses MODE_MOVE_ONLY for rear/wounded/retreating tiles so MAIN.EXE never ignores the defensive tile!)
  if (!inFinish || remaining > 8) {
    const claimed = new Set<number>();
    const coverPool = isolateSleepingEarly && s.enemies.some((e) => !isSleepingEnemy(e))
      ? s.enemies.filter((e) => !isSleepingEnemy(e))
      : s.enemies;
    const leaderRef = s.bySlot.get(s.leader);
    const coverOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      const isRear =
        u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || ratio(u) < 0.65;
      const cells = reachableCells(u, s, terrain, occupied, claimed);
      const closest = coverPool.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
      const best = cells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const atk = tmap.attackersAt(x.x, x.y);
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
          const sleepPen = isolateSleepingEarly ? tmap.sleepingAttackersAt(x.x, x.y) * 60 : 0;
          const inc = isRear ? tmap.incomingDamageAt(u, x.x, x.y, x.idx) : 0;
          const incPen = isRear ? (inc >= u.troops ? 95 : (inc / Math.max(1, u.troops)) * 50) : 0;
          return (
            Math.max(0, tmap.defAt(x.idx)) * 1.2 +
            classTerrainBonus(u.cls, terrain[x.idx]) * 0.9 +
            (RECOVERY.has(terrain[x.idx]) ? 20 : 0) -
            haz * (isRear ? 1.9 : 1.4) -
            (isRear ? (atk === 0 ? -36 : atk * 22) : atk * 8) -
            incPen -
            sleepPen -
            (leaderRef && u.slot !== leaderRef.slot ? Math.max(0, dist(x, leaderRef) - 3) * 4.5 : 0) +
            (isRear ? 0 : (dist(u, closest) - dist(x, closest)) * (staticDefenders || inFinish ? 6 : 3))
          );
        };
        return sc(c) > sc(a) ? c : a;
      });
      if (best.x === u.x && best.y === u.y) {
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 고방어 지형 사수` };
      }
      claimed.add(best.idx);
      const movingAwayFromAll =
        coverPool.every((e) => dist(best, e) >= dist(u, e)) && dist(best, closest) > dist(u, closest);
      const useMoveOnly = isRear || movingAwayFromAll;
      return {
        slot: u.slot,
        mode: useMoveOnly ? MODE_MOVE_ONLY : MODE_MOVE,
        target: NONE,
        tx: best.x,
        ty: best.y,
        text: `${u.name}: ${useMoveOnly ? '방어 지형 선점' : '방어 지형 교전'} (${best.x},${best.y})`,
      };
    });
    push('고방어 지형 전개', coverOrders);
  }

  // 10) Ready Duel & Special Adjacency Event steering macro plan
  //     Protects ALL active duel/adjEvent rivals (even when one actor has 2..3 simultaneous duels!) from teammate kills,
  //     steers each actor to their closest unlocksMap-prioritized rival, and defers battle-ending/boss duels until non-boss foes are cleared!
  const allAdjTriggers: {
    actorOfficer: number;
    enemyOfficer: number;
    endsBattle?: boolean;
    removesCount?: number;
    routsOfficers?: number[];
    unlocksMap?: boolean;
    label: string;
  }[] = [
    ...(stageIntel?.duels ?? []).map((d) => ({ ...d, label: '일기토' })),
    ...(stageIntel?.adjEvents ?? []).map((ev) => ({ ...ev, label: '특수 인접' })),
  ];
  const allProtectedRivalSlots = new Set<number>();
  if (allAdjTriggers.length) {
    const rivalSlots = new Set<number>();
    const readyList: { actor: BattleUnit; rival: BattleUnit; label: string; unlocksMap: boolean; endsBattle: boolean; d: number }[] = [];
    for (const ev of allAdjTriggers) {
      const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
      if (!rival) continue;
      // Protect EVERY active duel/adjEvent rival (not just the first per actor!) so teammates never kill the 2nd/3rd target!
      const evEnds = isBattleEndingEvent(ev, s, victorySlot);
      if (!inFinish || ev.unlocksMap || evEnds) {
        allProtectedRivalSlots.add(rival.slot);
        rivalSlots.add(rival.slot);
      }
      if (isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      if (safeFarmAtTurn0 && evEnds) continue;
      // During inFinish, steer battle-ending / commander duels AND map-unlock (drawbridge/gate) events
      if (inFinish && !ev.unlocksMap && !evEnds) continue;
      const actor =
        ev.actorOfficer === 0x400
          ? s.ours.slice().sort((a, b) => dist(a, rival) - dist(b, rival))[0]
          : s.ours.find((u) => u.officer === ev.actorOfficer);
      if (actor) {
        readyList.push({ actor, rival, label: ev.label, unlocksMap: Boolean(ev.unlocksMap), endsBattle: evEnds, d: dist(actor, rival) });
      }
    }
    readyList.sort((a, b) => (b.unlocksMap ? 1 : 0) - (a.unlocksMap ? 1 : 0) || a.d - b.d);
    const actorTarget = new Map<number, { rival: BattleUnit; label: string; unlocksMap: boolean; endsBattle: boolean }>();
    for (const item of readyList) {
      if (!actorTarget.has(item.actor.slot)) {
        actorTarget.set(item.actor.slot, { rival: item.rival, label: item.label, unlocksMap: item.unlocksMap, endsBattle: item.endsBattle });
      }
    }
    if (actorTarget.size > 0) {
      const nonRivals = s.enemies.filter((e) => !rivalSlots.has(e.slot));
      const duelClaimed = new Set<number>();
      const duelOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const entry = actorTarget.get(u.slot);
        if (entry) {
          const { rival, label, unlocksMap, endsBattle } = entry;
          if (!inFinish && !unlocksMap && !endsBattle && ratio(u) < 0.62) {
            return retreatWounded(u, duelClaimed);
          }
          const cells = reachableCells(u, s, terrain, occupied, duelClaimed);
          const safeAdj = cells
            .filter(
              (c) =>
                dist(c, rival) === 1 &&
                (inFinish || unlocksMap || endsBattle || tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.85),
            )
            .sort(
              (a, b) =>
                tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx) ||
                Math.max(0, tmap.defAt(b.idx)) - Math.max(0, tmap.defAt(a.idx)),
            )[0];
          if (safeAdj) {
            duelClaimed.add(safeAdj.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: safeAdj.x,
              ty: safeAdj.y,
              text: `${u.name}: ${label} 인접 돌입 (${safeAdj.x},${safeAdj.y})`,
            };
          }
          const curDist = dist(u, rival);
          const closerCells = cells.filter((c) => dist(c, rival) < curDist);
          const safeCloser =
            inFinish || unlocksMap
              ? closerCells
              : closerCells.filter(
                  (c) =>
                    tmap.attackersAt(c.x, c.y) <= 2 &&
                    tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
                );
          const marchStep = (safeCloser.length ? safeCloser : inFinish || unlocksMap ? closerCells : []).sort(
            (a, b) =>
              dist(a, rival) - dist(b, rival) ||
              tmap.incomingDamageAt(u, a.x, a.y, a.idx) - tmap.incomingDamageAt(u, b.x, b.y, b.idx),
          )[0];
          if (marchStep) {
            duelClaimed.add(marchStep.idx);
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: marchStep.x,
              ty: marchStep.y,
              text: `${u.name}: ${label} 돌파 이동 (${marchStep.x},${marchStep.y})`,
            };
          }
          return {
            slot: u.slot,
            mode: MODE_MOVE,
            target: rival.slot,
            tx: rival.x,
            ty: rival.y,
            text: `${u.name}: ${label} 유도 → ${rival.name}`,
          };
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.65) return baseOrders.find((o) => o.slot === u.slot)!;
        if (!inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY)) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if (nonRivals.length > 0) {
          const foe = nonRivals.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
          return {
            slot: u.slot,
            mode: MODE_MOVE,
            target: foe.slot,
            tx: foe.x,
            ty: foe.y,
            text: `${u.name}: 주변 적(${foe.name}) 견제 (이벤트 보존)`,
          };
        }
        return { slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 마무리 이벤트 대기` };
      });
      push(inFinish ? '마무리 일기토·인접 유도' : '일기토·인접 유도', duelOrders);
    }
  }

  // 11) Non-boss enemy sweep for maximum team EXP before finishing the boss (or triggering a boss duel)
  if (strategy.farming && !inFinish && s.enemies.length >= 2) {
    const nonBossAllMacro = s.enemies.filter((e) => e.slot !== victorySlot);
    const nonBossUnprotected = nonBossAllMacro.filter((e) => !allProtectedRivalSlots.has(e.slot));
    const nonBoss = nonBossUnprotected.length > 0 ? nonBossUnprotected : nonBossAllMacro;
    if (nonBoss.length >= 1) {
      const sweepClaimed = new Set<number>();
      const sweepOrders: Order[] = s.ours.map((u) => {
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) {
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
        }
        if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < 0.72) return retreatWounded(u, sweepClaimed);
        if (ratio(u) < 0.48) return retreatWounded(u, sweepClaimed);
        const target = nonBoss.reduce((a, e) => (ratio(e) + dist(u, e) * 0.08 < ratio(a) + dist(u, a) * 0.08 ? e : a));
        return guardDeferredActor(u, {
          slot: u.slot,
          mode: MODE_MOVE,
          target: target.slot,
          tx: target.x,
          ty: target.y,
          text: `${u.name}: 보스 보존 소탕 → ${target.name}`,
        });
      });
      push('적 소탕·팀경험치 (보스 보존)', sweepOrders);
    }
  }

  // 12) Escape-only stage escort plan OR emergency escape fallback during inFinish / squad crisis on dual-victory stages
  if ((stageIntel?.preferredVictory === 'exit' || inFinish || combatCrisisMacro) && stageIntel && stageIntel.exits.length > 0) {
    const ex = stageIntel.exits[0];
    const cx = exitTarget ? exitTarget.x : Math.floor((ex.x1 + ex.x2) / 2);
    const cy = exitTarget ? exitTarget.y : Math.floor((ex.y1 + ex.y2) / 2);
    const runner =
      s.ours.find((u) => u.officer === ex.officer) ??
      s.ours.find((u) => u.slot === s.leader) ??
      s.ours[0];
    if (runner && (!exitDistMap || exitDistMap[runner.y * s.width + runner.x] < EXIT_UNREACHABLE)) {
      const exitCostAt = (x: number, y: number, idx: number) => {
        if (exitDistMap && exitDistMap[idx] < EXIT_UNREACHABLE) return exitDistMap[idx];
        return dist({ x, y }, { x: cx, y: cy });
      };
      const rCells = reachableCells(runner, s, terrain, occupied, new Set());
      const bestCell = rCells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          (isInExitZone(stageIntel, runner.officer, x.x, x.y) ? 500 : 0) -
          exitCostAt(x.x, x.y, x.idx) * 25 -
          tmap.attackersAt(x.x, x.y) * 14 +
          Math.max(0, tmap.defAt(x.idx));
        return sc(c) > sc(best) ? c : best;
      });
      const exitOnly = stageIntel.preferredVictory === 'exit';
      const screenExitPath = exitOnly || !cmd;
      const runnerExitDist = exitCostAt(runner.x, runner.y, runner.y * s.width + runner.x);
      const aheadBlocker = screenExitPath
        ? s.enemies.find((e) => exitCostAt(e.x, e.y, e.y * s.width + e.x) < runnerExitDist && dist(e, runner) <= 6)
        : null;
      const claimedEscort = new Set<number>([bestCell.idx]);
      const exitOrders: Order[] = s.ours.map((u) => {
        if (u.slot === runner.slot) {
          const stalled = bestCell.x === runner.x && bestCell.y === runner.y && !isInExitZone(stageIntel, runner.officer, runner.x, runner.y);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: stalled ? cx : bestCell.x,
            ty: stalled ? cy : bestCell.y,
            text: `${u.name}: ${exitOnly ? '탈출 지점 돌파' : '비상 탈출 돌파'} (${stalled ? cx : bestCell.x},${stalled ? cy : bestCell.y})`,
          };
        }
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (screenExitPath) {
          // On escape-only or rout-only emergency-exit stages, escorts clear blockers ahead of the runner
          // and withdraw/screen WITH the runner toward the exit instead of diving into pursuers!
          if (aheadBlocker && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY && ratio(u) >= 0.55) {
            return {
              slot: u.slot,
              mode: MODE_MOVE,
              target: aheadBlocker.slot,
              tx: aheadBlocker.x,
              ty: aheadBlocker.y,
              text: `${u.name}: 탈출로 차단병(${aheadBlocker.name}) 돌파`,
            };
          }
          const eCells = reachableCells(u, s, terrain, occupied, claimedEscort);
          const safeFallBack = eCells.reduce((best, c) => {
            const sc = (x: { x: number; y: number; idx: number }) =>
              -exitCostAt(x.x, x.y, x.idx) * 14 -
              tmap.attackersAt(x.x, x.y) * 20 +
              Math.max(0, tmap.defAt(x.idx)) * 1.4;
            return sc(c) > sc(best) ? c : best;
          });
          claimedEscort.add(safeFallBack.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: safeFallBack.x,
            ty: safeFallBack.y,
            text: `${u.name}: 탈출 동반 철수 (${safeFallBack.x},${safeFallBack.y})`,
          };
        }
        if (inFinish && cmd && u.cls !== CLASS_BAND && u.cls !== CLASS_SUPPLY) {
          return { slot: u.slot, mode: MODE_MOVE, target: cmd.slot, tx: cmd.x, ty: cmd.y, text: `${u.name}: 탈출 엄호·보스 압박 → ${cmd.name}` };
        }
        return { slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 탈출 호위 교전` };
      });
      push(exitOnly ? '탈출 지점 호위' : '비상 탈출 돌파', exitOrders);
    }
  }

  // 12b) All-out boss convergence during inFinish (ensures ALL fighters sprint to the boss while protecting frail support!)
  if (inFinish && cmd && !hasHealthyBossEventActor) {
    const remMacro = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
    const allOutLeaderMinHp = remMacro <= 4 ? 0.42 : 0.55;
    const allOutClaimed = new Set<number>();
    const allOutCentroid = squadRearCentroid(s);
    const allOutOrders: Order[] = s.ours.map((u) => {
      if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
      if ((u.slot === s.leader || u.slot === vipSlot) && ratio(u) < allOutLeaderMinHp) return baseOrders.find((o) => o.slot === u.slot)!;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      if (isSupport) {
        const hurt = u.cls === CLASS_SUPPLY && canCastHpHeal(u, s.learnTable) ? findPriorityWoundedAlly(s, vipSlot, u.slot) : null;
        if (hurt && dist(u, hurt) > 2) {
          const step = pickSafeSupportStep(u, hurt, s, terrain, occupied, allOutClaimed, tmap);
          if (step) {
            allOutClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 치유 합류 이동 (${step.x},${step.y})` };
          }
        }
        if (allOutCentroid && dist(u, allOutCentroid) > 3) {
          const step = pickSafeSupportStep(u, allOutCentroid, s, terrain, occupied, allOutClaimed, tmap);
          if (step) {
            allOutClaimed.add(step.idx);
            return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: step.x, ty: step.y, text: `${u.name}: 본대 지원 합류 (${step.x},${step.y})` };
          }
        }
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 지원 대기` };
      }
      return pickBossMarchOrder(u, cmd, s, terrain, occupied, allOutClaimed, cmdDistMap, '마무리 총돌격');
    });
    push('전원 보스 총돌격', allOutOrders);
  }

  // 13) Native rescue-escort macro: move out-of-range healers/item-carriers next to wounded or confused 유비/VIP/allies
  //     using MAIN.EXE's native path-walk (NEVER silent RAM teleports, which desync VRAM sprite layers!)
  const vipUnit = vipSlot !== NONE && vipSlot !== s.leader ? s.bySlot.get(vipSlot) : undefined;
  const anyWoundedOrConfused =
    (leader && (ratio(leader) < 0.72 || (leader.flags & UnitFlag.Confused) !== 0)) ||
    (vipUnit && (ratio(vipUnit) < 0.72 || (vipUnit.flags & UnitFlag.Confused) !== 0)) ||
    s.ours.some((u) => u.slot !== s.leader && ratio(u) < 0.55);
  if (anyWoundedOrConfused) {
    const escortOrders = baseOrders.map((o) => ({ ...o }));
    const claimedCells = new Set<number>(occupied);
    let changed = false;
    for (const u of s.ours) {
      const dest = findRescueApproachCell(s, u, terrain, tmap, claimedCells, vipSlot);
      if (!dest) continue;
      const idx = escortOrders.findIndex((o) => o.slot === u.slot);
      if (idx < 0) continue;
      claimedCells.add(dest.y * s.width + dest.x);
      escortOrders[idx] = {
        slot: u.slot,
        mode: MODE_MOVE_ONLY,
        target: NONE,
        tx: dest.x,
        ty: dest.y,
        text: `${u.name}: 긴급 치유·도구 지원 접근 (${dest.x},${dest.y})`,
      };
      changed = true;
    }
    if (changed) {
      push('긴급 치유·도구 지원 접근', escortOrders, baseActs, baseItems);
    }
  }

  // 14) Treasure & Ready Special Adjacency Event pickup macro
  if (!inFinish && ((stageIntel?.treasures?.length ?? 0) > 0 || (stageIntel?.adjEvents?.length ?? 0) > 0)) {
    const evOrders = baseOrders.map((o) => ({ ...o }));
    let changed = false;
    for (const tr of stageIntel?.treasures ?? []) {
      const cx = Math.floor((tr.x1 + tr.x2) / 2);
      const cy = Math.floor((tr.y1 + tr.y2) / 2);
      const collector = s.ours
        .filter((u) => (tr.officer === 0x400 || u.officer === tr.officer) && !hasMpOverflowRisk(u) && ratio(u) >= 0.55)
        .sort((a, b) => dist(a, { x: cx, y: cy }) - dist(b, { x: cx, y: cy }))[0];
      if (collector) {
        const idx = evOrders.findIndex((o) => o.slot === collector.slot);
        if (idx >= 0) {
          evOrders[idx] = {
            slot: collector.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: cx,
            ty: cy,
            text: `${collector.name}: 보물 회수 (${cx},${cy})`,
          };
          changed = true;
        }
      }
    }
    for (const ev of stageIntel?.adjEvents ?? []) {
      if (isEventDeferred(ev, s, victorySlot, inFinish, Boolean(strategy.farming), isolateSleepingEarly)) continue;
      const rival = s.enemies.find((e) => e.officer === ev.enemyOfficer);
      const actor =
        ev.actorOfficer === 0x400
          ? s.ours.slice().sort((a, b) => (rival ? dist(a, rival) - dist(b, rival) : 0))[0]
          : s.ours.find((u) => u.officer === ev.actorOfficer);
      if (rival && actor) {
        const idx = evOrders.findIndex((o) => o.slot === actor.slot);
        if (idx >= 0) {
          evOrders[idx] = {
            slot: actor.slot,
            mode: MODE_MOVE,
            target: rival.slot,
            tx: rival.x,
            ty: rival.y,
            text: `${actor.name}: 특수 인접 → ${rival.name}`,
          };
          changed = true;
        }
      }
    }
    if (changed) push('보물·특수 이벤트 회수', evOrders);
  }

  // 15) Multi-Band (1..3 군악대) Disjoint '+' Cross MP-battery formation during safe farming
  //     Never silence a full-MP squad with MODE_MOVE_ONLY when mobile enemies are actively charging!
  const allBands = s.ours.filter((u) => u.cls === CLASS_BAND);
  const mpNeedyCount = s.ours.filter(
    (u) => u.cls !== CLASS_BAND && (() => { const mm = maxMp({ cls: u.cls, level: u.level, intel: u.intel } as Parameters<typeof maxMp>[0]); return mm >= 12 && u.mp < mm * 0.78; })() && !hasMpOverflowRisk(u),
  ).length;
  const allowBandCrossMacro = !tmap.hasMobileEnemies || (mpNeedyCount >= 2 && s.enemies.length <= s.ours.length);
  if (strategy.farming && !inFinish && allBands.length > 0 && s.ours.length >= 3 && allowBandCrossMacro) {
    const bandSlotSet = new Set(allBands.map((b) => b.slot));
    const bandClaimed = new Set<number>();
    const bandAnchors: { slot: number; x: number; y: number; moved: boolean }[] = [];
    for (const b of allBands) {
      const tooClose = bandAnchors.some((p) => Math.abs(p.x - b.x) + Math.abs(p.y - b.y) <= 2);
      if (!tooClose) {
        bandAnchors.push({ slot: b.slot, x: b.x, y: b.y, moved: false });
        bandClaimed.add(b.y * s.width + b.x);
      } else {
        const bCells = reachableCells(b, s, terrain, occupied, bandClaimed);
        const safeB = bCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) =>
            (tmap.attackersAt(x.x, x.y) === 0 ? 40 : -tmap.attackersAt(x.x, x.y) * 20) +
            bandAnchors.reduce((acc, p) => {
              const pd = Math.abs(p.x - x.x) + Math.abs(p.y - x.y);
              return acc + (pd >= 3 && pd <= 5 ? 36 : pd <= 2 ? -65 : -Math.max(0, pd - 6) * 4);
            }, 0);
          return sc(c) > sc(a) ? c : a;
        });
        bandClaimed.add(safeB.idx);
        bandAnchors.push({ slot: b.slot, x: safeB.x, y: safeB.y, moved: safeB.x !== b.x || safeB.y !== b.y });
      }
    }
    const bandAnchorBySlot = new Map(bandAnchors.map((ba) => [ba.slot, ba]));
    const centerSet = new Set(bandAnchors.map((ba) => ba.y * s.width + ba.x));
    const crossMap = new Map<number, [number, number]>();
    for (const ba of bandAnchors) {
      for (const [x, y] of [
        [ba.x, ba.y - 1],
        [ba.x + 1, ba.y],
        [ba.x, ba.y + 1],
        [ba.x - 1, ba.y],
      ] as [number, number][]) {
        if (x < 0 || y < 0 || x >= s.width || y >= s.height) continue;
        const idx = y * s.width + x;
        if (centerSet.has(idx)) continue;
        if (terrainDefence(terrain[idx]) === 0xff) continue;
        crossMap.set(idx, [x, y]);
      }
    }
    const crossSlots = [...crossMap.values()];
    if (crossSlots.length >= 2) {
      const crossOrders: Order[] = s.ours.map((u) => {
        if (bandSlotSet.has(u.slot)) {
          const anc = bandAnchorBySlot.get(u.slot)!;
          return anc.moved
            ? { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: anc.x, ty: anc.y, text: `${u.name}: 다중 군악대 분산 (${anc.x},${anc.y})` }
            : { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 십자 중심 대기` };
        }
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        if (bandAnchors.some((ba) => dist(u, ba) === 1) && crossSlots.some(([x, y]) => x === u.x && y === u.y)) {
          bandClaimed.add(u.y * s.width + u.x);
          return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 십자 파밍` };
        }
        const uCells = reachableCells(u, s, terrain, occupied, bandClaimed);
        const spot = crossSlots
          .map(([x, y]) => uCells.find((c) => c.x === x && c.y === y))
          .filter((c): c is { x: number; y: number; idx: number } => Boolean(c))
          .sort((a, b) => dist(a, u) - dist(b, u))[0];
        if (spot) {
          bandClaimed.add(spot.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: spot.x,
            ty: spot.y,
            text: `${u.name}: 군악대 십자 MP 충전 (${spot.x},${spot.y})`,
          };
        }
        return baseOrders.find((o) => o.slot === u.slot)!;
      });
      push(allBands.length >= 2 ? `다중 군악대(${allBands.length}기) 십자(+) 진형` : '군악대 십자(+) 파밍 진형', crossOrders);
    }
  }

  // 16) Single-Tank Controlled Pull / Bait (lure 1..2 sleeping NON-BOSS enemies with tankiest unit while squad stages behind!)
  if (!inFinish && tmap.hasSleepingEnemies && s.ours.length >= 2) {
    const tank = s.ours
      .filter(
        (u) =>
          u.slot !== s.leader &&
          u.slot !== vipSlot &&
          !hasMpOverflowRisk(u) &&
          u.cls !== CLASS_BAND &&
          u.cls !== CLASS_SUPPLY &&
          u.cls !== CLASS_SORCERER &&
          ratio(u) >= 0.72,
      )
      .sort((a, b) => b.troops * ((b.lead ?? 65) + 50) - a.troops * ((a.lead ?? 65) + 50))[0];
    if (tank) {
      const avoidBossPull = Boolean(strategy.farming && nonBossAllCount >= 1);
      const tankCells = reachableCells(tank, s, terrain, occupied, new Set());
      const baitOk = (c: { x: number; y: number; idx: number }, maxAtk: number) =>
        tmap.attackersAt(c.x, c.y) === maxAtk &&
        tmap.elemHazardAt(c.x, c.y, c.idx, tank.intel) === 0 &&
        (!avoidBossPull || !isThreatenedBySlot(tmap, victorySlot, c.x, c.y, s.width));
      const baitPool = tankCells.filter((c) => baitOk(c, 1));
      const fallbackPool = baitPool.length ? baitPool : tankCells.filter((c) => baitOk(c, 2));
      const baitCell = fallbackPool.sort(
        (a, b) => tmap.terrainAdvantageAt(b.x, b.y, b.idx) - tmap.terrainAdvantageAt(a.x, a.y, a.idx),
      )[0];
      if (baitCell) {
        const pullClaimed = new Set<number>([baitCell.idx]);
        const pullOrders: Order[] = s.ours.map((u) => {
          if (u.slot === tank.slot) {
            return {
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: baitCell.x,
              ty: baitCell.y,
              text: `${u.name}: 탱커 1기 유인 풀링 (${baitCell.x},${baitCell.y})`,
            };
          }
          if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
          const uCells = reachableCells(u, s, terrain, occupied, pullClaimed);
          const safeBehind = uCells.reduce((a, c) => {
            const sc = (x: { x: number; y: number; idx: number }) =>
              (tmap.attackersAt(x.x, x.y) === 0 ? 50 : -tmap.attackersAt(x.x, x.y) * 25) -
              tmap.elemHazardAt(x.x, x.y, x.idx, u.intel) * 1.8 +
              tmap.terrainAdvantageAt(x.x, x.y, x.idx) * 0.9 -
              Math.abs(dist(x, baitCell) - 2) * 8;
            return sc(c) > sc(a) ? c : a;
          });
          pullClaimed.add(safeBehind.idx);
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: safeBehind.x,
            ty: safeBehind.y,
            text: `${u.name}: 풀링 후속 점사 대기 (${safeBehind.x},${safeBehind.y})`,
          };
        });
        push(`탱커 유인·각개격파(${tank.name})`, pullOrders);
      }
    }
  }

  // 17) Area Ambush Stage -> 1-Tank Trigger -> Counter-Surround:
  //     Send ONLY the single tankiest healthy frontliner onto high-DEF ground inside the ambush zone to spring the trap,
  //     while fellow fighters stage 1-2 tiles OUTSIDE on high-DEF cover ready to counter-surround, and leader/VIP/support stay 4-5 tiles back!
  const areaAmbushes = (stageIntel?.ambushes ?? []).filter((a) => a.kind === 'area');
  if (!inFinish && (staticDefenders || !tmap.hasMobileEnemies) && areaAmbushes.length > 0 && s.ours.length >= 2) {
    const amb = areaAmbushes[0];
    const ax = Math.floor((amb.x1 + amb.x2) / 2);
    const ay = Math.floor((amb.y1 + amb.y2) / 2);
    const ambTarget = { x: ax, y: ay };
    const inAmbZone = (x: number, y: number) => x >= amb.x1 && x <= amb.x2 && y >= amb.y1 && y <= amb.y2;
    const scoutTank = s.ours
      .filter(
        (u) =>
          u.slot !== s.leader &&
          u.slot !== vipSlot &&
          !hasMpOverflowRisk(u) &&
          u.cls !== CLASS_BAND &&
          u.cls !== CLASS_SUPPLY &&
          u.cls !== CLASS_SORCERER &&
          ratio(u) >= 0.72,
      )
      .sort(
        (a, b) =>
          b.troops * ((b.lead ?? 65) + 50) - dist(b, ambTarget) * 4000 -
          (a.troops * ((a.lead ?? 65) + 50) - dist(a, ambTarget) * 4000),
      )[0];
    if (scoutTank) {
      const ambClaimed = new Set<number>();
      const scoutCells = reachableCells(scoutTank, s, terrain, occupied, ambClaimed);
      const scoutBest = scoutCells.reduce((a, c) => {
        const sc = (x: { x: number; y: number; idx: number }) => {
          const inZ = inAmbZone(x.x, x.y);
          const def = Math.max(0, tmap.defAt(x.idx));
          const haz = tmap.elemHazardAt(x.x, x.y, x.idx, scoutTank.intel);
          const atk = tmap.attackersAt(x.x, x.y);
          return (inZ ? 55 : 0) - dist(x, ambTarget) * 9 + def * 1.3 + classTerrainBonus(scoutTank.cls, terrain[x.idx]) * 0.8 - haz * 1.6 - atk * 14;
        };
        return sc(c) > sc(a) ? c : a;
      });
      ambClaimed.add(scoutBest.idx);
      const ambOrders: Order[] = s.ours.map((u) => {
        if (u.slot === scoutTank.slot) {
          return {
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: scoutBest.x,
            ty: scoutBest.y,
            text: `${u.name}: 매복 1기 선봉 유인 (${scoutBest.x},${scoutBest.y})`,
          };
        }
        if (hasMpOverflowRisk(u)) return baseOrders.find((o) => o.slot === u.slot)!;
        const isRear =
          u.slot === s.leader || u.slot === vipSlot || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY || u.cls === CLASS_SORCERER;
        const uCells = reachableCells(u, s, terrain, occupied, ambClaimed);
        const best = uCells.reduce((a, c) => {
          const sc = (x: { x: number; y: number; idx: number }) => {
            const inZ = inAmbZone(x.x, x.y);
            const dScout = dist(x, scoutBest);
            const def = Math.max(0, tmap.defAt(x.idx));
            const haz = tmap.elemHazardAt(x.x, x.y, x.idx, u.intel);
            const atk = tmap.attackersAt(x.x, x.y);
            if (isRear) {
              return (inZ ? -160 : 30) - Math.abs(dScout - 4) * 9 + def * 0.9 - haz * 1.8 - atk * 26;
            }
            return (inZ ? -95 : 28) - Math.abs(dScout - 2) * 10 + def * 1.1 + classTerrainBonus(u.cls, terrain[x.idx]) * 0.8 - haz * 1.4 - atk * 14;
          };
          return sc(c) > sc(a) ? c : a;
        });
        ambClaimed.add(best.idx);
        return {
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: best.x,
          ty: best.y,
          text: isRear
            ? `${u.name}: 매복 후방 안전 대기 (${best.x},${best.y})`
            : `${u.name}: 매복 역포위 대기 (${best.x},${best.y})`,
        };
      });
      push(`매복 1기 유인·역포위(${scoutTank.name})`, ambOrders);
      if (!tmap.hasMobileEnemies && plans.length > 3) {
        const last = plans.pop()!;
        plans.splice(2, 0, last);
      }
    }
  }

  return plans;
}
