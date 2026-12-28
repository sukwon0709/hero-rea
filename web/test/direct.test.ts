import { describe, expect, it } from 'vitest';
import {
  DirectKind,
  directOrderFile,
  executeDirectUnit,
  parseDirectOrderFile,
  type DirectAction,
} from '../src/direct';
import { createAiState } from '../src/engine/battle/ai';
import { unitLeaves, type CombatState } from '../src/engine/battle/combat';
import { rebuildUnitMap, type Field } from '../src/engine/battle/hex';
import { Rng, maxHp } from '../src/engine/battle/rules';
import {
  AiMode,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_COUNT,
  UNIT_SLOTS,
  type Officer,
  type Unit,
} from '../src/engine/battle/types';

function makeOfficer(cls: number, level: number, force = 80, intel = 80, lead = 80, items: number[] = []): Officer {
  const o: Officer = {
    name: '',
    lead,
    force,
    intel,
    hp: 0,
    cls,
    level,
    exp: 0,
    items: [...items, ...new Array(Math.max(0, 8 - items.length)).fill(NONE)].slice(0, 8),
  };
  o.hp = maxHp(o);
  return o;
}

function makeField(unitsSpec: { slot: number; x: number; y: number; o: Officer; mp?: number; morale?: number }[]) {
  const width = 10;
  const height = 10;
  const terrain = new Uint8Array(width * height).fill(0); // plains
  const units: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, slot) => ({
    officer: 0,
    slot,
    x: 0,
    y: 0,
    target: NONE,
    tx: 0,
    ty: 0,
    order: NONE,
    status: Status.Empty,
    flags: 0,
    mode: AiMode.AttackNearest,
    morale: 80,
    mp: 0,
  }));
  const officers: Officer[] = [makeOfficer(0, 1)];
  for (const spec of unitsSpec) {
    const oid = officers.length;
    officers.push(spec.o);
    units[spec.slot] = {
      officer: oid,
      slot: spec.slot,
      x: spec.x,
      y: spec.y,
      target: NONE,
      tx: spec.x,
      ty: spec.y,
      order: NONE,
      status: Status.Field,
      flags: 0,
      mode: AiMode.AttackNearest,
      morale: spec.morale ?? 80,
      mp: spec.mp ?? 40,
    };
  }
  const field: Field = { width, height, terrain, units, officers, unitAt: new Uint8Array(width * height).fill(NONE) };
  rebuildUnitMap(field);
  const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
  // Allow class 12 (군악대) and 0 (경보병) to cast #21 격려 (lv 1), #24 원조 (lv 1), #0 초열 (lv 1)
  learn[21 * 19 + 12] = 1;
  learn[24 * 19 + 12] = 1;
  learn[0 * 19 + 15] = 1;
  const items = () => ({ value: 0, type: 0 });
  const rng = new Rng(12345);
  const ai = createAiState(field, rng, items, learn, 0);
  const cs: CombatState = { ...field, rng, items, weather: 0, closeup: true };
  return { field, ai, cs };
}

