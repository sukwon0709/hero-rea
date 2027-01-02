import { describe, expect, it } from 'vitest';
import { DirectKind, executeDirectUnit, type DirectAction } from '../src/direct';
import { actionOrder, aiTakeTurn, createAiState } from '../src/engine/battle/ai';
import { unitLeaves, type CombatState } from '../src/engine/battle/combat';
import { rebuildUnitMap, type Field } from '../src/engine/battle/hex';
import { Rng, maxHp, maxMp, nextWeather, regenerate, setMorale, tryCure } from '../src/engine/battle/rules';
import {
  AiMode,
  CLASS_BAND,
  CLASS_COUNT,
  NONE,
  PLAYER_SLOTS,
  Status,
  TACTIC_COUNT,
  UNIT_SLOTS,
  UnitFlag,
  type Officer,
  type Unit,
} from '../src/engine/battle/types';
import { neighbour, terrainAt, unitAt } from '../src/engine/battle/hex';
import type { BattleState } from '../src/commander';
import { DEFAULT_ITEM_LOOKUP } from '../src/planner/types';
import { evalCandidatesRolloutWasm, extractNnueFeaturesWasm, parityStepWasm, planDirectTurnWasm } from '../src/wasmplanner';

function makeLearnTable(): Uint8Array {
  const learn = new Uint8Array(TACTIC_COUNT * CLASS_COUNT).fill(0xff);
  // Sorcerer (15): fire/water/rock/confuse/heal
  for (const t of [0, 1, 5, 6, 10, 15, 16, 18, 21, 24, 27, 30, 33]) learn[t * CLASS_COUNT + 15] = 1;
  // Band (12) & Supply (18): heals & area heals
  for (const t of [21, 22, 24, 25, 30, 33]) {
    learn[t * CLASS_COUNT + 12] = 1;
    learn[t * CLASS_COUNT + 18] = 1;
  }
  return learn;
}

function makeBattleStateForParity(
  width: number,
  height: number,
  terrain: Uint8Array,
  specs: {
    slot: number;
    officer: number;
    cls: number;
    level: number;
    force: number;
    intel: number;
    lead: number;
    x: number;
    y: number;
    hp?: number;
    mp?: number;
    morale?: number;
    mode?: number;
    items?: number[];
  }[],
  weather = 0,
): { bs: BattleState; terrain: Uint8Array; learn: Uint8Array } {
  const learn = makeLearnTable();
  const ours = [];
  const enemies = [];
  const bySlot = new Map();
  for (const sp of specs) {
    const o: Officer = {
      lead: sp.lead,
      force: sp.force,
      intel: sp.intel,
      hp: 0,
      cls: sp.cls,
      level: sp.level,
      exp: 0,
      items: [...(sp.items ?? []), ...new Array(8).fill(NONE)].slice(0, 8),
    };
    const mhp = maxHp(o);
    const u = {
      slot: sp.slot,
      officer: sp.officer,
      name: `U${sp.slot}`,
      x: sp.x,
      y: sp.y,
      target: NONE,
      tx: sp.x,
      ty: sp.y,
      mode: sp.mode ?? (sp.slot < PLAYER_SLOTS ? AiMode.Player : AiMode.AttackNearest),
      morale: sp.morale ?? 85,
      troops: sp.hp ?? mhp,
      maxTroops: mhp,
      cls: sp.cls,
      level: sp.level,
      exp: 0,
      lead: sp.lead,
      force: sp.force,
      intel: sp.intel,
      mp: sp.mp ?? 40,
      flags: UnitFlag.Visible,
      items: o.items,
    };
    if (sp.slot < PLAYER_SLOTS) ours.push(u);
    else enemies.push(u);
    bySlot.set(sp.slot, u);
  }
  const bs: BattleState = {
    seq: 1,
    map: 1,
    turn: 1,
    turnLimit: 30,
    width,
    height,
    ours,
    enemies,
    bySlot,
    playerRecords: new Uint8Array(PLAYER_SLOTS * 14),
    leader: 0,
    learnTable: learn,
    weather,
    closeup: true,
  };
  return { bs, terrain, learn };
}

