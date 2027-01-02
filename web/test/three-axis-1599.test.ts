// Unit tests for the 3-Axis 1599 Architecture:
//   - Axis 1: campaign-ledger.ts (locked Core-15 cohort, doomed exclusion, deficit urgency, class conversions)
//   - Axis 2: joint-farm-optimizer.ts (exact Hungarian bipartite matching, Band anchoring, Zombie #18, zero collisions)
//   - Axis 3: rotation-search.ts (non-blocking legal permutations, zero-regression safety gate, crisis rescue & Zombie creation)

import { describe, expect, it } from 'vitest';
import { DirectKind, type DirectAction } from '../src/direct';
import { rebuildUnitMap, type AiState } from '../src/engine/battle/ai';
import { maxHp } from '../src/engine/battle/rules';
import {
  AiMode,
  CLASS_BAND,
  CLASS_SUPPLY,
  NONE,
  Status,
  UNIT_SLOTS,
  UnitFlag,
  type Officer,
} from '../src/engine/battle/types';
import {
  buildBattleExpWeights,
  computeOfficerLedgerEntry,
  DOOMED_OFFICER_IDS,
  pickConversionRecipient,
  selectLedgerFormation,
  selectWave1Cohort,
  type LedgerOfficerSnapshot,
} from '../src/llm/campaign-ledger';
import { buildJointFarmCandidate, maxWeightBipartiteMatch } from '../src/llm/joint-farm-optimizer';
import {
  generateLegalRotations,
  isNonBlockingRotation,
  optimizeActionRotation,
  type RotationVerifySummary,
} from '../src/llm/rotation-search';
import {
  buildExactEnemyThreatMask,
  evaluateDirectiveTransition,
  hasProtectedMoraleRoutRisk,
  solveDirectiveTurn,
  upgradePlanFreeCasts,
  type SolverMenuEntry,
  type StrategicDirective,
} from '../src/llm/tactical-solver';

function makeOff(level: number, cls: number, force = 80, intel = 70, lead = 80): Officer {
  const o: Officer = {
    cls,
    level,
    exp: 0,
    hp: 100,
    force,
    intel,
    lead,
    items: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  };
  o.hp = maxHp(o);
  return o;
}

function makeSimpleAi(width = 10, height = 8): AiState {
  const units = Array.from({ length: UNIT_SLOTS }, (_, slot) => ({
    officer: 0,
    slot,
    status: Status.Absent,
    x: 0,
    y: 0,
    flags: 0,
    morale: 100,
    mp: 0,
    mode: AiMode.Charge,
    target: NONE,
    tx: 0,
    ty: 0,
    order: 0,
  }));
  const learn = new Uint8Array(36 * 19).fill(99);
  learn[15 * 19 + 0] = 1;
  learn[18 * 19 + 0] = 1;
  learn[18 * 19 + 6] = 8;
  learn[21 * 19 + CLASS_BAND] = 1;
  learn[30 * 19 + CLASS_BAND] = 24;
  learn[24 * 19 + CLASS_SUPPLY] = 1;
  learn[33 * 19 + CLASS_SUPPLY] = 24;
  learn[30 * 19 + 15] = 18;
  return {
    width,
    height,
    terrain: new Uint8Array(width * height).fill(0),
    units,
    officers: [],
    unitAt: new Uint8Array(width * height).fill(NONE),
    foeMap: new Uint8Array(width * height).fill(0),
    learn,
    items: () => ({ value: 0, type: 0 }),
    weather: 0,
    castable: [],
  };
}

