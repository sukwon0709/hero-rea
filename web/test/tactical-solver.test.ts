import { describe, expect, it } from 'vitest';
import type { BattleState } from '../src/commander';
import { DirectKind, type DirectAction } from '../src/direct';
import { createAiState, rebuildUnitMap, type AiState } from '../src/engine/battle/ai';
import { attackPower, defencePower, maxHp, physicalDamage, Rng } from '../src/engine/battle/rules';
import {
  AiMode,
  NONE,
  PLAYER_SLOTS,
  Status,
  TERRAIN_FORTRESS,
  UNIT_SLOTS,
  UnitFlag,
  type Officer,
  type UnitState,
} from '../src/engine/battle/types';
import {
  buildDefaultDirective,
  computeDuelClock,
  computeTerrainBfsDist,
  evaluateDirectiveTransition,
  isChargingBossDangerous,
  parseStrategicDirective,
  sanitizeWastefulSupportCasts,
  solveDirectiveTurn,
  upgradePlanFreeCasts,
  type FiveTurnRolloutMetrics,
  type SolverMenuEntry,
  type SolverVerifySummary,
  type StrategicDirective,
} from '../src/llm/tactical-solver';

const TERRAIN_PLAIN = 0;
const TERRAIN_PEAK = 3; // MOVE_COST[*][3] === 255 (impassable for all classes)

function makeOfficer(level: number, hp: number, force = 80, intel = 60, lead = 80, cls = 0): Officer {
  return {
    cls,
    level,
    exp: 0,
    hp,
    force,
    intel,
    lead,
    items: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  };
}

function makeFixture(): { bs: BattleState; ai: AiState } {
  const width = 8;
  const height = 6;
  const terrain = new Uint8Array(width * height).fill(TERRAIN_PLAIN);
  // Put an impassable mountain peak wall down x=4, y=0..3 so shortest path must go around y=4!
  for (let y = 0; y <= 3; y++) terrain[y * width + 4] = TERRAIN_PEAK;
  // Put a recovery fort at (1, 1)
  terrain[1 * width + 1] = TERRAIN_FORTRESS;

  const officers: Officer[] = [
    makeOfficer(1, 500, 75, 70, 80, 0), // s0 VIP 유비 (Lv1)
    makeOfficer(3, 600, 95, 70, 90, 6), // s1 관우 (Lv3)
    makeOfficer(2, 550, 92, 50, 85, 6), // s2 장비 (Lv2)
    makeOfficer(5, 740, 90, 50, 85, 6), // s15 Boss
    makeOfficer(2, 540, 70, 55, 70, 3), // s16 Sandbag Archer
    makeOfficer(1, 300, 65, 45, 65, 0), // s17 Grunt
  ];

  const units: UnitState[] = Array.from({ length: UNIT_SLOTS }, () => ({
    officer: 0,
    status: Status.Absent,
    x: 0,
    y: 0,
    flags: 0,
    morale: 100,
    mp: 0,
    mode: AiMode.Charge,
    targetX: 0,
    targetY: 0,
    targetUnit: NONE,
    acting: false,
  }));

  units[0] = { ...units[0], officer: 0, status: Status.Field, x: 2, y: 2 };
  units[1] = { ...units[1], officer: 1, status: Status.Field, x: 3, y: 2 };
  units[2] = { ...units[2], officer: 2, status: Status.Field, x: 2, y: 3 };
  units[15] = { ...units[15], officer: 3, status: Status.Field, x: 6, y: 1, mode: AiMode.Hold };
  units[16] = { ...units[16], officer: 4, status: Status.Field, x: 6, y: 2, mode: AiMode.Charge };
  units[17] = { ...units[17], officer: 5, status: Status.Field, x: 3, y: 3, mode: AiMode.Charge };

  const field = {
    width,
    height,
    terrain,
    unitAt: new Uint8Array(width * height).fill(NONE),
    units,
    officers,
  };
  const ai = createAiState(field, new Rng(12345), new Map(), new Map(), 0);
  rebuildUnitMap(ai);

  const toBsUnit = (slot: number, name: string) => {
    const u = units[slot];
    const o = officers[u.officer];
    return {
      slot,
      officer: u.officer,
      name,
      cls: o.cls,
      level: o.level,
      exp: o.exp,
      troops: o.hp,
      maxTroops: maxHp(o),
      x: u.x,
      y: u.y,
      acted: false,
      morale: u.morale,
      status: u.status,
      side: slot < PLAYER_SLOTS ? ('ally' as const) : ('enemy' as const),
    };
  };

  const ours = [toBsUnit(0, '유비'), toBsUnit(1, '관우'), toBsUnit(2, '장비')];
  const enemies = [toBsUnit(15, '화웅'), toBsUnit(16, '이숙'), toBsUnit(17, '보병대')];
  const bySlot = new Map([...ours, ...enemies].map((u) => [u.slot, u]));
  const bs = {
    turn: 2,
    turnLimit: 30,
    width,
    height,
    ours,
    enemies,
    bySlot,
    weather: 0,
  } as unknown as BattleState;

  return { bs, ai };
}

function mockVerifyOk(overrides: Partial<SolverVerifySummary> = {}): SolverVerifySummary {
  return {
    valid: true,
    errors: [],
    warnings: [],
    vipDeaths: 0,
    vipWorstHp: 500,
    vipWorstHpPct: 100,
    allyDeaths: [],
    totalAllyDeaths: 0,
    expAvg: 24,
    killsAvg: 1,
    itemsUsed: 0,
    bossKilledInSim: false,
    triggeredEndingDuel: false,
    triggeredExit: false,
    triggeredAmbush: false,
    npcBossStealRisk: false,
    killedEnemySlots: [17],
    allyWorstHpBySlot: { 0: 500, 1: 600, 2: 550 },
    postAllySummary: 'ok',
    postBossSummary: 'ok',
    ...overrides,
  };
}

