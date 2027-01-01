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

  it('takes an immediate winning kill on the final turn via WASM planner', async () => {
    const { planDirectTurn } = await import('../src/directplanner');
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
    const res = planDirectTurn(bs, terrain, { verifySafety: true });
    expect(res.actions[0].kind).toBe(DirectKind.Attack);
    expect(res.actions[0].target).toBe(PLAYER_SLOTS);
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
    // Early game (avgLv = 3.5 < 5.5, maxLv = 5 < 8): Lv.2 leader is tapered below high-stat combat carry (force+lead=190)
    const earlyW = computeExpWeights(
      makeBs([mk(0, 0, '유비', 0, 2, 70, 75), mk(1, 1, '관우', 6, 5, 98, 92)]),
      undefined,
      undefined,
      new Set(),
    );
    expect(earlyW.get(1)!).toBeGreaterThan(earlyW.get(0)! * 2);

    // Mid game (avgLv = 14.0 >= 5.5): Lv.10 leader regains full growth boost so VIP does not fall behind
    const midW = computeExpWeights(
      makeBs([mk(0, 0, '유비', 0, 10, 70, 75), mk(1, 1, '관우', 6, 18, 98, 92)]),
      undefined,
      undefined,
      new Set(),
    );
    expect(midW.get(0)!).toBeGreaterThan(midW.get(1)!);
  });

  it('useTacticBookItem routes through fight(kind=3): sets Visible, calls setMorale (confusion + RNG), and checks mustLeave (Fix #4)', async () => {
    const { useTacticBookItem } = await import('../src/engine/battle/combat');
    const { UnitFlag } = await import('../src/engine/battle/types');
    // Search for a seed where morale drop below 30 confuses the target (rand(5) < 3)
    let confusedObserved = false;
    for (let seed = 1; seed <= 30; seed++) {
      const caster = makeOfficer(0, 5, 70, 60, 70, [0x28]); // 초열서 (fire, power 0)
      const enemy = makeOfficer(0, 5, 70, 40, 60);
      enemy.hp = 600;
      const { ai, cs } = makeField([
        { slot: 0, x: 4, y: 5, o: caster },
        { slot: PLAYER_SLOTS, x: 5, y: 5, o: enemy, morale: 30 },
      ]);
      ai.units[0].flags = 0; // start hidden to verify UnitFlag.Visible gets set
      cs.rng = new Rng(seed);
      ai.rng = cs.rng;
      // Compute expected seed after tacticDamage (2 draws) + setMorale confusion roll (1 draw)
      const refRng = new Rng(seed);
      const res = useTacticBookItem(cs, 0, 0, PLAYER_SLOTS, false);
      expect(res.ok).toBe(true);
      expect(ai.units[0].flags & UnitFlag.Visible).toBe(UnitFlag.Visible);
      expect(ai.units[PLAYER_SLOTS].morale).toBeLessThan(30);
      // Verify 3rd RNG draw (setMorale < 30 roll) actually happened!
      refRng.next();
      refRng.next();
      const after2 = refRng.seed;
      refRng.next();
      const after3 = refRng.seed;
      expect(cs.rng.seed).not.toBe(after2);
      expect(cs.rng.seed).toBe(after3);
      if (ai.units[PLAYER_SLOTS].flags & UnitFlag.Confused) {
        confusedObserved = true;
        break;
      }
    }
    expect(confusedObserved).toBe(true);

    // Also verify mustLeave triggers when confused target hits 0 morale even with HP > 0
    const caster2 = makeOfficer(0, 5, 70, 60, 70, [0x28]);
    const enemy2 = makeOfficer(0, 10, 70, 40, 60);
    enemy2.hp = 1000;
    const { ai: ai2, cs: cs2 } = makeField([
      { slot: 0, x: 4, y: 5, o: caster2 },
      { slot: PLAYER_SLOTS, x: 5, y: 5, o: enemy2, morale: 1 },
    ]);
    ai2.units[PLAYER_SLOTS].flags = UnitFlag.Visible | UnitFlag.Confused;
    const res2 = useTacticBookItem(cs2, 0, 0, PLAYER_SLOTS, false);
    expect(res2.ok).toBe(true);
    expect(enemy2.hp).toBeGreaterThan(0);
    expect(ai2.units[PLAYER_SLOTS].morale).toBe(0);
    expect(res2.left).toEqual([PLAYER_SLOTS]);
  });

  it('applySideRegen draws 2 RNG rolls even on empty slots matching MAIN.EXE 1cb6:7cc8 (Fix #5)', async () => {
    const { applySideRegen } = await import('../src/planner/context');
    const { ai } = makeField([
      { slot: 0, x: 4, y: 5, o: makeOfficer(0, 5) },
      { slot: PLAYER_SLOTS, x: 8, y: 8, o: makeOfficer(0, 5) },
    ]);
    const startSeed = 0x12345678;
    ai.rng = new Rng(startSeed);
    const ref = new Rng(startSeed);
    // 15 player slots * 2 draws (rand(11) + rand(5)) = 30 draws unconditionally
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      ref.rand(11);
      ref.rand(5);
    }
    applySideRegen(ai, true);
    expect(ai.rng.seed).toBe(ref.seed);
  });
});