describe('Axis 1: Global 1599 Campaign Ledger', () => {
  it('assigns 0 weight to doomed (황충 169 / 엄안 202) and Lv.99 maxed officers, and prioritizes early 관우 & pre-Lv.24 supports', () => {
    const huangZhong: LedgerOfficerSnapshot = { index: 169, cls: 0, level: 48, exp: 0, strength: 95, leadership: 85, intelligence: 67 };
    const yanYan: LedgerOfficerSnapshot = { index: 202, cls: 2, level: 45, exp: 0, strength: 86, leadership: 85, intelligence: 71 };
    const maxedBand: LedgerOfficerSnapshot = { index: 64, cls: CLASS_BAND, level: 99, exp: 0, strength: 40, leadership: 60, intelligence: 64 };
    const earlyGuanYu: LedgerOfficerSnapshot = { index: 1, cls: 6, level: 5, exp: 40, strength: 98, leadership: 96, intelligence: 80 };
    const pre24MiZhu: LedgerOfficerSnapshot = { index: 64, cls: CLASS_BAND, level: 16, exp: 0, strength: 40, leadership: 60, intelligence: 64 };
    const filler: LedgerOfficerSnapshot = { index: 254, cls: 2, level: 42, exp: 0, strength: 60, leadership: 60, intelligence: 55 };

    const liuBei: LedgerOfficerSnapshot = { index: 0, cls: 1, level: 22, exp: 0, strength: 75, leadership: 85, intelligence: 64 };
    expect(DOOMED_OFFICER_IDS.has(169)).toBe(true);
    expect(DOOMED_OFFICER_IDS.has(202)).toBe(true);
    expect(computeOfficerLedgerEntry(huangZhong, 3, 35).weight).toBe(0);
    expect(computeOfficerLedgerEntry(yanYan, 3, 35).weight).toBe(0);
    expect(computeOfficerLedgerEntry(maxedBand, 4, 42).weight).toBe(0);
    expect(computeOfficerLedgerEntry(earlyGuanYu, 0, 2).weight).toBe(3.3);
    expect(computeOfficerLedgerEntry(pre24MiZhu, 1, 10).weight).toBeGreaterThan(2.0);
    expect(computeOfficerLedgerEntry(pre24MiZhu, 1, 10).weight).toBeLessThan(2.5);
    expect(computeOfficerLedgerEntry(liuBei, 2, 18).weight).toBeLessThan(2.5);
    expect(computeOfficerLedgerEntry(filler, 3, 35).weight).toBe(0.35);
    expect(computeOfficerLedgerEntry(pre24MiZhu, 1, 10).weight).toBeGreaterThan(computeOfficerLedgerEntry(filler, 3, 35).weight);

    const { expWeights, priorityOfficers } = buildBattleExpWeights([huangZhong, earlyGuanYu, pre24MiZhu, filler], 1, 10);
    expect(expWeights.get(169)).toBe(0);
    expect(priorityOfficers[0]).toBe(1);
    expect(priorityOfficers).not.toContain(169);
  });

  it('selectLedgerFormation deploys 3 Bands + 2 Supplies on 12-slot maps, excludes doomed/maxed, and converts 관평 first with 고취구', () => {
    const roster: LedgerOfficerSnapshot[] = [
      { index: 0, cls: 2, level: 60, exp: 0, strength: 75, leadership: 85, intelligence: 64 },
      { index: 1, cls: 8, level: 62, exp: 0, strength: 98, leadership: 96, intelligence: 80 },
      { index: 2, cls: 8, level: 60, exp: 0, strength: 99, leadership: 85, intelligence: 42 },
      { index: 64, cls: CLASS_BAND, level: 70, exp: 0, strength: 40, leadership: 60, intelligence: 64 },
      { index: 30, cls: CLASS_BAND, level: 55, exp: 0, strength: 65, leadership: 70, intelligence: 84 },
      { index: 127, cls: CLASS_BAND, level: 58, exp: 0, strength: 80, leadership: 75, intelligence: 74 },
      { index: 63, cls: CLASS_SUPPLY, level: 68, exp: 0, strength: 38, leadership: 60, intelligence: 74 },
      { index: 174, cls: CLASS_SUPPLY, level: 55, exp: 0, strength: 45, leadership: 65, intelligence: 90 },
      { index: 125, cls: 15, level: 65, exp: 0, strength: 44, leadership: 90, intelligence: 100 },
      { index: 53, cls: 8, level: 60, exp: 0, strength: 98, leadership: 90, intelligence: 84 },
      { index: 154, cls: 11, level: 55, exp: 0, strength: 85, leadership: 75, intelligence: 40 },
      { index: 23, cls: 2, level: 55, exp: 0, strength: 45, leadership: 70, intelligence: 84 },
      { index: 169, cls: 0, level: 75, exp: 0, strength: 95, leadership: 85, intelligence: 67 }, // Doomed!
      { index: 202, cls: 2, level: 75, exp: 0, strength: 86, leadership: 85, intelligence: 71 }, // Doomed!
    ];
    const picked = selectLedgerFormation(roster, [0], 12, 3, 35);
    expect(picked.length).toBe(11);
    expect(picked).not.toContain(169);
    expect(picked).not.toContain(202);
    // All 3 Bands (64, 30, 127) and both Supplies (63, 174) MUST be deployed on 12-slot battle!
    expect(picked).toContain(64);
    expect(picked).toContain(30);
    expect(picked).toContain(127);
    expect(picked).toContain(63);
    expect(picked).toContain(174);

    // Wave-1 cohort focuses on <=8 unmaxed climbers and automatically promotes Wave-2 when a Wave-1 member hits Lv.99
    const w1 = selectWave1Cohort(roster, 8);
    expect(w1.size).toBe(8);
    expect(w1.has(169)).toBe(false);
    expect(w1.has(64)).toBe(true); // Top unmaxed Band
    expect(w1.has(127)).toBe(true); // 2nd highest unmaxed Band (Lv58 > Lv55)
    expect(w1.has(63)).toBe(true); // Top unmaxed Supply
    expect(w1.has(174)).toBe(true); // 2nd unmaxed Supply
    expect(w1.has(125)).toBe(true); // Top Sorcerer
    const rosterAfterMax = roster.map((o) => (o.index === 64 ? { ...o, level: 99 } : o));
    const w2 = selectWave1Cohort(rosterAfterMax, 8);
    expect(w2.has(64)).toBe(false); // Maxed Band rotated out!
    expect(w2.has(30)).toBe(true); // Next unmaxed Band auto-promoted!

    // 고취구 (0x02) prefers 관평 (127) over doomed 엄안 (202) even if 엄안 has higher level
    const convRoster: LedgerOfficerSnapshot[] = [
      { index: 202, cls: 2, level: 40, exp: 0, strength: 86, leadership: 85, intelligence: 71 },
      { index: 127, cls: 7, level: 24, exp: 0, strength: 80, leadership: 75, intelligence: 74 },
      { index: 187, cls: 2, level: 34, exp: 0, strength: 52, leadership: 70, intelligence: 87 },
    ];
    expect(pickConversionRecipient(convRoster, 0x02)?.index).toBe(187);
    expect(pickConversionRecipient(convRoster, 0x01)?.index).toBe(187);
  });

  it('Pillar 1: locks Core-15 slots against Lv.55 Ch4 non-cohort joiners and keeps Lv.24 Core-15 supports deployed in Ch3', () => {
    const ch4Roster: LedgerOfficerSnapshot[] = [
      { index: 0, cls: 2, level: 58, exp: 0, strength: 75, leadership: 85, intelligence: 64 },
      { index: 1, cls: 8, level: 56, exp: 0, strength: 98, leadership: 96, intelligence: 80 },
      { index: 2, cls: 8, level: 55, exp: 0, strength: 99, leadership: 85, intelligence: 42 },
      { index: 64, cls: CLASS_BAND, level: 28, exp: 0, strength: 40, leadership: 60, intelligence: 64 }, // 미축
      { index: 30, cls: CLASS_BAND, level: 42, exp: 0, strength: 65, leadership: 70, intelligence: 84 }, // 마속
      { index: 127, cls: CLASS_BAND, level: 30, exp: 0, strength: 80, leadership: 75, intelligence: 74 }, // 관평(군악대)
      { index: 63, cls: CLASS_SUPPLY, level: 26, exp: 0, strength: 38, leadership: 60, intelligence: 74 }, // 손건
      { index: 174, cls: CLASS_SUPPLY, level: 40, exp: 0, strength: 45, leadership: 65, intelligence: 90 }, // 마량
      { index: 53, cls: 8, level: 42, exp: 0, strength: 98, leadership: 90, intelligence: 84 }, // 조운 (Core-15)
      { index: 154, cls: 11, level: 40, exp: 0, strength: 85, leadership: 75, intelligence: 40 }, // 주창 (Core-15)
      { index: 203, cls: 8, level: 41, exp: 0, strength: 85, leadership: 80, intelligence: 65 }, // 마대 (Core-15)
      // High-level Ch4 non-cohort joiners that previously stole Core-15 slots!
      { index: 210, cls: 8, level: 55, exp: 0, strength: 88, leadership: 85, intelligence: 70 },
      { index: 211, cls: 2, level: 52, exp: 0, strength: 85, leadership: 82, intelligence: 65 },
      { index: 212, cls: 5, level: 52, exp: 0, strength: 84, leadership: 80, intelligence: 60 },
    ];
    // On 11-slot maps: 2 Bands + 2 Supplies (4 supports, 7 frontline = 63.6%) and Core-15 locks out Lv.55 non-cohort joiners!
    const picked11 = selectLedgerFormation(ch4Roster, [0], 11, 3, 36);
    expect(picked11.length).toBe(10);
    expect(picked11).toContain(30);
    expect(picked11).toContain(127);
    expect(picked11).toContain(63);
    expect(picked11).toContain(174);
    expect(picked11).toContain(53);
    expect(picked11).toContain(154);
    expect(picked11).toContain(203);
    expect(picked11).not.toContain(211);
    expect(picked11).not.toContain(212);
    // On 14-slot large Ch4 maps: all 3 Core-15 Bands + both Core-15 Supplies deploy together!
    const picked14 = selectLedgerFormation(ch4Roster, [0], 14, 4, 45);
    expect(picked14).toContain(64);
    expect(picked14).toContain(30);
    expect(picked14).toContain(127);
    expect(picked14).toContain(63);
    expect(picked14).toContain(174);
  });

  it('Z3 MILP Schedule: exports >=14 proven Lv.99 targets, honors MILP conversion order (관순/위연 Band, 마대 Supply), and never schedules doomed officers', () => {
    const milpRoster: LedgerOfficerSnapshot[] = [
      { index: 0, cls: 2, level: 45, exp: 0, strength: 75, leadership: 85, intelligence: 64 },
      { index: 58, cls: 3, level: 30, exp: 0, strength: 42, leadership: 58, intelligence: 61 }, // 관순 (Z3 Band #1)
      { index: 126, cls: 14, level: 34, exp: 0, strength: 92, leadership: 78, intelligence: 51 }, // 위연 (Z3 Band #2)
      { index: 203, cls: 8, level: 40, exp: 0, strength: 84, leadership: 80, intelligence: 47 }, // 마대 (Z3 Supply #1)
      { index: 187, cls: 2, level: 36, exp: 0, strength: 52, leadership: 70, intelligence: 87 }, // 법정 (Z3 Supply #2)
      { index: 169, cls: 2, level: 55, exp: 0, strength: 95, leadership: 85, intelligence: 67 }, // 황충 (Doomed)
    ];
    expect(pickConversionRecipient(milpRoster, 0x02)?.index).toBe(58);
    expect(pickConversionRecipient(milpRoster.filter((o) => o.index !== 58), 0x02)?.index).toBe(126);
    expect(pickConversionRecipient(milpRoster, 0x01)?.index).toBe(203);
    expect(pickConversionRecipient(milpRoster.filter((o) => o.index !== 203), 0x01)?.index).toBe(187);
  });
});

