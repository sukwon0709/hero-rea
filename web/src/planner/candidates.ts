// Per-unit tactic, item, and order candidate generators for lookahead & sequential beam search.

import {
  classReach,
  classTerrainBonus,
  DEFAULT_FARMING_PARAMS,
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
import { castableTactics, healKind, tacticTerrainOk, type ItemLookup } from '../engine/battle/rules';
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
  isSevereCombatCrisis,
  type StageIntel,
} from '../stageintel';
import {
  canCastHpHeal,
  dist,
  ENEMY_COMMANDER,
  EXIT_UNREACHABLE,
  findNearestSafeRecovery,
  findPriorityWoundedAlly,
  isCombatCrisis,
  isThreatenedBySlot,
  needsExp,
  pickBossMarchOrder,
  pickSafeSupportStep,
  ratio,
  squadRearCentroid,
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

  // 2) Confusion on closest/most dangerous enemy (skip confusing an enemy we can already 1-hit melee-kill;
  //    during late-battle safe farming, also allow #15..#17 on already-confused enemies for guaranteed +8 EXP/turn!)
  const confs = avail.filter((t) => t >= 15 && t <= 17).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  const allowConfusedFarm = Boolean(!suppressExpFarm && strategy.farming && !inActiveFight && needsExp(u));
  for (const t of confs) {
    const targets = inShape(TACTIC_POWER[t] | 0x80, false)
      .filter((e) => (allowConfusedFarm || (e.flags & UnitFlag.Confused) === 0) && (!meleeKillHere || e.slot !== meleeKillHere.slot))
      .sort(
        (a, b) =>
          ((a.flags & UnitFlag.Confused) !== 0 ? 1 : 0) - ((b.flags & UnitFlag.Confused) !== 0 ? 1 : 0) ||
          (b.cls === CLASS_SORCERER ? 1 : 0) - (a.cls === CLASS_SORCERER ? 1 : 0) ||
          (leader ? dist(a, leader) - dist(b, leader) : 0),
      );
    if (targets.length) {
      push({ slot: u.slot, tactic: t, target: targets[0].slot, exp: 8, text: `${u.name}: [선견 혼란] #${t} → ${targets[0].name} (+8 EXP)` });
      break;
    }
  }

  // 2b) Morale-drop tactics (#18 견제 / #19 도발 / #20 위압) — used by cavalry, infantry, bandits & casters:
  //     Always grants +8 EXP; in active combat can rout low-morale foes, and in late-battle safe farming
  //     only guards confused enemies with morale <= 25 (non-confused enemies never rout from morale 0, and Classic DOS clamps >= 1).
  const moraleDrops = avail.filter((t) => t >= 18 && t <= 20).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
  if (moraleDrops.length && !meleeKillHere) {
    const myReach = classReach(u.cls);
    for (const t of moraleDrops) {
      const routThresh = t === 18 ? 20 : t === 19 ? 40 : 75;
      const targets = inShape(TACTIC_POWER[t] | 0x80, false)
        .filter((e) => (inActiveFight ? e.morale > 0 : (e.flags & UnitFlag.Confused) === 0 || e.morale > 25))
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
export function findRescueApproachCell(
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

  const isProt = u.slot === s.leader || u.slot === vipSlot;
  for (const tgt of targets) {
    const tgtIsProt = tgt.slot === s.leader || tgt.slot === vipSlot;
    const tgtCritical = tgtIsProt && (ratio(tgt) < 0.45 || (tgt.flags & UnitFlag.Confused) !== 0);
    if (!tgtCritical && ratio(u) < (isProt ? 0.58 : 0.44)) continue;
    const tgtConf = (tgt.flags & UnitFlag.Confused) !== 0;
    const tgtOff = { cls: tgt.cls, level: tgt.level, hp: tgt.troops } as Parameters<typeof healUseful>[1];
    for (const { shape, kind } of shapes) {
      if (tgtConf && (kind & 2) === 0 && ratio(tgt) >= 0.78) continue;
      if (!healUseful(kind, tgtOff, tgt.morale, tgtConf)) continue;
      if (rangeCells(gridField, u.x, u.y, shape, true).some(([x, y]) => x === tgt.x && y === tgt.y)) continue;

      let bestCell: { x: number; y: number; score: number } | null = null;
      for (const c of cells) {
        if (!rangeCells(gridField, c.x, c.y, shape, true).some(([x, y]) => x === tgt.x && y === tgt.y)) continue;
        const atk = tmap.attackersAt(c.x, c.y);
        const inc = tmap.incomingDamageAt(u, c.x, c.y, c.idx);
        if (isProt && (atk >= 2 || inc >= u.troops * 0.55)) continue;
        if (!isProt && (atk >= 3 || inc >= u.troops * (tgtCritical ? 0.92 : 0.75))) continue;
        const sc =
          Math.max(0, tmap.defAt(c.idx)) -
          atk * 18 -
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
export function pickIsolatedVanguard(s: BattleState, victorySlot: number, avoidBoss: boolean): BattleUnit | null {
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

  // 0a) Active MAP_CHIP switch objective (lowering a drawbridge or opening a gate — always high priority!)
  if (stageIntel?.mapSwitches?.length && cells.length) {
    for (const sw of stageIntel.mapSwitches) {
      if (sw.officer !== 0x400 && sw.officer !== u.officer) {
        // Non-actor ally standing inside a switch cell blocks the switch actor (e.g. 유비) — step off immediately!
        if (u.x >= sw.x1 && u.x <= sw.x2 && u.y >= sw.y1 && u.y <= sw.y2) {
          const stepOff = cells
            .filter((c) => !(c.x >= sw.x1 && c.x <= sw.x2 && c.y >= sw.y1 && c.y <= sw.y2))
            .sort((a, b) => tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y) || dist(a, u) - dist(b, u))[0];
          if (stepOff) {
            add({
              slot: u.slot,
              mode: MODE_MOVE_ONLY,
              target: NONE,
              tx: stepOff.x,
              ty: stepOff.y,
              text: `${u.name}: 적교·성문 개방 비켜주기 (${stepOff.x},${stepOff.y})`,
            });
          }
        }
        continue;
      }
      const sx = Math.floor((sw.x1 + sw.x2) / 2);
      const sy = Math.floor((sw.y1 + sw.y2) / 2);
      const bestSw = cells
        .slice()
        .sort(
          (a, b) =>
            (b.x >= sw.x1 && b.x <= sw.x2 && b.y >= sw.y1 && b.y <= sw.y2 ? 1 : 0) -
              (a.x >= sw.x1 && a.x <= sw.x2 && a.y >= sw.y1 && a.y <= sw.y2 ? 1 : 0) ||
            dist(a, { x: sx, y: sy }) - dist(b, { x: sx, y: sy }) ||
            tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y),
        )[0];
      if (bestSw) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: bestSw.x,
          ty: bestSw.y,
          text: `${u.name}: 적교·성문 개방 이동 (${bestSw.x},${bestSw.y})`,
        });
      }
    }
  }

  // 0b) During FINISH, non-attacking supports (군악대/수송대) adjacent to the boss must step aside to open melee slots!
  if (inFinish && (u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) && cells.length) {
    const cmd = victorySlot !== NONE ? s.enemies.find((e) => e.slot === victorySlot) : undefined;
    if (cmd && dist(u, cmd) === 1) {
      const aside = cells
        .filter((c) => dist(c, cmd) === 2)
        .sort((a, b) => tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y) || tmap.defAt(b.idx) - tmap.defAt(a.idx))[0];
      if (aside) {
        add({
          slot: u.slot,
          mode: MODE_MOVE_ONLY,
          target: NONE,
          tx: aside.x,
          ty: aside.y,
          text: `${u.name}: 보스 근접칸 비우기 (${aside.x},${aside.y})`,
        });
      }
    }
  }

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
  const immCand = hasImminentTurnAmbush(stageIntel, s.turn, 5);
  const imminentReinforce = Boolean(immCand && (immCand.spawnCount ?? 2) >= 2);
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
        const crisisEnding = endsNow && isSevereCombatCrisis(s.ours.length, s.enemies.length);
        const enemiesNearRival = s.enemies.filter((e) => e.slot !== rival.slot && dist(e, rival) <= 3).length;
        const unsafeSoloDive =
          !inFinish && !ev.unlocksMap && !crisisEnding && (ratio(u) < 0.62 || (enemiesNearRival >= 3 && ratio(u) < 0.85));
        if (!unsafeSoloDive) {
          // Side-grunt-immune MODE_MOVE_ONLY sprint toward the duel rival so MAIN.EXE doesn't get distracted!
          const curDist = dist(u, rival);
          const closerCells = cells.filter((c) => dist(c, rival) < curDist);
          const safeCloser =
            inFinish || ev.unlocksMap || crisisEnding
              ? closerCells
              : closerCells.filter(
                  (c) =>
                    tmap.attackersAt(c.x, c.y) <= 2 &&
                    tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.7,
                );
          const marchStep = (safeCloser.length ? safeCloser : inFinish || ev.unlocksMap || crisisEnding ? closerCells : []).sort(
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

  // Treasure pickup candidate for eligible units when turns remain and area isn't heavily guarded
  if (!inFinish && stageIntel?.treasures?.length && ratio(u) >= 0.55) {
    for (const tr of stageIntel.treasures) {
      if (tr.officer !== 0x400 && tr.officer !== u.officer) continue;
      const tcx = Math.floor((tr.x1 + tr.x2) / 2);
      const tcy = Math.floor((tr.y1 + tr.y2) / 2);
      if (dist(u, { x: tcx, y: tcy }) > 14) continue;
      const guardsNear = s.enemies.filter((e) => dist(e, { x: tcx, y: tcy }) <= 5).length;
      if (guardsNear >= 2 && s.enemies.length >= 3) continue;
      const safeCells = cells.filter(
        (c) =>
          (isProtected ? tmap.attackersAt(c.x, c.y) === 0 : tmap.attackersAt(c.x, c.y) <= 1) &&
          tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.45,
      );
      if (!safeCells.length) continue;
      const bestStep = safeCells.reduce((best, c) => {
        const sc = (x: { x: number; y: number; idx: number }) =>
          (isInTreasureZone(stageIntel, u.officer, x.x, x.y) ? 400 : 0) -
          dist(x, { x: tcx, y: tcy }) * 14 -
          tmap.attackersAt(x.x, x.y) * 16;
        return sc(c) > sc(best) ? c : best;
      });
      if ((bestStep.x !== u.x || bestStep.y !== u.y) && dist(bestStep, { x: tcx, y: tcy }) < dist(u, { x: tcx, y: tcy })) {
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
  // or direct corridor-blocker strike so MAIN.EXE's evaluateCell (+70 side grunt phys > +30 approach) never stalls the rush!
  const finishGoal = commander ?? (s.enemies.length > 0 ? s.enemies.reduce((a, b) => (dist(u, b) < dist(u, a) ? b : a)) : null);
  if (inFinish && finishGoal && !isSupport && (!isProtected || ratio(u) >= 0.45)) {
    const march = pickBossMarchOrder(
      u,
      finishGoal,
      s,
      terrain,
      occupied,
      new Set<number>(),
      cmdDistMap,
      commander ? '보스 집중 돌파' : '적 소탕 돌파',
    );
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
  const isolatedProtNearSleep =
    !inFinish &&
    isProtected &&
    tmap.hasSleepingEnemies &&
    tmap.hasMobileEnemies &&
    (() => {
      const rear = squadRearCentroid(s, u.slot);
      return Boolean(rear && dist(u, rear) >= 5 && s.enemies.filter((e) => isSleepingEnemy(e) && dist(u, e) <= 10).length >= 2);
    })();
  const blockNearestAttack =
    deferredRivalsForMe.length > 0 ||
    bossCloserThanNonBoss ||
    nearestIsProtectedDuelRival ||
    isolatedProtNearSleep ||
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
        let openDirs = 0;
        if (c.x > 0 && terrain[c.idx - 1] !== 5 && terrain[c.idx - 1] !== 9 && terrain[c.idx - 1] !== 10) openDirs++;
        if (c.x + 1 < s.width && terrain[c.idx + 1] !== 5 && terrain[c.idx + 1] !== 9 && terrain[c.idx + 1] !== 10) openDirs++;
        if (c.y > 0 && terrain[c.idx - s.width] !== 5 && terrain[c.idx - s.width] !== 9 && terrain[c.idx - s.width] !== 10) openDirs++;
        if (c.y + 1 < s.height && terrain[c.idx + s.width] !== 5 && terrain[c.idx + s.width] !== 9 && terrain[c.idx + s.width] !== 10) openDirs++;
        const cornerPen =
          isProtected && ed <= 6
            ? (isEdgeX && isEdgeY ? 26 : isEdgeX || isEdgeY ? 10 : 0) + (openDirs <= 1 ? 36 : openDirs === 2 ? 14 : 0)
            : 0;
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

    // Multi-turn safe RECOVERY-tile march for wounded units (<65% HP) when a safe village/fortress is 1..10 tiles away
    if (ratio(u) < 0.65 && !RECOVERY.has(terrain[u.y * s.width + u.x])) {
      const nearRec = findNearestSafeRecovery(u, s, terrain, tmap, occupied, 10);
      if (nearRec && nearRec.d > 0) {
        const recStep = cells
          .filter(
            (c) =>
              !avoidExitTrap(c.x, c.y) &&
              !avoidAmbush(c.x, c.y) &&
              !avoidDeferredDuel(c.x, c.y) &&
              dist(c, nearRec) < nearRec.d &&
              (tmap.attackersAt(c.x, c.y) === 0 ||
                (!isProtected && tmap.attackersAt(c.x, c.y) <= 1 && tmap.incomingDamageAt(u, c.x, c.y, c.idx) < u.troops * 0.4)),
          )
          .sort(
            (a, b) =>
              tmap.attackersAt(a.x, a.y) - tmap.attackersAt(b.x, b.y) ||
              dist(a, nearRec) - dist(b, nearRec) ||
              tmap.defAt(b.idx) - tmap.defAt(a.idx),
          )[0];
        if (recStep) {
          add({
            slot: u.slot,
            mode: MODE_MOVE_ONLY,
            target: NONE,
            tx: recStep.x,
            ty: recStep.y,
            text: `${u.name}: 회복 지형 복귀 (${recStep.x},${recStep.y})`,
          });
        }
      }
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