function runTsParityStep(
  bs: BattleState,
  terrain: Uint8Array,
  actions: readonly DirectAction[],
  seed: number,
  fullTurn = false,
) {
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
    mode: AiMode.Player,
    morale: 80,
    mp: 0,
  }));
  const officers: Officer[] = [];
  const officerIds: number[] = [];
  for (const u of bs.bySlot.values()) {
    const oid = officers.length;
    officers.push({
      lead: u.lead!,
      force: u.force!,
      intel: u.intel,
      hp: u.troops,
      cls: u.cls,
      level: u.level,
      exp: u.exp,
      items: u.items!.slice(0, 8),
    });
    officerIds.push(u.officer);
    units[u.slot] = {
      officer: oid,
      slot: u.slot,
      x: u.x,
      y: u.y,
      target: u.target,
      tx: u.tx,
      ty: u.ty,
      order: NONE,
      status: Status.Field,
      flags: u.flags,
      mode: u.mode,
      morale: u.morale,
      mp: u.mp,
    };
  }
  const field: Field = {
    width: bs.width,
    height: bs.height,
    terrain,
    units,
    officers,
    unitAt: new Uint8Array(bs.width * bs.height).fill(NONE),
  };
  rebuildUnitMap(field);
  const rng = new Rng(seed >>> 0);
  const ai = createAiState(field, rng, DEFAULT_ITEM_LOOKUP, bs.learnTable!, bs.weather ?? 0);
  const cs: CombatState = { ...field, rng, items: DEFAULT_ITEM_LOOKUP, weather: bs.weather ?? 0, closeup: true, officerIds };

  const applyRegenSlot = (s: number) => {
    const u = ai.units[s];
    if (u.status !== Status.Field || u.officer >= ai.officers.length) {
      rng.rand(11);
      rng.rand(5);
      return;
    }
    const o = ai.officers[u.officer];
    const terr = terrainAt(ai, u.x, u.y);
    const r = regenerate(rng, o, u.morale, true, terr, o.cls === CLASS_BAND ? o.level : undefined);
    o.hp = r.hp;
    if (r.morale !== null) setMorale(rng, u, o.lead, r.morale);
    if (r.bandMp) {
      for (let d = 0; d < 4; d++) {
        const n = neighbour(ai, u.x, u.y, d);
        if (!n) continue;
        const v = unitAt(ai, n[0], n[1]);
        if (v === NONE || ai.units[v].status !== Status.Field) continue;
        const vu = ai.units[v];
        vu.mp = Math.min(vu.mp + r.bandMp, maxMp(ai.officers[vu.officer])) & 0xff;
      }
    }
  };

  const handled = new Set<number>();
  for (const a of actions) {
    if (executeDirectUnit(ai, cs, a, (ls) => unitLeaves(ai, ls))) handled.add(a.slot);
  }
  // Pass 0 unlisted allied NPCs in ascending slot order (aiblob.asm .fill_rest)
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (handled.has(s)) continue;
    const u = ai.units[s];
    if (u.status !== Status.Field || u.mode === AiMode.Player || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
    const res = aiTakeTurn(Object.assign(ai, { closeup: cs.closeup, officerIds: cs.officerIds }), u);
    if (res?.hit) for (const ls of res.hit.left) unitLeaves(ai, ls);
    if (res?.cast) for (const ls of res.cast.left) unitLeaves(ai, ls);
  }
  // Pass 1 Prep (1cb6:3f5c..3f7d): exact 30-slot enemy regen + tryCure
  for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
    applyRegenSlot(s);
    const u = ai.units[s];
    const lead = u.officer < ai.officers.length ? ai.officers[u.officer].lead : 0;
    tryCure(rng, u, lead);
  }
  const order = actionOrder(ai, false);
  for (const s of order) {
    if (ai.units[s].status !== Status.Field) continue;
    const res = aiTakeTurn(Object.assign(ai, { closeup: cs.closeup, officerIds: cs.officerIds }), ai.units[s]);
    if (res?.hit) for (const ls of res.hit.left) unitLeaves(ai, ls);
    if (res?.cast) for (const ls of res.cast.left) unitLeaves(ai, ls);
  }
  if (fullTurn) {
    ai.weather = nextWeather(rng, ai.weather);
    cs.weather = ai.weather;
    for (let s = 0; s < UNIT_SLOTS; s++) {
      ai.units[s].flags &= ~(UnitFlag.Moved | UnitFlag.Acted);
      if (s < PLAYER_SLOTS) applyRegenSlot(s);
    }
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      const u = ai.units[s];
      const lead = u.officer < ai.officers.length ? ai.officers[u.officer].lead : 0;
      tryCure(rng, u, lead);
    }
  }
  return {
    seed: rng.seed >>> 0,
    units: ai.units.map((u) => ({
      x: u.x,
      y: u.y,
      status: u.status,
      flags: u.flags,
      morale: u.morale,
      mp: u.mp,
    })),
    officers: ai.officers.map((o) => ({ hp: o.hp, level: o.level, exp: o.exp })),
  };
}