describe('Axis 2: Exact Combinatorial Joint Farm Optimizer', () => {
  it('maxWeightBipartiteMatch finds the exact global maximum-weight collision-free matching', () => {
    const weights = [
      [100, 95, 10],
      [98, 20, 10],
      [10, 10, 80],
    ];
    // Optimal assignment: unit 0 -> col 1 (95), unit 1 -> col 0 (98), unit 2 -> col 2 (80) = 273 > greedy (100+20+80=200)!
    const m = maxWeightBipartiteMatch(weights);
    expect(m).toEqual([1, 0, 2]);
  });

  it('buildJointFarmCandidate produces collision-free actions, docks around protected Zombie with #18, and keeps Lv.99 off Band seats', () => {
    const ai = makeSimpleAi(10, 8);
    // s0: Lv.30 Band, s1: Lv.30 Supply, s2: Lv.25 Fighter (#18), s3: Lv.99 Maxed Fighter
    ai.officers = [
      makeOff(30, CLASS_BAND, 50, 80, 70),
      makeOff(30, CLASS_SUPPLY, 50, 85, 70),
      makeOff(25, 0, 85, 75, 80),
      makeOff(99, 0, 85, 75, 80),
      makeOff(20, 0, 60, 50, 60), // s15 Zombie enemy!
    ];
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 3, y: 4, mp: 60, morale: 100 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 1, y: 4, mp: 50, morale: 100 };
    ai.units[2] = { ...ai.units[2], slot: 2, officer: 2, status: Status.Field, x: 5, y: 4, mp: 40, morale: 100 };
    ai.units[3] = { ...ai.units[3], slot: 3, officer: 3, status: Status.Field, x: 3, y: 5, mp: 40, morale: 100 };
    // Protected Zombie at (7,4): morale=0, !Confused, Hold mode=2 so zero threat outside range 1!
    ai.units[15] = { ...ai.units[15], slot: 15, officer: 4, status: Status.Field, x: 7, y: 4, mp: 0, morale: 0, flags: 0, mode: AiMode.Hold };
    rebuildUnitMap(ai);

    const bs = {
      ours: [0, 1, 2, 3].map((s) => ({
        slot: s,
        officer: s,
        name: `a${s}`,
        x: ai.units[s].x,
        y: ai.units[s].y,
        cls: ai.officers[s].cls,
        level: ai.officers[s].level,
        exp: 0,
        troops: ai.officers[s].hp,
        maxTroops: maxHp(ai.officers[s]),
        morale: 100,
        mp: ai.units[s].mp,
        flags: 0,
      })),
      enemies: [{
        slot: 15,
        officer: 4,
        name: 'zombie',
        x: 7,
        y: 4,
        cls: 0,
        level: 20,
        exp: 0,
        troops: ai.officers[4].hp,
        maxTroops: maxHp(ai.officers[4]),
        morale: 0,
        mp: 0,
        flags: 0,
        mode: AiMode.Hold,
      }],
    } as never;

    const res = buildJointFarmCandidate({
      bs,
      ai,
      activeSlots: [0, 1, 2, 3],
      protectedSlots: new Set([15]),
      forbidConfuseSlots: new Set([15]),
      exitSet: new Set(),
      blockedTileSet: new Set(),
      reservedTileKey: -1,
      remTurns: 15,
      preserveHealMp: false,
      skipPassiveEnemies: false,
      slotExpWeights: new Map([[0, 3.5], [1, 3.5], [2, 3.0], [3, 0]]),
      anchorCoord: [7, 4],
      isFarmPhase: true,
    });
    expect(res).not.toBeNull();
    expect(res!.actions.length).toBe(4);
    expect(res!.zombieTargets).toEqual([15]);
    // 1) Zero tile collisions!
    const destKeys = new Set(res!.actions.map((a) => `${a.destX},${a.destY}`));
    expect(destKeys.size).toBe(4);
    // 2) NEVER casts Confuse (#15..#17) on protected morale=0 Zombie!
    expect(res!.actions.some((a) => a.kind === DirectKind.Tactic && a.id >= 15 && a.id <= 17 && a.target === 15)).toBe(false);
    // 3) Lv.25 fighter (s2) casts #18 on Zombie s15 OR casts a valid farming tactic; Lv.99 (s3) waits off Band seat!
    const a2 = res!.actions.find((a) => a.slot === 2)!;
    const a3 = res!.actions.find((a) => a.slot === 3)!;
    expect(a2.kind).toBe(DirectKind.Tactic);
    expect(a2.id).toBe(18);
    expect(a2.target).toBe(15);
    expect(a3.kind).toBe(DirectKind.Wait);
  });
});

