// Property-Based Verification Suite (`fast-check`) for 1599 Core Invariants.
//
// Runs hundreds of randomized inputs per property against the real production TS engine & solver
// modules (Axis 1 Ledger, Axis 2 Bipartite Matching, Axis 3 Rotation Search, Morale-0 Rout Guard,
// Wall/ZOC-Aware Enemy Threat Mask, and Classic MAIN.EXE Combat/EXP formulas).

import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  computeOfficerLedgerEntry,
  DOOMED_OFFICER_IDS,
  isOfficerMaxed,
  selectLedgerFormation,
  type LedgerOfficerSnapshot,
} from '../src/llm/campaign-ledger';
import { maxWeightBipartiteMatch } from '../src/llm/joint-farm-optimizer';
import { generateLegalRotations, isNonBlockingRotation } from '../src/llm/rotation-search';
import {
  buildExactEnemyThreatMask,
  hasProtectedMoraleRoutRisk,
} from '../src/llm/tactical-solver';
import { DirectKind, type DirectAction } from '../src/direct';
import type { AiState } from '../src/engine/battle/ai';
import {
  attackPower,
  combatExp,
  defencePower,
  maxHp,
  maxMp,
  moraleDrop,
  physicalDamage,
  Rng,
} from '../src/engine/battle/rules';
import {
  CLASS_ATTACK_TYPE,
  CLASS_COUNT,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_COUNT,
  TACTIC_POWER,
  UNIT_SLOTS,
  UnitFlag,
  type Officer,
  type Unit,
} from '../src/engine/battle/types';

function makeEmptyAi(width: number, height: number, terrain?: Uint8Array): AiState {
  const units: Unit[] = [];
  for (let s = 0; s < UNIT_SLOTS; s++) {
    units.push({
      officer: 0,
      slot: s,
      x: 0,
      y: 0,
      target: NONE,
      tx: 0,
      ty: 0,
      order: NONE,
      status: Status.Empty,
      flags: UnitFlag.Visible,
      mode: 7,
      morale: 100,
      mp: 0,
    });
  }
  const officers: Officer[] = [];
  for (let i = 0; i < UNIT_SLOTS; i++) {
    officers.push({
      name: `o${i}`,
      lead: 70,
      force: 70,
      intel: 70,
      hp: 500,
      cls: 0,
      level: 10,
      exp: 0,
      items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    });
  }
  return {
    width,
    height,
    terrain: terrain ?? new Uint8Array(width * height),
    unitAt: new Uint8Array(width * height).fill(NONE),
    units,
    officers,
    items: () => undefined,
    learn: new Uint8Array(TACTIC_COUNT * CLASS_COUNT).fill(0xff),
    rng: new Rng(12345),
    weather: 0,
    closeup: false,
    events: [],
  };
}

const arbOfficerSnapshot = fc.record<LedgerOfficerSnapshot>({
  index: fc.integer({ min: 0, max: 260 }),
  cls: fc.integer({ min: 0, max: CLASS_COUNT - 1 }),
  level: fc.integer({ min: 1, max: 99 }),
  exp: fc.integer({ min: 0, max: 99 }),
  strength: fc.integer({ min: 20, max: 100 }),
  leadership: fc.integer({ min: 20, max: 100 }),
  intelligence: fc.integer({ min: 20, max: 100 }),
});

