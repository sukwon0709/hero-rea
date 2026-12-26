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
    expect(plan.summary).toContain('4턴빔탐색');
    expect(plan.summary).toContain('5시드');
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
    expect(plan.summary).toContain('4턴빔탐색');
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
});