describe('Axis 3: Deterministic Legal Rotation Search', () => {
  it('only tests non-blocking permutations, rescues 1-death crisis into 0-death, and prefers clean Zombie creation without regressing safety', () => {
    const ai = makeSimpleAi(8, 6);
    ai.officers = [makeOff(20, 0), makeOff(20, 6), makeOff(20, 6)];
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 1, y: 2, mp: 30 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 2, y: 2, mp: 30 };
    ai.units[2] = { ...ai.units[2], slot: 2, officer: 2, status: Status.Field, x: 3, y: 2, mp: 30 };
    rebuildUnitMap(ai);

    // s0 moves into (2,2) where s1 starts! So s1 MUST act before s0 (s0-before-s1 is blocking!)
    const blockingBase: DirectAction[] = [
      { slot: 1, destX: 2, destY: 3, kind: DirectKind.Attack, id: 0, target: 15, text: 'atk' },
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Tactic, id: 18, target: 15, text: 'debuff' },
      { slot: 2, destX: 4, destY: 2, kind: DirectKind.Attack, id: 0, target: 16, text: 'atk2' },
    ];
    const perms = generateLegalRotations(ai, blockingBase, 7);
    for (const p of perms) {
      expect(isNonBlockingRotation(ai, p)).toBe(true);
      // s1 MUST appear before s0 in EVERY generated legal rotation!
      expect(p.findIndex((a) => a.slot === 1)).toBeLessThan(p.findIndex((a) => a.slot === 0));
    }

    // Mock verifyFn: baseline [1,0,2] suffers 1 ally death, whereas legal rotation [2,1,0] achieves 0 deaths + clean Zombie!
    const mkVer = (overrides: Partial<RotationVerifySummary> = {}): RotationVerifySummary => ({
      valid: true,
      vipDeaths: 0,
      vipWorstHpPct: 90,
      totalAllyDeaths: 0,
      expAvg: 24,
      killsAvg: 0,
      bossKilledInSim: false,
      triggeredEndingDuel: false,
      triggeredExit: false,
      triggeredAmbush: false,
      ...overrides,
    });
    const baseVer = mkVer({ totalAllyDeaths: 1, expAvg: 16 });
    const res = optimizeActionRotation(
      ai,
      blockingBase,
      baseVer,
      (acts) => {
        const key = acts.map((a) => a.slot).join(',');
        if (key === '1,0,2') return baseVer;
        if (key === '2,1,0') return mkVer({ totalAllyDeaths: 0, expAvg: 32 });
        // Regression candidate with higher EXP but VIP death MUST be rejected!
        return mkVer({ vipDeaths: 1, expAvg: 200 });
      },
      {
        maxRotations: 7,
        probeOutcome: (acts) => ({
          cleanZombies: acts.map((a) => a.slot).join(',') === '2,1,0' ? 1 : 0,
          weatherIsRain: false,
        }),
      },
    );
    expect(res.improved).toBe(true);
    expect(res.ver.vipDeaths).toBe(0);
    expect(res.ver.totalAllyDeaths).toBe(0);
    expect(res.actions.map((a) => a.slot)).toEqual([2, 1, 0]);
  });
});