describe('tactical-solver (Option A Hierarchical Directive Engine)', () => {
  it('computeTerrainBfsDist routes around impassable mountains rather than Manhattan', () => {
    const { ai } = makeFixture();
    // Goal at (5,1); direct Manhattan from (3,1) is 2, but mountain wall x=4 y=0..3 forces detour via y=4!
    const dist = computeTerrainBfsDist(ai, [[5, 1]], 0);
    const dAround = dist[1 * ai.width + 3];
    const dDirectNeighbor = dist[4 * ai.width + 4];
    expect(dDirectNeighbor).toBeGreaterThan(0);
    expect(dAround).toBeGreaterThan(5); // Must detour south past y=3!
    expect(dAround).toBeLessThan(999);
  });

  it('parseStrategicDirective enforces exit-bonus boss protection and keeps protected targets out of focusTargets', () => {
    const { bs, ai } = makeFixture();
    const dir = parseStrategicDirective(
      {
        phase: 'CLEAR_THREATS',
        focus_targets: [17, 16, 15],
        keep_alive_slots: [16],
        sandbag_slot: 16,
        kill_priority_slots: [0, 2, 1],
        win_method: 'boss',
      },
      bs,
      ai,
      null,
      15,
      0,
      50, // exitBonus > combatBonus!
      0,
      [0, 1, 2],
    );
    expect(dir).not.toBeNull();
    expect(dir!.winMethod).toBe('exit');
    expect(dir!.keepAliveSlots).toContain(15);
    expect(dir!.keepAliveSlots).toContain(16);
    expect(dir!.focusTargets).toEqual([17]);
  });

  it('evaluateDirectiveTransition auto-advances queued phases and switches HERD_SANDBAG -> FARM_CLOCK on recovery tile', () => {
    const { bs, ai } = makeFixture();
    const p1: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'clear wave 1',
      focusTargets: [], // Already dead!
      keepAliveSlots: [15, 16],
      sandbagSlot: 16,
      sandbagRecTile: [1, 1],
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };
    const p2: StrategicDirective = { ...p1, phase: 'HERD_SANDBAG', summary: 'herd s16' };

    const t1 = evaluateDirectiveTransition(p1, [p2], bs, ai, null, 15, 0, 0, false);
    expect(t1.directive.phase).toBe('HERD_SANDBAG');
    expect(t1.needsLlmRefresh).toBeUndefined();
    expect(t1.autoAdvancedNote).toContain('HERD_SANDBAG');

    // Move sandbag s16 onto fort (1,1) -> should auto-upgrade to FARM_CLOCK!
    ai.units[16].x = 1;
    ai.units[16].y = 1;
    const t2 = evaluateDirectiveTransition(t1.directive, [], bs, ai, null, 15, 0, 0, false);
    expect(t2.directive.phase).toBe('FARM_CLOCK');
    expect(t2.directive.sandbagRecTile).toEqual([1, 1]);
  });

  it('solveDirectiveTurn funnels kill to priority Lv.1 VIP (soften first -> VIP finisher) and never kills protected sandbag', () => {
    const { bs, ai } = makeFixture();
    // Compute exact MAIN.EXE damage for s1 (관우) and s0 (유비) so s1 softens and s0 finishes!
    const o0 = ai.officers[0];
    const o1 = ai.officers[1];
    const o17 = ai.officers[5];
    const d1 = physicalDamage({
      attack: attackPower(o1, 100, ai.items),
      defence: defencePower(o17, 100, ai.items),
      attackerClass: o1.cls,
      defenderClass: o17.cls,
      defenderTerrain: 0,
      defenderHp: 999,
      counter: false,
    });
    const d0 = physicalDamage({
      attack: attackPower(o0, 100, ai.items),
      defence: defencePower(o17, 100, ai.items),
      attackerClass: o0.cls,
      defenderClass: o17.cls,
      defenderTerrain: 0,
      defenderHp: 999,
      counter: false,
    });
    const exactHp = d1 + Math.max(20, Math.floor(d0 * 0.7));
    ai.officers[5].hp = exactHp;
    bs.enemies.find((e) => e.slot === 17)!.troops = exactHp;

    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Eliminate s17 funneling kill to s0 유비, keep s16 alive',
      focusTargets: [17],
      keepAliveSlots: [15, 16],
      sandbagSlot: 16,
      sandbagRecTile: [1, 1],
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const mkWait = (slot: number, x: number, y: number): SolverMenuEntry => ({
      id: `s${slot}_w`,
      action: { slot, destX: x, destY: y, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      desc: `MOVE (${x},${y}) thr=0`,
      tags: [],
      scoreHint: 10,
    });
    const mkAtk = (slot: number, x: number, y: number, target: number, dmg: number, kills: boolean, exp: number): SolverMenuEntry => ({
      id: `s${slot}_a_${target}`,
      action: { slot, destX: x, destY: y, kind: DirectKind.Attack, id: 0, target, text: '공격' },
      desc: `ATK s${target} from (${x},${y}) -> dmg=${dmg}, cnt=0, exp=+${exp}, thr=0${kills ? ' [KILLS]' : ''}`,
      tags: kills ? ['KILLS'] : [],
      scoreHint: exp * 20 + (kills ? 250 : 0),
    });

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [mkAtk(0, 2, 3, 17, 140, false, 10), mkAtk(0, 2, 2, 16, 600, true, 40), mkWait(0, 2, 2)]],
      [1, [mkAtk(1, 3, 2, 17, 195, false, 8), mkWait(1, 3, 2)]],
      [2, [mkWait(2, 2, 4)]],
    ]);

    const rustActions: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [0, 1, 2],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const attacks17 = acts.filter((a) => a.kind === DirectKind.Attack && a.target === 17);
        const kills16 = acts.some((a) => a.kind === DirectKind.Attack && a.target === 16);
        if (kills16) return mockVerifyOk({ killedEnemySlots: [16], expAvg: 40 });
        if (attacks17.length === 2) return mockVerifyOk({ killedEnemySlots: [17], expAvg: 48, killsAvg: 1 });
        return mockVerifyOk({ killedEnemySlots: [], expAvg: 0, killsAvg: 0 });
      },
    });

    expect(res.solved).toBe(true);
    // Must NEVER attack/kill protected sandbag s16!
    expect(res.actions.some((a) => a.target === 16)).toBe(false);
    // Must order 관우(s1) softener BEFORE 유비(s0) priority finisher on s17!
    const atk17Order = res.actions.filter((a) => a.target === 17).map((a) => a.slot);
    expect(atk17Order).toEqual([1, 0]);
  });

  it('solveDirectiveTurn allows safe low-HP VIP recovery shuttle (0 damage taken) without waking LLM', () => {
    const { bs, ai } = makeFixture();
    // Drop VIP HP to 150/500 (30%) safely out of threat!
    ai.officers[0].hp = 150;
    bs.ours[0].troops = 150;

    const dir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Shuttle injured VIP to fort (1,1)',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_rec',
            action: { slot: 0, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (1,1)' },
            desc: 'MOVE (1,1)[성채] (회복거점 점령) thr=0 [REC+200HP]',
            tags: ['REC+200HP'],
            scoreHint: 62,
          },
        ],
      ],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: menus.get(0)!.map((m) => m.action),
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: () =>
        mockVerifyOk({
          vipWorstHp: 150, // 0 damage taken!
          vipWorstHpPct: 30,
          expAvg: 0,
          killsAvg: 0,
          killedEnemySlots: [],
          allyWorstHpBySlot: { 0: 150, 1: 600, 2: 550 },
        }),
    });

    expect(res.solved).toBe(true);
    const vipMove = res.actions.find((a) => a.slot === 0);
    expect(vipMove?.destX).toBe(1);
    expect(vipMove?.destY).toBe(1);
  });

  it('casts free MP support tactic (+8 EXP) on empty turns instead of 0-EXP Wait and respects 2-Ply wokeProtectedBoss guard', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Advance without waking boss s15 and cast free support MP tactics',
      focusTargets: [17],
      keepAliveSlots: [15, 16],
      sandbagSlot: 16,
      sandbagRecTile: [1, 1],
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_supp',
            action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Tactic, id: 24, target: 1, text: '회복#24 → 관우' },
            desc: 'TACTIC 회복#24(mp8) -> s1 from (2,2) heal~200, exp=+8, thr=0',
            tags: ['HEAL', 'SUPPORT'],
            scoreHint: 120,
          },
          {
            id: 's0_wait',
            action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
            desc: 'MOVE (2,2) thr=0',
            tags: [],
            scoreHint: 10,
          },
        ],
      ],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const rustWait: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: rustWait,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      eval2PlyFn: (acts) => ({
        sandbagDistBefore: 4,
        sandbagDistAfter: 4,
        sandbagOnRecAfter: false,
        sandbagMoved: false,
        wokeProtectedBoss: acts.some((a) => a.kind === DirectKind.Wait && a.slot === 0),
        nextTurnSetupKills: 0,
        nextTurnAllyTrapped: 0,
      }),
      verifyFn: (acts) =>
        mockVerifyOk({
          expAvg: acts.some((a) => a.kind === DirectKind.Tactic) ? 8 : 0,
          killsAvg: 0,
          killedEnemySlots: [],
        }),
    });

    expect(res.solved).toBe(true);
    const s0Act = res.actions.find((a) => a.slot === 0);
    expect(s0Act?.kind).toBe(DirectKind.Tactic);
  });

  it('simultaneously sprints VIP toward exit and heals/evades wounded non-VIP ally under urgent exit deadline', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 29;
    bs.turnLimit = 40;
    // Wounded non-VIP ally s1 at 76/600 HP (12.6%)!
    ai.officers[1].hp = 76;
    bs.ours[1].troops = 76;

    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Sprint VIP to exit while keeping wounded s1 alive',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 30,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_exit_step',
            action: { slot: 0, destX: 5, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (5,2)' },
            desc: 'MOVE (5,2) (탈출구 방향) thr=0',
            tags: [],
            scoreHint: 58,
          },
          {
            id: 's0_stay',
            action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'MOVE (2,2) thr=0',
            tags: [],
            scoreHint: 50,
          },
        ],
      ],
      [
        1,
        [
          {
            id: 's1_rec',
            action: { slot: 1, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (1,1)' },
            desc: 'MOVE (1,1)[성채] (회복거점 점령) thr=0 [REC+200HP]',
            tags: ['REC+200HP'],
            scoreHint: 62,
          },
          {
            id: 's1_danger',
            action: { slot: 1, destX: 4, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (4,2)' },
            desc: 'MOVE (4,2) thr=300 [LETHAL-RISK!]',
            tags: ['LETHAL-RISK!'],
            scoreHint: 20,
          },
        ],
      ],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[7, 2]],
      exitBonus: 500,
      combatBonus: 50,
      exitDeadlineUrgent: true,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: (_ai, x, y) => Math.abs(7 - x) + Math.abs(2 - y),
      verifyFn: (acts) => {
        const s1Act = acts.find((a) => a.slot === 1);
        const s1Safe = s1Act?.destX === 1 && s1Act?.destY === 1;
        return mockVerifyOk({
          totalAllyDeaths: s1Safe ? 0 : 1,
          allyDeaths: s1Safe ? [] : [{ slot: 1, name: '관우', deaths: 5 }],
          expAvg: 0,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
    });

    expect(res.solved).toBe(true);
    const s0Act = res.actions.find((a) => a.slot === 0);
    const s1Act = res.actions.find((a) => a.slot === 1);
    expect(s0Act?.destX).toBe(5); // VIP advances to exit!
    expect(s1Act?.destX).toBe(1); // Wounded ally retreats to fort (1,1)!
    expect(s1Act?.destY).toBe(1);
  });

  it('avoids destination collisions when a critical-HP ally has only LETHAL-RISK! tiles and another ally takes its start tile', () => {
    const { bs, ai } = makeFixture();
    // Critical 3 HP ally s1 starts at (3,2); s0 wants to move to (3,2); all of s1's tiles are LETHAL-RISK!
    ai.officers[1].hp = 3;
    bs.ours[1].troops = 3;

    const dir: StrategicDirective = {
      phase: 'HERD_SANDBAG',
      summary: 'Retreat safely without destination collision',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: 15,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 2,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_m', action: { slot: 0, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (3,2)' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 60 }]],
      [
        1,
        [
          {
            id: 's1_stay',
            action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'MOVE (3,2) thr=320 [LETHAL-RISK!]',
            tags: ['LETHAL-RISK!'],
            scoreHint: 50,
          },
          {
            id: 's1_esc',
            action: { slot: 1, destX: 5, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (5,5)' },
            desc: 'MOVE (5,5) thr=40 [LETHAL-RISK!]',
            tags: ['LETHAL-RISK!'],
            scoreHint: 55,
          },
        ],
      ],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const dests = new Set(acts.map((a) => `${a.destX},${a.destY}`));
        const valid = dests.size === acts.length;
        return mockVerifyOk({
          valid,
          errors: valid ? [] : ['duplicate destination collision'],
          expAvg: 0,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
    });

    expect(res.solved).toBe(true);
    const s1Act = res.actions.find((a) => a.slot === 1);
    expect(s1Act?.destX).toBe(5);
    expect(s1Act?.destY).toBe(5);
  });

  it('auto-enters CLOSEOUT dynamically via terrain-MP duel clock when duelist is far from duel target', () => {
    const { bs, ai } = makeFixture();
    // Place duelist s1 at (0,0) across the x=4 peak wall from s15@(6,1); path must detour via y=4 (~11+ MP, mov=6 -> safeTurns=2..3)
    ai.units[1].x = 0;
    ai.units[1].y = 0;
    bs.ours[1].x = 0;
    bs.ours[1].y = 0;
    rebuildUnitMap(ai);
    // Set turn=26/30 (remTurns=4), while fixed closeoutTurn is 29!
    (bs as unknown as { turn: number; turnLimit: number }).turn = 26;
    (bs as unknown as { turn: number; turnLimit: number }).turnLimit = 30;

    const dir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Farm sandbag s16 until closeout',
      focusTargets: [],
      keepAliveSlots: [15, 16],
      sandbagSlot: 16,
      sandbagRecTile: [1, 1],
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const clock = computeDuelClock(ai, dir, 4);
    expect(clock).not.toBeNull();
    expect(clock!.curMp).toBeGreaterThanOrEqual(10);
    expect(clock!.safeTurns).toBeGreaterThanOrEqual(3);
    expect(clock!.shouldEnterCloseout).toBe(true);

    const trans = evaluateDirectiveTransition(dir, [], bs, ai, null, 15, 0, 0, false);
    expect(trans.directive.phase).toBe('CLOSEOUT');
    expect(trans.autoAdvancedNote).toContain('duel clock');
  });

  it('rejects duelStall candidates and marches duelist toward duel target even when stalling yields +6 EXP', () => {
    const { bs, ai } = makeFixture();
    // Place duelist s1 at (0,0) far from s15@(6,1), turn=26/30 (remTurns=4 -> urgent duel clock!)
    ai.units[1].x = 0;
    ai.units[1].y = 0;
    bs.ours[1].x = 0;
    bs.ours[1].y = 0;
    // Injure s1 slightly (55% HP) to verify CLOSEOUT duel clock does NOT detour s1 to fort (1,1) to heal!
    ai.officers[1].hp = Math.round(maxHp(ai.officers[1]) * 0.55);
    bs.ours[1].troops = ai.officers[1].hp;
    rebuildUnitMap(ai);
    (bs as unknown as { turn: number; turnLimit: number }).turn = 26;
    (bs as unknown as { turn: number; turnLimit: number }).turnLimit = 30;

    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Auto-Closeout (duel, T27/30)',
      focusTargets: [15, 16, 17],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 27,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const clock = computeDuelClock(ai, dir, 4)!;
    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [
        1,
        [
          // Stalling options (stay at (0,0) or heal at fort (1,1) which barely helps)
          { id: 's1_stay', action: { slot: 1, destX: 0, destY: 0, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' }, desc: 'MOVE (0,0) thr=0', tags: [], scoreHint: 10 },
          { id: 's1_rec', action: { slot: 1, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '회복 (1,1)' }, desc: 'MOVE (1,1) thr=0 [REC+200HP]', tags: ['REC+200HP'], scoreHint: 65 },
          // Optimal terrain-MP sprint around mountain peak wall toward (4,4) -> (5,1)!
          { id: 's1_march', action: { slot: 1, destX: 3, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '일기토 최단 접근' }, desc: 'MOVE (3,4) thr=0', tags: [], scoreHint: 56 },
        ],
      ],
      [
        2,
        [
          { id: 's2_poke', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Attack, id: 0, target: 17, text: '보병대 공격' }, desc: 'ATK s17 from (2,3) -> dmg=100, cnt=0, exp=+6, thr=0', tags: [], scoreHint: 40 },
          { id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 },
        ],
      ],
    ]);

    // Rust baseline stalls s1 at (0,0) while s2 pokes for +6 EXP!
    const rustActions: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 0, destY: 0, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Attack, id: 0, target: 17, text: '보병대 공격' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const s2Atk = acts.some((a) => a.slot === 2 && a.kind === DirectKind.Attack);
        return mockVerifyOk({
          expAvg: s2Atk ? 6 : 0,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
    });

    expect(res.solved).toBe(true);
    const s1Act = res.actions.find((a) => a.slot === 1)!;
    // s1 MUST advance strictly closer along exact terrain-MP to s15 (taking (3,4)!)
    expect(s1Act.destX).toBe(3);
    expect(s1Act.destY).toBe(4);
    expect(clock.distMap[s1Act.destY * ai.width + s1Act.destX]).toBeLessThan(clock.curMp);
  });

  it('triggers ending duel immediately on final turn over non-ending +20 EXP poke', () => {
    const { bs, ai } = makeFixture();
    // Place duelist s1 at (5,2) one step away from s15@(6,1), turn=29/30 (remTurns=1!)
    ai.units[1].x = 5;
    ai.units[1].y = 2;
    bs.ours[1].x = 5;
    bs.ours[1].y = 2;
    rebuildUnitMap(ai);
    (bs as unknown as { turn: number; turnLimit: number }).turn = 29;
    (bs as unknown as { turn: number; turnLimit: number }).turnLimit = 30;

    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Final turn ending duel closeout',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 27,
      duelActorSlot: 1,
      duelTargetSlot: 15,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [
        1,
        [
          {
            id: 's1_duel',
            action: { slot: 1, destX: 5, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '일기토 발동(화웅)' },
            desc: 'MOVE (5,1) thr=0 [TRIGGERS-ENDING-DUEL!]',
            tags: ['TRIGGERS-ENDING-DUEL!'],
            scoreHint: 75,
          },
          {
            id: 's1_poke',
            action: { slot: 1, destX: 5, destY: 2, kind: DirectKind.Attack, id: 0, target: 16, text: '이숙 공격' },
            desc: 'ATK s16 from (5,2) -> dmg=120, cnt=0, exp=+20, thr=0',
            tags: [],
            scoreHint: 60,
          },
        ],
      ],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [
        { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 5, destY: 2, kind: DirectKind.Attack, id: 0, target: 16, text: '이숙 공격' },
        { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const triggered = acts.some((a) => a.slot === 1 && a.destX === 5 && a.destY === 1);
        return mockVerifyOk({
          triggeredEndingDuel: triggered,
          expAvg: triggered ? 0 : 20,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
    });

    expect(res.solved).toBe(true);
    const s1Act = res.actions.find((a) => a.slot === 1)!;
    expect(s1Act.destX).toBe(5);
    expect(s1Act.destY).toBe(1);
    expect(res.ver?.triggeredEndingDuel).toBe(true);
  });

  it('uses 5-turn rollout evaluation to reject a 1-turn-safe / 5-turn-death-trap candidate even when it has higher Turn-0 EXP', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Survive heavy rush with 5-turn lookahead',
      focusTargets: [17, 16],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    // s1 has a greedy attack on s17 (+25 EXP on Turn 0, 0 Turn-0 deaths, but 5-turn rollout shows 2 ally deaths!)
    // vs a safe cohesive hold (0 Turn-0 EXP, 0 deaths over 5 turns!)
    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [
        1,
        [
          { id: 's1_atk', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Attack, id: 0, target: 17, text: '보병대 공격' }, desc: 'ATK s17 from (3,2) -> dmg=180, cnt=0, exp=+25, thr=0', tags: [], scoreHint: 90 },
          { id: 's1_hold', action: { slot: 1, destX: 2, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기 (2,1)' }, desc: 'MOVE (2,1) thr=0', tags: [], scoreHint: 20 },
        ],
      ],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const rustHold: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 2, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기 (2,1)' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: rustHold,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const greedy = acts.some((a) => a.slot === 1 && a.kind === DirectKind.Attack);
        return mockVerifyOk({
          expAvg: greedy ? 25 : 0,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const greedy = acts.some((a) => a.slot === 1 && a.kind === DirectKind.Attack);
          return greedy
            ? {
                vipDeadPct: 0,
                wonPct: 0,
                wonByExitPct: 0,
                duelPct: 0,
                vipMinHpPct: 45,
                allyHpPct: 35,
                finalEscapeDist: 0xffff,
                allyDeathsAvg: 2.0, // Trap kills 2 allies over next 5 turns!
                expGainAvg: 40,
                killsAvg: 1.0,
                enemyHpRatioAvg: 0.75,
              }
            : {
                vipDeadPct: 0,
                wonPct: 0,
                wonByExitPct: 0,
                duelPct: 0,
                vipMinHpPct: 95,
                allyHpPct: 90,
                finalEscapeDist: 0xffff,
                allyDeathsAvg: 0.0, // Clean 0-death 5-turn trajectory!
                expGainAvg: 90,
                killsAvg: 2.0,
                enemyHpRatioAvg: 0.35,
              };
        }),
    });

    expect(res.solved).toBe(true);
    const s1Act = res.actions.find((a) => a.slot === 1)!;
    // Must pick safe 5-turn hold (2,1) over Turn-0 +25 EXP trap!
    expect(s1Act.kind).toBe(DirectKind.Wait);
    expect(s1Act.destX).toBe(2);
    expect(s1Act.destY).toBe(1);
    expect(res.reasoning).toContain('[5T:');
  });

  it('auto-releases actively charging boss from keepAliveSlots while keeping passive HOLD boss protected', () => {
    const { bs, ai } = makeFixture();
    // Passive HOLD boss s15@(6,1): MUST remain protected!
    ai.units[15].mode = AiMode.Hold;
    expect(isChargingBossDangerous(bs, ai, null, 15, 'boss')).toBe(false);
    const passiveDir = parseStrategicDirective(
      { phase: 'CLEAR_THREATS', focus_targets: [17], keep_alive_slots: [15], forbid_early_end: true, win_method: 'boss' },
      bs,
      ai,
      null,
      15,
      0,
      0,
      0,
    );
    expect(passiveDir!.keepAliveSlots).toContain(15);
    expect(passiveDir!.forbidEarlyEnd).toBe(true);

    // Actively charging boss s15@(6,1) within approach range: MUST auto-release so army can kill it!
    ai.units[15].mode = AiMode.AttackNearest;
    expect(isChargingBossDangerous(bs, ai, null, 15, 'boss')).toBe(true);
    const chargingDir = parseStrategicDirective(
      { phase: 'CLEAR_THREATS', focus_targets: [17], keep_alive_slots: [15], forbid_early_end: true, win_method: 'boss' },
      bs,
      ai,
      null,
      15,
      0,
      0,
      0,
    );
    expect(chargingDir!.keepAliveSlots).not.toContain(15);
    expect(chargingDir!.forbidEarlyEnd).toBe(false);

    // Transition also auto-releases if boss switches from HOLD -> AttackNearest mid-battle!
    const trans = evaluateDirectiveTransition(passiveDir!, [], bs, ai, null, 15, 0, 0, false);
    expect(trans.directive.keepAliveSlots).not.toContain(15);
    expect(trans.directive.forbidEarlyEnd).toBe(false);
    expect(trans.autoAdvancedNote).toContain('charging boss');
  });

  it('keeps EVADE-HEAL cohesive around VIP instead of scattering into opposite map corners', () => {
    const { bs, ai } = makeFixture();
    // VIP s0 at (2,2); s1 has two thr=0 wait options: cohesive (2,1) next to VIP vs scattered corner (7,5)
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Cohesive evade check',
      focusTargets: [17],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [
        1,
        [
          { id: 's1_far', action: { slot: 1, destX: 7, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '구석 도주' }, desc: 'MOVE (7,5) thr=0', tags: [], scoreHint: 10 },
          { id: 's1_near', action: { slot: 1, destX: 2, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '유비 호위' }, desc: 'MOVE (2,1) thr=0', tags: [], scoreHint: 10 },
        ],
      ],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: () => mockVerifyOk({ expAvg: 0, killsAvg: 0, killedEnemySlots: [] }),
    });

    expect(res.solved).toBe(true);
    const s1Act = res.actions.find((a) => a.slot === 1)!;
    // Must stay cohesive near VIP (2,1), NOT scatter to (7,5)!
    expect(s1Act.destX).toBe(2);
    expect(s1Act.destY).toBe(1);
  });

  it('promotes a 5-turn winning fighting fallback over a Turn-0 0-death retreat that collapses over 5 turns', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Break out of encirclement instead of retreating into wall',
      focusTargets: [17, 16, 15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [
        1,
        [
          { id: 's1_fight', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Attack, id: 0, target: 17, text: '보병대 공격' }, desc: 'ATK s17 from (3,2) -> dmg=220, cnt=0, exp=+25, thr=220', tags: [], scoreHint: 85 },
          { id: 's1_flee', action: { slot: 1, destX: 0, destY: 0, kind: DirectKind.Wait, id: 0, target: NONE, text: '구석 후퇴' }, desc: 'MOVE (0,0) thr=0', tags: [], scoreHint: 20 },
        ],
      ],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);

    const rustFight: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Attack, id: 0, target: 17, text: '보병대 공격' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: rustFight,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const fighting = acts.some((a) => a.slot === 1 && a.kind === DirectKind.Attack);
        // Turn-0: fleeing has 0 deaths; fighting risks 1 non-VIP death (s2) -> enters survivalFallbacks
        return mockVerifyOk({
          allyDeaths: fighting ? [{ slot: 2, name: '장비', deaths: 5 }] : [],
          totalAllyDeaths: fighting ? 5 : 0,
          expAvg: fighting ? 25 : 0,
          killsAvg: fighting ? 1 : 0,
          killedEnemySlots: fighting ? [17] : [],
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const fighting = acts.some((a) => a.slot === 1 && a.kind === DirectKind.Attack);
          return fighting
            ? {
                vipDeadPct: 0,
                wonPct: 100,
                wonByExitPct: 0,
                duelPct: 0,
                vipMinHpPct: 85,
                allyHpPct: 70,
                finalEscapeDist: 0xffff,
                allyDeathsAvg: 1.0, // Fighting loses 1 ally on Turn 0, then wins cleanly!
                expGainAvg: 180,
                killsAvg: 5.0,
                enemyHpRatioAvg: 0.1,
              }
            : {
                vipDeadPct: 0,
                wonPct: 0,
                wonByExitPct: 0,
                duelPct: 0,
                vipMinHpPct: 20, // Corner retreat collapses over 5 turns!
                allyHpPct: 15,
                finalEscapeDist: 0xffff,
                allyDeathsAvg: 4.0,
                expGainAvg: 10,
                killsAvg: 0.5,
                enemyHpRatioAvg: 0.9,
              };
        }),
    });

    expect(res.solved).toBe(true);
    const s1Act = res.actions.find((a) => a.slot === 1)!;
    // Must promote the 5-turn winning fighting fallback over the Turn-0 0-death corner retreat!
    expect(s1Act.kind).toBe(DirectKind.Attack);
    expect(s1Act.target).toBe(17);
    expect(res.reasoning).toContain('5T-OVERRIDE');
  });

  it('auto-pivots depleted squad on exit-capable rout battle into CLOSEOUT exit', () => {
    const { bs, ai } = makeFixture();
    // Simulate depleted squad (only VIP alive vs 3 foes) on a routOnly=true map that also has an exit!
    const depletedBs = { ...bs, ours: [bs.ours[0]], turn: 18, turnLimit: 30 };
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Rout all foes',
      focusTargets: [15, 16, 17],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'rout',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const intel = {
      routVictoryOnly: true,
      exits: [{ x1: 7, y1: 5, x2: 7, y2: 5, officer: 0, teamBonusExp: 0 }],
      duels: [],
      treasures: [],
      ambushes: [],
      reinforcements: [],
      switches: [],
      exitBonusExp: 0,
      combatBonusExp: 0,
      victoryOfficer: null,
    } as unknown as Parameters<typeof evaluateDirectiveTransition>[4];

    const trans = evaluateDirectiveTransition(dir, [], depletedBs, ai, intel, 15, 0, 0, false);
    expect(trans.directive.phase).toBe('CLOSEOUT');
    expect(trans.directive.winMethod).toBe('exit');
    expect(trans.directive.forbidEarlyEnd).toBe(false);
  });

  it('rejects Turn-0 0-death candidate when 5-turn rollout still shows VIP mortality', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Test VIP 5T survival gate',
      focusTargets: [17],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>();
    for (const u of bs.ours) {
      menus.set(u.slot, [
        {
          id: `s${u.slot}_0`,
          action: { slot: u.slot, destX: u.x, destY: u.y, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
          desc: `WAIT @(${u.x},${u.y}) thr=0`,
          tags: [],
          scoreHint: 10,
        },
      ]);
    }
    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [],
      rustDirectiveActions: [
        { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: () => mockVerifyOk({}),
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map(() => ({
          vipDeadPct: 50,
          wonPct: 0,
          wonByExitPct: 0,
          duelPct: 0,
          vipMinHpPct: 0,
          allyHpPct: 40,
          finalEscapeDist: 0xffff,
          allyDeathsAvg: 1.0,
          expGainAvg: 0,
          killsAvg: 0,
          enemyHpRatioAvg: 1.0,
        })),
    });

    expect(res.solved).toBe(false);
    expect(res.stuckReason).toContain('5tVipDead(50%)');
  });

  it('ignores naive 2-ply Manhattan nextTurnVipTrapped false positive when 5-turn WASM rollout proves VIP safe', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Prefer 0-death RUST-DIR-SEARCH over 1-death EVADE-HEAL',
      focusTargets: [17],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>();
    for (const u of bs.ours) {
      menus.set(u.slot, [
        {
          id: `s${u.slot}_0`,
          action: { slot: u.slot, destX: u.x, destY: u.y, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
          desc: `WAIT @(${u.x},${u.y}) thr=0`,
          tags: [],
          scoreHint: 10,
        },
      ]);
    }
    const dirSearchActs: DirectAction[] = [
      { slot: 0, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (1,2)' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [],
      rustDirectiveActions: dirSearchActs,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 2]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: () => mockVerifyOk({}),
      eval2PlyFn: (acts) => {
        const isDirSearch = acts.some((a) => a.slot === 0 && a.destX === 1 && a.destY === 2);
        return {
          sandbagDistBefore: 99,
          sandbagDistAfter: 99,
          sandbagOnRecAfter: false,
          sandbagMoved: false,
          wokeProtectedBoss: false,
          nextTurnSetupKills: 0,
          nextTurnAllyTrapped: 0,
          nextTurnVipTrapped: isDirSearch, // Naive Manhattan false positive!
        };
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const isDirSearch = acts.some((a) => a.slot === 0 && a.destX === 1 && a.destY === 2);
          return isDirSearch
            ? {
                vipDeadPct: 0,
                wonPct: 100,
                wonByExitPct: 100,
                duelPct: 0,
                vipMinHpPct: 100, // Exact 5-turn WASM proves VIP is 100% safe!
                allyHpPct: 95,
                finalEscapeDist: 0,
                allyDeathsAvg: 0.0,
                expGainAvg: 50,
                killsAvg: 1.0,
                enemyHpRatioAvg: 0.8,
              }
            : {
                vipDeadPct: 0,
                wonPct: 100,
                wonByExitPct: 100,
                duelPct: 0,
                vipMinHpPct: 100,
                allyHpPct: 60,
                finalEscapeDist: 4,
                allyDeathsAvg: 1.0, // Loses an ally!
                expGainAvg: 20,
                killsAvg: 0.0,
                enemyHpRatioAvg: 1.0,
              };
        }),
    });

    expect(res.solved).toBe(true);
    expect(res.candidateName).toBe('RUST-DIR-SEARCH');
  });

  it('parseStrategicDirective upgrades timid Turn 1 CLOSEOUT exit plan to CLEAR_THREATS and clamps closeoutTurn', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 0;
    bs.turnLimit = 30;
    const intel = {
      duels: [],
      exits: [{ officer: 0, x1: 0, y1: 2, x2: 0, y2: 2, teamBonusExp: 50 }],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: true,
      victoryOfficer: null,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };

    const dir = parseStrategicDirective(
      {
        phase: 'CLOSEOUT',
        win_method: 'exit',
        closeout_turn: 4,
        forbid_early_end: false,
        focus_targets: [],
      },
      bs,
      ai,
      intel,
      15,
      0,
      50,
      0,
    );
    expect(dir).not.toBeNull();
    expect(dir!.phase).toBe('CLEAR_THREATS');
    expect(dir!.winMethod).toBe('exit');
    expect(dir!.forbidEarlyEnd).toBe(true);
    expect(dir!.closeoutTurn).toBeGreaterThanOrEqual(19);
    expect(dir!.focusTargets.length).toBe(3);
  });

  it('evaluateDirectiveTransition preserves final foe on routVictoryOnly exit-bonus map to claim +50xN exit EXP', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 14;
    bs.turnLimit = 30;
    // Leave only 1 enemy alive on rout+exit-bonus map
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    const intel = {
      duels: [],
      exits: [{ officer: 0, x1: 0, y1: 2, x2: 0, y2: 2, teamBonusExp: 50 }],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: true,
      victoryOfficer: null,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const cur: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Clear enemies before exiting',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const trans = evaluateDirectiveTransition(cur, [], bs, ai, intel, 15, 50, 0, false);
    expect(trans.directive.phase).toBe('FARM_CLOCK');
    expect(trans.directive.winMethod).toBe('exit');
    expect(trans.directive.keepAliveSlots).toEqual([15]);
    expect(trans.directive.focusTargets).toEqual([]);
    // Once exitDeadlineUrgent fires, immediately switch to CLOSEOUT still preserving [15] for +50xN exit bonus!
    const transClose = evaluateDirectiveTransition(trans.directive, [], bs, ai, intel, 15, 50, 0, true);
    expect(transClose.directive.phase).toBe('CLOSEOUT');
    expect(transClose.directive.winMethod).toBe('exit');
    expect(transClose.directive.keepAliveSlots).toEqual([15]);
    expect(transClose.directive.focusTargets).toEqual([]);
  });

  it('solveDirectiveTurn blocks premature castle exit on rout+exit map while VIP is healthy, even with 5T rollout at 65% VIP HP', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 4;
    bs.turnLimit = 30;
    const intel = {
      duels: [],
      exits: [{ officer: 0, x1: 0, y1: 2, x2: 0, y2: 2, teamBonusExp: 50 }],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: true,
      victoryOfficer: null,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Clear enemies for EXP before exiting castle',
      focusTargets: [15, 16, 17],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_exit',
            action: { slot: 0, destX: 0, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (0,2)' },
            desc: 'thr=0',
            tags: ['TRIGGERS-EXIT!'],
            scoreHint: 500,
          },
          {
            id: 's0_fight',
            action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
            desc: 'thr=50',
            tags: [],
            scoreHint: 100,
          },
        ],
      ],
      [
        1,
        [
          {
            id: 's1_atk',
            action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Attack, id: 0, target: 17, text: '공격' },
            desc: 'dmg=180 thr=40',
            tags: [],
            scoreHint: 250,
          },
        ],
      ],
      [
        2,
        [
          {
            id: 's2_atk',
            action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Attack, id: 0, target: 17, text: '공격' },
            desc: 'dmg=180 thr=40',
            tags: ['KILLS'],
            scoreHint: 350,
          },
        ],
      ],
    ]);
    const earlyExitRust: DirectAction[] = [
      { slot: 0, destX: 0, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (0,2)' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel,
      rustActions: earlyExitRust,
      rustDirectiveActions: earlyExitRust,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 2]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 2,
      verifyFn: (acts) => {
        const exited = acts.some((a) => a.slot === 0 && a.destX === 0 && a.destY === 2);
        return mockVerifyOk({
          triggeredExit: exited,
          expAvg: exited ? 150 : 48,
          killsAvg: exited ? 0 : 1,
          killedEnemySlots: exited ? [] : [17],
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const exited = acts.some((a) => a.slot === 0 && a.destX === 0 && a.destY === 2);
          return exited
            ? {
                vipDeadPct: 0,
                wonPct: 100,
                wonByExitPct: 100,
                duelPct: 0,
                vipMinHpPct: 100,
                allyHpPct: 100,
                finalEscapeDist: 0,
                allyDeathsAvg: 0,
                expGainAvg: 150,
                killsAvg: 0,
                enemyHpRatioAvg: 1.0,
              }
            : {
                vipDeadPct: 0,
                wonPct: 100,
                wonByExitPct: 100,
                duelPct: 0,
                vipMinHpPct: 65, // Healthy enough (not <35% cliff!) — must NOT trigger cleanExitCorridorEscape!
                allyHpPct: 82,
                finalEscapeDist: 2,
                allyDeathsAvg: 0.0,
                expGainAvg: 120,
                killsAvg: 2.0,
                enemyHpRatioAvg: 0.4,
              };
        }),
    });

    expect(res.solved).toBe(true);
    expect(res.ver?.triggeredExit).toBe(false);
    expect(res.actions.some((a) => a.slot === 0 && a.destX === 0 && a.destY === 2)).toBe(false);
  });

  it('buildDefaultDirective preserves priorityOfficers order and demotes Lv.99 officers to the back', () => {
    const { bs, ai } = makeFixture();
    // Officer 0 (slot 0) = Lv.99 maxed; Officer 1 (slot 1) = Lv.70; Officer 2 (slot 2) = Lv.55
    bs.ours[0].level = 99;
    ai.officers[bs.ours[0].officer].level = 99;
    bs.ours[1].level = 70;
    ai.officers[bs.ours[1].officer].level = 70;
    bs.ours[2].level = 55;
    ai.officers[bs.ours[2].officer].level = 55;
    // Pass ordered priorityOfficers: [1, 2, 0] -> must keep slot 1 FIRST (higher level climber!), then slot 2, then maxed slot 0 LAST!
    const dir = buildDefaultDirective(bs, ai, null, 15, 0, 0, 0, [1, 2, 0]);
    expect(dir.killPrioritySlots).toEqual([1, 2, 0]);
  });

  it('evaluateDirectiveTransition enters FARM_CLOCK on winMethod=boss when only boss remains with ample turns and closes out near clock', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 10;
    bs.turnLimit = 30;
    // Only HOLD boss s15 remains alive
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    ai.units[15].mode = 2; // HOLD
    const intel = {
      duels: [],
      exits: [],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: false,
      victoryOfficer: bs.enemies[0].officer,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const cur: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Clear mobile enemies first',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const transFarm = evaluateDirectiveTransition(cur, [], bs, ai, intel, 15, 0, 0, false);
    expect(transFarm.directive.phase).toBe('FARM_CLOCK');
    expect(transFarm.directive.keepAliveSlots).toEqual([15]);
    expect(transFarm.directive.forbidEarlyEnd).toBe(true);

    // Near end of clock (T27/30, remTurns=3), must auto-switch to CLOSEOUT and unprotect boss s15!
    bs.turn = 27;
    const transClose = evaluateDirectiveTransition(transFarm.directive, [], bs, ai, intel, 15, 0, 0, false);
    expect(transClose.directive.phase).toBe('CLOSEOUT');
    expect(transClose.directive.keepAliveSlots).toEqual([]);
    expect(transClose.directive.focusTargets).toContain(15);
  });

  it('solveDirectiveTurn allows 0-damage debuff #15 on low-HP protected sandbag in FARM-BATTERY', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 14;
    bs.turnLimit = 30;
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    // Low-HP (90 HP) protected sandbag: physical attacks would be rejected, but 0-dmg #15 (견제) is 100% legal & +8 EXP!
    bs.enemies[0].troops = 90;
    ai.officers[ai.units[15].officer].hp = 90;
    const dir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Farm protected sandbag s15 with 0-dmg tactics',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: 15,
      sandbagRecTile: [6, 3],
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_debuff',
            action: { slot: 0, destX: 2, destY: 3, kind: DirectKind.Tactic, id: 15, target: 15, text: '견제#15 → 적' },
            desc: 'TACTIC 견제#15(mp4) -> s15 from (2,3) exp=+8, thr=0',
            tags: ['TACTIC', 'ZERO-DMG-EXP'],
            scoreHint: 144,
          },
          {
            id: 's0_wait',
            action: { slot: 0, destX: 1, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'thr=0',
            tags: [],
            scoreHint: 20,
          },
        ],
      ],
      [
        1,
        [
          {
            id: 's1_wait',
            action: { slot: 1, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'thr=0',
            tags: [],
            scoreHint: 20,
          },
        ],
      ],
      [
        2,
        [
          {
            id: 's2_wait',
            action: { slot: 2, destX: 1, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'thr=0',
            tags: [],
            scoreHint: 20,
          },
        ],
      ],
    ]);
    const res = solveDirectiveTurn({
      directive: dir,
      bs,
      ai,
      activeSlots: [0, 1, 2],
      menus,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [0, 1, 2],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const castDebuff = acts.some((a) => a.slot === 0 && a.kind === DirectKind.Tactic && a.id === 15);
        return mockVerifyOk({ expAvg: castDebuff ? 8 : 0 });
      },
    });
    expect(res.solved).toBe(true);
    expect(res.actions.some((a) => a.slot === 0 && a.kind === DirectKind.Tactic && a.id === 15)).toBe(true);
  });

  it('pivots overwhelmed winMethod=boss battle on exit-capable map to CLOSEOUT exit instead of timing out', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 36;
    bs.turnLimit = 50;
    // Simulate 4 allies vs 11 enemies (e.g. Xu Zhou Cao Cao overwhelming army with exit tile)
    const extraFoes = Array.from({ length: 8 }, (_, i) => ({
      ...bs.enemies[1],
      slot: 18 + i,
      officer: 30 + i,
      name: `적병${i}`,
    }));
    bs.enemies = [...bs.enemies, ...extraFoes];
    const extraAlly = { ...bs.ours[2], slot: 3, officer: 3, name: '미축' };
    bs.ours = [...bs.ours, extraAlly];
    const intel = {
      duels: [],
      exits: [{ x1: 9, y1: 9, x2: 9, y2: 9, anyAlly: false, bonusExp: 0 }],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: false,
      victoryOfficer: 20,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const cur: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Hold against wave',
      focusTargets: bs.enemies.map((e) => e.slot),
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2, 3],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 49,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const trans = evaluateDirectiveTransition(cur, [], bs, ai, intel, 15, 0, 0, false);
    expect(trans.directive.phase).toBe('CLOSEOUT');
    expect(trans.directive.winMethod).toBe('exit');
  });

  it('never locks last Phase-1 enemy as sandbag when victoryOfficer has not spawned yet (bossSlot=NONE)', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 14;
    bs.turnLimit = 50;
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    const intel = {
      duels: [],
      exits: [],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: false,
      victoryOfficer: 8, // Phase-2 boss (e.g. Cao Cao) not spawned yet -> bossSlot === NONE
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const cur: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Clear Phase 1',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 49,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const trans = evaluateDirectiveTransition(cur, [], bs, ai, intel, NONE, 0, 0, false);
    expect(trans.directive.phase).toBe('CLEAR_THREATS');
    expect(trans.directive.sandbagSlot).toBeNull();
  });

  it('FARM-BATTERY deduplicates single-target #21 morale heals via HealTracker so second caster casts #30/#15 instead of wasting 0 EXP', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 14;
    bs.turnLimit = 30;
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    // Ally s0 has morale 85 (1 single #21 cast tops s0 to 100!); s1 and s2 can both cast #21 -> s0, AND s2 can cast #15 -> s15!
    ai.units[0].morale = 85;
    bs.ours[0].morale = 85;
    ai.units[1].morale = 100;
    ai.units[2].morale = 100;
    const dir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Farm with no duplicate single-target heals',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: 15,
      sandbagRecTile: [6, 3],
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_wait',
            action: { slot: 0, destX: 1, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'thr=0',
            tags: [],
            scoreHint: 20,
          },
        ],
      ],
      [
        1,
        [
          {
            id: 's1_heal0',
            action: { slot: 1, destX: 2, destY: 3, kind: DirectKind.Tactic, id: 21, target: 0, text: '고무#21 → 유비' },
            desc: 'TACTIC 고무#21(mp4) -> s0 from (2,3) exp=+8, thr=0',
            tags: ['HEAL', 'SUPPORT'],
            scoreHint: 160,
          },
          {
            id: 's1_wait',
            action: { slot: 1, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'thr=0',
            tags: [],
            scoreHint: 20,
          },
        ],
      ],
      [
        2,
        [
          {
            id: 's2_heal0',
            action: { slot: 2, destX: 2, destY: 4, kind: DirectKind.Tactic, id: 21, target: 0, text: '고무#21 → 유비' },
            desc: 'TACTIC 고무#21(mp4) -> s0 from (2,4) exp=+8, thr=0',
            tags: ['HEAL', 'SUPPORT'],
            scoreHint: 160,
          },
          {
            id: 's2_debuff',
            action: { slot: 2, destX: 3, destY: 4, kind: DirectKind.Tactic, id: 15, target: 15, text: '견제#15 → 적' },
            desc: 'TACTIC 견제#15(mp8) -> s15 from (3,4) exp=+8, thr=0',
            tags: ['TACTIC', 'ZERO-DMG-EXP'],
            scoreHint: 150,
          },
        ],
      ],
    ]);
    const res = solveDirectiveTurn({
      directive: dir,
      bs,
      ai,
      activeSlots: [0, 1, 2],
      menus,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [1, 2, 0],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const heals0 = acts.filter((a) => a.kind === DirectKind.Tactic && a.id === 21 && a.target === 0).length;
        const debuffs = acts.filter((a) => a.kind === DirectKind.Tactic && a.id === 15).length;
        // Simulate exact MAIN.EXE behavior: only the 1st #21 on s0 succeeds (+8), duplicate gets 0!
        return mockVerifyOk({ expAvg: Math.min(1, heals0) * 8 + debuffs * 8 });
      },
    });
    expect(res.solved).toBe(true);
    expect(res.actions.filter((a) => a.kind === DirectKind.Tactic && a.id === 21 && a.target === 0).length).toBe(1);
    expect(res.actions.some((a) => a.slot === 2 && a.kind === DirectKind.Tactic && a.id === 15)).toBe(true);
  });

  it('auto-converts dead/vanished duel winMethod to boss so bossDeadlineUrgent triggers CLOSEOUT with allowAmbush=true', () => {
    const { bs, ai } = makeFixture();
    // Duel target s16 is dead/gone while castle boss s15 remains with 4 turns left!
    bs.turn = 26;
    bs.turnLimit = 30;
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    const cur: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Farm until duel closeout',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'duel',
      closeoutTurn: 29,
      duelActorSlot: 1,
      duelTargetSlot: 16, // Dead!
      advanceAnchor: null,
    };
    const trans = evaluateDirectiveTransition(cur, [], bs, ai, null, 15, 0, 0, false);
    expect(trans.directive.winMethod).toBe('boss');
    expect(trans.directive.phase).toBe('CLOSEOUT');
    expect(trans.directive.allowAmbush).toBe(true);
    expect(trans.directive.duelTargetSlot).toBeNull();
  });

  it('FARM-BATTERY strictly prefers cheapest-MP tactic tiers (#30 16MP over #32 32MP, #18 4MP over #20 16MP)', () => {
    const { bs, ai } = makeFixture();
    bs.turn = 14;
    bs.turnLimit = 35;
    bs.enemies = [bs.enemies[0]];
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    // Make s1 a CLASS_BAND (cls 12) and s2 a cavalry caster with #18/#20
    ai.officers[ai.units[1].officer].cls = 12;
    bs.ours[1].cls = 12;
    ai.units[1].mp = 80;
    ai.units[2].mp = 60;
    const dir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Cheapest-MP Band battery farm',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: 15,
      sandbagRecTile: [6, 3],
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: true,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 31,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_w',
            action: { slot: 0, destX: 1, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
            desc: 'thr=0',
            tags: [],
            scoreHint: 20,
          },
        ],
      ],
      [
        1,
        [
          {
            id: 's1_t32',
            action: { slot: 1, destX: 2, destY: 3, kind: DirectKind.Tactic, id: 32, target: NONE, text: '광역#32' },
            desc: 'TACTIC 광역#32(mp32) from (2,3) -> ALL(3), exp=+8, thr=0',
            tags: ['HEAL', 'SUPPORT', 'AREA-SUPPORT', 'TACTIC'],
            scoreHint: 190,
          },
          {
            id: 's1_t30',
            action: { slot: 1, destX: 2, destY: 3, kind: DirectKind.Tactic, id: 30, target: NONE, text: '광역#30' },
            desc: 'TACTIC 광역#30(mp16) from (2,3) -> ALL(2), exp=+8, thr=0',
            tags: ['HEAL', 'SUPPORT', 'AREA-SUPPORT', 'TACTIC'],
            scoreHint: 220,
          },
        ],
      ],
      [
        2,
        [
          {
            id: 's2_t20',
            action: { slot: 2, destX: 2, destY: 4, kind: DirectKind.Tactic, id: 20, target: 15, text: '혼란#20 → 적' },
            desc: 'TACTIC 혼란#20(mp16) -> s15 from (2,4) exp=+8, thr=0',
            tags: ['TACTIC', 'MORALE-DROP'],
            scoreHint: 150,
          },
          {
            id: 's2_t18',
            action: { slot: 2, destX: 2, destY: 4, kind: DirectKind.Tactic, id: 18, target: 15, text: '혼란#18 → 적' },
            desc: 'TACTIC 혼란#18(mp4) -> s15 from (2,4) exp=+8, thr=0',
            tags: ['TACTIC', 'MORALE-DROP'],
            scoreHint: 180,
          },
        ],
      ],
    ]);
    const res = solveDirectiveTurn({
      directive: dir,
      bs,
      ai,
      activeSlots: [0, 1, 2],
      menus,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [1, 2, 0],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: () => mockVerifyOk({ expAvg: 16 }),
    });
    expect(res.solved).toBe(true);
    expect(res.actions.find((a) => a.slot === 1)?.id).toBe(30);
    expect(res.actions.find((a) => a.slot === 2)?.id).toBe(18);
  });

  it('upgradePlanFreeCasts upgrades Wait to cheapest-MP #21/#24 and respects preserveHealMp reserve on #30/#33', () => {
    const { ai } = makeFixture();
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    // Configure real learn table entries for Band (cls=12: #21@1, #30@24) & Supply (cls=18: #24@1, #33@24)
    ai.learn = new Uint8Array(36 * 19).fill(99);
    ai.learn[21 * 19 + 12] = 1;
    ai.learn[30 * 19 + 12] = 24;
    ai.learn[24 * 19 + 18] = 1;
    ai.learn[33 * 19 + 18] = 24;

    // s0: scratched ally (hp<max, morale<100) at (2,2); s1: Lv.30 Band at (3,2) with 20 MP; s2: Lv.30 Supply at (2,3) with 28 MP
    ai.officers[0].hp = 400;
    ai.units[0].morale = 85;
    ai.officers[1] = makeOfficer(30, 800, 50, 80, 60, 12);
    ai.units[1].mp = 20;
    ai.officers[2] = makeOfficer(30, 800, 50, 80, 60, 18);
    ai.units[2].mp = 28;

    const baseActions: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
    ];
    const up = upgradePlanFreeCasts(ai, baseActions, { allowBandSnap: false, allowReorder: false });
    expect(up.upgradedCount).toBe(2);
    // Band must pick 4-MP #21 (+12 EXP) over 16-MP #30 (+8 EXP); Supply must pick 6-MP #24 (+12 EXP) over 24-MP #33!
    expect(up.actions.find((a) => a.slot === 1)?.id).toBe(21);
    expect(up.actions.find((a) => a.slot === 2)?.id).toBe(24);

    // At 100% HP/morale with low MP (20 MP Band, 28 MP Supply) and preserveHealMp=true, must NOT burn MP on #30/#33!
    ai.officers[0].hp = maxHp(ai.officers[0]);
    ai.units[0].morale = 100;
    const upRes = upgradePlanFreeCasts(ai, baseActions, {
      allowBandSnap: false,
      allowReorder: false,
      preserveHealMp: true,
    });
    expect(upRes.upgradedCount).toBe(0);
    // Without preserveHealMp (calm FARM_CLOCK), both cast #30 / #33 freely!
    const upFarm = upgradePlanFreeCasts(ai, baseActions, {
      allowBandSnap: false,
      allowReorder: false,
      preserveHealMp: false,
    });
    expect(upFarm.upgradedCount).toBe(2);
    expect(upFarm.actions.find((a) => a.slot === 1)?.id).toBe(30);
    expect(upFarm.actions.find((a) => a.slot === 2)?.id).toBe(33);
  });

  it('upgradePlanFreeCasts respects forbidConfuseSlots and skipPassiveEnemies', () => {
    const { ai } = makeFixture();
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    ai.learn = new Uint8Array(36 * 19).fill(99);
    ai.learn[15 * 19 + 0] = 12; // Infantry #15 confuse at Lv.12
    ai.officers[0] = makeOfficer(20, 600, 75, 80, 80, 0);
    ai.units[0].mp = 40;
    // Place enemy s17 at (3,2) right next to s0@(2,2) as a passive Hold unit (mode=2)
    ai.units[1].status = Status.Absent;
    ai.units[2].status = Status.Absent;
    ai.units[17].x = 3;
    ai.units[17].y = 2;
    ai.units[17].mode = AiMode.Hold;
    rebuildUnitMap(ai);

    const acts: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
    ];
    // skipPassiveEnemies=true must NOT cast #15 on passive mode=2 enemy
    const resSkip = upgradePlanFreeCasts(ai, acts, { allowBandSnap: false, skipPassiveEnemies: true });
    expect(resSkip.upgradedCount).toBe(0);

    // forbidConfuseSlots must NOT cast #15 on protected sink slot 17 even when active
    ai.units[17].mode = AiMode.Charge;
    const resForbid = upgradePlanFreeCasts(ai, acts, {
      allowBandSnap: false,
      forbidConfuseSlots: new Set([17]),
    });
    expect(resForbid.upgradedCount).toBe(0);

    // Without restrictions, s0 upgrades Wait -> #15 on s17!
    const resAllow = upgradePlanFreeCasts(ai, acts, { allowBandSnap: false });
    expect(resAllow.upgradedCount).toBe(1);
    expect(resAllow.actions[0].kind).toBe(DirectKind.Tactic);
    expect(resAllow.actions[0].id).toBe(15);
    expect(resAllow.actions[0].target).toBe(17);
  });

  it('5T-OVERRIDE never sacrifices a Turn-0 0-death plan for a Turn-0 ally death when VIP survives and base 5T deaths < 2.0, and never kills exit-bonus boss', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Protect exit-bonus boss & keep squad alive',
      focusTargets: [],
      keepAliveSlots: [15, 16],
      sandbagSlot: 16,
      sandbagRecTile: null,
      killPrioritySlots: [0, 2, 1],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    // RUST-RAW kills exit-bonus boss s15; RUST-DIR-SEARCH has 1 Turn-0 ally death
    const rustKillBoss: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 5, destY: 1, kind: DirectKind.Attack, id: 0, target: 15, text: '화웅 공격' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const dirKillAlly: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 3, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (3,1)' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: { routVictoryOnly: false, exits: [{ x1: 0, y1: 0, x2: 0, y2: 0, officer: 0x400 }], duels: [], treasures: [], ambushes: [] } as never,
      rustActions: rustKillBoss,
      rustDirectiveActions: dirKillAlly,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 0]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 10,
      verifyFn: (acts) => {
        const killsBoss = acts.some((a) => a.target === 15);
        const killsAlly = acts.some((a) => a.slot === 1 && a.destX === 3 && a.destY === 1);
        return mockVerifyOk({
          bossKilledInSim: killsBoss,
          totalAllyDeaths: killsAlly ? 1 : 0,
          allyDeaths: killsAlly ? ['s2'] : [],
          killedEnemySlots: killsBoss ? [15] : [],
          expAvg: killsBoss ? 48 : 8,
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const killsBoss = acts.some((a) => a.target === 15);
          const killsAlly = acts.some((a) => a.slot === 1 && a.destX === 3 && a.destY === 1);
          if (killsBoss) {
            return { vipDeadPct: 0, wonPct: 100, wonByExitPct: 0, duelPct: 0, vipMinHpPct: 100, allyHpPct: 100, finalEscapeDist: 0, allyDeathsAvg: 0, expGainAvg: 48, killsAvg: 1, enemyHpRatioAvg: 0 };
          }
          if (killsAlly) {
            return { vipDeadPct: 0, wonPct: 0, wonByExitPct: 0, duelPct: 0, vipMinHpPct: 90, allyHpPct: 70, finalEscapeDist: 10, allyDeathsAvg: 0.5, expGainAvg: 20, killsAvg: 1, enemyHpRatioAvg: 0.5 };
          }
          // Passing Turn-0 0-death candidate: VIP survives 100%, 5T allyDeathsAvg = 1.5 (< 2.0)
          return { vipDeadPct: 0, wonPct: 0, wonByExitPct: 0, duelPct: 0, vipMinHpPct: 80, allyHpPct: 75, finalEscapeDist: 10, allyDeathsAvg: 1.5, expGainAvg: 30, killsAvg: 1, enemyHpRatioAvg: 0.6 };
        }),
    });

    expect(res.solved).toBe(true);
    expect(res.ver?.totalAllyDeaths).toBe(0);
    expect(res.ver?.bossKilledInSim).toBe(false);
    expect(res.reasoning).not.toContain('5T-OVERRIDE');
  });

  it('EVADE-HEAL uses emergency self-heal item when trapped facing lethal threat even above 50% HP', () => {
    const { bs, ai } = makeFixture();
    // s2 (장비) at 58% HP (320/550), holding 콩 (0x1e) in slot 0, ZOC-trapped with lethal threat=420 on every wait tile!
    ai.officers[2].hp = 320;
    ai.officers[2].items[0] = 0x1e;
    bs.ours[2].troops = 320;

    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Evade and survive trapped lethal threat',
      focusTargets: [17],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [
        2,
        [
          { id: 's2_wait', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' }, desc: 'MOVE (2,3) thr=420 [LETHAL-RISK!]', tags: ['LETHAL-RISK!'], scoreHint: 10 },
          { id: 's2_bean', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Item, id: 0, target: 2, text: '콩 → 장비' }, desc: 'ITEM 콩 -> s2 from (2,3) heal=+230, exp=+0, thr=420 [LETHAL-RISK!]', tags: ['ITEM-HEAL', 'LETHAL-RISK!'], scoreHint: 80 },
        ],
      ],
    ]);

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const healed = acts.some((a) => a.slot === 2 && a.kind === DirectKind.Item);
        return mockVerifyOk({
          totalAllyDeaths: healed ? 0 : 1,
          allyDeaths: healed ? [] : ['s2'],
          itemsUsed: healed ? 1 : 0,
          expAvg: 0,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
    });

    expect(res.solved).toBe(true);
    const s2Act = res.actions.find((a) => a.slot === 2)!;
    expect(s2Act.kind).toBe(DirectKind.Item);
    expect(s2Act.target).toBe(2);
  });

  it('bestSurvivalFallback prefers a 0-death VIP-alive (vipDrop 20%) plan over a Turn-0 ally-death plan and marks beatsRustRollout', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Prefer 0-death low-VIP fallback over ally-death fallback',
      focusTargets: [17],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    const rustKillsAlly: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동 (1,2)' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: rustKillsAlly,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const isRust = acts.some((a) => a.slot === 1 && a.destX === 1 && a.destY === 2);
        return mockVerifyOk({
          vipWorstHp: isRust ? 300 : 100,
          vipWorstHpPct: isRust ? 60 : 20, // 20% fails vipDrop(<40%) gate into survivalFallbacks, but 0 deaths!
          totalAllyDeaths: isRust ? 1 : 0,
          allyDeaths: isRust ? ['s2'] : [],
          expAvg: 0,
          killsAvg: 0,
          killedEnemySlots: [],
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const isRust = acts.some((a) => a.slot === 1 && a.destX === 1 && a.destY === 2);
          return {
            vipDeadPct: 0,
            wonPct: 0,
            wonByExitPct: 0,
            duelPct: 0,
            vipMinHpPct: isRust ? 50 : 40,
            allyHpPct: isRust ? 55 : 80,
            finalEscapeDist: 0xffff,
            allyDeathsAvg: isRust ? 1.5 : 0.0,
            expGainAvg: 30,
            killsAvg: 1,
            enemyHpRatioAvg: 0.5,
          };
        }),
    });

    expect(res.solved).toBe(false);
    expect(res.bestSurvivalFallback).toBeDefined();
    expect(res.bestSurvivalFallback!.ver.totalAllyDeaths).toBe(0);
    expect(res.bestSurvivalFallback!.ver.vipWorstHpPct).toBe(20);
    expect(res.bestSurvivalFallback!.beatsRustRollout).toBe(true);
  });

  it('evaluateDirectiveTransition honors exitUnreachable and skips Auto-Sandbag Lock when an active boss is nearby', () => {
    const { bs, ai } = makeFixture();
    // 1) Active boss s15 charging nearby -> must NOT auto-lock s16 as sandbag in FARM_CLOCK!
    ai.units[15].mode = AiMode.Charge;
    ai.units[15].x = 5;
    ai.units[15].y = 2;
    ai.units[17].status = Status.Absent;
    rebuildUnitMap(ai);
    const twoFoeBs = {
      ...bs,
      turn: 10,
      enemies: bs.enemies.filter((e) => e.slot !== 17),
    } as unknown as BattleState;
    const clearDir = buildDefaultDirective(twoFoeBs, ai, null, 15, 0, 50, 0);
    const transActiveBoss = evaluateDirectiveTransition(clearDir, [], twoFoeBs, ai, null, 15, 50, 0, false, false);
    expect(transActiveBoss.directive.phase).toBe('CLEAR_THREATS');
    expect(transActiveBoss.directive.sandbagSlot).toBeNull();

    // 2) exitUnreachable=true -> depletedExitPivot must NOT revert a CLOSEOUT boss pivot back to exit!
    const bossPivot: StrategicDirective = {
      ...clearDir,
      phase: 'CLOSEOUT',
      winMethod: 'boss',
      focusTargets: [15, 16],
      keepAliveSlots: [],
      forbidEarlyEnd: false,
      allowAmbush: true,
    };
    const depletedBs = {
      ...bs,
      turn: 27,
      ours: [bs.ours[0]],
    } as unknown as BattleState;
    const intel = { exits: [{ x1: 0, y1: 0, x2: 0, y2: 0, officer: 0x400 }], routVictoryOnly: false, duels: [], treasures: [], ambushes: [] } as never;
    const transUnreach = evaluateDirectiveTransition(bossPivot, [], depletedBs, ai, intel, 15, 50, 0, false, true);
    expect(transUnreach.directive.winMethod).toBe('boss');
  });

  it('urgent CLOSEOUT exit sprint with 0% 5-turn VIP mortality is not discarded by is5tHeuristicCollapse', () => {
    const { bs, ai } = makeFixture();
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Urgent exit closeout sprint',
      focusTargets: [17, 16],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 22,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const closeBs = { ...bs, turn: 22 } as unknown as BattleState;
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          { id: 's0_sprint', action: { slot: 0, destX: 0, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '탈출 이동' }, desc: 'MOVE (0,2) thr=0', tags: [], scoreHint: 50 },
          { id: 's0_stay', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 },
        ],
      ],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    const rustStall: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs: closeBs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: { exits: [{ x1: 0, y1: 0, x2: 0, y2: 0, officer: 0x400 }], routVictoryOnly: false, duels: [], treasures: [], ambushes: [] } as never,
      rustActions: rustStall,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 0]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: true,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: (_ai, x, y) => x + y,
      verifyFn: () => mockVerifyOk({ expAvg: 0, killsAvg: 0, killedEnemySlots: [] }),
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map(() => ({
          vipDeadPct: 0, // VIP survives!
          wonPct: 0, // Exit is 6 turns away (beyond 5T rollout horizon)
          wonByExitPct: 0,
          duelPct: 0,
          vipMinHpPct: 12, // Would normally trigger is5tHeuristicCollapse (<25% & dead>=2.0)
          allyHpPct: 25,
          finalEscapeDist: 2,
          allyDeathsAvg: 2.0,
          expGainAvg: 20,
          killsAvg: 0,
          enemyHpRatioAvg: 0.9,
        })),
    });

    expect(res.solved).toBe(true);
    const vipAct = res.actions.find((a) => a.slot === 0)!;
    expect(vipAct.destX).toBe(0);
    expect(vipAct.destY).toBe(2);
  });

  it('on final turn (remTurns===1), attacks low-HP boss despite LETHAL-RISK! rather than fleeing into timeout defeat', () => {
    const { bs, ai } = makeFixture();
    // Final turn T30/30 (turn=29, turnLimit=30 -> remTurns=1), boss s15 at 120 HP, allies at low HP with LETHAL-RISK! tags!
    ai.officers[3].hp = 120;
    ai.officers[0].hp = 110;
    ai.officers[1].hp = 110;
    const lastTurnBs = {
      ...bs,
      turn: 29,
      turnLimit: 30,
      ours: bs.ours.slice(0, 2).map((u) => ({ ...u, troops: 110 })),
      enemies: [{ ...bs.enemies[0], troops: 120 }],
    } as unknown as BattleState;
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Final turn kill boss',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          { id: 's0_flee', action: { slot: 0, destX: 0, destY: 0, kind: DirectKind.Wait, id: 0, target: NONE, text: '도주' }, desc: 'MOVE (0,0) thr=0', tags: [], scoreHint: 20 },
          { id: 's0_atk', action: { slot: 0, destX: 5, destY: 1, kind: DirectKind.Attack, id: 0, target: 15, text: '화웅 공격' }, desc: 'ATK s15 from (5,1) -> dmg=70, cnt=130, exp=+8, thr=200 [LETHAL-RISK!]', tags: ['LETHAL-RISK!'], scoreHint: 60 },
        ],
      ],
      [
        1,
        [
          { id: 's1_flee', action: { slot: 1, destX: 0, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '도주' }, desc: 'MOVE (0,1) thr=0', tags: [], scoreHint: 20 },
          { id: 's1_atk', action: { slot: 1, destX: 6, destY: 2, kind: DirectKind.Attack, id: 0, target: 15, text: '화웅 공격' }, desc: 'ATK s15 from (6,2) -> dmg=80, cnt=130, exp=+8, thr=200 [LETHAL-RISK!]', tags: ['LETHAL-RISK!'], scoreHint: 65 },
        ],
      ],
    ]);

    const res = solveDirectiveTurn({
      bs: lastTurnBs,
      ai,
      menus,
      activeSlots: [0, 1],
      directive: dir,
      intel: null,
      rustActions: [],
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const attacksBoss = acts.filter((a) => a.kind === DirectKind.Attack && a.target === 15).length;
        const wins = attacksBoss >= 2;
        return mockVerifyOk({
          bossKilledInSim: wins,
          totalAllyDeaths: wins ? 1 : 0, // Even if softener dies to counter on 1 seed, killing boss wins the battle!
          allyDeaths: wins ? ['s1'] : [],
          killedEnemySlots: wins ? [15] : [],
          expAvg: wins ? 48 : 0,
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const wins = acts.filter((a) => a.kind === DirectKind.Attack && a.target === 15).length >= 2;
          return {
            vipDeadPct: 0,
            wonPct: wins ? 100 : 0,
            wonByExitPct: 0,
            duelPct: 0,
            vipMinHpPct: 22,
            allyHpPct: 22,
            finalEscapeDist: 0xffff,
            allyDeathsAvg: wins ? 1.0 : 0.0,
            expGainAvg: wins ? 48 : 0,
            killsAvg: wins ? 1 : 0,
            enemyHpRatioAvg: wins ? 0 : 1,
          };
        }),
    });

    expect(res.solved).toBe(true);
    expect(res.ver?.bossKilledInSim).toBe(true);
  });

  it('TLC regression: 5T-OVERRIDE strictlyFewer5tDeaths never replaces a 100%-winning plan with a 0%-win timeout plan', () => {
    const { bs, ai } = makeFixture();
    const lastTurnBs = { ...bs, turn: 29, turnLimit: 30 } as unknown as BattleState;
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Preserve final-turn win against non-winning override',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 28,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [1, [{ id: 's1_win', action: { slot: 1, destX: 5, destY: 1, kind: DirectKind.Attack, id: 0, target: 15, text: '화웅 공격' }, desc: 'ATK s15 from (5,1) -> dmg=800, cnt=0, exp=+48, thr=0 [KILLS]', tags: ['KILLS'], scoreHint: 90 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    // RUST-RAW is a non-winning vipDrop(20%) plan with 0 5-turn ally deaths, while passing plan wins (wonPct=100%) with 1.5 rollout deaths!
    const rustNoWin: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '후퇴' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs: lastTurnBs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: null,
      rustActions: rustNoWin,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [],
      exitBonus: 0,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 999,
      verifyFn: (acts) => {
        const wins = acts.some((a) => a.target === 15);
        return mockVerifyOk({
          bossKilledInSim: wins,
          vipWorstHp: wins ? 400 : 100,
          vipWorstHpPct: wins ? 80 : 20, // non-winning enters survivalFallbacks via vipDrop(20%)
          killedEnemySlots: wins ? [15] : [],
          expAvg: wins ? 48 : 0,
        });
      },
      evalRolloutBatchFn: (cands): FiveTurnRolloutMetrics[] =>
        cands.map((acts) => {
          const wins = acts.some((a) => a.target === 15);
          return {
            vipDeadPct: 0,
            wonPct: wins ? 100 : 0,
            wonByExitPct: 0,
            duelPct: 0,
            vipMinHpPct: wins ? 80 : 60,
            allyHpPct: 80,
            finalEscapeDist: 0xffff,
            allyDeathsAvg: wins ? 1.5 : 0.0,
            expGainAvg: wins ? 48 : 0,
            killsAvg: wins ? 1 : 0,
            enemyHpRatioAvg: wins ? 0 : 1,
          };
        }),
    });

    expect(res.solved).toBe(true);
    expect(res.ver?.bossKilledInSim).toBe(true);
  });

  it('TLC regression: on final turn (remTurns===1) with no 0-death passing candidate and blocked exit, promotes VIP-alive exit-map boss-kill directly', () => {
    const { bs, ai } = makeFixture();
    const lastTurnBs = { ...bs, turn: 29, turnLimit: 30 } as unknown as BattleState;
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Final turn blocked exit -> kill boss fallback',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    // Only candidate that wins kills boss s15 on an exit-bonus map with 1 non-VIP ally death (all others die on Turn 0 -> passingEntries is EMPTY!)
    const rustKillBoss: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 5, destY: 1, kind: DirectKind.Attack, id: 0, target: 15, text: '화웅 공격' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs: lastTurnBs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: { routVictoryOnly: false, exits: [{ x1: 0, y1: 0, x2: 0, y2: 0, officer: 0x400 }], duels: [], treasures: [], ambushes: [] } as never,
      rustActions: rustKillBoss,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 0]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: true,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 5,
      verifyFn: (acts) => {
        const killsBoss = acts.some((a) => a.target === 15);
        return mockVerifyOk({
          bossKilledInSim: killsBoss,
          vipDeaths: killsBoss ? 0 : 1, // Non-winning stall dies; boss-kill saves VIP & wins with 1 ally death!
          totalAllyDeaths: 1,
          allyDeaths: ['s2'],
          killedEnemySlots: killsBoss ? [15] : [],
          expAvg: killsBoss ? 48 : 0,
        });
      },
    });

    expect(res.solved).toBe(true);
    expect(res.ver?.bossKilledInSim).toBe(true);
    expect(res.reasoning).toContain('FINAL-TURN-WIN');
  });

  it('TLC regression: active boss waking up mid-FARM_CLOCK releases sandbagSlot and returns to CLEAR_THREATS', () => {
    const { bs, ai } = makeFixture();
    // Turn 12: already in FARM_CLOCK with sandbag s16 locked, then boss s15 wakes up (AiMode.Charge) nearby!
    ai.units[15].mode = AiMode.Charge;
    ai.units[15].x = 5;
    ai.units[15].y = 2;
    ai.units[17].status = Status.Absent;
    rebuildUnitMap(ai);
    const twoFoeBs = {
      ...bs,
      turn: 12,
      enemies: bs.enemies.filter((e) => e.slot !== 17),
    } as unknown as BattleState;
    const farmDir: StrategicDirective = {
      phase: 'FARM_CLOCK',
      summary: 'Farming s16 while boss was passive',
      focusTargets: [],
      keepAliveSlots: [16, 15],
      sandbagSlot: 16,
      sandbagRecTile: [1, 1],
      killPrioritySlots: [0, 1, 2],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const trans = evaluateDirectiveTransition(farmDir, [], twoFoeBs, ai, null, 15, 50, 0, false, false);
    expect(trans.directive.phase).toBe('CLEAR_THREATS');
    expect(trans.directive.sandbagSlot).toBeNull();
    expect(trans.directive.focusTargets).toContain(16);
    expect(trans.directive.keepAliveSlots).toContain(15); // Still protects exit-bonus boss s15!
  });

  it('isChargingBossDangerous keeps non-lethal charging boss protected for healthy >=5-unit squad with healer, and releases if hurt or lethal', () => {
    const { bs, ai } = makeFixture();
    // Upgrade to a healthy 5-unit mid-game squad including a Supply healer (cls=18) facing 8 charging foes + non-lethal charging boss
    ai.officers[0] = makeOfficer(15, 1100, 75, 70, 80, 1);
    ai.officers[1] = makeOfficer(20, 1400, 96, 75, 92, 7);
    ai.officers[2] = makeOfficer(18, 1300, 95, 50, 88, 7);
    ai.officers.push(makeOfficer(14, 900, 55, 80, 75, 18)); // officer 6 = Supply healer
    ai.officers.push(makeOfficer(14, 950, 60, 75, 70, 12)); // officer 7 = Band
    ai.units[3] = { ...ai.units[0], officer: 6, status: Status.Field, x: 1, y: 2 };
    ai.units[4] = { ...ai.units[0], officer: 7, status: Status.Field, x: 1, y: 3 };
    // Non-lethal charging boss s15 (Lv17, force 72, cls=0 -> low bossAtk relative to 1130 avg maxHp) at distance 11
    ai.officers[3] = makeOfficer(17, 1300, 72, 65, 75, 0);
    ai.units[15].mode = AiMode.AttackNearest;
    ai.units[15].x = 7;
    ai.units[15].y = 5;
    // Add 6 more charging guards (total 8 charging foes)
    for (let s = 18; s <= 23; s++) {
      ai.units[s] = { ...ai.units[17], officer: 5, status: Status.Field, x: 6, y: 3, mode: AiMode.AttackNearest };
    }
    const bigBs = {
      ...bs,
      ours: [0, 1, 2, 3, 4].map((slot) => {
        const u = ai.units[slot];
        const o = ai.officers[u.officer];
        return {
          slot,
          officer: u.officer,
          name: `a${slot}`,
          cls: o.cls,
          level: o.level,
          exp: 0,
          troops: o.hp,
          maxTroops: maxHp(o),
          x: u.x,
          y: u.y,
          acted: false,
          morale: 100,
          status: Status.Field,
          side: 'ally' as const,
        };
      }),
      enemies: [15, 16, 17, 18, 19, 20, 21, 22, 23].map((slot) => {
        const u = ai.units[slot];
        const o = ai.officers[u.officer];
        return {
          slot,
          officer: u.officer,
          name: `e${slot}`,
          cls: o.cls,
          level: o.level,
          exp: 0,
          troops: o.hp,
          maxTroops: maxHp(o),
          x: u.x,
          y: u.y,
          acted: false,
          morale: 100,
          status: Status.Field,
          side: 'enemy' as const,
        };
      }),
    } as unknown as BattleState;

    // Healthy 5-unit squad with healer keeps non-lethal charging boss protected!
    expect(isChargingBossDangerous(bigBs, ai, null, 15, 'boss')).toBe(false);

    // If squad gets heavily damaged (avgHpPct < 76%), immediately release boss protection!
    const hurtBs = {
      ...bigBs,
      ours: bigBs.ours.map((u) => ({ ...u, troops: Math.floor(u.maxTroops * 0.55) })),
    } as unknown as BattleState;
    expect(isChargingBossDangerous(hurtBs, ai, null, 15, 'boss')).toBe(true);
  });

  it('routVictoryOnly transitions 2-foe dominating healer squad at 58% HP into sandbag lock, then enters FARM_CLOCK (not CLOSEOUT) when only s15 remains', () => {
    const { bs, ai } = makeFixture();
    // 4-unit squad including Supply healer (cls=18) at 58% avg HP vs 2 enemies (s15 + s16) on a routVictoryOnly map
    ai.officers.push(makeOfficer(12, 600, 50, 75, 70, 18)); // officer 6 = Supply
    ai.units[3] = { ...ai.units[0], officer: 6, status: Status.Field, x: 1, y: 2 };
    ai.units[17].status = Status.Absent;
    rebuildUnitMap(ai);

    const intel = {
      duels: [],
      exits: [],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: true,
      victoryOfficer: null,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const mkAlly = (slot: number, hpRatio: number) => {
      const u = ai.units[slot];
      const o = ai.officers[u.officer];
      const m = maxHp(o);
      o.hp = Math.floor(m * hpRatio);
      return {
        slot,
        officer: u.officer,
        name: `a${slot}`,
        cls: o.cls,
        level: o.level,
        exp: 0,
        troops: o.hp,
        maxTroops: m,
        x: u.x,
        y: u.y,
        acted: false,
        morale: 100,
        status: Status.Field,
        side: 'ally' as const,
      };
    };
    const twoFoeBs = {
      ...bs,
      turn: 16,
      turnLimit: 30,
      ours: [mkAlly(0, 0.58), mkAlly(1, 0.58), mkAlly(2, 0.58), mkAlly(3, 0.58)],
      enemies: bs.enemies.filter((e) => e.slot === 15 || e.slot === 16),
    } as unknown as BattleState;

    const startDir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Rout map clear',
      focusTargets: [15, 16],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0, 3],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'rout',
      closeoutTurn: 29,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    // Step 1: 1B-pre locks s15 (HOLD) and focuses s16 even at 58% avg HP because 4 allies >= 2x foes with Supply healer!
    const transPre = evaluateDirectiveTransition(startDir, [], twoFoeBs, ai, intel, 15, 0, 0, false);
    expect(transPre.directive.sandbagSlot).toBe(15);
    expect(transPre.directive.keepAliveSlots).toEqual([15]);
    expect(transPre.directive.focusTargets).toEqual([16]);

    // Step 2: s16 dies leaving ONLY s15 (bossSlot!) at T17/30 -> MUST enter FARM_CLOCK (NOT premature CLOSEOUT!)
    ai.units[16].status = Status.Absent;
    rebuildUnitMap(ai);
    const oneFoeBs = {
      ...twoFoeBs,
      turn: 17,
      enemies: twoFoeBs.enemies.filter((e) => e.slot === 15),
    } as unknown as BattleState;
    const transFarm = evaluateDirectiveTransition(transPre.directive, [], oneFoeBs, ai, intel, 15, 0, 0, false);
    expect(transFarm.directive.phase).toBe('FARM_CLOCK');
    expect(transFarm.directive.keepAliveSlots).toContain(15);
    expect(transFarm.directive.forbidEarlyEnd).toBe(true);
    // closeoutTurn must NOT be frozen to a stale early turn — stays at 29 while dynamic routDeadlineUrgent triggers near clock!
    expect(transFarm.directive.closeoutTurn).toBe(29);
  });

  it('bestSurvivalFallback prefers a 0-death non-boss-killing vipDrop fallback over early exitBossKilled when remTurns >= 3', () => {
    const { bs, ai } = makeFixture();
    const midBs = { ...bs, turn: 15, turnLimit: 30 } as unknown as BattleState;
    const dir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Protect exit-bonus boss s15',
      focusTargets: [16, 17],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: true,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'exit',
      closeoutTurn: 27,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [0, [{ id: 's0_w', action: { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,2) thr=0', tags: [], scoreHint: 10 }]],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    const rustKillBoss: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 5, destY: 1, kind: DirectKind.Attack, id: 0, target: 15, text: '화웅 공격' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];

    const res = solveDirectiveTurn({
      bs: midBs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: { routVictoryOnly: false, exits: [{ x1: 0, y1: 0, x2: 0, y2: 0, officer: 0x400 }], duels: [], treasures: [], ambushes: [] } as never,
      rustActions: rustKillBoss,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 0]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: () => 6,
      verifyFn: (acts) => {
        const killsBoss = acts.some((a) => a.target === 15);
        return mockVerifyOk({
          bossKilledInSim: killsBoss,
          vipDeaths: 0,
          totalAllyDeaths: 0,
          vipWorstHp: killsBoss ? 500 : 95,
          vipWorstHpPct: killsBoss ? 100 : 19, // Non-boss-killing plan triggers vipDrop(19%), 0 deaths!
          killedEnemySlots: killsBoss ? [15] : [],
          expAvg: killsBoss ? 40 : 10,
        });
      },
      evalRolloutBatchFn: (cands) =>
        cands.map((acts): FiveTurnRolloutMetrics => {
          const killsBoss = acts.some((a) => a.target === 15);
          return {
            vipDeadPct: 0,
            wonPct: killsBoss ? 100 : 0,
            wonByExitPct: 0,
            duelPct: 0,
            vipMinHpPct: killsBoss ? 100 : 25,
            allyHpPct: killsBoss ? 100 : 75,
            finalEscapeDist: 6,
            allyDeathsAvg: 0,
            expGainAvg: killsBoss ? 40 : 35,
            killsAvg: killsBoss ? 1 : 0,
            enemyHpRatioAvg: killsBoss ? 0 : 0.7,
          };
        }),
    });

    expect(res.solved).toBe(false);
    expect(res.bestSurvivalFallback).toBeDefined();
    // MUST choose the 0-death boss-preserving vipDrop plan, NOT the early exitBossKilled plan!
    expect(res.bestSurvivalFallback!.ver.bossKilledInSim).toBe(false);
    expect(res.bestSurvivalFallback!.ver.totalAllyDeaths).toBe(0);
  });

  it('exitStall rejects a tiny 1-MP urgent exit step that breaks next-turn reachability and picks full-stride sprint', () => {
    const { bs, ai } = makeFixture();
    // remTurns = 4 (turn=26/30), VIP mov=4 at (2,2) with curExitMp=14 (4t needed -> exact zero-slack budget!)
    // Tiny step (2,1) reduces exitMp 14 -> 13, STILL ceil(13/4)=4 > remTurns-1(3) -> MUST be rejected as exitStall!
    // Full sprint (0,2) reduces exitMp 14 -> 10, ceil(10/4)=3 <= 3 -> MUST be selected!
    const urgentBs = { ...bs, turn: 26, turnLimit: 30 } as unknown as BattleState;
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Urgent exit closeout',
      focusTargets: [],
      keepAliveSlots: [15],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: false,
      winMethod: 'exit',
      closeoutTurn: 26,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          { id: 's0_tiny', action: { slot: 0, destX: 2, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '1칸 이동' }, desc: 'MOVE (2,1) thr=0', tags: [], scoreHint: 100 },
          { id: 's0_sprint', action: { slot: 0, destX: 0, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '전력 질주' }, desc: 'MOVE (0,2) thr=0', tags: [], scoreHint: 10 },
        ],
      ],
      [1, [{ id: 's1_w', action: { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (3,2) thr=0', tags: [], scoreHint: 10 }]],
      [2, [{ id: 's2_w', action: { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }, desc: 'MOVE (2,3) thr=0', tags: [], scoreHint: 10 }]],
    ]);
    // Rust suggests the tiny 1-MP step (2,1), while CLOSEOUT-FINISH sprints to (0,2)
    const rustTinyStep: DirectAction[] = [
      { slot: 0, destX: 2, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '1칸 이동' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const res = solveDirectiveTurn({
      bs: urgentBs,
      ai,
      menus,
      activeSlots: [0, 1, 2],
      directive: dir,
      intel: { routVictoryOnly: false, exits: [{ x1: 0, y1: 0, x2: 0, y2: 0, officer: 0x400 }], duels: [], treasures: [], ambushes: [] } as never,
      rustActions: rustTinyStep,
      bossSlot: 15,
      vipSlot: 0,
      exitCoords: [[0, 0]],
      exitBonus: 50,
      combatBonus: 0,
      exitDeadlineUrgent: true,
      unvisitedTreasures: [],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: (_ai, x, y) => (x === 0 && y === 2 ? 10 : x === 2 && y === 1 ? 13 : 14),
      verifyFn: (acts) => {
        const tiny = acts.some((a) => a.slot === 0 && a.destX === 2 && a.destY === 1);
        return mockVerifyOk({ expAvg: tiny ? 40 : 0 });
      },
    });

    expect(res.solved).toBe(true);
    const vipAct = res.actions.find((a) => a.slot === 0)!;
    // MUST pick full-stride sprint (0,2) keeping ceil(10/4)=3 <= 3, NOT the 1-MP stall (2,1)!
    expect(vipAct.destX).toBe(0);
    expect(vipAct.destY).toBe(2);
  });

  it('CLEAR_THREATS enters FARM_CLOCK when only a safe non-lethal boss remains even if bossSlot was in focusTargets', () => {
    const { bs, ai } = makeFixture();
    // 5-unit healthy squad vs isolated non-lethal boss s15 still listed in focusTargets (after earlier release)
    ai.officers[0] = makeOfficer(16, 1100, 75, 70, 80, 1);
    ai.officers[1] = makeOfficer(20, 1400, 95, 70, 90, 7);
    ai.officers[2] = makeOfficer(18, 1300, 92, 50, 85, 7);
    ai.officers.push(makeOfficer(15, 950, 55, 80, 75, 18)); // Supply
    ai.officers.push(makeOfficer(15, 950, 60, 75, 70, 12)); // Band
    ai.units[3] = { ...ai.units[0], officer: 6, status: Status.Field, x: 1, y: 2 };
    ai.units[4] = { ...ai.units[0], officer: 7, status: Status.Field, x: 1, y: 3 };
    ai.officers[3] = makeOfficer(12, 1100, 65, 60, 70, 0);
    ai.units[15].mode = AiMode.AttackNearest;
    ai.units[15].x = 7;
    ai.units[15].y = 5;
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    rebuildUnitMap(ai);

    const soleBossBs = {
      ...bs,
      turn: 12,
      turnLimit: 30,
      ours: [0, 1, 2, 3, 4].map((slot) => {
        const u = ai.units[slot];
        const o = ai.officers[u.officer];
        return {
          slot,
          officer: u.officer,
          name: `a${slot}`,
          cls: o.cls,
          level: o.level,
          exp: 0,
          troops: o.hp,
          maxTroops: maxHp(o),
          x: u.x,
          y: u.y,
          acted: false,
          morale: 100,
          status: Status.Field,
          side: 'ally' as const,
        };
      }),
      enemies: [bs.enemies[0]],
    } as unknown as BattleState;
    const intel = {
      duels: [],
      exits: [],
      treasures: [],
      ambushes: [],
      adjacencyEvents: [],
      routVictoryOnly: false,
      victoryOfficer: bs.enemies[0].officer,
      defeatOfficer: 0,
      combatBonusExp: 0,
    };
    const focusedDir: StrategicDirective = {
      phase: 'CLEAR_THREATS',
      summary: 'Boss previously released into focusTargets',
      focusTargets: [15],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [1, 2, 0, 3, 4],
      forbidEarlyEnd: false,
      allowAmbush: false,
      collectTreasures: false,
      saveConsumables: true,
      winMethod: 'boss',
      closeoutTurn: 29,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const trans = evaluateDirectiveTransition(focusedDir, [], soleBossBs, ai, intel, 15, 0, 0, false);
    expect(trans.directive.phase).toBe('FARM_CLOCK');
    expect(trans.directive.focusTargets).toEqual([]);
    expect(trans.directive.keepAliveSlots).toEqual([15]);
    expect(trans.directive.forbidEarlyEnd).toBe(true);
  });

  it('sanitizeWastefulSupportCasts downgrades 40-MP #35 / 32-MP #32 / 14-MP #26 and upgrades Band #30->#21 (+12 EXP) while preserving urgent AoE saves', () => {
    const { ai } = makeFixture();
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    ai.learn = new Uint8Array(36 * 19).fill(99);
    // Sorcerer (cls=15): learns #27@1, #30@18, #33@20, #34@30, #35@40
    ai.learn[27 * 19 + 15] = 1;
    ai.learn[30 * 19 + 15] = 18;
    ai.learn[33 * 19 + 15] = 20;
    ai.learn[34 * 19 + 15] = 30;
    ai.learn[35 * 19 + 15] = 40;
    // Band (cls=12): learns #21@1, #22@8, #23@16, #30@24, #32@40
    ai.learn[21 * 19 + 12] = 1;
    ai.learn[22 * 19 + 12] = 8;
    ai.learn[23 * 19 + 12] = 16;
    ai.learn[30 * 19 + 12] = 24;
    ai.learn[32 * 19 + 12] = 40;
    // Supply (cls=18): learns #24@1, #25@8, #26@16, #33@24
    ai.learn[24 * 19 + 18] = 1;
    ai.learn[25 * 19 + 18] = 8;
    ai.learn[26 * 19 + 18] = 16;
    ai.learn[33 * 19 + 18] = 24;

    // s0: healthy VIP@(2,2) slightly scratched (HP 90%, morale 92); s1: Sorc@(3,2); s2: Band@(2,3); s3: Supply@(3,3)
    ai.officers[0] = makeOfficer(45, 900, 80, 80, 80, 0);
    ai.officers[0].hp = Math.floor(maxHp(ai.officers[0]) * 0.9);
    ai.units[0].morale = 92;
    ai.officers[1] = makeOfficer(45, 900, 50, 95, 70, 15);
    ai.officers[1].hp = maxHp(ai.officers[1]);
    ai.units[1].mp = 100;
    ai.officers[2] = makeOfficer(45, 900, 50, 80, 60, 12);
    ai.officers[2].hp = maxHp(ai.officers[2]);
    ai.units[2].mp = 100;
    ai.units[3] = { ...ai.units[2], slot: 3, officer: 3, x: 3, y: 3, status: Status.Field, mp: 100, morale: 100, flags: 0 };
    ai.officers[3] = makeOfficer(45, 900, 50, 80, 60, 18);
    ai.officers[3].hp = maxHp(ai.officers[3]);
    rebuildUnitMap(ai);

    // Wasteful casts: Band casts 32-MP #32 (s0 morale=92 in 3x3!), Supply casts 14-MP #26 on s0, Sorc casts 40-MP #35 (no urgent HP!)
    const wasteful: DirectAction[] = [
      { slot: 0, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 2, destY: 3, kind: DirectKind.Tactic, id: 32, target: NONE, text: '광역#32' },
      { slot: 3, destX: 3, destY: 3, kind: DirectKind.Tactic, id: 26, target: 0, text: '지원#26 → 유비' },
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Tactic, id: 35, target: NONE, text: '광역지원#35' },
    ];
    const san = sanitizeWastefulSupportCasts(ai, wasteful, { remTurns: 25 });
    // Band #32 (32MP, +8 EXP) -> #21 (4MP, +12 EXP!) on s0: saves 28 MP & GAINS +4 EXP!
    expect(san.actions.find((a) => a.slot === 2)?.id).toBe(21);
    // Supply #26 (14MP) -> #24 (6MP) on s0: saves 8 MP!
    expect(san.actions.find((a) => a.slot === 3)?.id).toBe(24);
    // Sorc #35 (40MP) -> #30 (16MP) or #27 (12MP): saves >= 24 MP!
    expect([27, 30]).toContain(san.actions.find((a) => a.slot === 1)?.id);
    expect(san.mpSaved).toBeGreaterThanOrEqual(60);

    // Urgent multi-ally HP inside 3x3: #35 (40MP) safely downgrades to #33 (24MP, saves 16MP) while still healing everyone!
    ai.officers[0].hp = Math.floor(maxHp(ai.officers[0]) * 0.4);
    ai.officers[2].hp = Math.floor(maxHp(ai.officers[2]) * 0.4);
    const sanUrg3x3 = sanitizeWastefulSupportCasts(
      ai,
      [{ slot: 1, destX: 3, destY: 2, kind: DirectKind.Tactic, id: 35, target: NONE, text: '광역지원#35' }],
      { remTurns: 25 },
    );
    expect(sanUrg3x3.actions[0].id).toBe(33);
    expect(sanUrg3x3.mpSaved).toBe(16);

    // Urgent multi-ally HP outside 3x3: MUST preserve #35!
    ai.units[2].x = 5;
    ai.units[2].y = 2; // distance 2 from Sorc@(3,2) -> outside 3x3!
    rebuildUnitMap(ai);
    const urgent: DirectAction[] = [
      { slot: 1, destX: 3, destY: 2, kind: DirectKind.Tactic, id: 35, target: NONE, text: '광역지원#35' },
    ];
    const sanUrg = sanitizeWastefulSupportCasts(ai, urgent, { remTurns: 25 });
    expect(sanUrg.actions[0].id).toBe(35);
    expect(sanUrg.mpSaved).toBe(0);
  });

  it('CLOSEOUT (exit) forbids VIP backtracking/stalling even when exitDeadlineUrgent toggles off or remTurns > 10', () => {
    const { ai, bs } = makeFixture();
    // Scenario: VIP s0@(4,2) with mov=4, exit at (19,2) (~15 MP -> 4 turns away).
    // Turn 24/30 (remTurns=6): exitDeadlineUrgent=false (since 4+2 <= 6), yet turnsToExit+4 >= remTurns!
    bs.turn = 24;
    bs.turnLimit = 30;
    ai.units[0].x = 4;
    ai.units[0].y = 2;
    ai.units[1].status = Status.Absent;
    ai.units[2].status = Status.Absent;
    bs.ours = bs.ours.filter((u) => u.slot === 0);
    bs.ours[0].x = 4;
    bs.ours[0].y = 2;
    rebuildUnitMap(ai);

    const exitCoords: [number, number][] = [[19, 2]];
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Auto-Closeout (exit survival pivot)',
      focusTargets: [],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: false,
      winMethod: 'exit',
      closeoutTurn: 24,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };

    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_back',
            action: { slot: 0, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '후퇴 (1,2)' },
            desc: 'MOVE (1,2) thr=0',
            tags: [],
            scoreHint: 500,
          },
          {
            id: 's0_stay',
            action: { slot: 0, destX: 4, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기 (4,2)' },
            desc: 'WAIT (4,2) thr=0',
            tags: [],
            scoreHint: 450,
          },
          {
            id: 's0_fwd',
            action: { slot: 0, destX: 7, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '전진 (7,2)' },
            desc: 'MOVE (7,2) thr=20',
            tags: [],
            scoreHint: 100,
          },
        ],
      ],
    ]);

    const resTight = solveDirectiveTurn({
      directive: dir,
      bs,
      ai,
      activeSlots: [0],
      menus,
      intel: null,
      rustActions: [menus.get(0)![0].action], // Rust baseline tries backtracking to (1,2) with higher EXP!
      bossSlot: NONE,
      vipSlot: 0,
      exitCoords,
      exitBonus: 100,
      combatBonus: 50,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [0],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: (_ai, x, y) => Math.abs(19 - x) + Math.abs(2 - y),
      verifyFn: (acts) =>
        mockVerifyOk({
          expAvg: acts[0]?.destX === 1 ? 24 : 0,
          vipWorstHp: acts[0]?.destX === 7 ? 380 : 400,
          vipWorstHpPct: acts[0]?.destX === 7 ? 95 : 100,
        }),
    });
    expect(resTight.solved).toBe(true);
    expect(resTight.actions[0].destX).toBe(7);

    // Also verify early survival pivot (Turn 17/30, remTurns=13 > 10) still advances forward instead of stalling!
    bs.turn = 17;
    const resEarly = solveDirectiveTurn({
      directive: dir,
      bs,
      ai,
      activeSlots: [0],
      menus,
      intel: null,
      rustActions: [menus.get(0)![1].action],
      bossSlot: NONE,
      vipSlot: 0,
      exitCoords,
      exitBonus: 100,
      combatBonus: 50,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [0],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: (_ai, x, y) => Math.abs(19 - x) + Math.abs(2 - y),
      verifyFn: () => mockVerifyOk({ expAvg: 0, vipWorstHp: 390, vipWorstHpPct: 97 }),
    });
    expect(resEarly.solved).toBe(true);
    expect(resEarly.actions[0].destX).toBe(7);
  });

  it('upgradePlanFreeCasts orders Band/Supply first even on pure-Wait turns and unlocks linked #30, solo Sorcerer #30, and Bandit full-map #16', () => {
    const { ai } = makeFixture();
    // s0: 유비 (cls=1, learns #21/+8 EXP), s1: Band (cls=12), s2: Band #2 (cls=12), s3: Sorcerer (cls=15), s4: Bandit (cls=13, learns #16)
    const sorcOffIdx = ai.officers.length;
    const banditOffIdx = sorcOffIdx + 1;
    ai.officers[0] = makeOfficer(30, maxHp(makeOfficer(30, 100, 80, 80, 80, 1)) - 10, 80, 80, 80, 1);
    ai.officers[1] = makeOfficer(30, maxHp(makeOfficer(30, 100, 50, 85, 70, 12)), 50, 85, 70, 12);
    ai.officers[2] = makeOfficer(28, maxHp(makeOfficer(28, 100, 50, 85, 70, 12)), 50, 85, 70, 12);
    ai.officers.push(makeOfficer(35, maxHp(makeOfficer(35, 100, 50, 98, 70, 15)), 50, 98, 70, 15));
    ai.officers.push(makeOfficer(30, maxHp(makeOfficer(30, 100, 80, 70, 70, 13)), 80, 70, 70, 13));
    const learn = new Uint8Array(36 * 19).fill(99);
    learn[21 * 19 + 1] = 24;
    learn[21 * 19 + 12] = 1;
    learn[30 * 19 + 12] = 18;
    learn[30 * 19 + 15] = 18;
    learn[16 * 19 + 13] = 24;
    (ai as unknown as { learn: Uint8Array }).learn = learn;

    // Valid in-bounds coordinates on 8x6 fixture map (peaks on x=4, y=0..3)
    ai.units[0] = { ...ai.units[0], officer: 0, status: Status.Field, x: 0, y: 4, mp: 30, morale: 90, flags: 0 };
    ai.units[1] = { ...ai.units[1], officer: 1, status: Status.Field, x: 1, y: 4, mp: 20, morale: 100, flags: 0 };
    ai.units[2] = { ...ai.units[2], officer: 2, status: Status.Field, x: 1, y: 5, mp: 20, morale: 100, flags: 0 };
    ai.units[3] = { ...ai.units[1], officer: sorcOffIdx, status: Status.Field, x: 7, y: 0, mp: 40, morale: 100, flags: 0 };
    ai.units[4] = { ...ai.units[1], officer: banditOffIdx, status: Status.Field, x: 5, y: 4, mp: 40, morale: 100, flags: 0 };
    ai.units[PLAYER_SLOTS].status = Status.Field;
    ai.units[PLAYER_SLOTS].x = 7;
    ai.units[PLAYER_SLOTS].y = 5;
    ai.units[PLAYER_SLOTS].mode = AiMode.Charge;
    ai.units[PLAYER_SLOTS + 1].status = Status.Absent;
    ai.units[PLAYER_SLOTS + 2].status = Status.Absent;
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    rebuildUnitMap(ai);

    // Pure-Wait turn (nonWaits.length === 0!): s0 is listed FIRST, before Band s1 & s2!
    const pureWaits: DirectAction[] = [
      { slot: 0, destX: 0, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 1, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 1, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 3, destX: 7, destY: 0, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 4, destX: 5, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const up = upgradePlanFreeCasts(ai, pureWaits, {
      protectedSlots: new Set(),
      exitSet: new Set(),
      allowReorder: true,
      allowBandSnap: false,
      allowBandMagnet: false,
      allowMoveToCast: false,
      remTurns: 25,
      preserveHealMp: true,
    });
    const actS1 = up.actions.find((a) => a.slot === 1)!;
    const actS2 = up.actions.find((a) => a.slot === 2)!;
    const actS3 = up.actions.find((a) => a.slot === 3)!;
    const actS4 = up.actions.find((a) => a.slot === 4)!;
    // Band s1 MUST act before s0 and claim the 4-MP #21 (+12 EXP) morale scratch!
    expect(up.actions.findIndex((a) => a.slot === 1)).toBeLessThan(up.actions.findIndex((a) => a.slot === 0));
    expect(actS1.kind).toBe(DirectKind.Tactic);
    expect(actS1.id).toBe(21);
    // Linked Band s2 (mp=20, adjacent to s1) MUST fire #30 even under preserveHealMp=true!
    expect(actS2.kind).toBe(DirectKind.Tactic);
    expect(actS2.id).toBe(30);
    // Solo Sorcerer s3 (mp=40) MUST fire #30 (+8 EXP) instead of WAIT!
    expect(actS3.kind).toBe(DirectKind.Tactic);
    expect(actS3.id).toBe(30);
    // Bandit s4 (cls=13, no #30, enemy at radius-3 (7,5)) MUST fire #16 (+8 EXP) instead of WAIT!
    expect(actS4.kind).toBe(DirectKind.Tactic);
    expect(actS4.id).toBe(16);
  });

  it('isChargingBossDangerous protects a Confused charging boss so it is never killed early during farming', () => {
    const { ai, bs } = makeFixture();
    const bossSlot = PLAYER_SLOTS;
    ai.units[bossSlot].mode = AiMode.AttackNearest;
    ai.units[bossSlot].flags |= UnitFlag.Confused;
    ai.units[bossSlot].x = 4;
    ai.units[bossSlot].y = 2;
    ai.officers[ai.units[bossSlot].officer] = makeOfficer(50, 2000, 99, 70, 95, 6);
    expect(isChargingBossDangerous(bs, ai, null, bossSlot, 'boss')).toBe(false);
  });

  it('upgradePlanFreeCasts hands over non-emergency fighter heals to <Lv.99 Band/Supply (+12 EXP) while preserving emergency heals', () => {
    const { ai } = makeFixture();
    // s0: 유비 (cls=1, learns #24 & #15), s1: Supply (cls=18, learns #24/+12 EXP & #33), s2: mildly scratched ally (85% HP)
    ai.officers[0] = makeOfficer(30, maxHp(makeOfficer(30, 100, 80, 80, 80, 1)), 80, 80, 80, 1);
    ai.officers[1] = makeOfficer(30, maxHp(makeOfficer(30, 100, 50, 85, 70, 18)), 50, 85, 70, 18);
    const s2Max = maxHp(makeOfficer(30, 100, 90, 60, 85, 6));
    ai.officers[2] = makeOfficer(30, Math.floor(s2Max * 0.85), 90, 60, 85, 6);
    const learn = new Uint8Array(36 * 19).fill(99);
    learn[24 * 19 + 1] = 28;
    learn[15 * 19 + 1] = 12;
    learn[24 * 19 + 18] = 1;
    learn[33 * 19 + 18] = 24;
    (ai as unknown as { learn: Uint8Array }).learn = learn;

    ai.units[0] = { ...ai.units[0], officer: 0, status: Status.Field, x: 1, y: 4, mp: 30, morale: 100, flags: 0 };
    ai.units[1] = { ...ai.units[1], officer: 1, status: Status.Field, x: 2, y: 4, mp: 30, morale: 100, flags: 0 };
    ai.units[2] = { ...ai.units[2], officer: 2, status: Status.Field, x: 1, y: 5, mp: 0, morale: 100, flags: 0 };
    ai.units[PLAYER_SLOTS].status = Status.Field;
    ai.units[PLAYER_SLOTS].x = 0;
    ai.units[PLAYER_SLOTS].y = 4;
    ai.units[PLAYER_SLOTS].mode = AiMode.Charge;
    ai.units[PLAYER_SLOTS + 1].status = Status.Absent;
    ai.units[PLAYER_SLOTS + 2].status = Status.Absent;
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    rebuildUnitMap(ai);

    // Rust proposed non-emergency s0 #24 -> s2 (+8 EXP) while Supply s1 was Wait (0 EXP)!
    const nonUrgentActs: DirectAction[] = [
      { slot: 0, destX: 1, destY: 4, kind: DirectKind.Tactic, id: 24, target: 2, text: '지원#24 → s2' },
      { slot: 1, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 1, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const up = upgradePlanFreeCasts(ai, nonUrgentActs, {
      protectedSlots: new Set(),
      exitSet: new Set(),
      allowReorder: true,
      allowBandSnap: false,
      allowBandMagnet: false,
      allowMoveToCast: false,
      remTurns: 20,
    });
    const s1Act = up.actions.find((a) => a.slot === 1)!;
    const s0Act = up.actions.find((a) => a.slot === 0)!;
    // Supply s1 MUST claim #24 -> s2 (+12 EXP), and s0 upgrades to #15 confuse (+8 EXP)!
    expect(s1Act.kind).toBe(DirectKind.Tactic);
    expect(s1Act.id).toBe(24);
    expect(s1Act.target).toBe(2);
    expect(s0Act.kind).toBe(DirectKind.Tactic);
    expect(s0Act.id).toBe(15);

    // Emergency guard: if s2 is critically hurt (<62% HP), s0's emergency #24 heal MUST NEVER be demoted!
    ai.officers[2].hp = Math.floor(s2Max * 0.4);
    const upUrg = upgradePlanFreeCasts(ai, nonUrgentActs, {
      protectedSlots: new Set(),
      exitSet: new Set(),
      allowReorder: true,
      allowBandSnap: false,
      allowBandMagnet: false,
      allowMoveToCast: false,
      remTurns: 20,
    });
    expect(upUrg.actions.find((a) => a.slot === 0)?.id).toBe(24);
  });

  it('evaluateDirectiveTransition enters FARM_CLOCK against passive HOLD garrison with ample clock margin and exits if guards wake up', () => {
    const { ai, bs } = makeFixture();
    // 5 healthy allies including Band (cls=12) + Supply (cls=18) facing 3 passive HOLD enemies (boss s15 + 2 guards) at T12/40!
    bs.turn = 12;
    bs.turnLimit = 40;
    const bandOff = ai.officers.length;
    const supOff = bandOff + 1;
    ai.officers.push(makeOfficer(35, maxHp(makeOfficer(35, 100, 50, 85, 70, 12)), 50, 85, 70, 12));
    ai.officers.push(makeOfficer(35, maxHp(makeOfficer(35, 100, 50, 85, 70, 18)), 50, 85, 70, 18));
    ai.officers[0] = makeOfficer(35, maxHp(makeOfficer(35, 100, 80, 80, 80, 2)), 80, 80, 80, 2);
    ai.officers[1] = makeOfficer(35, maxHp(makeOfficer(35, 100, 95, 70, 90, 8)), 95, 70, 90, 8);
    ai.officers[2] = makeOfficer(35, maxHp(makeOfficer(35, 100, 92, 60, 85, 8)), 92, 60, 85, 8);
    ai.units[3] = { ...ai.units[0], officer: bandOff, status: Status.Field, x: 1, y: 4, mp: 60, morale: 100, flags: 0 };
    ai.units[4] = { ...ai.units[0], officer: supOff, status: Status.Field, x: 2, y: 4, mp: 60, morale: 100, flags: 0 };
    ai.units[15].mode = AiMode.Hold;
    ai.units[16].mode = AiMode.Hold;
    ai.units[17].mode = AiMode.Hold;
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    rebuildUnitMap(ai);

    bs.ours = [0, 1, 2, 3, 4].map((slot) => {
      const u = ai.units[slot];
      const o = ai.officers[u.officer];
      return {
        slot,
        officer: u.officer,
        name: `a${slot}`,
        cls: o.cls,
        level: o.level,
        exp: 0,
        troops: o.hp,
        maxTroops: maxHp(o),
        x: u.x,
        y: u.y,
        acted: false,
        morale: u.morale,
        status: u.status,
        side: 'ally' as const,
      };
    });
    ai.learn = new Uint8Array(36 * 19).fill(99);
    ai.learn[21 * 19 + 12] = 1;
    ai.learn[30 * 19 + 12] = 24;
    ai.learn[24 * 19 + 18] = 1;
    ai.learn[33 * 19 + 18] = 24;
    const dir = buildDefaultDirective(bs, ai, null, 15, 0, 50, 50);

    // Guard A: Pre-Lv24 supports (no #30/#33 known) MUST NOT enter 1B-passive FARM_CLOCK (would stall at +0 EXP/turn!)
    ai.officers[bandOff].level = 15;
    ai.officers[supOff].level = 17;
    bs.ours[3].level = 15;
    bs.ours[4].level = 17;
    const evPre24 = evaluateDirectiveTransition(dir, [], bs, ai, null, 15, 50, 50);
    expect(evPre24.directive.phase).toBe('CLEAR_THREATS');
    ai.officers[bandOff].level = 35;
    ai.officers[supOff].level = 35;
    bs.ours[3].level = 35;
    bs.ours[4].level = 35;

    // Guard B: Live AI-controlled allied NPC (e.g. slot 7 not in bs.ours) MUST block 1B-passive so NPCs can't steal kills/boss!
    ai.units[7] = { ...ai.units[0], slot: 7, status: Status.Field, x: 5, y: 5, mp: 0, morale: 100, flags: 0 };
    rebuildUnitMap(ai);
    const evNpc = evaluateDirectiveTransition(dir, [], bs, ai, null, 15, 50, 50);
    expect(evNpc.directive.phase).toBe('CLEAR_THREATS');
    ai.units[7].status = Status.Absent;
    rebuildUnitMap(ai);

    // Active case: >=2 #30/#33 supports + Band + 0 allied NPCs enters FARM_CLOCK cleanly!
    const ev = evaluateDirectiveTransition(dir, [], bs, ai, null, 15, 50, 50);
    expect(ev.directive.phase).toBe('FARM_CLOCK');
    expect(ev.directive.keepAliveSlots).toContain(15);

    // If >=2 guards wake up and switch to Charge/AttackNearest during FARM_CLOCK, MUST immediately exit to CLEAR_THREATS!
    ai.units[15].mode = AiMode.Charge;
    ai.units[16].mode = AiMode.Charge;
    ai.units[17].mode = AiMode.Charge;
    const evWake = evaluateDirectiveTransition(ev.directive, [], bs, ai, null, 15, 50, 50);
    expect(evWake.directive.phase).toBe('CLEAR_THREATS');
  });

  it('Round 8 Conservation-of-MP protects Supply #24 (+12 EXP) reserve under 1-Band (adjBandMp<6) while firing #33 freely under Dual-Band (adjBandMp>=6) or true surplus', () => {
    const { ai } = makeFixture();
    ai.learn = new Uint8Array(36 * 19).fill(99);
    ai.learn[21 * 19 + 12] = 1;
    ai.learn[30 * 19 + 12] = 24;
    ai.learn[24 * 19 + 18] = 1;
    ai.learn[33 * 19 + 18] = 24;

    // Lv.40 Supply (maxMp = trunc(80*50*5/200) = 100) + Lv.35 Band #1 (adjBandMp=4) + Lv.35 Band #2 (adjBandMp=4 -> total 8!)
    const supOff = ai.officers.length;
    const b1Off = supOff + 1;
    const b2Off = supOff + 2;
    ai.officers.push(makeOfficer(40, maxHp(makeOfficer(40, 100, 50, 80, 60, 18)), 50, 80, 60, 18));
    ai.officers.push(makeOfficer(35, maxHp(makeOfficer(35, 100, 50, 80, 60, 12)), 50, 80, 60, 12));
    ai.officers.push(makeOfficer(35, maxHp(makeOfficer(35, 100, 50, 80, 60, 12)), 50, 80, 60, 12));
    ai.units[0] = { ...ai.units[0], officer: supOff, status: Status.Field, x: 1, y: 4, mp: 45, morale: 100, flags: 0 };
    ai.units[1] = { ...ai.units[0], officer: b1Off, status: Status.Field, x: 2, y: 4, mp: 45, morale: 100, flags: 0 };
    ai.units[2].status = Status.Absent;
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    rebuildUnitMap(ai);

    // Case A: Only 1 Lv.35 Band adjacent (adjBandMp=4 < 6), Supply has 45 MP at remTurns=30 -> MUST conserve MP for 6-MP #24 (+12 EXP), NOT burn 24-MP #33!
    const up1Band = upgradePlanFreeCasts(
      ai,
      [
        { slot: 0, destX: 1, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      { protectedSlots: new Set(), exitSet: new Set(), allowBandSnap: false, allowBandMagnet: false, allowMoveToCast: false, remTurns: 30 },
    );
    expect(up1Band.actions.find((a) => a.slot === 0)?.kind).toBe(DirectKind.Wait);

    // Case B: True surplus (95 MP) under 1 Band -> casts #33 cleanly while staying well above reserve!
    ai.units[0].mp = 95;
    const upSurplus = upgradePlanFreeCasts(
      ai,
      [
        { slot: 0, destX: 1, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      { protectedSlots: new Set(), exitSet: new Set(), allowBandSnap: false, allowBandMagnet: false, allowMoveToCast: false, remTurns: 30 },
    );
    expect(upSurplus.actions.find((a) => a.slot === 0)?.id).toBe(33);

    // Case C: Docked between 2 Bands (adjBandMp = 4 + 4 = 8 >= 6!) even at 32 MP -> casts #33 freely (retaining 6-MP #24 floor)!
    ai.units[0].mp = 32;
    ai.units[2] = { ...ai.units[0], slot: 2, officer: b2Off, status: Status.Field, x: 1, y: 5, mp: 45, morale: 100, flags: 0 };
    rebuildUnitMap(ai);
    const upDual = upgradePlanFreeCasts(
      ai,
      [
        { slot: 0, destX: 1, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 2, destX: 1, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      { protectedSlots: new Set(), exitSet: new Set(), allowBandSnap: false, allowBandMagnet: false, allowMoveToCast: false, remTurns: 30 },
    );
    expect(upDual.actions.find((a) => a.slot === 0)?.id).toBe(33);
  });

  it('Round 8 survival-exit CLOSEOUT (!forbidEarlyEnd) forbids VIP backtracking even with 45+ turns remaining (e.g. Maicheng T5/50)', () => {
    const { ai, bs } = makeFixture();
    bs.turn = 5;
    bs.turnLimit = 50;
    ai.units[0].x = 4;
    ai.units[0].y = 2;
    ai.units[1].status = Status.Absent;
    ai.units[2].status = Status.Absent;
    bs.ours = bs.ours.filter((u) => u.slot === 0);
    bs.ours[0].x = 4;
    bs.ours[0].y = 2;
    rebuildUnitMap(ai);

    const exitCoords: [number, number][] = [[19, 2]];
    const dir: StrategicDirective = {
      phase: 'CLOSEOUT',
      summary: 'Auto-Closeout (exit survival pivot: 4 vs 16, T5/50)',
      focusTargets: [],
      keepAliveSlots: [],
      sandbagSlot: null,
      sandbagRecTile: null,
      killPrioritySlots: [0],
      forbidEarlyEnd: false,
      allowAmbush: true,
      collectTreasures: false,
      saveConsumables: false,
      winMethod: 'exit',
      closeoutTurn: 5,
      duelActorSlot: null,
      duelTargetSlot: null,
      advanceAnchor: null,
    };
    const menus = new Map<number, SolverMenuEntry[]>([
      [
        0,
        [
          {
            id: 's0_back',
            action: { slot: 0, destX: 1, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '후퇴 (1,2)' },
            desc: 'MOVE (1,2) thr=0',
            tags: [],
            scoreHint: 900,
          },
          {
            id: 's0_fwd',
            action: { slot: 0, destX: 7, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '전진 (7,2)' },
            desc: 'MOVE (7,2) thr=10',
            tags: [],
            scoreHint: 100,
          },
        ],
      ],
    ]);
    const res = solveDirectiveTurn({
      directive: dir,
      bs,
      ai,
      activeSlots: [0],
      menus,
      intel: null,
      rustActions: [menus.get(0)![0].action],
      bossSlot: NONE,
      vipSlot: 0,
      exitCoords,
      exitBonus: 100,
      combatBonus: 50,
      exitDeadlineUrgent: false,
      unvisitedTreasures: [],
      priorityOfficers: [0],
      autoOrder: (_ai, acts) => [...acts],
      computeExitMp: (_ai, x, y) => Math.abs(19 - x) + Math.abs(2 - y),
      verifyFn: (acts) =>
        mockVerifyOk({
          expAvg: acts[0]?.destX === 1 ? 30 : 0,
          vipWorstHp: acts[0]?.destX === 7 ? 380 : 400,
          vipWorstHpPct: acts[0]?.destX === 7 ? 95 : 100,
        }),
    });
    expect(res.solved).toBe(true);
    expect(res.actions[0].destX).toBe(7);
  });

  it('Round 9 Zombie unit (morale=0 && !Confused) unlocks infinite #18 (+8 EXP) while blocking lethal #15/#16 Confuse on protected morale=0 targets', () => {
    const { ai } = makeFixture();
    for (let s = 0; s < UNIT_SLOTS; s++) ai.units[s].slot = s;
    ai.learn = new Uint8Array(36 * 19).fill(99);
    ai.learn[15 * 19 + 0] = 1; // #15 confuse
    ai.learn[18 * 19 + 0] = 1; // #18 morale-drop
    ai.officers[0] = makeOfficer(25, maxHp(makeOfficer(25, 100, 80, 80, 80, 0)), 80, 80, 80, 0);
    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 2, y: 4, mp: 40, morale: 100, flags: 0 };
    ai.units[1].status = Status.Absent;
    ai.units[2].status = Status.Absent;
    // Protected Zombie sandbag on open plains (3,4): morale=0, NOT confused!
    ai.units[15].status = Status.Field;
    ai.units[15].slot = 15;
    ai.units[15].x = 3;
    ai.units[15].y = 4;
    ai.units[15].morale = 0;
    ai.units[15].flags = 0;
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    rebuildUnitMap(ai);

    // Case A: #18 MUST unlock on protected Zombie (morale=0 && !Confused) for +8 EXP without confusing or routing!
    const upZombie = upgradePlanFreeCasts(
      ai,
      [{ slot: 0, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }],
      { protectedSlots: new Set([15]), exitSet: new Set(), allowBandSnap: false, allowBandMagnet: false, allowMoveToCast: false },
    );
    expect(upZombie.actions[0].kind).toBe(DirectKind.Tactic);
    expect(upZombie.actions[0].id).toBe(18);
    expect(upZombie.actions[0].target).toBe(15);

    // Case B: If caster ONLY knows #15 (Confuse), MUST NOT cast #15 on protected morale=0 target (would trigger mustLeave!)
    ai.learn[18 * 19 + 0] = 99;
    const upNoConfuse = upgradePlanFreeCasts(
      ai,
      [{ slot: 0, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }],
      { protectedSlots: new Set([15]), exitSet: new Set(), allowBandSnap: false, allowBandMagnet: false, allowMoveToCast: false },
    );
    expect(upNoConfuse.actions[0].kind).toBe(DirectKind.Wait);

    // Case C: Non-Zombie low morale (morale=20) on protected target MUST still block #18!
    ai.learn[15 * 19 + 0] = 99;
    ai.learn[18 * 19 + 0] = 1;
    ai.units[15].morale = 20;
    const upLowMor = upgradePlanFreeCasts(
      ai,
      [{ slot: 0, destX: 2, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }],
      { protectedSlots: new Set([15]), exitSet: new Set(), allowBandSnap: false, allowBandMagnet: false, allowMoveToCast: false },
    );
    expect(upLowMor.actions[0].kind).toBe(DirectKind.Wait);
  });

  it('Round 9 Phase B0 Reachable 0-Threat Target-Locked Swap steps an idle Supply onto a 0-threat tile to claim +12 EXP #24 on exact target', () => {
    const { ai } = makeFixture();
    ai.learn = new Uint8Array(36 * 19).fill(99);
    ai.learn[24 * 19 + 0] = 1; // Fighter knows #24 (+8 EXP)
    ai.learn[24 * 19 + 18] = 1; // Supply knows #24 (+12 EXP)
    ai.learn[25 * 19 + 18] = 10;

    // s0: scratched ally at (2,3) at 88% HP (mild scratch >= 78%)
    const o0 = makeOfficer(30, 1000, 80, 80, 80, 0);
    o0.hp = Math.floor(maxHp(o0) * 0.88);
    ai.officers[0] = o0;
    // s1: Fighter proposing #24 on s0 from (2,2)
    ai.officers[1] = makeOfficer(30, maxHp(makeOfficer(30, 100, 80, 80, 80, 0)), 80, 80, 80, 0);
    // s2: Wait-ing Supply at (5,3) — out of in-place 3x3 range of s0@(2,3), but can step to (3,3) safely (0-threat)!
    ai.officers[2] = makeOfficer(30, maxHp(makeOfficer(30, 100, 50, 85, 70, 18)), 50, 85, 70, 18);

    ai.units[0] = { ...ai.units[0], slot: 0, officer: 0, status: Status.Field, x: 2, y: 3, mp: 40, morale: 100, flags: 0 };
    ai.units[1] = { ...ai.units[1], slot: 1, officer: 1, status: Status.Field, x: 2, y: 2, mp: 40, morale: 100, flags: 0 };
    ai.units[2] = { ...ai.units[2], slot: 2, officer: 2, status: Status.Field, x: 5, y: 3, mp: 40, morale: 100, flags: 0 };
    // Keep enemy far away at (15,10) so (3,3) is strictly 0-threat
    ai.units[15].x = 15;
    ai.units[15].y = 10;
    ai.units[16].status = Status.Absent;
    ai.units[17].status = Status.Absent;
    rebuildUnitMap(ai);

    const res = upgradePlanFreeCasts(
      ai,
      [
        { slot: 0, destX: 2, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
        { slot: 1, destX: 2, destY: 2, kind: DirectKind.Tactic, id: 24, target: 0, text: '지원#24 → s0' },
        { slot: 2, destX: 5, destY: 3, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      ],
      {
        protectedSlots: new Set(),
        exitSet: new Set(),
        allowBandSnap: false,
        allowBandMagnet: false,
        allowMoveToCast: false,
        allowReorder: true,
      },
    );
    const supAct = res.actions.find((a) => a.slot === 2)!;
    const fgtAct = res.actions.find((a) => a.slot === 1)!;
    // Supply stepped safely into 3x3 of s0@(2,3) and locked onto s0 with #24 (+12 EXP, 0 dropped heals!)
    expect(supAct.kind).toBe(DirectKind.Tactic);
    expect(supAct.id).toBe(24);
    expect(supAct.target).toBe(0);
    expect(Math.max(Math.abs(supAct.destX - 2), Math.abs(supAct.destY - 3))).toBeLessThanOrEqual(1);
    // Fighter was cleanly freed from stealing the mild heal!
    expect(fgtAct.kind).toBe(DirectKind.Wait);
  });
});