describe('Rust/WASM MAIN.EXE Bit-Exact Parity & Planner', () => {
  it('matches TS MAIN.EXE engine bit-for-bit across mixed classes, tactics, items, ZOC, and 25 RNG seeds', () => {
    const W = 12;
    const H = 12;
    const terrain = new Uint8Array(W * H).fill(0);
    // Add forests (1), villages (8), fortress (13), mountain (2), river/impassable (3)
    terrain[4 * W + 5] = 1;
    terrain[5 * W + 6] = 8;
    terrain[6 * W + 7] = 13;
    terrain[3 * W + 4] = 2;
    terrain[7 * W + 5] = 3;

    const { bs } = makeBattleStateForParity(W, H, terrain, [
      { slot: 0, officer: 0, cls: 0, level: 8, force: 75, intel: 78, lead: 76, x: 3, y: 5, hp: 520, items: [0x1e] },
      { slot: 1, officer: 1, cls: 6, level: 10, force: 96, intel: 75, lead: 92, x: 4, y: 4, items: [0x22] },
      { slot: 2, officer: 2, cls: 3, level: 9, force: 82, intel: 65, lead: 80, x: 2, y: 5 }, // archer (volley RNG!)
      { slot: 3, officer: 3, cls: 15, level: 10, force: 55, intel: 95, lead: 72, x: 3, y: 6, mp: 40 }, // sorcerer
      { slot: 4, officer: 4, cls: 12, level: 9, force: 50, intel: 80, lead: 65, x: 2, y: 6, mp: 40 }, // band
      { slot: 5, officer: 12, cls: 6, level: 8, force: 85, intel: 65, lead: 80, x: 4, y: 7, mode: AiMode.AttackNearest }, // allied NPC!
      { slot: 15, officer: 100, cls: 14, level: 10, force: 88, intel: 60, lead: 85, x: 5, y: 5, mode: AiMode.AttackNearest }, // counterattack martial artist!
      { slot: 16, officer: 101, cls: 15, level: 9, force: 50, intel: 90, lead: 70, x: 6, y: 5, mp: 40, mode: AiMode.AttackNearest }, // enemy sorcerer!
      { slot: 17, officer: 102, cls: 6, level: 8, force: 85, intel: 55, lead: 80, x: 6, y: 6, mode: AiMode.AttackNearest },
      { slot: 18, officer: 103, cls: 3, level: 8, force: 78, intel: 60, lead: 75, x: 7, y: 5, mode: AiMode.Wait },
    ]);
    // Remove slot 5 from controllable ours (like 공손찬 allied NPC in 사수관)
    bs.ours = bs.ours.filter((u) => u.slot !== 5);

    const actions: DirectAction[] = [
      { slot: 1, destX: 5, destY: 4, kind: DirectKind.Attack, id: 0, target: 15, text: '공격' },
      { slot: 2, destX: 3, destY: 4, kind: DirectKind.Attack, id: 0, target: 15, text: '사격' },
      { slot: 3, destX: 4, destY: 6, kind: DirectKind.Tactic, id: 15, target: 16, text: '혼란' },
      { slot: 4, destX: 2, destY: 5, kind: DirectKind.Tactic, id: 33, target: NONE, text: '광역회복' },
      { slot: 0, destX: 3, destY: 5, kind: DirectKind.Item, id: 0, target: 0, text: '콩' },
    ];

    for (let i = 0; i < 25; i++) {
      const seed = (12345 + i * 7919) >>> 0;
      for (const fullTurn of [false, true]) {
        const tsRes = runTsParityStep(bs, terrain, actions, seed, fullTurn);
        const wasmRes = parityStepWasm(bs, terrain, actions, seed, {}, fullTurn);
        expect(wasmRes).not.toBeNull();
        expect(wasmRes!.seed).toBe(tsRes.seed);
        expect(wasmRes!.units).toEqual(tsRes.units);
        expect(wasmRes!.officers).toEqual(tsRes.officers);
      }
    }
  });

  it('plans valid Format v3 direct actions and extracts 32-dim NNUE features via WASM', () => {
    const W = 12;
    const H = 12;
    const terrain = new Uint8Array(W * H).fill(0);
    const { bs } = makeBattleStateForParity(W, H, terrain, [
      { slot: 0, officer: 0, cls: 0, level: 5, force: 75, intel: 75, lead: 75, x: 3, y: 5, hp: 200 },
      { slot: 1, officer: 1, cls: 6, level: 10, force: 96, intel: 75, lead: 92, x: 4, y: 5 },
      { slot: 15, officer: 100, cls: 6, level: 8, force: 90, intel: 55, lead: 80, x: 5, y: 5, hp: 250 },
    ]);
    const plan = planDirectTurnWasm(bs, terrain, { allowFarmNow: false });
    expect(plan).not.toBeNull();
    expect(plan!.actions.length).toBe(2);
    expect(plan!.summary).toContain('[WASM·');

    const feats = extractNnueFeaturesWasm(bs, terrain);
    expect(feats).not.toBeNull();
    expect(feats!.length).toBe(48);
    expect(feats![0]).toBeGreaterThan(0);

    // 5-turn batched Rust WASM rollout: killing enemy s15 vs standing idle
    const killCand: DirectAction[] = [
      { slot: 1, destX: 4, destY: 5, kind: DirectKind.Attack, id: 0, target: 15, text: '공격' },
      { slot: 0, destX: 2, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '이동' },
    ];
    const idleCand: DirectAction[] = [
      { slot: 1, destX: 1, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '후퇴' },
      { slot: 0, destX: 3, destY: 5, kind: DirectKind.Wait, id: 0, target: NONE, text: '대기' },
    ];
    const rollouts = evalCandidatesRolloutWasm(bs, terrain, [killCand, idleCand], { allowFarmNow: false }, 5, 2, 0);
    expect(rollouts).not.toBeNull();
    expect(rollouts!.length).toBe(2);
    expect(rollouts![0].wonPct).toBe(100);
    expect(rollouts![0].vipDeadPct).toBe(0);
    expect(rollouts![0].killsAvg).toBeGreaterThanOrEqual(1);
    expect(rollouts![0].vipMinHpPct).toBeGreaterThan(rollouts![1].vipMinHpPct);
    expect(rollouts![0].wonTurnAvg).toBeLessThanOrEqual(1.1);
  });

  it('injects LLM StrategicDirective (magic 0x564C) directly into Rust Coordinate Ascent via WASM', () => {
    const W = 8;
    const H = 6;
    const terrain = new Uint8Array(W * H).fill(0);
    const { bs } = makeBattleStateForParity(W, H, terrain, [
      { slot: 0, officer: 0, cls: 0, level: 10, force: 85, intel: 80, lead: 80, x: 1, y: 2, hp: 650 },
      { slot: 1, officer: 1, cls: 6, level: 12, force: 95, intel: 70, lead: 95, x: 3, y: 2, hp: 850 },
      { slot: 15, officer: 200, cls: 0, level: 8, force: 50, intel: 50, lead: 55, x: 4, y: 2, hp: 100, mode: AiMode.Hold },
      { slot: 16, officer: 201, cls: 0, level: 8, force: 50, intel: 50, lead: 55, x: 3, y: 3, hp: 100, mode: AiMode.Hold },
    ]);

    const steered = planDirectTurnWasm(bs, terrain, {
      allowFarm: true,
      directive: {
        phase: 'HERD_SANDBAG',
        winMethod: 'boss',
        focusTargets: [16],
        keepAliveSlots: [15],
        sandbagSlot: 15,
        sandbagRecTile: null,
        killPrioritySlots: [1, 0],
        forbidEarlyEnd: true,
        allowAmbush: false,
        collectTreasures: false,
        saveConsumables: true,
        closeoutTurn: 18,
        duelActorSlot: null,
        duelTargetSlot: null,
        advanceAnchor: null,
      },
    });
    expect(steered).not.toBeNull();
    expect(steered!.actions.length).toBe(2);
    // Must spare keepAlive boss s15 and attack focus target s16!
    expect(steered!.actions.some((a) => a.kind === DirectKind.Attack && a.target === 15)).toBe(false);
    expect(steered!.actions.some((a) => a.kind === DirectKind.Attack && a.target === 16)).toBe(true);
  });
});