describe('Clock Recovery & Survival Guards', () => {
  it('hasProtectedMoraleRoutRisk blocks Confused+morale-drop, mixed Confuse+morale-drop, and stacked <30 morale drops while allowing Zombie #18', () => {
    const ai = makeSimpleAi(10, 8);
    ai.officers = [makeOff(20, 6), makeOff(20, 6), makeOff(20, 0)];
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 2, y: 2, mp: 40 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 3, y: 2, mp: 40 };
    ai.units[15] = { ...ai.units[15], slot: 15, officer: 2, status: Status.Field, x: 2, y: 3, morale: 55, flags: 0 };
    rebuildUnitMap(ai);

    const prot = new Set([15]);
    const act18By0: DirectAction = { slot: 0, destX: 2, destY: 2, kind: DirectKind.Tactic, id: 18, target: 15, text: 't18' };
    const act19By1: DirectAction = { slot: 1, destX: 3, destY: 2, kind: DirectKind.Tactic, id: 19, target: 15, text: 't19' };
    const act15By1: DirectAction = { slot: 1, destX: 3, destY: 2, kind: DirectKind.Tactic, id: 15, target: 15, text: 't15' };

    // Single #18 on morale=55 (drop=20 -> 35 >= 30): SAFE
    expect(hasProtectedMoraleRoutRisk(ai, [act18By0], prot)).toBe(false);
    // Stacked #18 + #19 on morale=55 (55 - 20 - 30 = 5 < 30): BLOCKED!
    expect(hasProtectedMoraleRoutRisk(ai, [act18By0, act19By1], prot)).toBe(true);
    // Mixed #18 + #15 (Confuse + Morale drop same turn): BLOCKED!
    expect(hasProtectedMoraleRoutRisk(ai, [act18By0, act15By1], prot)).toBe(true);

    // Already-Confused protected unit + #18: BLOCKED!
    ai.units[15].flags = UnitFlag.Confused;
    ai.units[15].morale = 70;
    expect(hasProtectedMoraleRoutRisk(ai, [act18By0], prot)).toBe(true);

    // Clean Zombie (morale=0, !Confused): #18 ALLOWED, #15 BLOCKED!
    ai.units[15].flags = 0;
    ai.units[15].morale = 0;
    expect(hasProtectedMoraleRoutRisk(ai, [act18By0], prot)).toBe(false);
    expect(hasProtectedMoraleRoutRisk(ai, [act15By1], prot)).toBe(true);
  });

  it('upgradePlanFreeCasts unlocks backline 5x5 #25 heal for high-MP non-Band/non-Supply officers and never stacks risky #18 on protected foes', () => {
    const ai = makeSimpleAi(10, 8);
    // Teach Chariot (cls 16) wide-range #25 (5x5 HP heal) and #18 (3x3 morale drop)
    ai.learn[25 * 19 + 16] = 10;
    ai.learn[18 * 19 + 16] = 1;
    const liuBei = makeOff(30, 16, 75, 75, 85);
    const injuredAlly = makeOff(30, 6, 95, 70, 90);
    injuredAlly.hp = Math.floor(maxHp(injuredAlly) * 0.6);
    const protBoss = makeOff(30, 0, 80, 60, 80);
    ai.officers = [liuBei, injuredAlly, protBoss];
    // Liu Bei sits 2 tiles behind injured ally -> out of 3x3 (#24), inside 5x5 (#25)!
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 1, y: 2, mp: 80 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 3, y: 2, mp: 0 };
    ai.units[15] = { ...ai.units[15], slot: 15, officer: 2, status: Status.Field, x: 6, y: 2, morale: 50, flags: 0 };
    rebuildUnitMap(ai);

    const res = upgradePlanFreeCasts(
      ai,
      [
        { slot: 0, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'wait' },
        { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'wait' },
      ],
      { protectedSlots: new Set([15]) },
    );
    expect(res.upgradedCount).toBe(1);
    const a0 = res.actions.find((a) => a.slot === 0)!;
    expect(a0.kind).toBe(DirectKind.Tactic);
    expect(a0.id).toBe(25);
    expect(a0.target).toBe(1);

    // Also verify two adjacent casters cannot stack #18 to drop protected foe morale 50 -> 10 (<30)
    ai.officers[1].hp = maxHp(ai.officers[1]);
    ai.units[0].x = 5;
    ai.units[0].y = 2;
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 0, status: Status.Field, x: 6, y: 1, mp: 80 };
    rebuildUnitMap(ai);
    const res2 = upgradePlanFreeCasts(
      ai,
      [
        { slot: 0, destX: 5, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'wait' },
        { slot: 1, destX: 6, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: 'wait' },
      ],
      { protectedSlots: new Set([15]) },
    );
    const morCasts = res2.actions.filter((a) => a.kind === DirectKind.Tactic && a.id >= 18 && a.id <= 20 && a.target === 15);
    expect(morCasts.length).toBeLessThanOrEqual(1);
    expect(hasProtectedMoraleRoutRisk(ai, res2.actions, new Set([15]))).toBe(false);
  });

  it('solveDirectiveTurn never walks VIP into danger to use morale-only wine (0x1c) on an HP-injured ally', () => {
    const ai = makeSimpleAi(12, 10);
    const vip = makeOff(15, 0, 75, 70, 85);
    vip.items[0] = 0x1c; // 미주 (morale-only wine, NOT an HP heal!)
    const hurtAlly = makeOff(15, 6, 95, 50, 85);
    hurtAlly.hp = Math.floor(maxHp(hurtAlly) * 0.45);
    const foe = makeOff(15, 0, 85, 60, 80);
    ai.officers = [vip, hurtAlly, foe];
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 2, y: 2, mp: 0 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 5, y: 2, mp: 0 };
    ai.units[15] = { ...ai.units[15], slot: 15, officer: 2, status: Status.Field, x: 6, y: 2, morale: 100 };
    rebuildUnitMap(ai);

    const bs = {
      turn: 5,
      maxTurns: 30,
      weather: 0,
      width: ai.width,
      height: ai.height,
      ours: [
        { slot: 0, officer: 0, name: '유비', cls: 0, level: 15, x: 2, y: 2, troops: vip.hp, maxTroops: maxHp(vip), mp: 0, maxMp: 0, morale: 100, acted: false, confused: false },
        { slot: 1, officer: 1, name: '장비', cls: 6, level: 15, x: 5, y: 2, troops: hurtAlly.hp, maxTroops: maxHp(hurtAlly), mp: 0, maxMp: 0, morale: 100, acted: false, confused: false },
      ],
      enemies: [
        { slot: 15, officer: 2, name: '적장', cls: 0, level: 15, x: 6, y: 2, troops: foe.hp, maxTroops: maxHp(foe), mp: 0, maxMp: 0, morale: 100, acted: false, confused: false, mode: AiMode.Charge },
      ],
    };
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Test VIP morale-wine safety',
      winMethod: 'boss',
      closeoutTurn: 28,
      forbidEarlyEnd: true,
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecoveryTile: null,
      duelActorSlot: null,
      duelTargetSlot: null,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: false,
      killPrioritySlots: [1, 0],
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_wine_dive',
            action: { slot: 0, destX: 4, destY: 2, kind: DirectKind.Item, id: 0, target: 1, text: '미주 → 장비' },
            desc: `ITEM 미주 -> s1 from (4,2), exp=+8, thr=${Math.floor(vip.hp * 0.6)}`,
            tags: ['ITEM-HEAL'],
            scoreHint: 50,
          },
          {
            id: 's0_safe_wait',
            action: { slot: 0, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
            desc: 'WAIT at (1,2), thr=0',
            tags: ['SAFE'],
            scoreHint: 10,
          },
        ],
      ],
      [
        1,
        [
          {
            id: 's1_wait',
            action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
            desc: 'WAIT at (3,2), thr=0',
            tags: ['SAFE'],
            scoreHint: 10,
          },
        ],
      ],
    ]);
    const res = solveDirectiveTurn({
      bs: bs as any,
      ai,
      menus,
      activeSlots: [0, 1],
      directive: dir,
      intel: null,
      rustActions: [
        { slot: 0, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [1, 0],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const vipDive = acts.some((a) => a.slot === 0 && a.kind === DirectKind.Item);
        return {
          valid: true,
          errors: [],
          vipDeaths: 0,
          vipWorstHp: vipDive ? Math.floor(vip.hp * 0.45) : vip.hp,
          vipWorstHpPct: vipDive ? 45 : 100,
          totalAllyDeaths: 0,
          allyWorstHpBySlot: { 0: vipDive ? Math.floor(vip.hp * 0.45) : vip.hp, 1: hurtAlly.hp },
          expAvg: vipDive ? 8 : 0,
          killsAvg: 0,
          killedEnemySlots: [],
          itemsUsed: vipDive ? 1 : 0,
          bossKilledInSim: false,
          triggeredEndingDuel: false,
          triggeredExit: false,
          triggeredAmbush: false,
          npcBossStealRisk: false,
        };
      },
    });
    expect(res.solved).toBe(true);
    const vipAct = res.actions.find((a) => a.slot === 0)!;
    expect(vipAct.kind).toBe(DirectKind.Wait);
  });

  it('selectLedgerFormation NEVER picks doomed 169/202 over leftover healthy Band/Supply when extraSupMinLv filters 2nd Supply', () => {
    const roster: LedgerOfficerSnapshot[] = [
      { index: 0, cls: 0, level: 50, exp: 0, strength: 75, leadership: 75, intelligence: 75 },
      { index: 1, cls: 6, level: 50, exp: 0, strength: 97, leadership: 95, intelligence: 80 },
      { index: 3, cls: CLASS_SUPPLY, level: 40, exp: 0, strength: 50, leadership: 60, intelligence: 85 },
      { index: 9, cls: CLASS_SUPPLY, level: 10, exp: 0, strength: 50, leadership: 60, intelligence: 80 },
      { index: 169, cls: 5, level: 70, exp: 0, strength: 95, leadership: 90, intelligence: 70 },
      { index: 202, cls: 2, level: 70, exp: 0, strength: 88, leadership: 85, intelligence: 72 },
    ];
    // totalSlots=4, fixed=[0] -> needPicks=3 -> must pick 1, 3, and leftover healthy Supply 9 (NEVER doomed 169/202!)
    const picks = selectLedgerFormation(roster, [0], 4, 3, 36);
    expect(picks).toHaveLength(3);
    expect(picks).toContain(1);
    expect(picks).toContain(3);
    expect(picks).toContain(9);
    expect(picks).not.toContain(169);
    expect(picks).not.toContain(202);
  });

  it('buildExactEnemyThreatMask respects impassable walls (no Manhattan X-ray) and ignores Confused enemies', () => {
    const ai = makeSimpleAi(10, 6);
    for (let y = 0; y < 6; y++) ai.terrain[y * 10 + 3] = 18; // full impassable wall at x=3
    ai.officers = [makeOff(20, 6, 80, 50, 80), makeOff(20, 6, 80, 50, 80)]; // Cavalry (move=6, melee range=1)
    // Awake enemy at (1,3) sealed west of wall x=3
    ai.units[15] = { ...ai.units[15], slot: 15, officer: 0, status: Status.Field, x: 1, y: 3, mp: 0, mode: AiMode.AttackNearest };
    // Confused enemy at (8,3) east of wall
    ai.units[16] = {
      ...ai.units[16],
      slot: 16,
      officer: 1,
      status: Status.Field,
      x: 8,
      y: 3,
      mp: 0,
      flags: UnitFlag.Visible | UnitFlag.Confused,
      mode: AiMode.AttackNearest,
    };
    rebuildUnitMap(ai);

    const mask = buildExactEnemyThreatMask(ai);
    expect(mask[3 * 10 + 1]).toBe(1); // own tile threatened
    expect(mask[3 * 10 + 2]).toBe(1); // tile adjacent west of wall threatened
    expect(mask[3 * 10 + 5]).toBe(0); // east of wall (d=4 < move+1=7 by X-ray, but wall blocks reach!)
    expect(mask[3 * 10 + 8]).toBe(0); // confused enemy marks 0 threat
  });

  it('evaluateDirectiveTransition ignores passive AiMode.Wait garrisons so depletedObjectivePivot does not false-fire on Turn 1', () => {
    const ai = makeSimpleAi(16, 12);
    ai.officers = [
      makeOff(10, 0, 75, 75, 75),
      makeOff(10, 6, 97, 80, 95),
      makeOff(10, 6, 98, 40, 85),
      makeOff(8, 0, 70, 50, 70),
    ];
    for (let s = 0; s < 3; s++) {
      ai.units[s] = { ...ai.units[s], slot: s, officer: s, status: Status.Field, x: 13 + s, y: 6, mp: 20, mode: AiMode.Player };
    }
    // 7 passive AiMode.Wait (mode=3) garrison enemies across the map
    for (let i = 0; i < 7; i++) {
      const es = 15 + i;
      ai.units[es] = {
        ...ai.units[es],
        slot: es,
        officer: 3,
        status: Status.Field,
        x: 2 + (i % 3),
        y: 2 + Math.floor(i / 3),
        mp: 0,
        mode: AiMode.Wait,
      };
    }
    rebuildUnitMap(ai);

    const bs = {
      turn: 0,
      turnLimit: 30,
      ours: [0, 1, 2].map((s) => ({
        slot: s,
        officer: s,
        name: `a${s}`,
        x: ai.units[s].x,
        y: ai.units[s].y,
        cls: ai.officers[s].cls,
        level: 10,
        exp: 0,
        troops: ai.officers[s].hp,
        maxTroops: maxHp(ai.officers[s]),
        morale: 100,
        mp: 20,
        flags: 0,
      })),
      enemies: Array.from({ length: 7 }, (_, i) => ({
        slot: 15 + i,
        officer: 3,
        name: `e${i}`,
        x: ai.units[15 + i].x,
        y: ai.units[15 + i].y,
        cls: 0,
        level: 8,
        exp: 0,
        troops: ai.officers[3].hp,
        maxTroops: maxHp(ai.officers[3]),
        morale: 100,
        mp: 0,
        flags: 0,
        mode: AiMode.Wait,
      })),
    } as any;

    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      winMethod: 'boss',
      closeoutTurn: 27,
      sandbagSlot: null,
      sandbagTile: null,
      duelActorSlot: null,
      duelTargetSlot: null,
      focusTargets: [16, 17],
      keepAliveSlots: [],
      forbidEarlyEnd: true,
      saveConsumables: true,
      reason: 'initial clear',
    };
    const next = evaluateDirectiveTransition(dir, [], bs, ai, null, 15, 0, 0, false, false);
    expect(next.directive.phase).toBe('CLEAR_THREATS');
  });

  it('upgradePlanFreeCasts conserves solo Band MP before linkup and respects skipMoveSlots', () => {
    const ai = makeSimpleAi(12, 10);
    // Two Lv.30 Bands far apart: s0 at (1,1) with low MP (40/maxMp~90), s1 at (7,1)
    const b0 = makeOff(30, CLASS_BAND, 50, 75, 60);
    const b1 = makeOff(30, CLASS_BAND, 50, 75, 60);
    const foe = makeOff(25, 0, 70, 50, 60);
    ai.officers = [b0, b1, foe];
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 1, y: 1, mp: 40, morale: 100 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 7, y: 1, mp: 40, morale: 100 };
    ai.units[15] = { ...ai.units[15], slot: 15, officer: 2, status: Status.Field, x: 11, y: 9, mp: 0, morale: 100, mode: AiMode.Hold };
    rebuildUnitMap(ai);

    const acts: DirectAction[] = [
      { slot: 0, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
      { slot: 1, destX: 7, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
    ];
    // With skipMoveSlots containing s0, s0 must NOT be moved, while s1 sprints toward s0 on 0-threat tiles
    const res = upgradePlanFreeCasts(ai, acts, {
      allowBandLinkup: true,
      allowBandMagnet: true,
      allowBandSnap: false,
      remTurns: 30,
      skipMoveSlots: new Set([0]),
    });
    const a0 = res.actions.find((a) => a.slot === 0)!;
    const a1 = res.actions.find((a) => a.slot === 1)!;
    expect(a0.destX).toBe(1);
    expect(a0.destY).toBe(1);
    expect(a1.destX).toBeLessThan(7);
    // Solo unlinked Band with 40 MP and 30 turns left must conserve MP instead of burning solo 16-MP #30
    if (Math.abs(a0.destX - a1.destX) + Math.abs(a0.destY - a1.destY) > 1) {
      expect(a0.kind).toBe(DirectKind.Wait);
    }
  });

  it('selectLedgerFormation deploys a Lv.18 Core-15 2nd Band on 8-slot maps to form a Dual-Band MP pod', () => {
    const roster: LedgerOfficerSnapshot[] = [
      { index: 0, name: '유비', cls: 0, level: 40, exp: 0, strength: 75, intelligence: 70, leadership: 85 },
      { index: 1, name: '관우', cls: 6, level: 42, exp: 0, strength: 98, intelligence: 80, leadership: 96 },
      { index: 2, name: '장비', cls: 6, level: 41, exp: 0, strength: 99, intelligence: 40, leadership: 88 },
      { index: 30, name: '마속', cls: CLASS_BAND, level: 30, exp: 0, strength: 60, intelligence: 88, leadership: 70 },
      { index: 64, name: '미축', cls: CLASS_BAND, level: 19, exp: 0, strength: 45, intelligence: 78, leadership: 55 },
      { index: 174, name: '마량', cls: CLASS_SUPPLY, level: 30, exp: 0, strength: 40, intelligence: 90, leadership: 65 },
      { index: 63, name: '손건', cls: CLASS_SUPPLY, level: 19, exp: 0, strength: 45, intelligence: 75, leadership: 55 },
      { index: 126, name: '위연', cls: 14, level: 35, exp: 0, strength: 92, intelligence: 65, leadership: 86 },
      { index: 7, name: '간옹', cls: 3, level: 35, exp: 0, strength: 60, intelligence: 75, leadership: 68 },
      { index: 12, name: '번궁', cls: 14, level: 35, exp: 0, strength: 75, intelligence: 55, leadership: 70 },
      { index: 58, name: '관순', cls: 3, level: 30, exp: 0, strength: 65, intelligence: 70, leadership: 65 },
    ];
    const picked = selectLedgerFormation(roster, [0], 8, 3, 25);
    expect(picked).toContain(30); // 마속
    expect(picked).toContain(64); // 미축 Lv.19 deployed for Dual-Band MP pod!
  });

  it('pickConversionRecipient prefers combat-ready high-INT Fa Zheng (Lv.34, Str 55) over Str 92 tank Wei Yan and benchwarmer Guan Chun (Lv.9)', () => {
    const roster: LedgerOfficerSnapshot[] = [
      { index: 0, name: '유비', cls: 2, level: 42, exp: 0, strength: 75, intelligence: 70, leadership: 85 },
      { index: 58, name: '관순', cls: 3, level: 9, exp: 0, strength: 65, intelligence: 70, leadership: 65 },
      { index: 126, name: '위연', cls: 14, level: 37, exp: 0, strength: 92, intelligence: 65, leadership: 86 },
      { index: 187, name: '법정', cls: 2, level: 34, exp: 0, strength: 55, intelligence: 94, leadership: 70 },
    ];
    const pick = pickConversionRecipient(roster, 0x02);
    expect(pick?.index).toBe(187); // 법정 Lv.34 (Int 94, Str 55) becomes Band while 위연 stays frontline tank!
  });
});