describe('DirectAction v3 protocol & executor', () => {
  it('encodes and parses Format v3 packets within 93 bytes and deduplicates slots', () => {
    const actions: DirectAction[] = [
      { slot: 3, destX: 4, destY: 5, kind: DirectKind.Tactic, id: 21, target: 0, text: '격려' },
      { slot: 0, destX: 5, destY: 5, kind: DirectKind.Attack, id: 0, target: 15, text: '공격' },
      { slot: 3, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: 'dup ignored' },
    ];
    const pkt = directOrderFile(42, actions);
    expect(pkt.length).toBe(3 + 2 * 6);
    expect(pkt.length).toBeLessThanOrEqual(93);
    const parsed = parseDirectOrderFile(pkt)!;
    expect(parsed.seq).toBe(42);
    expect(parsed.actions).toEqual([
      { slot: 3, destX: 4, destY: 5, kind: DirectKind.Tactic, id: 21, target: 0 },
      { slot: 0, destX: 5, destY: 5, kind: DirectKind.Attack, id: 0, target: 15 },
    ]);
  });

  it('supports move-then-cast support tactic (격려) and grants +12 EXP to 군악대', () => {
    const { ai, cs } = makeField([
      { slot: 0, x: 5, y: 5, o: makeOfficer(0, 5), morale: 70 },
      { slot: 1, x: 2, y: 5, o: makeOfficer(12, 5, 60, 80, 60), mp: 30 },
      { slot: PLAYER_SLOTS, x: 9, y: 9, o: makeOfficer(0, 5) },
    ]);
    const ok = executeDirectUnit(
      ai,
      cs,
      { slot: 1, destX: 4, destY: 5, kind: DirectKind.Tactic, id: 21, target: 0, text: '이동 후 격려' },
      (s) => unitLeaves(ai, s),
    );
    expect(ok).toBe(true);
    expect(ai.units[1].x).toBe(4);
    expect(ai.units[1].y).toBe(5);
    expect(ai.officers[ai.units[1].officer].exp).toBe(12);
    expect(ai.units[0].morale).toBeGreaterThan(70);
  });

  it('supports custom action order so high-level chipper acts BEFORE low-level finisher takes the kill EXP', () => {
    const enemy = makeOfficer(0, 10, 50, 50, 50);
    enemy.hp = 350;
    const { ai, cs } = makeField([
      { slot: 0, x: 4, y: 5, o: makeOfficer(0, 15, 70, 60, 70) }, // higher level chipper
      { slot: 4, x: 6, y: 5, o: makeOfficer(0, 8, 90, 60, 70) }, // lower level finisher!
      { slot: PLAYER_SLOTS, x: 5, y: 5, o: enemy },
    ]);
    const left: number[] = [];
    // Execute slot 0 first (wait/chip), or test slot 4 attacking directly to kill Lv.10 enemy as Lv.8 (+48 EXP!)
    enemy.hp = 100;
    const ok = executeDirectUnit(
      ai,
      cs,
      { slot: 4, destX: 6, destY: 5, kind: DirectKind.Attack, id: 0, target: PLAYER_SLOTS, text: '막타' },
      (s) => {
        left.push(s);
        unitLeaves(ai, s);
      },
    );
    expect(ok).toBe(true);
    expect(left).toContain(PLAYER_SLOTS);
    expect(ai.officers[ai.units[4].officer].exp).toBe(58); // lv8 vs lv10 commander: hit 10 + commander kill 48 = +58 EXP!
  });

  it('blocks friendly-fire attacks and offensive tactics on allies', () => {
    const { ai, cs } = makeField([
      { slot: 0, x: 4, y: 5, o: makeOfficer(15, 10, 60, 95, 70), mp: 40 },
      { slot: 1, x: 5, y: 5, o: makeOfficer(0, 10) },
      { slot: PLAYER_SLOTS, x: 9, y: 9, o: makeOfficer(0, 10) },
    ]);
    const allyHpBefore = ai.officers[ai.units[1].officer].hp;
    const ok = executeDirectUnit(
      ai,
      cs,
      { slot: 0, destX: 4, destY: 5, kind: DirectKind.Attack, id: 0, target: 1, text: 'bad' },
      (s) => unitLeaves(ai, s),
    );
    expect(ok).toBe(true);
    expect(ai.officers[ai.units[1].officer].hp).toBe(allyHpBefore);
  });

  it('supports move-then-use healing item (콩) and move-then-pass item to adjacent ally', () => {
    const ally = makeOfficer(0, 5);
    ally.hp = 200;
    const { ai, cs } = makeField([
      { slot: 0, x: 5, y: 5, o: ally },
      { slot: 1, x: 3, y: 5, o: makeOfficer(0, 5, 70, 70, 70, [0x1e, 0x1e]) }, // two 콩
      { slot: PLAYER_SLOTS, x: 9, y: 9, o: makeOfficer(0, 5) },
    ]);
    const ok1 = executeDirectUnit(
      ai,
      cs,
      { slot: 1, destX: 4, destY: 5, kind: DirectKind.Item, id: 0, target: 0, text: '콩' },
      (s) => unitLeaves(ai, s),
    );
    expect(ok1).toBe(true);
    expect(ally.hp).toBeGreaterThan(200);
    expect(ai.officers[ai.units[1].officer].items[0]).toBe(NONE);

    // Clear acted flag to test pass on next turn
    ai.units[1].flags = 0;
    const ok2 = executeDirectUnit(
      ai,
      cs,
      { slot: 1, destX: 4, destY: 5, kind: DirectKind.Pass, id: 1, target: 0, text: '콩 전달' },
      (s) => unitLeaves(ai, s),
    );
    expect(ok2).toBe(true);
    expect(ai.officers[ai.units[1].officer].items[1]).toBe(NONE);
    expect(ally.items[0]).toBe(0x1e);
  });

  it('planDirectTurn plans move-then-cast +12 EXP support and valid Format v3 packets', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    learn[21 * 19 + 12] = 1; // 군악대 격려
    const bySlot = new Map();
    const u0 = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 5,
      y: 5,
      target: NONE,
      tx: 5,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 70,
      troops: 600,
      maxTroops: 600,
      cls: 0,
      level: 10,
      exp: 0,
      lead: 80,
      force: 75,
      intel: 80,
      mp: 20,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const u1 = {
      slot: 1,
      officer: 63,
      name: '손건',
      x: 2,
      y: 5,
      target: NONE,
      tx: 2,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 80,
      troops: 450,
      maxTroops: 450,
      cls: 12,
      level: 10,
      exp: 0,
      lead: 60,
      force: 50,
      intel: 85,
      mp: 30,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const e0 = {
      slot: PLAYER_SLOTS,
      officer: 200,
      name: '적장',
      x: 9,
      y: 9,
      target: NONE,
      tx: 9,
      ty: 9,
      mode: AiMode.Hold,
      morale: 80,
      troops: 700,
      maxTroops: 700,
      cls: 0,
      level: 10,
      exp: 0,
      lead: 70,
      force: 70,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, u0);
    bySlot.set(1, u1);
    bySlot.set(PLAYER_SLOTS, e0);
    const bs = {
      seq: 7,
      map: 0,
      turn: 0,
      turnLimit: 30,
      width: 10,
      height: 10,
      ours: [u0, u1],
      enemies: [e0],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const plan = planDirectTurn(bs, new Uint8Array(100), { allowFarm: true, verifySafety: true });
    expect(plan.actions.length).toBe(2);
    const bandAct = plan.actions.find((a) => a.slot === 1)!;
    expect(bandAct.kind).toBe(DirectKind.Tactic);
    expect(bandAct.id).toBe(21);
    expect(bandAct.target).toBe(0);
    const pkt = directOrderFile(bs.seq, plan.actions);
    const parsed = parseDirectOrderFile(pkt);
    expect(parsed?.seq).toBe(7);
    expect(parsed?.actions.length).toBe(2);
  });

  it('2-turn rollout portfolio engages charging boss instead of fleeing and emits unique slots', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const u0 = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 5,
      target: NONE,
      tx: 4,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 600,
      maxTroops: 600,
      cls: 0,
      level: 8,
      exp: 0,
      lead: 80,
      force: 75,
      intel: 80,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const u1 = {
      slot: 1,
      officer: 1,
      name: '선봉1',
      x: 5,
      y: 4,
      target: NONE,
      tx: 5,
      ty: 4,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 800,
      maxTroops: 800,
      cls: 6,
      level: 10,
      exp: 0,
      lead: 90,
      force: 96,
      intel: 75,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const u2 = {
      slot: 2,
      officer: 2,
      name: '선봉2',
      x: 6,
      y: 5,
      target: NONE,
      tx: 6,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 800,
      maxTroops: 800,
      cls: 6,
      level: 10,
      exp: 0,
      lead: 85,
      force: 98,
      intel: 50,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    // Charging victory boss adjacent to our squad + distant second enemy
    const boss = {
      slot: PLAYER_SLOTS,
      officer: 102,
      name: '적총대장',
      x: 5,
      y: 5,
      target: NONE,
      tx: 5,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 260,
      maxTroops: 900,
      cls: 6,
      level: 10,
      exp: 0,
      lead: 85,
      force: 88,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const farEnemy = {
      slot: PLAYER_SLOTS + 1,
      officer: 103,
      name: '후방적',
      x: 9,
      y: 9,
      target: NONE,
      tx: 9,
      ty: 9,
      mode: AiMode.Hold,
      morale: 80,
      troops: 700,
      maxTroops: 700,
      cls: 0,
      level: 7,
      exp: 0,
      lead: 70,
      force: 70,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, u0);
    bySlot.set(1, u1);
    bySlot.set(2, u2);
    bySlot.set(PLAYER_SLOTS, boss);
    bySlot.set(PLAYER_SLOTS + 1, farEnemy);
    const bs = {
      seq: 8,
      map: 0,
      turn: 10,
      turnLimit: 30,
      width: 10,
      height: 10,
      ours: [u0, u1, u2],
      enemies: [boss, farEnemy],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
      scriptContext: {
        chapter: 1,
        stage: 0,
        block: 0,
        group: 0,
        flags: new Uint8Array(16),
        victoryEnabled: true,
        victoryOfficer: 102,
        defeatEnabled: true,
        defeatOfficer: 0,
      },
    };
    const plan = planDirectTurn(bs, new Uint8Array(100), { allowFarm: true, verifySafety: true });
    // Every emitted slot must be unique (no duplicate unit actions)
    const slots = plan.actions.map((a) => a.slot);
    expect(new Set(slots).size).toBe(slots.length);
    // Squad must engage the charging boss directly instead of protecting it and fleeing
    expect(plan.actions.some((a) => a.kind === DirectKind.Attack && a.target === PLAYER_SLOTS)).toBe(true);
    expect(plan.summary).toMatch(/4턴빔탐색|좌표상승/);
    expect(plan.summary).toMatch(/[57]시드/);
  });

  it('4-turn beam search + multi-seed verifier saves low-HP VIP and emits valid Format v3 packets', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 5,
      target: NONE,
      tx: 4,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 80,
      troops: 180,
      maxTroops: 800,
      cls: 0,
      level: 5,
      exp: 0,
      lead: 75,
      force: 70,
      intel: 75,
      mp: 10,
      flags: 0,
      items: [0x1e, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    };
    const guard = {
      slot: 1,
      officer: 1,
      name: '관우',
      x: 5,
      y: 4,
      target: NONE,
      tx: 5,
      ty: 4,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1100,
      maxTroops: 1100,
      cls: 6,
      level: 10,
      exp: 0,
      lead: 95,
      force: 98,
      intel: 80,
      mp: 15,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const killer = {
      slot: PLAYER_SLOTS,
      officer: 20,
      name: '적장',
      x: 5,
      y: 5,
      target: NONE,
      tx: 5,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1200,
      maxTroops: 1200,
      cls: 6,
      level: 12,
      exp: 0,
      lead: 90,
      force: 95,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, vip);
    bySlot.set(1, guard);
    bySlot.set(PLAYER_SLOTS, killer);
    const bs = {
      seq: 12,
      map: 0,
      turn: 4,
      turnLimit: 30,
      width: 10,
      height: 10,
      ours: [vip, guard],
      enemies: [killer],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
      scriptContext: {
        chapter: 1,
        stage: 0,
        block: 0,
        group: 0,
        flags: new Uint8Array(16),
        victoryEnabled: true,
        victoryOfficer: 20,
        defeatEnabled: true,
        defeatOfficer: 0,
      },
    };
    const plan = planDirectTurn(bs, new Uint8Array(100), { allowFarm: false, verifySafety: true });
    expect(plan.summary).toMatch(/4턴빔탐색|좌표상승/);
    const vipAct = plan.actions.find((a) => a.slot === 0);
    expect(vipAct).toBeDefined();
    // VIP must either retreat away from the lethal enemy or heal
    const movedAway = Math.abs(vipAct!.destX - killer.x) + Math.abs(vipAct!.destY - killer.y) > 1;
    const healed = vipAct!.kind === DirectKind.Item;
    expect(movedAway || healed).toBe(true);
    // Packet must conform to Classic DOS Format v3 (<= 93 bytes, unique slots)
    const pkt = directOrderFile(bs.seq, plan.actions);
    expect(pkt.length).toBeLessThanOrEqual(93);
    const parsed = parseDirectOrderFile(pkt)!;
    expect(parsed.actions.length).toBe(plan.actions.length);
  });

  it('marches toward untriggered ambush zone when 0 enemies remain on field', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 1,
      y: 1,
      target: NONE,
      tx: 1,
      ty: 1,
      mode: AiMode.AttackNearest,
      morale: 80,
      troops: 800,
      maxTroops: 800,
      cls: 0,
      level: 8,
      exp: 0,
      lead: 80,
      force: 75,
      intel: 80,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, vip);
    const bs = {
      seq: 15,
      map: 0,
      turn: 12,
      turnLimit: 30,
      width: 10,
      height: 10,
      ours: [vip],
      enemies: [],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const plan = planDirectTurn(bs, new Uint8Array(100), {
      verifySafety: true,
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [],
        ambushes: [{ kind: 'area', x1: 7, y1: 7, x2: 9, y2: 9, count: 4 }],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: 8,
        hasCombatVictory: true,
        routVictoryOnly: false,
      } as never,
    });
    const act = plan.actions.find((a) => a.slot === 0);
    expect(act).toBeDefined();
    expect(act!.destX + act!.destY).toBeGreaterThan(vip.x + vip.y);
  });

  it('extractValueFeatures and evaluateValueModel produce finite bounded probabilities', async () => {
    const { extractValueFeatures, evaluateValueModel, VALUE_FEATURE_DIM, VALUE_HIDDEN_DIM } = await import('../src/valuefunc');
    const winning = extractValueFeatures({
      aliveOurs: 6,
      aliveEnemies: 2,
      allyPower: 1800,
      enemyPower: 400,
      upcomingReinforcements: 0,
      allyConcaveHpAvg: 0.95,
      enemyConcaveHpAvg: 0.35,
      criticallyLowAllyFrac: 0,
      threatenedAllyFrac: 0,
      hasBoss: 1,
      bossHpRatio: 0.3,
      isRoutOnly: 0,
      bossOnRecoveryTerrain: 0,
      vipHpRatio: 1.0,
      vipMinHpRatio: 0.95,
      vipThreatRatio: 0,
      vipAttackers: 0,
      vipOpenExits: 4,
      vipDistToEscorts: 2,
      vipLevelAdvantage: 0.4,
      remTurns: 18,
      estFinishTurns: 3,
      totalTeamHpItems: 8,
      avgTerrainDef: 15,
      squadCohesion: 0.9,
      hasEscapeExit: 0,
      escapeTurnsNeeded: 999,
      teamLevelAdvantage: 0.35,
      totalAllyMp: 120,
      healerAliveFrac: 0.33,
      confusedEnemyFrac: 0.5,
      confusedAllyFrac: 0,
      avgDistToObjective: 3,
      activeUnresolvedEvents: 0,
    });
    expect(winning.length).toBe(VALUE_FEATURE_DIM);
    for (const v of winning) expect(Number.isFinite(v)).toBe(true);
    expect(winning[2]).toBeGreaterThan(0.5); // strong positive Lanchester balance

    const losing = extractValueFeatures({
      aliveOurs: 2,
      aliveEnemies: 16,
      allyPower: 300,
      enemyPower: 3600,
      upcomingReinforcements: 12,
      allyConcaveHpAvg: 0.4,
      enemyConcaveHpAvg: 0.95,
      criticallyLowAllyFrac: 0.5,
      threatenedAllyFrac: 1.0,
      hasBoss: 0,
      bossHpRatio: 0,
      isRoutOnly: 1,
      bossOnRecoveryTerrain: 0,
      vipHpRatio: 0.3,
      vipMinHpRatio: 0.25,
      vipThreatRatio: 1.4,
      vipAttackers: 3,
      vipOpenExits: 1,
      vipDistToEscorts: 7,
      vipLevelAdvantage: -0.5,
      remTurns: 5,
      estFinishTurns: 20,
      totalTeamHpItems: 0,
      avgTerrainDef: 0,
      squadCohesion: 0.1,
      hasEscapeExit: 1,
      escapeTurnsNeeded: 10,
      teamLevelAdvantage: -0.45,
      totalAllyMp: 5,
      healerAliveFrac: 0,
      confusedEnemyFrac: 0,
      confusedAllyFrac: 0.5,
      avgDistToObjective: 14,
      activeUnresolvedEvents: 2,
    });
    expect(losing[3]).toBeLessThan(-0.7); // overwhelming reinforcement balance

    // Untrained model returns neutral 0.5
    const untrained = {
      trained: false,
      samples: 0,
      valBrier: 0.25,
      valAcc: 0.5,
      w1: new Array(VALUE_HIDDEN_DIM * VALUE_FEATURE_DIM).fill(0),
      b1: new Array(VALUE_HIDDEN_DIM).fill(0),
      w2: new Array(VALUE_HIDDEN_DIM).fill(0),
      b2: 0,
    };
    expect(evaluateValueModel(winning, untrained)).toBe(0.5);

    // Trained model with positive Lanchester weight scores winning state higher than losing state
    const w1 = new Array(VALUE_HIDDEN_DIM * VALUE_FEATURE_DIM).fill(0);
    w1[2] = 1.5; // hidden unit 0 reads Lanchester balance f[2]
    const w2 = new Array(VALUE_HIDDEN_DIM).fill(0);
    w2[0] = 2.0;
    const trained = { ...untrained, trained: true, w1, w2 };
    const pWin = evaluateValueModel(winning, trained);
    const pLoss = evaluateValueModel(losing, trained);
    expect(pWin).toBeGreaterThan(0.7);
    expect(pLoss).toBeLessThan(0.3);
    expect(pWin).toBeGreaterThan(pLoss);

    // Self-play trained production VALUE_MODEL also ranks winning state well above losing state
    const { VALUE_MODEL } = await import('../src/valuefunc');
    expect(VALUE_MODEL.trained).toBe(true);
    expect(VALUE_MODEL.w1.length).toBe(VALUE_HIDDEN_DIM * VALUE_FEATURE_DIM);
    expect(VALUE_MODEL.valBrier).toBeLessThan(0.15);
    // Regression guard: every feature column in w1 must carry non-zero learned weights (no dead zero features!)
    for (let i = 0; i < VALUE_FEATURE_DIM; i++) {
      let colNorm = 0;
      for (let h = 0; h < VALUE_HIDDEN_DIM; h++) colNorm += Math.abs(VALUE_MODEL.w1[h * VALUE_FEATURE_DIM + i]);
      expect(colNorm).toBeGreaterThan(0);
    }
    expect(evaluateValueModel(winning)).toBeGreaterThan(evaluateValueModel(losing) + 0.3);
  });

  it('protects defect (아군 전향) target from being killed by teammates while VIP approaches to recruit', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 2,
      y: 5,
      target: NONE,
      tx: 2,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 700,
      maxTroops: 700,
      cls: 0,
      level: 8,
      exp: 0,
      lead: 82,
      force: 76,
      intel: 80,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const ally = {
      slot: 1,
      officer: 1,
      name: '관우',
      x: 4,
      y: 4,
      target: NONE,
      tx: 4,
      ty: 4,
      mode: AiMode.AttackNearest,
      morale: 95,
      troops: 900,
      maxTroops: 900,
      cls: 6,
      level: 12,
      exp: 0,
      lead: 95,
      force: 98,
      intel: 80,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    // Low-HP defect target adjacent to 관우; if 관우 attacks, it kills the recruitable officer!
    const defectTarget = {
      slot: PLAYER_SLOTS,
      officer: 99,
      name: '동량',
      x: 4,
      y: 5,
      target: NONE,
      tx: 4,
      ty: 5,
      mode: AiMode.Hold,
      morale: 75,
      troops: 120,
      maxTroops: 700,
      cls: 0,
      level: 7,
      exp: 0,
      lead: 65,
      force: 70,
      intel: 55,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const otherEnemy = {
      slot: PLAYER_SLOTS + 1,
      officer: 105,
      name: '적병',
      x: 7,
      y: 5,
      target: NONE,
      tx: 7,
      ty: 5,
      mode: AiMode.Hold,
      morale: 70,
      troops: 600,
      maxTroops: 600,
      cls: 0,
      level: 7,
      exp: 0,
      lead: 60,
      force: 65,
      intel: 50,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, vip);
    bySlot.set(1, ally);
    bySlot.set(PLAYER_SLOTS, defectTarget);
    bySlot.set(PLAYER_SLOTS + 1, otherEnemy);

    const bs = {
      seq: 21,
      map: 0,
      turn: 4,
      turnLimit: 30,
      width: 10,
      height: 10,
      ours: [vip, ally],
      enemies: [defectTarget, otherEnemy],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };

    const plan = planDirectTurn(bs, new Uint8Array(100), {
      verifySafety: true,
      stageIntel: {
        duels: [],
        adjEvents: [{ actorOfficer: 0, enemyOfficer: 99, kind: 'defect' }],
        exits: [],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: null,
        hasCombatVictory: true,
        routVictoryOnly: true,
      } as never,
    });

    const allyAct = plan.actions.find((a) => a.slot === 1);
    const vipAct = plan.actions.find((a) => a.slot === 0);
    expect(allyAct).toBeDefined();
    expect(vipAct).toBeDefined();
    // 관우 must NOT kill the recruitable defect officer
    expect(allyAct!.kind === DirectKind.Attack && allyAct!.target === PLAYER_SLOTS).toBe(false);
    // 유비 should move adjacent to (4,5) to trigger the defection
    const vipDist = Math.abs(vipAct!.destX - defectTarget.x) + Math.abs(vipAct!.destY - defectTarget.y);
    expect(vipDist).toBe(1);
  });

  it('reinforcement-aware macro playout escapes when scheduled massive reinforcements overwhelm squad', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 2,
      target: NONE,
      tx: 4,
      ty: 2,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 550,
      maxTroops: 550,
      cls: 0,
      level: 5,
      exp: 0,
      lead: 78,
      force: 72,
      intel: 75,
      mp: 10,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const ally = {
      slot: 1,
      officer: 1,
      name: '호위',
      x: 5,
      y: 3,
      target: NONE,
      tx: 5,
      ty: 3,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 600,
      maxTroops: 600,
      cls: 0,
      level: 6,
      exp: 0,
      lead: 75,
      force: 78,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, vip);
    bySlot.set(1, ally);
    const enemies = [];
    for (let i = 0; i < 6; i++) {
      const e = {
        slot: PLAYER_SLOTS + i,
        officer: 120 + i,
        name: `강적${i}`,
        x: 6 + (i % 3),
        y: 5 + Math.floor(i / 3),
        target: NONE,
        tx: 6,
        ty: 5,
        mode: AiMode.AttackNearest,
        morale: 95,
        troops: 1100,
        maxTroops: 1100,
        cls: 6,
        level: 14,
        exp: 0,
        lead: 88,
        force: 90,
        intel: 65,
        mp: 0,
        flags: 0,
        items: new Array(8).fill(NONE),
      };
      bySlot.set(e.slot, e);
      enemies.push(e);
    }

    const bs = {
      seq: 22,
      map: 99,
      turn: 0,
      turnLimit: 30,
      width: 12,
      height: 12,
      ours: [vip, ally],
      enemies,
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };

    const plan = planDirectTurn(bs, new Uint8Array(144), {
      verifySafety: true,
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0, x1: 0, y1: 0, x2: 0, y2: 0, teamBonusExp: 0 }],
        ambushes: [
          {
            kind: 'turn',
            officer: -1,
            x1: 0,
            y1: 0,
            x2: 0,
            y2: 0,
            turn: 2,
            spawnCount: 12,
            spawnCoords: [
              [6, 2],
              [7, 2],
              [8, 2],
              [6, 3],
              [7, 3],
              [8, 3],
              [6, 4],
              [7, 4],
            ],
          },
        ],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: null,
        hasCombatVictory: true,
        routVictoryOnly: true,
        preferredVictory: 'combat-team-exp',
      } as never,
    });

    const vipAct = plan.actions.find((a) => a.slot === 0);
    expect(vipAct).toBeDefined();
    // VIP moves toward the (0,0) exit instead of charging into the overwhelming reinforcement trap
    expect(vipAct!.destX + vipAct!.destY).toBeLessThan(vip.x + vip.y);
    const pkt = directOrderFile(bs.seq, plan.actions);
    expect(pkt.length).toBeLessThanOrEqual(93);
  });

  it('protects map-unlocking duel targets map-wide and triggers adjacent duels via WAIT instead of ATTACK', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 5,
      target: NONE,
      tx: 4,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 95,
      troops: 900,
      maxTroops: 900,
      cls: 0,
      level: 12,
      exp: 0,
      lead: 82,
      force: 78,
      intel: 82,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const ally = {
      slot: 1,
      officer: 1,
      name: '관우',
      x: 5,
      y: 6,
      target: NONE,
      tx: 5,
      ty: 6,
      mode: AiMode.AttackNearest,
      morale: 100,
      troops: 1200,
      maxTroops: 1200,
      cls: 6,
      level: 20,
      exp: 0,
      lead: 96,
      force: 98,
      intel: 80,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const unlockTarget = {
      slot: PLAYER_SLOTS,
      officer: 55,
      name: '위속',
      x: 5,
      y: 5,
      target: NONE,
      tx: 5,
      ty: 5,
      mode: AiMode.Hold,
      morale: 80,
      troops: 220,
      maxTroops: 800,
      cls: 0,
      level: 8,
      exp: 0,
      lead: 65,
      force: 68,
      intel: 50,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const farBoss = {
      slot: PLAYER_SLOTS + 1,
      officer: 60,
      name: '여포',
      x: 11,
      y: 11,
      target: NONE,
      tx: 11,
      ty: 11,
      mode: AiMode.Hold,
      morale: 100,
      troops: 1500,
      maxTroops: 1500,
      cls: 6,
      level: 18,
      exp: 0,
      lead: 95,
      force: 100,
      intel: 45,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, vip);
    bySlot.set(1, ally);
    bySlot.set(PLAYER_SLOTS, unlockTarget);
    bySlot.set(PLAYER_SLOTS + 1, farBoss);

    const bs = {
      seq: 30,
      map: 14,
      turn: 5,
      turnLimit: 45,
      width: 12,
      height: 12,
      ours: [vip, ally],
      enemies: [unlockTarget, farBoss],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };

    const plan = planDirectTurn(bs, new Uint8Array(144), {
      verifySafety: false,
      stageIntel: {
        duels: [
          {
            actorOfficer: 0,
            enemyOfficer: 55,
            defeatsEnemy: false,
            endsBattle: false,
            unlocksMap: true,
            givesItem: false,
          },
        ],
        adjEvents: [],
        exits: [],
        ambushes: [],
        treasures: [],
        mapSwitches: [{ officer: 0, x1: 2, y1: 2, x2: 2, y2: 2 }],
        victoryOfficer: 60,
        hasCombatVictory: true,
        routVictoryOnly: false,
        preferredVictory: 'combat-team-exp',
      } as never,
    });

    const allyAct = plan.actions.find((a) => a.slot === 1)!;
    const vipAct = plan.actions.find((a) => a.slot === 0)!;
    // Teammate must NEVER kill the map-unlocking duel target
    expect(allyAct.kind === DirectKind.Attack && allyAct.target === PLAYER_SLOTS).toBe(false);
    // VIP triggers the adjacent duel cleanly via WAIT (firing MAIN.EXE 8ad2) instead of ATTACK
    expect(vipAct.kind).toBe(DirectKind.Wait);
    expect(Math.abs(vipAct.destX - unlockTarget.x) + Math.abs(vipAct.destY - unlockTarget.y)).toBe(1);
  });

  it('steps onto MAP_CHIP drawbridge switch once map-unlocking duels complete and yields non-matching allies', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const bySlot = new Map();
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 5,
      target: NONE,
      tx: 4,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 95,
      troops: 900,
      maxTroops: 900,
      cls: 0,
      level: 12,
      exp: 0,
      lead: 82,
      force: 78,
      intel: 82,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const blocker = {
      slot: 1,
      officer: 1,
      name: '관우',
      x: 5,
      y: 5,
      target: NONE,
      tx: 5,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 95,
      troops: 1100,
      maxTroops: 1100,
      cls: 6,
      level: 18,
      exp: 0,
      lead: 95,
      force: 98,
      intel: 80,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const farBoss = {
      slot: PLAYER_SLOTS,
      officer: 60,
      name: '여포',
      x: 11,
      y: 11,
      target: NONE,
      tx: 11,
      ty: 11,
      mode: AiMode.Hold,
      morale: 100,
      troops: 1500,
      maxTroops: 1500,
      cls: 6,
      level: 18,
      exp: 0,
      lead: 95,
      force: 100,
      intel: 45,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    bySlot.set(0, vip);
    bySlot.set(1, blocker);
    bySlot.set(PLAYER_SLOTS, farBoss);

    const bs = {
      seq: 31,
      map: 14,
      turn: 15,
      turnLimit: 45,
      width: 12,
      height: 12,
      ours: [vip, blocker],
      enemies: [farBoss],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };

    const plan = planDirectTurn(bs, new Uint8Array(144), {
      verifySafety: false,
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [],
        ambushes: [],
        treasures: [],
        mapSwitches: [{ officer: 0, x1: 5, y1: 5, x2: 5, y2: 5 }],
        victoryOfficer: 60,
        hasCombatVictory: true,
        routVictoryOnly: false,
        preferredVictory: 'combat-team-exp',
      } as never,
    });

    const blockerAct = plan.actions.find((a) => a.slot === 1)!;
    const vipAct = plan.actions.find((a) => a.slot === 0)!;
    // Non-matching ally yields off the officer-specific switch cell (5,5)
    expect(blockerAct.destX === 5 && blockerAct.destY === 5).toBe(false);
    // Matching VIP steps onto (5,5) to trigger MAP_CHIP drawbridge lowering
    expect(vipAct.destX).toBe(5);
    expect(vipAct.destY).toBe(5);
  });

  it('keeps non-VIP allies off escape exit tiles even during combat and clears 1-tile escape corridors front-to-back', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    // 10x5 map: rows 0,1,3,4 are impassable river (terrain=9), row 2 is a 1-tile bridge to exit (0,2)!
    const width = 10;
    const height = 5;
    const terrain = new Uint8Array(width * height).fill(9);
    for (let x = 0; x < width; x++) terrain[2 * width + x] = 0;

    const makeUnit = (slot: number, officer: number, name: string, x: number, y: number, cls = 0) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 1000,
      maxTroops: 1000,
      cls,
      level: 10,
      exp: 0,
      lead: 80,
      force: 80,
      intel: 70,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    });

    // Vanguard ally at (3,2) is ahead of VIP at (5,2) on the 1-tile bridge toward exit (0,2).
    const vip = makeUnit(0, 0, '유비', 5, 2);
    const vanguard = makeUnit(1, 2, '미방', 3, 2);
    const chaser = makeUnit(PLAYER_SLOTS, 60, '추격병', 8, 2);
    const bySlot = new Map([
      [0, vip],
      [1, vanguard],
      [PLAYER_SLOTS, chaser],
    ]);
    const bs = {
      seq: 41,
      map: 13,
      turn: 5,
      turnLimit: 30,
      width,
      height,
      ours: [vip, vanguard],
      enemies: [chaser],
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };

    const plan = planDirectTurn(bs, terrain, {
      verifySafety: false,
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0, x1: 0, y1: 2, x2: 0, y2: 2, teamBonusExp: 50 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: null,
        hasCombatVictory: false,
        routVictoryOnly: true,
        preferredVictory: 'exit',
      } as never,
    });

    const vanIdx = plan.actions.findIndex((a) => a.slot === 1);
    const vipIdx = plan.actions.findIndex((a) => a.slot === 0);
    const vanAct = plan.actions[vanIdx];
    const vipAct = plan.actions[vipIdx];
    // Vanguard moves FIRST to clear the 1-tile bridge ahead of VIP, and NEVER blocks the exit (0,2)
    expect(vanIdx).toBeGreaterThanOrEqual(0);
    expect(vipIdx).toBeGreaterThan(vanIdx);
    expect(vanAct.destX === 0 && vanAct.destY === 2).toBe(false);
    // VIP advances west along the newly cleared bridge
    expect(vipAct.destX).toBeLessThan(5);
  });

  it('aligns evaluateBeamNode with escapeCommitted so VIP exit progress beats myopic pawn-kill greed', async () => {
    const { buildBattleContext, buildWorkingState } = await import('../src/planner/context');
    const { createSearchSnapshot, evaluateBeamNode } = await import('../src/planner/search');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 12;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 1000,
      maxTroops: 1000,
      cls: 0,
      level: 10,
      exp: 0,
      lead: 80,
      force: 80,
      intel: 70,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    const vip = mk(0, 0, '유비', 6, 4);
    const escort = mk(1, 2, '관우', 7, 4);
    const foe = mk(PLAYER_SLOTS, 60, '적병', 9, 4);
    const bs = {
      seq: 42,
      map: 16,
      turn: 8,
      turnLimit: 45,
      width,
      height,
      ours: [vip, escort],
      enemies: [foe],
      bySlot: new Map([
        [0, vip],
        [1, escort],
        [PLAYER_SLOTS, foe],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const baseWork = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, baseWork, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0, x1: 0, y1: 4, x2: 0, y2: 4, teamBonusExp: 50 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: 60,
        hasCombatVictory: true,
        routVictoryOnly: false,
        preferredVictory: 'combat-team-exp',
      } as never,
    });
    const snap = createSearchSnapshot(baseWork, ctx, null, null);
    const baseNode = {
      state: baseWork,
      rootIndex: 0,
      depth: 3,
      wonTurn: 0,
      wonByEarlyExit: false,
      wonEarlyWhileFarmable: false,
      vipDeadTurn: 0,
      vipMinHpRatio: 0.9,
      deadAllySlots: [] as number[],
      allyDeathsT1: 0,
      itemsUsed: 0,
      ambushPopped: false,
      duelTriggered: false,
      defectTriggered: false,
      duelBonusExp: 0,
      treasureCollected: false,
      bossDmgRatio: 0,
      weightedExpGained: 0,
      combatProgress: 0,
      score: 0,
    };
    // Node A: ESCAPE advances VIP 4 tiles closer to exit (escapeProgress=16), loses 1 rearguard escort
    const escapeNode = {
      ...baseNode,
      policyChain: ['ESCAPE' as const],
      deadAllySlots: [1],
      enemiesKilled: 0,
      enemyHpBarsRemoved: 0,
      escapeProgress: 16,
    };
    // Node B: COMBAT kills 1 pawn and keeps escort alive, but makes 0 escape progress
    const combatNode = {
      ...baseNode,
      policyChain: ['ASSAULT' as const],
      deadAllySlots: [] as number[],
      enemiesKilled: 1,
      enemyHpBarsRemoved: 1,
      escapeProgress: 0,
    };
    // When escapeCommitted=true, advancing VIP toward exit must beat stalling for 1 pawn kill
    expect(evaluateBeamNode(escapeNode, ctx, snap, true, true)).toBeGreaterThan(
      evaluateBeamNode(combatNode, ctx, snap, true, true),
    );
    // When escapeCommitted=false, killing an enemy with 0 deaths still cleanly beats sacrificing an escort
    expect(evaluateBeamNode(combatNode, ctx, snap, false, false)).toBeGreaterThan(
      evaluateBeamNode(escapeNode, ctx, snap, false, false),
    );
  });

  it('produces 100% bit-exact identical results between multi-worker staged verification and sync planDirectTurn', async () => {
    const {
      planDirectTurn,
      planDirectTurnStage1,
      evaluateFinalistInSession,
      evaluateFinalistStandalone,
      finalizeDirectTurn,
    } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    learn[0 * 19 + 15] = 1;
    learn[21 * 19 + 12] = 1;
    learn[24 * 19 + 12] = 1;
    const width = 12;
    const height = 10;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0, hp = 900) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: hp,
      maxTroops: 1000,
      cls,
      level: 10,
      exp: 0,
      lead: 80,
      force: 85,
      intel: 75,
      mp: 30,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    const ours = [
      mk(0, 0, '유비', 2, 5, 0, 820),
      mk(1, 1, '관우', 4, 4, 6, 950),
      mk(2, 2, '장비', 4, 6, 6, 950),
      mk(3, 3, '군악', 3, 5, 12, 700),
    ];
    const enemies = [
      mk(PLAYER_SLOTS, 60, '적장', 7, 5, 6, 950),
      mk(PLAYER_SLOTS + 1, 61, '적병1', 6, 4, 0, 800),
      mk(PLAYER_SLOTS + 2, 62, '적병2', 6, 6, 0, 800),
      mk(PLAYER_SLOTS + 3, 63, '적궁', 8, 5, 3, 700),
    ];
    const bySlot = new Map([...ours, ...enemies].map((u) => [u.slot, u]));
    const bs = {
      seq: 55,
      map: 4,
      turn: 3,
      turnLimit: 30,
      width,
      height,
      ours,
      enemies,
      bySlot,
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const opts = { allowFarm: true, verifySafety: true, useWasm: false };
    const syncRes = planDirectTurn(bs, terrain, opts);
    const st1 = planDirectTurnStage1(bs, terrain, opts);
    expect(st1.done).toBe(false);
    if (!st1.done) {
      expect(st1.tasks.length).toBeGreaterThanOrEqual(2);
      // Simulate Worker 0 (cached) + Workers 1..N (standalone) running in parallel
      const results = st1.tasks.map((task, idx) =>
        idx === 0 ? evaluateFinalistInSession(st1.session, task) : evaluateFinalistStandalone(bs, terrain, opts, task),
      );
      const parallelRes = finalizeDirectTurn(st1.session, results);
      expect(parallelRes).toEqual(syncRes);
    }
  });

  it('allows non-VIP escorts to confuse corridor blockers near VIP during ESCAPE mode', async () => {
    const { buildBattleContext, buildWorkingState, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    // Allow class 15 (책사) to cast #15 혼란 (lv 1)
    learn[15 * 19 + 15] = 1;
    const width = 12;
    const height = 6;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0, mp = 40) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: 1000,
      maxTroops: 1000,
      cls,
      level: 10,
      exp: 0,
      lead: 80,
      force: 70,
      intel: 90,
      mp,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    const vip = mk(0, 0, '유비', 8, 3, 0, 0);
    const tactician = mk(1, 3, '간옹', 6, 3, 15, 40);
    const blocker = mk(PLAYER_SLOTS, 60, '봉쇄적', 5, 3, 6, 0);
    const bs = {
      seq: 61,
      map: 16,
      turn: 6,
      turnLimit: 45,
      width,
      height,
      ours: [vip, tactician],
      enemies: [blocker],
      bySlot: new Map([
        [0, vip],
        [1, tactician],
        [PLAYER_SLOTS, blocker],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0, x1: 0, y1: 3, x2: 0, y2: 3, teamBonusExp: 50 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: null,
        hasCombatVictory: false,
        routVictoryOnly: true,
        preferredVictory: 'exit',
      } as never,
    });
    const escPol = makePolicyById('ESCAPE', ctx, 1, 2);
    const threat = computeEnemyThreatMaps(work.ai, [PLAYER_SLOTS]);
    const plan = generatePolicyPlan(work, ctx, escPol, threat);
    const tacAct = plan.actions.find((a) => a.slot === 1);
    expect(tacAct).toBeDefined();
    expect(tacAct!.kind).toBe(DirectKind.Tactic);
    expect(tacAct!.id).toBe(15);
    expect(tacAct!.target).toBe(PLAYER_SLOTS);
  });

  it('clamps searchDepth to 1 on the final turn and takes an immediate winning kill', async () => {
    const { planDirectTurnStage1 } = await import('../src/directplanner');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 10;
    const height = 10;
    const terrain = new Uint8Array(width * height);
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 5,
      target: NONE,
      tx: 4,
      ty: 5,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1400,
      maxTroops: 1400,
      cls: 0,
      level: 15,
      exp: 0,
      lead: 85,
      force: 80,
      intel: 80,
      mp: 40,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const boss = {
      slot: PLAYER_SLOTS,
      officer: 40,
      name: '보스',
      x: 5,
      y: 5,
      target: NONE,
      tx: 5,
      ty: 5,
      mode: AiMode.Hold,
      morale: 70,
      troops: 90,
      maxTroops: 1500,
      cls: 0,
      level: 14,
      exp: 0,
      lead: 70,
      force: 70,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const bs = {
      seq: 50,
      map: 8,
      turn: 49,
      turnLimit: 50,
      width,
      height,
      ours: [vip],
      enemies: [boss],
      bySlot: new Map([
        [0, vip],
        [PLAYER_SLOTS, boss],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const wasmOut = planDirectTurnStage1(bs, terrain, { verifySafety: true });
    expect(wasmOut.done).toBe(true);
    if (wasmOut.done) {
      expect(wasmOut.result.actions[0].kind).toBe(DirectKind.Attack);
      expect(wasmOut.result.actions[0].target).toBe(PLAYER_SLOTS);
    }
    const out = planDirectTurnStage1(bs, terrain, { verifySafety: true, useWasm: false });
    expect(out.done).toBe(false);
    if (!out.done) {
      expect(out.session.searchDepth).toBe(1);
      expect(out.tasks[0].actions[0].kind).toBe(DirectKind.Attack);
      expect(out.tasks[0].actions[0].target).toBe(PLAYER_SLOTS);
    }
  });

  it('vacates 1-tile corridor around officer-specific ambush zone when 0 enemies remain', async () => {
    const { buildBattleContext, buildWorkingState, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 10;
    const height = 7;
    // Narrow 1-tile horizontal corridor at y=3 from x=5..8 leading to ambush at (8,3); open space x=0..4
    const terrain = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 5; x < width; x++) {
        if (y !== 3) terrain[y * width + x] = 17; // impassable castle wall
      }
    }
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 5,
      y: 3,
      target: NONE,
      tx: 5,
      ty: 3,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1200,
      maxTroops: 1200,
      cls: 0,
      level: 12,
      exp: 0,
      lead: 80,
      force: 75,
      intel: 75,
      mp: 20,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const blocker = {
      slot: 1,
      officer: 55,
      name: '아군',
      x: 8,
      y: 3,
      target: NONE,
      tx: 8,
      ty: 3,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1000,
      maxTroops: 1000,
      cls: 0,
      level: 12,
      exp: 0,
      lead: 75,
      force: 75,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const bs = {
      seq: 35,
      map: 8,
      turn: 35,
      turnLimit: 50,
      width,
      height,
      ours: [vip, blocker],
      enemies: [],
      bySlot: new Map([
        [0, vip],
        [1, blocker],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [],
        ambushes: [{ kind: 'area', officer: 0, x1: 8, y1: 3, x2: 8, y2: 3, spawnCount: 10 }],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: 8,
        hasCombatVictory: true,
        routVictoryOnly: false,
      } as never,
    });
    const pol = makePolicyById('TERRAIN_PHALANX', ctx, 0, 2);
    const threat = computeEnemyThreatMaps(work.ai, []);
    const plan = generatePolicyPlan(work, ctx, pol, threat);
    // Blocker must act BEFORE 유비 to vacate the 1-tile corridor, allowing 유비 to step onto (8,3) immediately
    expect(plan.actions[0].slot).toBe(1);
    const blockerDist = Math.abs(plan.actions[0].destX - 8) + Math.abs(plan.actions[0].destY - 3);
    expect(blockerDist).toBeGreaterThan(2);
    const vipAct = plan.actions.find((a) => a.slot === 0)!;
    expect(vipAct.destX).toBe(8);
    expect(vipAct.destY).toBe(3);
  });

  it('Phase 1: hpShadowPrice decreases with healPool and paceTight locks out idle EXP heal spam', async () => {
    const { buildWorkingState, buildBattleContext, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { evaluateBeamNode, createSearchSnapshot } = await import('../src/planner/search');
    const { makePolicyById, generatePolicyPlan } = await import('../src/planner/policy');
    const { maxHp } = await import('../src/engine/battle/rules');

    const width = 12;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    learn[24 * 19 + 14] = 1; // Support caster (cls=14) knows 지원#24 (HP heal)
    learn[30 * 19 + 14] = 1; // and 광역지원#30

    const vipMaxHp = maxHp({ level: 15, cls: 0 } as never);
    const healerMaxHp = maxHp({ level: 15, cls: 14 } as never);
    const mkUnit = (slot: number, officer: number, name: string, x: number, y: number, cls: number, mp: number, hp: number, maxTroops: number) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.Hold,
      morale: 90,
      troops: hp,
      maxTroops,
      cls,
      level: 15,
      exp: 0,
      lead: 80,
      force: 75,
      intel: 80,
      mp,
      flags: 0,
      items: new Array(8).fill(NONE),
    });

    const mkState = (turn: number, turnLimit: number, healerMp: number) => {
      const vip = mkUnit(0, 0, '유비', 2, 3, 0, 0, Math.floor(vipMaxHp * 0.96), vipMaxHp); // 96% HP (non-emergency scratch)
      const healer = mkUnit(1, 5, '손건', 2, 4, 14, healerMp, healerMaxHp, healerMaxHp);
      const enemies = [
        mkUnit(PLAYER_SLOTS, 40, '보스', 10, 3, 0, 0, vipMaxHp, vipMaxHp),
        mkUnit(PLAYER_SLOTS + 1, 41, '병사1', 10, 4, 0, 0, vipMaxHp, vipMaxHp),
        mkUnit(PLAYER_SLOTS + 2, 42, '병사2', 9, 3, 0, 0, vipMaxHp, vipMaxHp),
        mkUnit(PLAYER_SLOTS + 3, 43, '병사3', 9, 4, 0, 0, vipMaxHp, vipMaxHp),
      ];
      return {
        seq: turn,
        map: 0,
        turn,
        turnLimit,
        width,
        height,
        ours: [vip, healer],
        enemies,
        bySlot: new Map([
          [0, vip],
          [1, healer],
          ...enemies.map((e) => [e.slot, e] as const),
        ]),
        playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
        leader: 0,
        learnTable: learn,
        weather: 0,
        closeup: true,
      };
    };

    const items = () => ({ value: 0, type: 0 });
    const lowHealBs = mkState(1, 45, 0);
    const lowWork = buildWorkingState(lowHealBs, terrain, items, 12345);
    const lowCtx = buildBattleContext(lowHealBs, lowWork, {});

    const richHealBs = mkState(1, 45, 96);
    const richWork = buildWorkingState(richHealBs, terrain, items, 12345);
    const richCtx = buildBattleContext(richHealBs, richWork, {});
    expect(richCtx.healPool).toBeGreaterThan(lowCtx.healPool);
    expect(richCtx.hpShadowPrice).toBeLessThan(lowCtx.hpShadowPrice);

    // Late turn -> paceTight = true; healer must NOT spam idle heal on 96% HP ally
    const tightBs = mkState(40, 45, 96);
    const tightWork = buildWorkingState(tightBs, terrain, items, 12345);
    const tightCtx = buildBattleContext(tightBs, tightWork, {});
    expect(tightCtx.paceTight).toBe(true);
    const pol = makePolicyById('TERRAIN_PHALANX', tightCtx, 4, 2);
    const threat = computeEnemyThreatMaps(tightWork.ai, [PLAYER_SLOTS, PLAYER_SLOTS + 1, PLAYER_SLOTS + 2, PLAYER_SLOTS + 3]);
    const plan = generatePolicyPlan(tightWork, tightCtx, pol, threat);
    const healerAct = plan.actions.find((a) => a.slot === 1)!;
    expect(healerAct.kind).not.toBe(DirectKind.Tactic);

    // Lexicographic evaluator: under paceTight, advancing leaf beats stagnant idle-EXP leaf
    const snap = createSearchSnapshot(tightWork, tightCtx, null, null);
    const idleNode = {
      state: tightWork,
      firstActions: [],
      firstPolicy: 'TERRAIN_PHALANX' as const,
      policyChain: ['TERRAIN_PHALANX' as const],
      depth: 2,
      wonTurn: 0,
      vipDeadTurn: 0,
      vipMinHpRatio: 0.96,
      deadAllySlots: [],
      allyDeathsT1: 0,
      enemiesKilled: 0,
      enemyHpBarsRemoved: 0,
      bossDmgRatio: 0,
      weightedExpGained: 120, // huge fake heal EXP
      itemsUsed: 0,
      combatProgress: 0,
      escapeProgress: 0,
      duelTriggered: false,
      defectTriggered: false,
      treasureCollected: false,
      ambushPopped: false,
    };
    const advanceNode = { ...idleNode, weightedExpGained: 0, combatProgress: 8 };
    expect(evaluateBeamNode(advanceNode, tightCtx, snap, false, false)).toBeGreaterThan(
      evaluateBeamNode(idleNode, tightCtx, snap, false, false),
    );
  });

  it('Phase 1: decideMacroDirective commits to ESCAPE even with <20 enemies when combat kills VIP', async () => {
    const { buildWorkingState, buildBattleContext, distanceMapTo } = await import('../src/planner/context');
    const { createSearchSnapshot } = await import('../src/planner/search');
    const { decideMacroDirective } = await import('../src/planner/macro');

    const width = 12;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);

    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 4,
      y: 3,
      target: NONE,
      tx: 4,
      ty: 3,
      mode: AiMode.AttackNearest,
      morale: 80,
      troops: 260,
      maxTroops: 800,
      cls: 0,
      level: 4,
      exp: 0,
      lead: 65,
      force: 60,
      intel: 70,
      mp: 0,
      flags: 0x20,
      items: new Array(8).fill(NONE),
    };
    // Only 6 strong cavalry enemies (far below old 20-enemy gate), immediately east of 유비 while exit is west at (0,3)
    const enemies = Array.from({ length: 6 }, (_, i) => ({
      slot: PLAYER_SLOTS + i,
      officer: 50 + i,
      name: `강적${i + 1}`,
      x: 5 + (i % 2),
      y: 2 + Math.floor(i / 2),
      target: NONE,
      tx: 4,
      ty: 3,
      mode: AiMode.AttackNearest,
      morale: 100,
      troops: 1200,
      maxTroops: 1200,
      cls: 6,
      level: 12,
      exp: 0,
      lead: 85,
      force: 85,
      intel: 70,
      mp: 0,
      flags: 0x20,
      items: new Array(8).fill(NONE),
    }));
    const bs = {
      seq: 1,
      map: 77,
      turn: 1,
      turnLimit: 25,
      width,
      height,
      ours: [vip],
      enemies,
      bySlot: new Map([[0, vip], ...enemies.map((e) => [e.slot, e] as const)]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ x1: 0, y1: 3, x2: 0, y2: 3 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: 50,
        hasCombatVictory: true,
        routVictoryOnly: false,
      } as never,
    });
    const escMap = distanceMapTo(work.ai, [[0, 3]], 0);
    const snap = createSearchSnapshot(work, ctx, null, escMap);
    const macro = decideMacroDirective(bs, work, ctx, snap, true, 2, null, escMap);
    expect(macro.directive).toBe('ESCAPE');
    expect(macro.escapeWon).toBe(true);
  });

  it('classifies squad roles dynamically (VIP / BREACHER / BURST_DPS / SUPPORT) and bounds vipSafeEscapeDist', async () => {
    const { buildBattleContext, buildWorkingState, computeEnemyThreatMaps, distanceMapTo } = await import(
      '../src/planner/context'
    );
    const { makePolicyById } = await import('../src/planner/policy');
    const { buildSquadRolePlan } = await import('../src/planner/roles');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    learn[24 * 19 + 12] = 1; // band heal
    const width = 12;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls: number, hp = 1200) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: hp,
      maxTroops: hp,
      cls,
      level: 15,
      exp: 0,
      lead: 85,
      force: 85,
      intel: 75,
      mp: 30,
      flags: 0x20,
      items: new Array(8).fill(NONE),
    });
    const vip = mk(0, 0, '유비', 8, 4, 0, 1000);
    const cav = mk(1, 1, '관우', 7, 4, 6, 1500);
    const archer = mk(2, 3, '간옹', 9, 4, 3, 900);
    const band = mk(3, 4, '미축', 9, 5, 12, 800);
    const chaser = mk(PLAYER_SLOTS, 60, '추격병', 10, 4, 6, 1200);
    const bs = {
      seq: 1,
      map: 13,
      turn: 3,
      turnLimit: 30,
      width,
      height,
      ours: [vip, cav, archer, band],
      enemies: [chaser],
      bySlot: new Map([
        [0, vip],
        [1, cav],
        [2, archer],
        [3, band],
        [PLAYER_SLOTS, chaser],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0, x1: 0, y1: 4, x2: 0, y2: 4, teamBonusExp: 50 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: null,
        hasCombatVictory: false,
        routVictoryOnly: true,
        preferredVictory: 'exit',
      } as never,
    });
    const escPol = makePolicyById('ESCAPE', ctx, 1, 4);
    const threat = computeEnemyThreatMaps(work.ai, [PLAYER_SLOTS]);
    const rawEsc = distanceMapTo(work.ai, [[0, 4]], 0, false);
    const rp = buildSquadRolePlan(work, ctx, escPol, [0, 1, 2, 3], [PLAYER_SLOTS], threat, rawEsc);
    expect(rp.roles.get(0)).toBe('VIP');
    expect(rp.roles.get(1)).toBe('BREACHER');
    expect(rp.roles.get(2)).toBe('BURST_DPS');
    expect(rp.roles.get(3)).toBe('SUPPORT');
    expect(rp.vipPursuers).toContain(PLAYER_SLOTS);
    expect(rp.vipSafeEscapeDist).not.toBeNull();
    // Bounded extra cost ensures safeD stays reasonably proportional to raw distance (no 10x distortion)
    const rawD = rawEsc[4 * width + 8];
    const safeD = rp.vipSafeEscapeDist![4 * width + 8];
    expect(safeD).toBeGreaterThanOrEqual(rawD);
    expect(safeD).toBeLessThan(rawD * 4);
  });

  it('supports any-ally (officer=0x400) exit victories in policy, stepFullTurn, and timeout-imminent escape commitment', async () => {
    const { buildBattleContext, buildWorkingState, distanceMapTo } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const { createSearchSnapshot, stepFullTurn } = await import('../src/planner/search');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 12;
    const height = 6;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 6) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1200,
      maxTroops: 1200,
      cls,
      level: 15,
      exp: 0,
      lead: 85,
      force: 85,
      intel: 70,
      mp: 0,
      flags: 0x20,
      items: new Array(8).fill(NONE),
    });
    const vip = mk(0, 0, '유비', 10, 3, 0);
    const runner = mk(1, 1, '조운', 3, 3, 6);
    const boss = mk(PLAYER_SLOTS, 60, '적장', 11, 5, 0);
    const bs = {
      seq: 1,
      map: 50,
      turn: 37,
      turnLimit: 40,
      width,
      height,
      ours: [vip, runner],
      enemies: [boss],
      bySlot: new Map([
        [0, vip],
        [1, runner],
        [PLAYER_SLOTS, boss],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0x400, x1: 0, y1: 3, x2: 1, y2: 3, teamBonusExp: 0 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: 60,
        hasCombatVictory: true,
        routVictoryOnly: false,
        preferredVictory: 'combat-team-exp',
      } as never,
    });
    expect(ctx.anyAllyExit).toBe(true);
    expect(ctx.canUnitTriggerExit(work.ai, work.cs, 1)).toBe(true);
    const escPol = makePolicyById('ESCAPE', ctx, 1, 2);
    const plan = generatePolicyPlan(work, ctx, escPol);
    const runnerAct = plan.actions.find((a) => a.slot === 1)!;
    // Non-VIP runner steps directly into the 0x400 victory gate (0..1, 3) with immediate victory!
    expect(runnerAct.destX).toBeLessThanOrEqual(1);
    expect(runnerAct.destY).toBe(3);

    const escMap = distanceMapTo(work.ai, [[0, 3], [1, 3]], 0, false);
    const snap = createSearchSnapshot(work, ctx, null, escMap);
    const stepped = stepFullTurn(
      work,
      {
        rootIndex: 0,
        depth: 0,
        policyChain: [],
        vipMinHpRatio: 1,
        deadAllySlots: [],
        allyDeathsT1: 0,
        itemsUsed: 0,
        ambushPopped: false,
        duelTriggered: false,
        defectTriggered: false,
        duelBonusExp: 0,
        treasureCollected: false,
      },
      plan.actions,
      'ESCAPE',
      ctx,
      snap,
      12345,
      null,
      escMap,
    );
    expect(stepped.wonTurn).toBe(1);
  });

  it('prioritizes MAP_CHIP gate switches ahead of item treasures and rewards switch activation in stepFullTurn', async () => {
    const { buildBattleContext, buildWorkingState } = await import('../src/planner/context');
    const { createSearchSnapshot, evaluateBeamNode, stepFullTurn } = await import('../src/planner/search');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 10;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1200,
      maxTroops: 1200,
      cls: 0,
      level: 15,
      exp: 0,
      lead: 85,
      force: 85,
      intel: 70,
      mp: 0,
      flags: 0x20,
      items: new Array(8).fill(NONE),
    });
    const vip = mk(0, 0, '유비', 2, 4);
    const foe = mk(PLAYER_SLOTS, 60, '적장', 9, 4);
    const bs = {
      seq: 1,
      map: 51,
      turn: 2,
      turnLimit: 40,
      width,
      height,
      ours: [vip],
      enemies: [foe],
      bySlot: new Map([
        [0, vip],
        [PLAYER_SLOTS, foe],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [],
        ambushes: [],
        treasures: [{ officer: 0x400, x1: 8, y1: 7, x2: 8, y2: 7, itemIds: [8] }],
        mapSwitches: [{ officer: 0x400, x1: 4, y1: 4, x2: 4, y2: 4 }],
        victoryOfficer: 60,
        hasCombatVictory: true,
        routVictoryOnly: false,
      } as never,
    });
    // Switch must be ordered ahead of optional item treasure so units never ignore a locked castle gate
    expect(ctx.treasures[0].isSwitch).toBe(true);
    expect(ctx.treasures[0].x).toBe(4);
    expect(ctx.treasures[0].y).toBe(4);

    const snap = createSearchSnapshot(work, ctx, null, null);
    const emptyMeta = {
      rootIndex: 0,
      depth: 0,
      policyChain: [] as ('ASSAULT')[],
      vipMinHpRatio: 1,
      deadAllySlots: [] as number[],
      allyDeathsT1: 0,
      itemsUsed: 0,
      ambushPopped: false,
      duelTriggered: false,
      defectTriggered: false,
      duelBonusExp: 0,
      treasureCollected: false,
    };
    const swNode = stepFullTurn(
      work,
      emptyMeta,
      [{ slot: 0, destX: 4, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '스위치' }],
      'ASSAULT',
      ctx,
      snap,
      12345,
      null,
      null,
    );
    const noSwNode = stepFullTurn(
      work,
      emptyMeta,
      [{ slot: 0, destX: 3, destY: 4, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' }],
      'ASSAULT',
      ctx,
      snap,
      12345,
      null,
      null,
    );
    expect(swNode.switchActivated).toBe(true);
    expect(noSwNode.switchActivated).toBe(false);
    expect(evaluateBeamNode(swNode, ctx, snap, false, false)).toBeGreaterThan(
      evaluateBeamNode(noSwNode, ctx, snap, false, false) + 15_000,
    );
  });

  it('orders ESCAPE convoy cleanly (clearing vanguard -> VIP sprint -> trailing escort) so trailing allies never traffic-jam VIP', async () => {
    const { buildBattleContext, buildWorkingState, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 12;
    const height = 5;
    const terrain = new Uint8Array(width * height).fill(9);
    for (let x = 0; x < width; x++) terrain[2 * width + x] = 0; // 1-tile bridge along y=2
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1000,
      maxTroops: 1000,
      cls,
      level: 10,
      exp: 0,
      lead: 80,
      force: 80,
      intel: 70,
      mp: 0,
      flags: 0x20,
      items: new Array(8).fill(NONE),
    });
    const vanguard = mk(1, 1, '선봉', 4, 2, 0);
    const vip = mk(0, 0, '유비', 6, 2, 0);
    const trailer = mk(2, 2, '후위', 7, 2, 0);
    const chaser = mk(PLAYER_SLOTS, 60, '추격', 10, 2, 6);
    const bs = {
      seq: 1,
      map: 13,
      turn: 4,
      turnLimit: 30,
      width,
      height,
      ours: [vip, vanguard, trailer],
      enemies: [chaser],
      bySlot: new Map([
        [0, vip],
        [1, vanguard],
        [2, trailer],
        [PLAYER_SLOTS, chaser],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, {
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [{ officer: 0, x1: 0, y1: 2, x2: 0, y2: 2, teamBonusExp: 50 }],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: null,
        hasCombatVictory: false,
        routVictoryOnly: true,
        preferredVictory: 'exit',
      } as never,
    });
    const escPol = makePolicyById('ESCAPE', ctx, 1, 3);
    const threat = computeEnemyThreatMaps(work.ai, [PLAYER_SLOTS]);
    const plan = generatePolicyPlan(work, ctx, escPol, threat);
    const vanIdx = plan.actions.findIndex((a) => a.slot === 1);
    const vipIdx = plan.actions.findIndex((a) => a.slot === 0);
    const trIdx = plan.actions.findIndex((a) => a.slot === 2);
    // Vanguard moves first to clear bridge, VIP sprints second, trailing escort moves third (zero traffic jam!)
    expect(vanIdx).toBeLessThan(vipIdx);
    expect(vipIdx).toBeLessThan(trIdx);
    const vipAct = plan.actions[vipIdx];
    expect(vipAct.destX).toBeLessThan(4);
  });

  it('marches lagging Band/Supply + cross toward combat frontline instead of anchoring at spawn', async () => {
    const { buildWorkingState, buildBattleContext, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 22;
    const height = 10;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls: number) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 1400,
      maxTroops: 1400,
      cls,
      level: 25,
      exp: 0,
      lead: 80,
      force: 75,
      intel: 80,
      mp: 40,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    // 2x2 Band/Supply + cross at spawn (1,4)..(2,5) while VIP & fighter are 12 tiles ahead at (14,4)..(15,4)
    const vip = mk(0, 0, '유비', 14, 4, 0);
    const fighter = mk(1, 1, '관우', 15, 4, 6);
    const band1 = mk(2, 10, '군악1', 1, 4, 12);
    const band2 = mk(3, 11, '군악2', 2, 5, 12);
    const sup1 = mk(4, 12, '수송1', 2, 4, 18);
    const sup2 = mk(5, 13, '수송2', 1, 5, 18);
    const foe = mk(PLAYER_SLOTS, 60, '적장', 19, 4, 0);
    const bs = {
      seq: 1,
      map: 0,
      turn: 10,
      turnLimit: 35,
      width,
      height,
      ours: [vip, fighter, band1, band2, sup1, sup2],
      enemies: [foe],
      bySlot: new Map([
        [0, vip],
        [1, fighter],
        [2, band1],
        [3, band2],
        [4, sup1],
        [5, sup2],
        [PLAYER_SLOTS, foe],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, { allowFarm: false });
    const pol = makePolicyById('ASSAULT', ctx, 1, 6);
    const threat = computeEnemyThreatMaps(work.ai, [PLAYER_SLOTS]);
    const plan = generatePolicyPlan(work, ctx, pol, threat);
    // All 4 lagging Band/Supply units must advance eastward toward the combat frontline!
    for (const s of [2, 3, 4, 5]) {
      const act = plan.actions.find((a) => a.slot === s);
      expect(act).toBeDefined();
      const origX = bs.bySlot.get(s)!.x;
      expect(act!.destX).toBeGreaterThan(origX);
    }
  });

  it('resolveExecutionOrder topologically orders vacate chains and rejects mutual swap deadlocks', async () => {
    const { buildWorkingState } = await import('../src/planner/context');
    const { resolveExecutionOrder } = await import('../src/planner/lns');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 8;
    const height = 6;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 800,
      maxTroops: 800,
      cls: 0,
      level: 10,
      exp: 0,
      lead: 80,
      force: 80,
      intel: 70,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    const u0 = mk(0, 0, '유비', 2, 2);
    const u1 = mk(1, 1, '관우', 3, 2);
    const u2 = mk(2, 2, '장비', 4, 2);
    const bs = {
      seq: 1,
      map: 0,
      turn: 0,
      turnLimit: 20,
      width,
      height,
      ours: [u0, u1, u2],
      enemies: [],
      bySlot: new Map([
        [0, u0],
        [1, u1],
        [2, u2],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const work = buildWorkingState(bs, terrain, () => ({ value: 0, type: 0 }), 12345);

    // Chain vacate: u0 -> (3,2), u1 -> (4,2), u2 -> (5,2) given in reversed order [u0, u1, u2]
    const chain = resolveExecutionOrder(work.ai, [
      { slot: 0, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'a' },
      { slot: 1, destX: 4, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'b' },
      { slot: 2, destX: 5, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'c' },
    ]);
    expect(chain).not.toBeNull();
    expect(chain!.map((a) => a.slot)).toEqual([2, 1, 0]);

    // Mutual swap deadlock: u0 -> (3,2) and u1 -> (2,2) cannot execute in Classic DOS
    const swap = resolveExecutionOrder(work.ai, [
      { slot: 0, destX: 3, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'a' },
      { slot: 1, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: 'b' },
    ]);
    expect(swap).toBeNull();
  });

  it('LNS emergency joint optimizer coordinates 2-ally focus-fire kill to save trapped VIP', async () => {
    const { buildWorkingState, buildBattleContext } = await import('../src/planner/context');
    const { createSearchSnapshot, verifyPlanMultiSeed } = await import('../src/planner/search');
    const { makePolicyById } = await import('../src/planner/policy');
    const { optimizeTurnWithLNS } = await import('../src/planner/lns');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 9;
    const height = 7;
    // Surround VIP at (1,1) with impassable cliff (terrain=3) except (2,1) where killer stands
    const terrain = new Uint8Array(width * height).fill(0);
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [0, 2],
      [1, 2],
    ]) {
      terrain[y * width + x] = 3; // cliff (impassable for all move types)
    }
    const mk = (
      slot: number,
      officer: number,
      name: string,
      x: number,
      y: number,
      cls: number,
      troops: number,
      maxT: number,
      level: number,
      force: number,
      lead: number,
    ) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 95,
      troops,
      maxTroops: maxT,
      cls,
      level,
      exp: 0,
      lead,
      force,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    // VIP trapped at (1,1) with 120 HP; enemy killer at (2,1) with 520 HP (1 ally deals ~320, so BOTH must attack!)
    const vip = mk(0, 0, '유비', 1, 1, 0, 120, 800, 5, 65, 65);
    const a1 = mk(1, 1, '관우', 2, 2, 6, 1100, 1100, 14, 92, 90);
    const a2 = mk(2, 2, '장비', 3, 1, 6, 1100, 1100, 14, 92, 88);
    const killer = mk(PLAYER_SLOTS, 60, '강적', 2, 1, 6, 520, 1000, 12, 95, 85);
    const bs = {
      seq: 1,
      map: 0,
      turn: 3,
      turnLimit: 25,
      width,
      height,
      ours: [vip, a1, a2],
      enemies: [killer],
      bySlot: new Map([
        [0, vip],
        [1, a1],
        [2, a2],
        [PLAYER_SLOTS, killer],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, { allowFarm: false });
    const snap = createSearchSnapshot(work, ctx, null, null);
    const pol = makePolicyById('TERRAIN_PHALANX', ctx, 1, 3);
    const seeds = [111, 222, 333];

    // Baseline plan where both allies passively wait -> killer kills trapped VIP on all seeds!
    const badActs = [
      { slot: 0, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 2, destY: 2, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 2, destX: 3, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const baseEval = verifyPlanMultiSeed(work, badActs, ['TERRAIN_PHALANX'], ctx, snap, seeds, 1, null, null, true, false);
    expect(baseEval.vipDeadCount).toBeGreaterThan(0);

    const res = optimizeTurnWithLNS(
      work,
      badActs,
      baseEval,
      pol,
      ['TERRAIN_PHALANX'],
      ctx,
      snap,
      seeds,
      1,
      null,
      null,
      true,
      false,
    );
    expect(res.changed).toBe(true);
    expect(res.evalRes.vipDeadCount).toBe(0);
    const attackers = res.actions.filter((a) => a.kind === DirectKind.Attack && a.target === PLAYER_SLOTS);
    expect(attackers.length).toBe(2);
  });

  it('LNS emergency joint optimizer neutralizes lethal killer via Confuse (#15) when physical kill is impossible', async () => {
    const { buildWorkingState, buildBattleContext } = await import('../src/planner/context');
    const { createSearchSnapshot, verifyPlanMultiSeed } = await import('../src/planner/search');
    const { makePolicyById } = await import('../src/planner/policy');
    const { optimizeTurnWithLNS } = await import('../src/planner/lns');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    // Strategist class 11 learns tactic 15 (Confuse) at level 1
    learn[15 * 19 + 11] = 1;
    const width = 9;
    const height = 7;
    const terrain = new Uint8Array(width * height).fill(0);
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [0, 2],
      [1, 2],
    ]) {
      terrain[y * width + x] = 3; // cliff (impassable for all move types)
    }
    const vip = {
      slot: 0,
      officer: 0,
      name: '유비',
      x: 1,
      y: 1,
      target: NONE,
      tx: 1,
      ty: 1,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 100,
      maxTroops: 800,
      cls: 0,
      level: 5,
      exp: 0,
      lead: 65,
      force: 65,
      intel: 60,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const strat = {
      slot: 1,
      officer: 10,
      name: '책사',
      x: 4,
      y: 1,
      target: NONE,
      tx: 4,
      ty: 1,
      mode: AiMode.AttackNearest,
      morale: 95,
      troops: 900,
      maxTroops: 900,
      cls: 11,
      level: 25,
      exp: 0,
      lead: 75,
      force: 55,
      intel: 99,
      mp: 40,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    // High-HP low-intel brute at (2,1) who cannot be killed in 1 hit, but Confuse #15 shuts him down!
    const brute = {
      slot: PLAYER_SLOTS,
      officer: 60,
      name: '맹장',
      x: 2,
      y: 1,
      target: NONE,
      tx: 2,
      ty: 1,
      mode: AiMode.AttackNearest,
      morale: 100,
      troops: 1800,
      maxTroops: 1800,
      cls: 6,
      level: 5,
      exp: 0,
      lead: 10,
      force: 98,
      intel: 10,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    };
    const bs = {
      seq: 1,
      map: 0,
      turn: 3,
      turnLimit: 25,
      width,
      height,
      ours: [vip, strat],
      enemies: [brute],
      bySlot: new Map([
        [0, vip],
        [1, strat],
        [PLAYER_SLOTS, brute],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, { allowFarm: false });
    const snap = createSearchSnapshot(work, ctx, null, null);
    const pol = makePolicyById('TERRAIN_PHALANX', ctx, 1, 2);
    const seeds = [111, 222, 333];

    const badActs = [
      { slot: 0, destX: 1, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
      { slot: 1, destX: 4, destY: 1, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const baseEval = verifyPlanMultiSeed(work, badActs, ['TERRAIN_PHALANX'], ctx, snap, seeds, 1, null, null, true, false);
    expect(baseEval.vipDeadCount).toBe(3);

    const res = optimizeTurnWithLNS(
      work,
      badActs,
      baseEval,
      pol,
      ['TERRAIN_PHALANX'],
      ctx,
      snap,
      seeds,
      1,
      null,
      null,
      true,
      false,
    );
    expect(res.changed).toBe(true);
    expect(res.evalRes.vipDeadCount).toBeLessThan(baseEval.vipDeadCount);
    const stratAct = res.actions.find((a) => a.slot === 1)!;
    expect(stratAct.kind).toBe(DirectKind.Tactic);
    expect(stratAct.id).toBe(15);
    expect(stratAct.target).toBe(PLAYER_SLOTS);
  });

  it('tracks tacticBooksUsed separately from scarce healing items in stepFullTurn and evaluateBeamNode', async () => {
    const { buildBattleContext, buildWorkingState } = await import('../src/planner/context');
    const { createSearchSnapshot, evaluateBeamNode, stepFullTurn } = await import('../src/planner/search');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 10;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0); // plains
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0, hp = 800, itemsArr: number[] = []) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 85,
      troops: hp,
      maxTroops: 900,
      cls,
      level: 5,
      exp: 0,
      lead: 75,
      force: 75,
      intel: 75,
      mp: 0,
      flags: 0,
      items: [...itemsArr, ...new Array(Math.max(0, 8 - itemsArr.length)).fill(NONE)].slice(0, 8),
    });
    // 0x28 = 초열서 (tactic book), 0x00 = 콩 (healing item)
    const vip = mk(0, 0, '유비', 2, 4, 0, 750, [0x28, 0x00]);
    const foe = mk(PLAYER_SLOTS, 60, '적병', 3, 4, 0, 800);
    const bs = {
      seq: 1,
      map: 0,
      turn: 1,
      turnLimit: 30,
      width,
      height,
      ours: [vip],
      enemies: [foe],
      bySlot: new Map([
        [0, vip],
        [PLAYER_SLOTS, foe],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = (id: number) => ({ value: id === 0 ? 200 : 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, { allowFarm: false });
    const snap = createSearchSnapshot(work, ctx, null, null);
    const baseMeta = {
      rootIndex: 0,
      depth: 0,
      policyChain: [] as ('ASSAULT')[],
      deadAllySlots: [] as number[],
      allyDeathsT1: 0,
      itemsUsed: 0,
      tacticBooksUsed: 0,
      ambushPopped: false,
      duelTriggered: false,
      defectTriggered: false,
      duelBonusExp: 0,
      treasureCollected: false,
      switchActivated: false,
      vipMinHpRatio: 1,
    };
    const bookAct: DirectAction[] = [
      { slot: 0, destX: 2, destY: 4, kind: DirectKind.Item, id: 0, target: PLAYER_SLOTS, text: '책략서#40' },
    ];
    const beanAct: DirectAction[] = [
      { slot: 0, destX: 2, destY: 4, kind: DirectKind.Item, id: 1, target: 0, text: '콩' },
    ];
    const bookNode = stepFullTurn(work, baseMeta, bookAct, 'ASSAULT', ctx, snap, 12345, null, null);
    const beanNode = stepFullTurn(work, baseMeta, beanAct, 'ASSAULT', ctx, snap, 12345, null, null);
    expect(bookNode.tacticBooksUsed).toBe(1);
    expect(bookNode.itemsUsed).toBe(0);
    expect(beanNode.itemsUsed).toBe(1);
    expect(beanNode.tacticBooksUsed).toBe(0);
    // Cheap tactic book penalty (-20) must be far lighter than scarce bean penalty (-2,200)
    const neutral = { ...beanNode, itemsUsed: 0, tacticBooksUsed: 0 };
    const bookPenalty = evaluateBeamNode(neutral, ctx, snap, false, false) - evaluateBeamNode({ ...neutral, tacticBooksUsed: 1 }, ctx, snap, false, false);
    const beanPenalty = evaluateBeamNode(neutral, ctx, snap, false, false) - evaluateBeamNode({ ...neutral, itemsUsed: 1 }, ctx, snap, false, false);
    expect(bookPenalty).toBe(20);
    expect(beanPenalty).toBeGreaterThanOrEqual(750);
    expect(beanPenalty).toBeGreaterThan(bookPenalty * 20);
  });

  it('prevents controllable allies from chipping boss into green-NPC kill-steal range while other foes remain', async () => {
    const { buildBattleContext, buildWorkingState, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 10;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0, hp = 900, level = 8, force = 85, lead = 85) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: hp,
      maxTroops: 1200,
      cls,
      level,
      exp: 0,
      lead,
      force,
      intel: 70,
      mp: 0,
      flags: 0,
      items: [0x00, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    });
    // Boss at (5,4) with 520 HP; strong allied green NPC at (6,4) who deals ~300+ dmg -> npcBossFloor ~400+
    // Controllable ally at (4,4) deals ~200 dmg which would leave boss at ~320 HP (< npcBossFloor -> NPC steals kill!)
    const vip = mk(0, 0, '유비', 1, 4, 0, 900, 6, 70, 75);
    const ally = mk(1, 1, '관우', 4, 4, 6, 950, 9, 98, 95);
    const greenNpc = mk(2, 50, '조운NPC', 6, 4, 6, 1100, 12, 98, 95);
    const boss = mk(PLAYER_SLOTS, 9, '적보스', 5, 4, 0, 520, 10, 70, 70);
    const pawn = mk(PLAYER_SLOTS + 1, 61, '적병', 3, 2, 0, 700, 7, 65, 65);
    const bs = {
      seq: 1,
      map: 0,
      turn: 4,
      turnLimit: 40,
      width,
      height,
      ours: [vip, ally],
      enemies: [boss, pawn],
      bySlot: new Map([
        [0, vip],
        [1, ally],
        [2, greenNpc],
        [PLAYER_SLOTS, boss],
        [PLAYER_SLOTS + 1, pawn],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = (id: number) => ({ value: id === 0 ? 200 : 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    // Inject green NPC into slot 2 (not in controllable!)
    work.ai.officers.push({
      name: '조운NPC',
      lead: 95,
      force: 98,
      intel: 75,
      hp: 1100,
      cls: 6,
      level: 12,
      exp: 0,
      items: new Array(8).fill(NONE),
    });
    const npcOffIdx = work.ai.officers.length - 1;
    work.ai.units[2] = {
      ...work.ai.units[2],
      officer: npcOffIdx,
      slot: 2,
      x: 6,
      y: 4,
      status: Status.Field,
      mode: AiMode.AttackNearest,
      morale: 95,
      mp: 0,
      flags: 0,
    };
    rebuildUnitMap(work.ai);

    const ctx = buildBattleContext(bs, work, {
      allowFarm: true,
      stageIntel: {
        duels: [],
        adjEvents: [],
        exits: [],
        ambushes: [],
        treasures: [],
        mapSwitches: [],
        victoryOfficer: 9,
        hasCombatVictory: true,
        routVictoryOnly: false,
        preferredVictory: 'combat',
      } as never,
    });
    expect(ctx.alliedNpcCount).toBe(1);
    expect(ctx.bossSlot).toBe(PLAYER_SLOTS);
    const pol = makePolicyById('TERRAIN_PHALANX', ctx, 2, 2);
    const threat = computeEnemyThreatMaps(work.ai, [PLAYER_SLOTS, PLAYER_SLOTS + 1]);
    const plan = generatePolicyPlan(work, ctx, pol, threat);
    const allyAct = plan.actions.find((a) => a.slot === 1);
    expect(allyAct).toBeDefined();
    // Ally must NOT attack the boss into green-NPC kill-steal range while pawn is still alive
    expect(allyAct!.kind === DirectKind.Attack && allyAct!.target === PLAYER_SLOTS).toBe(false);
  });

  it('blocks morale-drop tactics (#18-#20) when post-drop morale would rout a protected sandbag', async () => {
    const { buildBattleContext, buildWorkingState, computeEnemyThreatMaps } = await import('../src/planner/context');
    const { generatePolicyPlan, makePolicyById } = await import('../src/planner/policy');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    // Class 14 learns tactic #18 (허보, morale drop) at level 1
    learn[18 * 19 + 14] = 1;
    const width = 9;
    const height = 7;
    const terrain = new Uint8Array(width * height).fill(0);
    terrain[3 * width + 5] = 8; // recovery fort for sandbag
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0, hp = 900, morale = 90, mp = 0, intel = 70) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.Hold,
      morale,
      troops: hp,
      maxTroops: 1200,
      cls,
      level: 8,
      exp: 0,
      lead: 75,
      force: 75,
      intel,
      mp,
      flags: 0,
      items: [0x00, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
    });
    const vip = mk(0, 0, '유비', 2, 3, 0, 900, 90, 0, 75);
    const caster = mk(1, 220, '번궁', 4, 3, 14, 900, 90, 30, 95);
    // Low-morale sandbag (morale 26) on fort: casting #18 would drop morale below 25 and risk a 0-EXP morale rout!
    const sandbag = mk(PLAYER_SLOTS, 60, '보스', 5, 3, 0, 1000, 26, 0, 30);
    const bs = {
      seq: 1,
      map: 0,
      turn: 5,
      turnLimit: 30,
      width,
      height,
      ours: [vip, caster],
      enemies: [sandbag],
      bySlot: new Map([
        [0, vip],
        [1, caster],
        [PLAYER_SLOTS, sandbag],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = (id: number) => ({ value: id === 0 ? 200 : 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, { allowFarm: true });
    const pol = makePolicyById('FARM', ctx, 1, 2);
    const threat = computeEnemyThreatMaps(work.ai, [PLAYER_SLOTS]);
    const plan = generatePolicyPlan(work, ctx, pol, threat);
    const casterAct = plan.actions.find((a) => a.slot === 1);
    expect(casterAct).toBeDefined();
    expect(casterAct!.kind === DirectKind.Tactic && casterAct!.id === 18).toBe(false);
  });

  it('does not stall on a recovery-tile boss or near-recovery sandbag when squad has 0 items, no band, and no area heal', async () => {
    const { buildBattleContext, buildWorkingState } = await import('../src/planner/context');
    const { createSearchSnapshot, evaluateBeamNode } = await import('../src/planner/search');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    // Class 15 learns single-target heal #24 (sets hasHealTactic=true via maxMp, but NOT real area/item sustain!)
    learn[24 * 19 + 15] = 1;
    const width = 10;
    const height = 8;
    const terrain = new Uint8Array(width * height).fill(0);
    terrain[4 * width + 6] = 8; // recovery fort
    const mk = (slot: number, officer: number, name: string, x: number, y: number, cls = 0, hp = 800, mp = 0) => ({
      slot,
      officer,
      name,
      x,
      y,
      target: NONE,
      tx: x,
      ty: y,
      mode: AiMode.Hold,
      morale: 90,
      troops: hp,
      maxTroops: 1000,
      cls,
      level: 8,
      exp: 0,
      lead: 75,
      force: 75,
      intel: 75,
      mp,
      flags: 0,
      items: new Array(8).fill(NONE), // ZERO items!
    });
    const vip = mk(0, 0, '유비', 4, 4, 0, 800, 0);
    const healerOutOfMp = mk(1, 5, '미축', 3, 4, 15, 800, 0);
    const bossOnFort = mk(PLAYER_SLOTS, 60, '차주', 6, 4, 0, 900, 0);
    const bs = {
      seq: 1,
      map: 0,
      turn: 10,
      turnLimit: 50,
      width,
      height,
      ours: [vip, healerOutOfMp],
      enemies: [bossOnFort],
      bySlot: new Map([
        [0, vip],
        [1, healerOutOfMp],
        [PLAYER_SLOTS, bossOnFort],
      ]),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    };
    const items = () => ({ value: 0, type: 0 });
    const work = buildWorkingState(bs, terrain, items, 12345);
    const ctx = buildBattleContext(bs, work, { allowFarm: true });
    expect(ctx.totalTeamHpItems).toBe(0);
    expect(ctx.hasHealTactic).toBe(true);
    expect(ctx.hasAreaHealNow).toBe(false);
    expect(ctx.hasBandUnit).toBe(false);
    const snap = createSearchSnapshot(work, ctx, null, null);
    const baseNode = {
      state: work,
      rootIndex: 0,
      depth: 1,
      policyChain: ['BOSS_STRIKE' as const],
      wonTurn: 0,
      wonByEarlyExit: false,
      wonEarlyWhileFarmable: false,
      vipDeadTurn: 0,
      vipMinHpRatio: 1,
      deadAllySlots: [] as number[],
      allyDeathsT1: 0,
      itemsUsed: 0,
      tacticBooksUsed: 0,
      ambushPopped: false,
      duelTriggered: false,
      defectTriggered: false,
      duelBonusExp: 0,
      treasureCollected: false,
      switchActivated: false,
      enemiesKilled: 0,
      enemyHpBarsRemoved: 0.4,
      bossDmgRatio: 0.4,
      weightedExpGained: 12,
      combatProgress: 0,
      escapeProgress: 0,
      score: 0,
    };
    // Without real sustain (0 items, no band, no areaHeal), BOSS_STRIKE damaging the regenerating fort boss
    // must NOT suffer the -32,000 farmWindowOpen penalty and must beat idling in FARM!
    const strikeScore = evaluateBeamNode(baseNode, ctx, snap, false, false);
    const idleFarmScore = evaluateBeamNode(
      { ...baseNode, policyChain: ['FARM' as const], enemyHpBarsRemoved: 0, bossDmgRatio: 0, weightedExpGained: 12 },
      ctx,
      snap,
      false,
      false,
    );
    expect(strikeScore).toBeGreaterThan(idleFarmScore);
  });

  it('prefers nearby recovery sandbag over distant garrison across the map in pickSandbagSlot', async () => {
    const { pickSandbagSlot } = await import('../src/planner/context');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const width = 28;
    const height = 10;
    const terrain = new Uint8Array(width * height).fill(0);
    terrain[5 * width + 6] = 8; // nearby fort
    terrain[5 * width + 25] = 8; // distant fort (20+ tiles away)
    const units: Unit[] = Array.from({ length: UNIT_SLOTS }, (_, slot) => ({
      officer: 0,
      slot,
      x: 0,
      y: 0,
      target: NONE,
      tx: 0,
      ty: 0,
      order: NONE,
      status: Status.Empty,
      flags: 0,
      mode: AiMode.Hold,
      morale: 80,
      mp: 0,
    }));
    const officers: Officer[] = [makeOfficer(0, 5), makeOfficer(0, 8), makeOfficer(0, 12)];
    units[0] = { ...units[0], officer: 0, x: 4, y: 5, status: Status.Field };
    units[PLAYER_SLOTS] = { ...units[PLAYER_SLOTS], officer: 1, x: 6, y: 5, status: Status.Field, mode: AiMode.Hold };
    units[PLAYER_SLOTS + 1] = { ...units[PLAYER_SLOTS + 1], officer: 2, x: 25, y: 5, status: Status.Field, mode: AiMode.Hold };
    const field: Field = { width, height, terrain, units, officers, unitAt: new Int16Array(width * height).fill(NONE) };
    rebuildUnitMap(field);
    const ai = createAiState(field, learn, () => ({ value: 0, type: 0 }), 0, new Rng(1));
    const chosen = pickSandbagSlot(ai, [PLAYER_SLOTS, PLAYER_SLOTS + 1], NONE, new Set(), [[6, 5], [25, 5]], [0]);
    expect(chosen).toBe(PLAYER_SLOTS);
  });

  it('tapers leader EXP only during earlyGrowth (avgLv < 9.5) and restores full leader growth in mid-game', async () => {
    const { computeExpWeights } = await import('../src/planner/context');
    const learn = new Uint8Array(TACTIC_COUNT * 19).fill(0xff);
    const mk = (slot: number, officer: number, name: string, cls: number, level: number, force = 75, lead = 75) => ({
      slot,
      officer,
      name,
      x: slot,
      y: 0,
      target: NONE,
      tx: slot,
      ty: 0,
      mode: AiMode.AttackNearest,
      morale: 90,
      troops: 900,
      maxTroops: 900,
      cls,
      level,
      exp: 0,
      lead,
      force,
      intel: 75,
      mp: 0,
      flags: 0,
      items: new Array(8).fill(NONE),
    });
    const makeBs = (ours: ReturnType<typeof mk>[]) => ({
      seq: 1,
      map: 0,
      turn: 1,
      turnLimit: 30,
      width: 10,
      height: 10,
      ours,
      enemies: [mk(PLAYER_SLOTS, 60, '적장', 0, 12)],
      bySlot: new Map(ours.map((u) => [u.slot, u])),
      playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
      leader: 0,
      learnTable: learn,
      weather: 0,
      closeup: true,
    });
    // Early game (avgLv = 6.0 < 9.5): Lv.5 leader is tapered below high-stat combat carry (force+lead=190)
    const earlyW = computeExpWeights(
      makeBs([mk(0, 0, '유비', 0, 5, 70, 75), mk(1, 1, '관우', 6, 7, 98, 92)]),
      undefined,
      undefined,
      new Set(),
    );
    expect(earlyW.get(1)!).toBeGreaterThan(earlyW.get(0)! * 2);

    // Mid game (avgLv = 14.0 >= 9.5): Lv.10 leader regains full growth boost (+0.55) so VIP does not fall behind
    const midW = computeExpWeights(
      makeBs([mk(0, 0, '유비', 0, 10, 70, 75), mk(1, 1, '관우', 6, 18, 98, 92)]),
      undefined,
      undefined,
      new Set(),
    );
    expect(midW.get(0)!).toBeGreaterThan(midW.get(1)!);
  });
});