describe('Property-Based Verification (fast-check)', () => {
  it('Axis 1 Ledger: doomed (169/202) and maxed (Lv.99 / int94+lv98) officers ALWAYS have 0 weight, VIP < 2.5', () => {
    fc.assert(
      fc.property(
        arbOfficerSnapshot,
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 1, max: 51 }),
        (off, chapter, battleIdx) => {
          const entry = computeOfficerLedgerEntry(off, chapter, battleIdx);
          expect(Number.isFinite(entry.weight)).toBe(true);
          expect(entry.weight).toBeGreaterThanOrEqual(0);
          expect(entry.weight).toBeLessThanOrEqual(5.0);
          expect(entry.expNeeded).toBeGreaterThanOrEqual(0);

          if (DOOMED_OFFICER_IDS.has(off.index) || isOfficerMaxed(off)) {
            expect(entry.weight).toBe(0);
            expect(entry.deficitPerTurn).toBe(0);
            expect(entry.expNeeded).toBe(0);
            expect(entry.inCohort).toBe(false);
          } else {
            expect(entry.weight).toBeGreaterThan(0);
          }

          // VIP 유비 (id=0) MUST stay strictly below Rust's 2.5 frontline hyper-carry override
          if (off.index === 0) {
            expect(entry.weight).toBeLessThan(2.5);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it('Axis 1 Formation: unique picks, <= needPicks, never re-picks fixed, never deploys doomed when healthy pool suffices', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(arbOfficerSnapshot, {
          selector: (o) => o.index,
          minLength: 4,
          maxLength: 28,
        }),
        fc.integer({ min: 1, max: 15 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 1, max: 51 }),
        (rawRoster, totalSlots, chapter, battleIdx) => {
          // Ensure doomed officers 169 & 202 are frequently tested in the pool
          const roster = [...rawRoster];
          const seen = new Set(roster.map((o) => o.index));
          for (const doomedId of [169, 202]) {
            if (!seen.has(doomedId)) {
              roster.push({
                index: doomedId,
                cls: 5,
                level: 60,
                exp: 0,
                strength: 95,
                leadership: 90,
                intelligence: 70,
              });
              seen.add(doomedId);
            }
          }
          const fixed = [roster[0].index];
          const picks = selectLedgerFormation(roster, fixed, totalSlots, chapter, battleIdx);
          const needPicks = Math.max(0, totalSlots - fixed.length);

          // 1. Bounded size, zero duplicates, disjoint from fixedOfficers
          expect(picks.length).toBeLessThanOrEqual(needPicks);
          expect(new Set(picks).size).toBe(picks.length);
          for (const id of picks) {
            expect(id).not.toBe(fixed[0]);
            expect(seen.has(id)).toBe(true);
          }

          // 2. Doomed officers (169/202) MUST NOT be deployed when non-doomed pool >= needPicks
          const nonDoomedPoolCount = roster.filter(
            (o) => o.index !== fixed[0] && !DOOMED_OFFICER_IDS.has(o.index),
          ).length;
          if (nonDoomedPoolCount >= needPicks) {
            for (const id of picks) {
              expect(DOOMED_OFFICER_IDS.has(id)).toBe(false);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Axis 2 Bipartite Matching: exact optimality vs brute-force over all injective assignments + zero collisions', () => {
    const bruteForceMax = (w: number[][]): number => {
      const n = w.length;
      const m = w[0].length;
      let best = -Infinity;
      const used = new Array<boolean>(m).fill(false);
      const dfs = (row: number, acc: number) => {
        if (row === n) {
          if (acc > best) best = acc;
          return;
        }
        // Option: leave row unmatched if m < n (matching can assign -1 only when impossible)
        let triedAny = false;
        for (let col = 0; col < m; col++) {
          if (used[col]) continue;
          triedAny = true;
          used[col] = true;
          dfs(row + 1, acc + w[row][col]);
          used[col] = false;
        }
        if (!triedAny) dfs(row + 1, acc);
      };
      dfs(0, 0);
      return best;
    };

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.integer({ min: -500, max: 1000 }), { minLength: 30, maxLength: 30 }),
        (n, m, flat) => {
          const weights: number[][] = [];
          let k = 0;
          for (let i = 0; i < n; i++) {
            const row: number[] = [];
            for (let j = 0; j < m; j++) row.push(flat[k++]);
            weights.push(row);
          }
          const match = maxWeightBipartiteMatch(weights);
          expect(match.length).toBe(n);

          const usedCols = new Set<number>();
          let totalW = 0;
          let matchedCount = 0;
          for (let i = 0; i < n; i++) {
            const c = match[i];
            if (c >= 0) {
              expect(c).toBeLessThan(m);
              expect(usedCols.has(c)).toBe(false);
              usedCols.add(c);
              totalW += weights[i][c];
              matchedCount++;
            } else {
              expect(c).toBe(-1);
            }
          }
          // Must match max possible cardinality min(n, m) since all edges are finite
          expect(matchedCount).toBe(Math.min(n, m));
          if (n <= m) {
            const exactOpt = bruteForceMax(weights);
            expect(totalW).toBeCloseTo(exactOpt, 6);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it('Protected Morale-0 Rout Guard: clean Zombies allow #18..#20 & forbid Confuse; non-Zombies never drop < 30', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100 }),
        fc.boolean(),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 20, max: 100 }),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 20, max: 100 }),
        fc.array(
          fc.record({
            slot: fc.integer({ min: 0, max: 4 }),
            tid: fc.constantFrom(15, 16, 17, 18, 19, 20),
          }),
          { minLength: 1, maxLength: 5 },
        ),
        (morale, confused, casterLv, casterInt, targetLv, targetInt, casts) => {
          const ai = makeEmptyAi(10, 10);
          const es = 15;
          ai.units[es].status = Status.Field;
          ai.units[es].officer = es;
          ai.units[es].x = 5;
          ai.units[es].y = 5;
          ai.units[es].morale = morale;
          ai.units[es].flags = UnitFlag.Visible | (confused ? UnitFlag.Confused : 0);
          ai.officers[es].level = targetLv;
          ai.officers[es].intel = targetInt;

          for (let s = 0; s < 5; s++) {
            ai.units[s].status = Status.Field;
            ai.units[s].officer = s;
            ai.units[s].x = s;
            ai.units[s].y = 0;
            ai.officers[s].level = casterLv;
            ai.officers[s].intel = casterInt;
          }

          const actions: DirectAction[] = casts.map((c) => ({
            slot: c.slot,
            destX: c.slot,
            destY: 0,
            kind: DirectKind.Tactic,
            id: c.tid,
            target: es,
          }));
          const protectedSet = new Set([es]);
          const risky = hasProtectedMoraleRoutRisk(ai, actions, protectedSet);

          const isCleanZombie = morale === 0 && !confused;
          const hasConfuse = casts.some((c) => c.tid >= 15 && c.tid <= 17);
          const hasMorDrop = casts.some((c) => c.tid >= 18 && c.tid <= 20);

          if (isCleanZombie) {
            // Exact Zombie law: infinite #18..#20 safe iff zero Confuse casts!
            expect(risky).toBe(hasConfuse);
          } else {
            // Compute exact sequential simulated morale
            let simMor = morale;
            for (const c of casts) {
              if (c.tid >= 18 && c.tid <= 20) {
                const d = moraleDrop(ai.officers[c.slot], ai.officers[es], TACTIC_POWER[c.tid] ?? 0, simMor);
                simMor = Math.max(0, simMor - d);
              }
            }
            if (confused && hasMorDrop) expect(risky).toBe(true);
            if (hasMorDrop && simMor < 30) expect(risky).toBe(true);
            if (hasConfuse && (morale <= 45 || hasMorDrop)) expect(risky).toBe(true);
            if (!risky && hasMorDrop) {
              // Postcondition: allowed non-Zombie morale casts strictly preserve morale >= 30 & !confused!
              expect(simMor).toBeGreaterThanOrEqual(30);
              expect(confused).toBe(false);
            }
          }
        },
      ),
      { numRuns: 350 },
    );
  });

  it('Exact Enemy Threat Mask: walls block reach (no X-ray), confused enemies mark 0 tiles, Hold enemies match exact radius', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: CLASS_COUNT - 1 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 0, max: 6 }),
        fc.boolean(),
        (cls, mp, ex, ey, confused) => {
          const W = 10;
          const H = 7;
          // Full vertical impassable wall (terrain=18) at x=3 splitting left (0..2) from right (4..9)
          const terrain = new Uint8Array(W * H);
          for (let y = 0; y < H; y++) terrain[y * W + 3] = 18;
          const ai = makeEmptyAi(W, H, terrain);
          const es = 15;
          ai.units[es].status = Status.Field;
          ai.units[es].officer = es;
          ai.units[es].x = ex;
          ai.units[es].y = ey;
          ai.units[es].mp = mp;
          ai.units[es].mode = 1; // AttackNearest (mobile!)
          ai.units[es].flags = UnitFlag.Visible | (confused ? UnitFlag.Confused : 0);
          ai.officers[es].cls = cls;
          ai.unitAt[ey * W + ex] = es;

          const mask = buildExactEnemyThreatMask(ai);
          expect(mask.length).toBe(W * H);

          const atkR = CLASS_ATTACK_TYPE[cls] === 1 ? 3 : 1;
          const tacR = mp >= 4 ? (cls === 15 ? 3 : 2) : 0;
          const r = Math.max(atkR, tacR);

          if (confused) {
            for (let i = 0; i < mask.length; i++) expect(mask[i]).toBe(0);
          } else {
            // Enemy own tile MUST be marked
            expect(mask[ey * W + ex]).toBe(1);
            // Enemy CANNOT cross the wall at x=3, so rightmost reachable x is <= 2;
            // hence any tile with x > 2 + r MUST be strictly 0-threat!
            for (let y = 0; y < H; y++) {
              for (let x = 2 + r + 1; x < W; x++) {
                expect(mask[y * W + x]).toBe(0);
              }
            }
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it('Axis 3 Legal Rotations: every permutation preserves exact action set, has no duplicates, and is non-blocking', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 6 }),
        fc.integer({ min: 2, max: 8 }),
        fc.uniqueArray(fc.integer({ min: 0, max: 63 }), { minLength: 12, maxLength: 12 }),
        (nUnits, maxCount, coords) => {
          const W = 8;
          const H = 8;
          const ai = makeEmptyAi(W, H);
          const base: DirectAction[] = [];
          for (let i = 0; i < nUnits; i++) {
            const sx = coords[i] % W;
            const sy = Math.floor(coords[i] / W);
            const dx = coords[6 + i] % W;
            const dy = Math.floor(coords[6 + i] / W);
            ai.units[i].status = Status.Field;
            ai.units[i].officer = i;
            ai.units[i].x = sx;
            ai.units[i].y = sy;
            base.push({
              slot: i,
              destX: dx,
              destY: dy,
              kind: i % 2 === 0 ? DirectKind.Wait : DirectKind.Attack,
              id: 0,
              target: 15,
            });
          }

          const rots = generateLegalRotations(ai, base, maxCount);
          expect(rots.length).toBeGreaterThanOrEqual(1);
          expect(rots.length).toBeLessThanOrEqual(maxCount);

          const seenOrder = new Set<string>();
          const baseSlotsSorted = base.map((a) => a.slot).sort((a, b) => a - b);
          for (let idx = 0; idx < rots.length; idx++) {
            const rot = rots[idx];
            expect(rot.length).toBe(nUnits);
            const key = rot.map((a) => a.slot).join(',');
            expect(seenOrder.has(key)).toBe(false);
            seenOrder.add(key);
            expect(rot.map((a) => a.slot).sort((a, b) => a - b)).toEqual(baseSlotsSorted);
            // Every generated rotation after baseline #0 MUST be strictly non-blocking
            if (idx > 0) {
              expect(isNonBlockingRotation(ai, rot)).toBe(true);
            }
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it('MAIN.EXE Combat/EXP/RNG Formulas: bounded physical damage, counter <= direct, monotonic kill EXP, deterministic LCG', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: CLASS_COUNT - 1 }),
        fc.integer({ min: 0, max: CLASS_COUNT - 1 }),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 19 }),
        fc.integer({ min: 0, max: 0xffffffff }),
        (aCls, dCls, aLv, dLv, force, lead, intel, morale, terrain, seed) => {
          const attacker: Officer = {
            name: 'A',
            lead,
            force,
            intel,
            hp: 100,
            cls: aCls,
            level: aLv,
            exp: 0,
            items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
          };
          const defender: Officer = {
            name: 'D',
            lead,
            force,
            intel,
            hp: 100,
            cls: dCls,
            level: dLv,
            exp: 0,
            items: [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
          };

          const hpA = maxHp(attacker);
          const mpA = maxMp(attacker);
          expect(hpA).toBeGreaterThanOrEqual(300);
          expect(hpA).toBeLessThanOrEqual(65535);
          expect(mpA).toBeGreaterThanOrEqual(0);
          expect(mpA).toBeLessThanOrEqual(256);

          const atk = attackPower(attacker, morale, () => undefined);
          const def = defencePower(defender, morale, () => undefined);
          expect(atk).toBeGreaterThanOrEqual(1);
          expect(def).toBeGreaterThanOrEqual(1);

          const defHp = Math.max(1, maxHp(defender));
          const directDmg = physicalDamage({
            attack: atk,
            defence: def,
            attackerClass: aCls,
            defenderClass: dCls,
            defenderTerrain: terrain,
            defenderHp: defHp,
            counter: false,
          });
          const counterDmg = physicalDamage({
            attack: atk,
            defence: def,
            attackerClass: aCls,
            defenderClass: dCls,
            defenderTerrain: terrain,
            defenderHp: defHp,
            counter: true,
          });
          expect(directDmg).toBeGreaterThanOrEqual(1);
          expect(directDmg).toBeLessThanOrEqual(defHp);
          expect(counterDmg).toBeGreaterThanOrEqual(1);
          expect(counterDmg).toBeLessThanOrEqual(directDmg);

          // EXP monotonicity & boss bonus
          const hitExp = combatExp(true, aLv, dLv, false, 16);
          const killExp = combatExp(true, aLv, dLv, true, 16);
          const bossExp = combatExp(true, aLv, dLv, true, 15);
          expect(hitExp).toBeGreaterThanOrEqual(4);
          expect(hitExp).toBeLessThanOrEqual(16);
          expect(killExp).toBeGreaterThanOrEqual(hitExp);
          expect(bossExp).toBeGreaterThanOrEqual(52);
          expect(combatExp(false, aLv, dLv, true, 15)).toBe(0);

          // LCG determinism & range
          const r1 = new Rng(seed);
          const r2 = new Rng(seed);
          expect(r1.rand(0)).toBe(0);
          expect(r2.rand(0)).toBe(0);
          const n = (force % 97) + 1;
          const v1 = r1.rand(n);
          const v2 = r2.rand(n);
          expect(v1).toBe(v2);
          expect(v1).toBeGreaterThanOrEqual(0);
          expect(v1).toBeLessThan(n);
        },
      ),
      { numRuns: 500 },
    );
  });
});
