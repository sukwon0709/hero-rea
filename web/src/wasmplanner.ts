// Zero-dependency WASM bridge to the compiled Rust/WASM MAIN.EXE battle core & Method 2/Phase 3 planner.
// Works identically in Node.js (Vitest / sim-real-campaign), Browser Web Workers, and Main Thread.

import { DirectKind, type DirectAction } from './direct';
import { healingItemSpec } from './engine/battle/combat';
import { CLASS_COUNT, NONE, PLAYER_SLOTS, Status, TACTIC_COUNT, UNIT_SLOTS } from './engine/battle/types';
import type { BattleState } from './commander';
import { buildBattleContext, buildWorkingState } from './planner/context';
import { DEFAULT_ITEM_LOOKUP, type DirectPhase, type DirectPlanOptions, type DirectPlanResult } from './planner/types';
import { decodeWasmBytes } from './wasm/hero_planner_bytes';

interface WasmExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  plan_direct_turn_abi(inPtr: number, inLen: number, outPtr: number, outCap: number): number;
  plan_rl_turn_abi(inPtr: number, inLen: number, outPtr: number, outCap: number): number;
  plan_alphazero_turn_abi(inPtr: number, inLen: number, outPtr: number, outCap: number): number;
  plan_mcts_turn_abi(inPtr: number, inLen: number, outPtr: number, outCap: number): number;
  parity_step_abi(
    inPtr: number,
    inLen: number,
    actPtr: number,
    actLen: number,
    outPtr: number,
    outCap: number,
  ): number;
  extract_nnue_features_abi(inPtr: number, inLen: number, outPtr: number, outCap: number): number;
  eval_candidates_rollout_abi(
    inPtr: number,
    inLen: number,
    candPtr: number,
    candLen: number,
    outPtr: number,
    outCap: number,
  ): number;
}

let cachedExports: WasmExports | null = null;
let initPromise: Promise<WasmExports> | null = null;

/** Asynchronously pre-warms the WASM module (recommended on Browser main thread where sync compile >4KB is disallowed). */
export function initWasmPlanner(): Promise<WasmExports> {
  if (cachedExports) return Promise.resolve(cachedExports);
  if (!initPromise) {
    const raw = decodeWasmBytes();
    const ab = new ArrayBuffer(raw.byteLength);
    new Uint8Array(ab).set(raw);
    initPromise = WebAssembly.instantiate(ab, {}).then((res) => {
      const exp = res.instance.exports as unknown as WasmExports;
      cachedExports = exp;
      return exp;
    });
  }
  return initPromise;
}

/** Synchronously retrieves the WASM exports (works immediately in Node.js and Browser Web Workers, or after initWasmPlanner). */
export function getWasmPlannerSync(): WasmExports | null {
  if (cachedExports) return cachedExports;
  try {
    const raw = decodeWasmBytes();
    const ab = new ArrayBuffer(raw.byteLength);
    new Uint8Array(ab).set(raw);
    const mod = new WebAssembly.Module(ab);
    const inst = new WebAssembly.Instance(mod, {});
    cachedExports = inst.exports as unknown as WasmExports;
    return cachedExports;
  } catch {
    // Browser main thread refuses sync compile > 4KB until async initWasmPlanner() completes
    void initWasmPlanner();
    return null;
  }
}

class BinWriter {
  buf: Uint8Array;
  pos = 0;
  constructor(cap = 8192) {
    this.buf = new Uint8Array(cap);
  }
  private ensure(n: number) {
    if (this.pos + n <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.pos + n) nextCap *= 2;
    const nb = new Uint8Array(nextCap);
    nb.set(this.buf);
    this.buf = nb;
  }
  u8(v: number) {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }
  u16(v: number) {
    this.ensure(2);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
  }
  u32(v: number) {
    this.ensure(4);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
    this.buf[this.pos++] = (v >>> 16) & 0xff;
    this.buf[this.pos++] = (v >>> 24) & 0xff;
  }
  f32(v: number) {
    this.ensure(4);
    const dv = new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4);
    dv.setFloat32(0, v, true);
    this.pos += 4;
  }
  bytes(arr: Uint8Array) {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }
  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

/** Encodes a live BattleState + terrain + DirectPlanOptions into the exact Rust ABI binary buffer. */
export function encodePlannerInput(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
  rngSeed?: number,
): { bytes: Uint8Array; officerNames: string[] } {
  const items = options.items ?? DEFAULT_ITEM_LOOKUP;
  const terrain = mapTerrain ?? new Uint8Array(bs.width * bs.height);
  const seed = (rngSeed ?? (12345 + bs.turn * 97)) >>> 0;
  const work = buildWorkingState(bs, terrain, items, seed);
  const ctx = buildBattleContext(bs, work, options);
  const { ai, cs, controllable, officerNames } = work;

  const w = new BinWriter(8192);
  w.u8(1); // version
  w.u16(bs.map & 0xffff);
  w.u16(bs.turn & 0xffff);
  const rawLimit = bs.turnLimit > 0 ? bs.turnLimit : 99;
  const effLimit = options.stageIntel?.scriptDeadline
    ? Math.min(rawLimit, Math.max(1, options.stageIntel.scriptDeadline - 1))
    : rawLimit;
  w.u16(effLimit & 0xffff);
  w.u8(ai.width);
  w.u8(ai.height);
  w.u8(ctx.leaderSlot);
  w.u8(ctx.bossSlot);
  w.u8(ai.weather & 0xff);
  const flags =
    (cs.closeup ? 1 : 0) |
    (ctx.routVictoryOnly ? 2 : 0) |
    (ctx.anyAllyExit ? 4 : 0) |
    (ctx.hasMultipleVictory ? 8 : 0) |
    (ctx.allowFarmNow ? 16 : 0);
  w.u8(flags);
  const pref = ctx.preferredVictory === 'exit' ? 1 : ctx.preferredVictory === 'combat-team-exp' ? 2 : 0;
  w.u8(pref);

  let ctrlMask = 0;
  for (const s of controllable) {
    if (s >= 0 && s < PLAYER_SLOTS) ctrlMask |= 1 << s;
  }
  w.u16(ctrlMask);
  w.u32(seed);

  // Terrain (w*h) & learn table (36*19)
  w.bytes(ai.terrain.subarray(0, ai.width * ai.height));
  const learn = ai.learn.length >= TACTIC_COUNT * CLASS_COUNT
    ? ai.learn.subarray(0, TACTIC_COUNT * CLASS_COUNT)
    : (() => {
        const tmp = new Uint8Array(TACTIC_COUNT * CLASS_COUNT).fill(0xff);
        tmp.set(ai.learn);
        return tmp;
      })();
  w.bytes(learn);

  // 256 ItemInfo pairs (value, type)
  for (let id = 0; id < 256; id++) {
    const it = items(id);
    w.u8(it ? it.value : 0);
    w.u8(it ? it.type : 0);
  }

  // 15 exp weights (f32)
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    w.f32(ctx.expWeights.get(s) ?? 1.0);
  }

  // 45 units (14 bytes each)
  for (let s = 0; s < UNIT_SLOTS; s++) {
    const u = ai.units[s];
    w.u16(u.officer & 0xffff);
    w.u8(u.slot);
    w.u8(u.x);
    w.u8(u.y);
    w.u8(u.target);
    w.u8(u.tx);
    w.u8(u.ty);
    w.u8(u.order);
    w.u8(u.status);
    w.u8(u.flags);
    w.u8(u.mode);
    w.u8(u.morale);
    w.u8(u.mp);
  }

  // Officers
  const offIds = cs.officerIds ?? [];
  w.u16(ai.officers.length);
  for (let i = 0; i < ai.officers.length; i++) {
    const o = ai.officers[i];
    w.u16((offIds[i] ?? i) & 0xffff);
    w.u8(o.lead);
    w.u8(o.force);
    w.u8(o.intel);
    w.u16(o.hp);
    w.u8(o.cls);
    w.u8(o.level);
    w.u8(o.exp);
    for (let k = 0; k < 8; k++) w.u8(o.items[k] ?? NONE);
  }

  // VIP officer IDs (leader + defeatOfficer if defined)
  const vipIds: number[] = [0];
  if (ctx.defeatOfficer >= 0 && ctx.defeatOfficer !== 0 && ctx.defeatOfficer < 0xffff) {
    vipIds.push(ctx.defeatOfficer);
  }
  w.u8(Math.min(255, vipIds.length));
  for (let i = 0; i < Math.min(255, vipIds.length); i++) w.u16(vipIds[i] & 0xffff);

  // Escape coords
  w.u8(Math.min(255, ctx.escapeCoords.length));
  for (let i = 0; i < Math.min(255, ctx.escapeCoords.length); i++) {
    w.u8(ctx.escapeCoords[i][0]);
    w.u8(ctx.escapeCoords[i][1]);
  }

  // Duels
  w.u8(Math.min(255, ctx.activeDuels.length));
  for (let i = 0; i < Math.min(255, ctx.activeDuels.length); i++) {
    const d = ctx.activeDuels[i];
    w.u8(d.allySlot);
    w.u8(d.enemySlot);
    const df =
      (d.endsBattle ? 1 : 0) |
      (d.isDefect ? 2 : 0) |
      (d.isMapUnlock ? 4 : 0) |
      (d.givesDuelExp ? 8 : 0) |
      (d.priority ? 16 : 0);
    w.u8(df);
  }

  // Treasures / switches (bit 0 = isSwitch, bit 1 = isVictorySwitch)
  w.u8(Math.min(255, ctx.treasures.length));
  for (let i = 0; i < Math.min(255, ctx.treasures.length); i++) {
    const tr = ctx.treasures[i];
    w.u8(tr.x);
    w.u8(tr.y);
    w.u16(tr.whoOfficer === null ? 0xffff : tr.whoOfficer & 0xffff);
    w.u8((tr.isSwitch ? 1 : 0) | (tr.isVictorySwitch ? 2 : 0));
  }

  // Ambushes
  w.u8(Math.min(255, ctx.ambushList.length));
  for (let i = 0; i < Math.min(255, ctx.ambushList.length); i++) {
    const az = ctx.ambushList[i];
    w.u8(az.x1);
    w.u8(az.y1);
    w.u8(az.x2);
    w.u8(az.y2);
    w.u16(az.officer == null || az.officer === 0x400 ? 0xffff : az.officer & 0xffff);
    w.u8(Math.min(255, ctx.ambushAreaSpawnCount));
  }

  // Turn reinforcements
  w.u8(Math.min(255, ctx.turnReinforcements.length));
  for (let i = 0; i < Math.min(255, ctx.turnReinforcements.length); i++) {
    const r = ctx.turnReinforcements[i];
    w.u8(Math.min(255, r.turn));
    w.u8(Math.min(255, r.spawnCount));
    const coords = r.spawnCoords.slice(0, 64);
    w.u8(coords.length);
    for (const [cx, cy] of coords) {
      w.u8(cx);
      w.u8(cy);
    }
  }

  // Exact controllable slot bitmask eligible to trigger exit victory (0 = fallback to leader/anyAllyExit)
  let exitActorMask = 0;
  if (ctx.escapeCoords.length > 0) {
    for (let s = 0; s < PLAYER_SLOTS; s++) {
      if (controllable.has(s) && ctx.canUnitTriggerExit(ai, cs, s)) {
        exitActorMask |= 1 << s;
      }
    }
  }
  w.u16(exitActorMask);

  // Forward Model v2 extension (magic 0x5646): exact MAP_CHIP switch terrain overrides & per-ambush spawn coords
  w.u16(0x5646);
  const trN = Math.min(255, ctx.treasures.length);
  for (let i = 0; i < trN; i++) {
    const chips = ctx.treasures[i].mapChips?.slice(0, 32) ?? [];
    w.u8(chips.length);
    for (const ch of chips) {
      w.u8(ch.x);
      w.u8(ch.y);
      w.u8(ch.terrain);
    }
  }
  const ambN = Math.min(255, ctx.ambushList.length);
  for (let i = 0; i < ambN; i++) {
    const az = ctx.ambushList[i];
    w.u8(Math.min(255, az.spawnCount ?? 0));
    const coords = az.spawnCoords?.slice(0, 64) ?? [];
    w.u8(coords.length);
    for (const [cx, cy] of coords) {
      w.u8(cx);
      w.u8(cy);
    }
  }

  // Forward Model v3 extension (magic 0x5647): surviveVictoryTurn, green NPC escort exits, and EXACT SET_AI wakeups!
  w.u16(0x5647);
  w.u8(Math.min(255, ctx.surviveVictoryTurn ?? 0));

  const findUnitSlotByOfficer = (offId: number, lo: number, hi: number, includeReserve = false): number => {
    if (offId === 0xffff) return NONE;
    for (let s = lo; s < hi; s++) {
      const st = ai.units[s].status;
      if ((st === Status.Field || (includeReserve && st === Status.Reserve)) && cs.officerIds?.[ai.units[s].officer] === offId) {
        return s;
      }
    }
    return NONE;
  };

  // Green NPC escort exits (slots < PLAYER_SLOTS)
  const resolvedNpcExits: { slot: number; x1: number; y1: number; x2: number; y2: number }[] = [];
  for (const ex of ctx.npcExits ?? []) {
    const slot = findUnitSlotByOfficer(ex.officer, 0, PLAYER_SLOTS);
    if (slot !== NONE) resolvedNpcExits.push({ slot, x1: ex.x1, y1: ex.y1, x2: ex.x2, y2: ex.y2 });
  }
  w.u8(Math.min(255, resolvedNpcExits.length));
  for (let i = 0; i < Math.min(255, resolvedNpcExits.length); i++) {
    const ex = resolvedNpcExits[i];
    w.u8(ex.slot);
    w.u8(ex.x1);
    w.u8(ex.y1);
    w.u8(ex.x2);
    w.u8(ex.y2);
  }

  const writeWakeups = (wakeups?: { officer: number; mode: number; tx: number; ty: number; targetOfficer: number }[]) => {
    const resolved: { slot: number; mode: number; tx: number; ty: number; targetSlot: number }[] = [];
    for (const wk of wakeups ?? []) {
      const slot = findUnitSlotByOfficer(wk.officer, PLAYER_SLOTS, UNIT_SLOTS, false);
      if (slot === NONE) continue;
      const targetSlot = findUnitSlotByOfficer(wk.targetOfficer, 0, UNIT_SLOTS, false);
      resolved.push({ slot, mode: wk.mode, tx: wk.tx, ty: wk.ty, targetSlot });
    }
    const n = Math.min(64, resolved.length);
    w.u8(n);
    for (let i = 0; i < n; i++) {
      const r = resolved[i];
      w.u8(r.slot);
      w.u8(r.mode);
      w.u8(r.tx);
      w.u8(r.ty);
      w.u8(r.targetSlot);
    }
  };

  const reinN = Math.min(255, ctx.turnReinforcements.length);
  for (let i = 0; i < reinN; i++) {
    writeWakeups(ctx.turnReinforcements[i].wakeups);
  }
  for (let i = 0; i < ambN; i++) {
    writeWakeups(ctx.ambushList[i].wakeups);
  }

  // Forward Model v4 extension (magic 0x5648): per-duel unlocksMap flag & exact MAP_CHIP terrain overrides!
  w.u16(0x5648);
  const duelN = Math.min(255, ctx.activeDuels.length);
  for (let i = 0; i < duelN; i++) {
    const d = ctx.activeDuels[i];
    w.u8(d.isMapUnlock ? 1 : 0);
    const chips = d.mapChips?.slice(0, 32) ?? [];
    w.u8(chips.length);
    for (const ch of chips) {
      w.u8(ch.x);
      w.u8(ch.y);
      w.u8(ch.terrain);
    }
  }

  // Forward Model v5 extension (magic 0x5649): exact HALVE (HP/morale), victory-switch expiry, & MAP_CHIP switch spawns!
  w.u16(0x5649);
  for (let i = 0; i < reinN; i++) {
    w.u8((ctx.turnReinforcements[i].effectFlags ?? 0) & 0xff);
  }
  for (let i = 0; i < ambN; i++) {
    w.u8((ctx.ambushList[i].effectFlags ?? 0) & 0xff);
  }
  for (let i = 0; i < trN; i++) {
    const tr = ctx.treasures[i];
    w.u8(Math.min(255, tr.spawnCount ?? 0));
    const coords = tr.spawnCoords?.slice(0, 32) ?? [];
    w.u8(coords.length);
    for (const [cx, cy] of coords) {
      w.u8(cx);
      w.u8(cy);
    }
  }

  // Forward Model v6 extension (magic 0x564A): exact Status.Reserve spawn slots & duel multi-rout REMOVE slots!
  w.u16(0x564a);
  const writeSpawnSlots = (officers?: number[]) => {
    const slots: number[] = [];
    const used = new Set<number>();
    for (const offId of officers ?? []) {
      for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
        if (used.has(s)) continue;
        if (ai.units[s].status === Status.Reserve && cs.officerIds?.[ai.units[s].officer] === offId) {
          slots.push(s);
          used.add(s);
          break;
        }
      }
    }
    const n = Math.min(64, slots.length);
    w.u8(n);
    for (let i = 0; i < n; i++) w.u8(slots[i]);
  };
  for (let i = 0; i < reinN; i++) {
    writeSpawnSlots(ctx.turnReinforcements[i].spawnOfficers);
  }
  for (let i = 0; i < ambN; i++) {
    writeSpawnSlots(ctx.ambushList[i].spawnOfficers);
  }
  for (let i = 0; i < trN; i++) {
    writeSpawnSlots(ctx.treasures[i].spawnOfficers);
  }
  for (let i = 0; i < duelN; i++) {
    const routs = ctx.activeDuels[i].routsSlots?.slice(0, 32) ?? [];
    w.u8(routs.length);
    for (const rs of routs) w.u8(rs);
  }

  // Forward Model v7 extension (magic 0x564B): exact DATA kind=4 team victory EXP bonuses (exit vs combat)!
  w.u16(0x564b);
  w.u16((ctx.exitBonusExp ?? 0) & 0xffff);
  w.u16((ctx.combatBonusExp ?? 0) & 0xffff);

  // Forward Model v8 extension (magic 0x564C): LLM StrategicDirective injected directly into Rust search!
  const dir = options.directive;
  if (dir) {
    w.u16(0x564c);
    const phaseCode =
      dir.phase === 'CLOSEOUT' ? 3 : dir.phase === 'FARM_CLOCK' ? 2 : dir.phase === 'HERD_SANDBAG' ? 1 : 0;
    const winCode =
      dir.winMethod === 'exit' ? 1 : dir.winMethod === 'duel' ? 2 : dir.winMethod === 'boss' ? 3 : dir.winMethod === 'rout' ? 4 : 0;
    const dFlags =
      (dir.forbidEarlyEnd ? 1 : 0) |
      (dir.allowAmbush ? 2 : 0) |
      (dir.collectTreasures ? 4 : 0) |
      (dir.saveConsumables ? 8 : 0);
    w.u8(phaseCode);
    w.u8(winCode);
    w.u8(dFlags);
    w.u16(Math.max(0, Math.min(65535, Math.round(dir.closeoutTurn || 0))));
    w.u8(dir.sandbagSlot !== null && dir.sandbagSlot >= 0 && dir.sandbagSlot < UNIT_SLOTS ? dir.sandbagSlot : NONE);
    w.u8(dir.sandbagRecTile ? dir.sandbagRecTile[0] & 0xff : NONE);
    w.u8(dir.sandbagRecTile ? dir.sandbagRecTile[1] & 0xff : NONE);
    w.u8(dir.duelActorSlot !== null && dir.duelActorSlot >= 0 && dir.duelActorSlot < PLAYER_SLOTS ? dir.duelActorSlot : NONE);
    w.u8(dir.duelTargetSlot !== null && dir.duelTargetSlot >= 0 && dir.duelTargetSlot < UNIT_SLOTS ? dir.duelTargetSlot : NONE);
    w.u8(dir.advanceAnchor ? dir.advanceAnchor[0] & 0xff : NONE);
    w.u8(dir.advanceAnchor ? dir.advanceAnchor[1] & 0xff : NONE);
    let focusMask = 0;
    for (const es of dir.focusTargets) {
      if (es >= PLAYER_SLOTS && es < UNIT_SLOTS) focusMask |= 1 << (es - PLAYER_SLOTS);
    }
    let keepMask = 0;
    for (const es of dir.keepAliveSlots) {
      if (es >= PLAYER_SLOTS && es < UNIT_SLOTS) keepMask |= 1 << (es - PLAYER_SLOTS);
    }
    w.u32(focusMask >>> 0);
    w.u32(keepMask >>> 0);
    const ranks = new Uint8Array(PLAYER_SLOTS).fill(NONE);
    for (let i = 0; i < dir.killPrioritySlots.length; i++) {
      const s = dir.killPrioritySlots[i];
      if (s >= 0 && s < PLAYER_SLOTS && ranks[s] === NONE) {
        ranks[s] = Math.min(254, i);
      }
    }
    w.bytes(ranks);
  }

  return { bytes: w.finish(), officerNames };
}

function formatActionText(bs: BattleState, a: Omit<DirectAction, 'text'>, names: string[]): string {
  const u = bs.bySlot.get(a.slot);
  const targetName = (s: number) => bs.bySlot.get(s)?.name ?? names[s] ?? `#${s}`;
  if (a.kind === DirectKind.Wait) {
    return u && u.x === a.destX && u.y === a.destY ? '현위치 대기' : `이동 (${a.destX},${a.destY})`;
  }
  if (a.kind === DirectKind.Attack) {
    return `${targetName(a.target)} 공격`;
  }
  if (a.kind === DirectKind.Tactic) {
    if (a.id >= 30) return `광역지원#${a.id}`;
    if (a.id >= 21) return `지원#${a.id} → ${targetName(a.target)}`;
    if (a.id >= 15 && a.id <= 17) return `혼란#${a.id} → ${targetName(a.target)}`;
    return `책략#${a.id} → ${targetName(a.target)}`;
  }
  if (a.kind === DirectKind.Item) {
    const itemId = u?.items?.[a.id] ?? NONE;
    const spec = healingItemSpec(itemId);
    if (spec) {
      return spec.area ? `${spec.defaultName} (광역)` : `${spec.defaultName} → ${targetName(a.target)}`;
    }
    return `책략서#${itemId} → ${targetName(a.target)}`;
  }
  if (a.kind === DirectKind.Pass) {
    return `도구전달 → ${targetName(a.target)}`;
  }
  return `자동`;
}

const PHASE_NAMES: DirectPhase[] = ['COMBAT', 'FINISH', 'FARM', 'ESCAPE'];
const STYLE_LABELS = [
  '지형방어·각개격파',
  '교전·집중격파',
  '단독유인·안전방어',
  '마무리·보스집중',
  '안전육성·경험치',
  '탈출돌파',
  '재정비·회복후퇴',
  '지형거점·병목방어',
  '분산집결·주군호위',
  '특수승리·목표돌파',
  '생존거점·방어유지',
];
const MACRO_TAGS = ['', ' · 거시:보스돌파', ' · 거시:탈출'];

/** Runs the Rust/WASM Method 2 + Phase 3 planner synchronously. Returns null if WASM not yet loaded. */
export function planDirectTurnWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult | null {
  const exp = getWasmPlannerSync();
  if (!exp) return null;

  const { bytes, officerNames } = encodePlannerInput(bs, mapTerrain, options);
  const outCap = 256;
  const inPtr = exp.alloc(bytes.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    const outLen = exp.plan_direct_turn_abi(inPtr, bytes.length, outPtr, outCap);
    if (outLen < 12) return null;
    const out = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const phase = PHASE_NAMES[out[0]] ?? 'COMBAT';
    const macroDir = out[1];
    const style = out[2];
    const sandbagSlot = out[3];
    const expectedExp = dv.getInt32(4, true);
    const winPct = out[8];
    const count = out[9];
    const simsRun = dv.getUint16(10, true);
    const actions: DirectAction[] = [];
    for (let i = 0; i < count; i++) {
      const o = 12 + i * 6;
      const base = {
        slot: out[o],
        destX: out[o + 1],
        destY: out[o + 2],
        kind: out[o + 3] as DirectKind,
        id: out[o + 4],
        target: out[o + 5],
      };
      actions.push({ ...base, text: formatActionText(bs, base, officerNames) });
    }
    const label = STYLE_LABELS[style] ?? '교전';
    const mTag = MACRO_TAGS[macroDir] ?? '';
    return {
      actions,
      phase,
      expectedExp,
      sandbagSlot,
      winPct,
      summary: `[WASM·${label}] ${actions.length}부대 · 좌표상승+7시드(${simsRun}회)${mTag} · 승률 ${winPct}% · 예상 +${expectedExp} EXP`,
    };
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(outPtr, outCap);
  }
}

/** Runs the Pure-RL zero-teacher neural policy (`plan_rl_turn_abi`) in Rust/WASM. */
export function planRlTurnWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult | null {
  const exp = getWasmPlannerSync();
  if (!exp || typeof exp.plan_rl_turn_abi !== 'function') return null;

  const { bytes, officerNames } = encodePlannerInput(bs, mapTerrain, options);
  const outCap = 256;
  const inPtr = exp.alloc(bytes.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    const outLen = exp.plan_rl_turn_abi(inPtr, bytes.length, outPtr, outCap);
    if (outLen < 12) return null;
    const out = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const phase = PHASE_NAMES[out[0]] ?? 'COMBAT';
    const expectedExp = dv.getInt32(4, true);
    const winPct = out[8];
    const count = out[9];
    const actions: DirectAction[] = [];
    for (let i = 0; i < count; i++) {
      const o = 12 + i * 6;
      const base = {
        slot: out[o],
        destX: out[o + 1],
        destY: out[o + 2],
        kind: out[o + 3] as DirectKind,
        id: out[o + 4],
        target: out[o + 5],
      };
      actions.push({ ...base, text: formatActionText(bs, base, officerNames) });
    }
    return {
      actions,
      phase,
      expectedExp,
      sandbagSlot: NONE,
      winPct,
      summary: `[WASM·PURE-RL] ${actions.length}부대 · Zero-Teacher Residual Policy (52→24→1)`,
    };
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(outPtr, outCap);
  }
}

/** Runs the AlphaZero-style Pure-RL Multi-Turn Search (`plan_alphazero_turn_abi`) in Rust/WASM. */
export function planAlphaZeroTurnWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult | null {
  const exp = getWasmPlannerSync();
  if (!exp || typeof exp.plan_alphazero_turn_abi !== 'function') return null;

  const { bytes, officerNames } = encodePlannerInput(bs, mapTerrain, options);
  const outCap = 256;
  const inPtr = exp.alloc(bytes.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    const outLen = exp.plan_alphazero_turn_abi(inPtr, bytes.length, outPtr, outCap);
    if (outLen < 12) return null;
    const out = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const phase = PHASE_NAMES[out[0]] ?? 'COMBAT';
    const expectedExp = dv.getInt32(4, true);
    const winPct = out[8];
    const count = out[9];
    const simsRun = dv.getUint16(10, true);
    const actions: DirectAction[] = [];
    for (let i = 0; i < count; i++) {
      const o = 12 + i * 6;
      const base = {
        slot: out[o],
        destX: out[o + 1],
        destY: out[o + 2],
        kind: out[o + 3] as DirectKind,
        id: out[o + 4],
        target: out[o + 5],
      };
      actions.push({ ...base, text: formatActionText(bs, base, officerNames) });
    }
    return {
      actions,
      phase,
      expectedExp,
      sandbagSlot: NONE,
      winPct,
      summary: `[WASM·ALPHAZERO-RL] ${actions.length}부대 · 순수RL+멀티턴탐색(${simsRun}회) · 승률 ${winPct}% · 예상 +${expectedExp} EXP`,
    };
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(outPtr, outCap);
  }
}

/** Runs AlphaZero Joint Policy+Value Multi-Ply PUCT/MCTS (`plan_mcts_turn_abi`) in Rust/WASM. */
export function planMctsTurnWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): DirectPlanResult | null {
  const exp = getWasmPlannerSync();
  if (!exp || typeof exp.plan_mcts_turn_abi !== 'function') return null;

  const { bytes, officerNames } = encodePlannerInput(bs, mapTerrain, options);
  const outCap = 256;
  const inPtr = exp.alloc(bytes.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    const outLen = exp.plan_mcts_turn_abi(inPtr, bytes.length, outPtr, outCap);
    if (outLen < 12) return null;
    const out = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const phase = PHASE_NAMES[out[0]] ?? 'COMBAT';
    const expectedExp = dv.getInt32(4, true);
    const winPct = out[8];
    const count = out[9];
    const simsRun = dv.getUint16(10, true);
    const actions: DirectAction[] = [];
    for (let i = 0; i < count; i++) {
      const o = 12 + i * 6;
      const base = {
        slot: out[o],
        destX: out[o + 1],
        destY: out[o + 2],
        kind: out[o + 3] as DirectKind,
        id: out[o + 4],
        target: out[o + 5],
      };
      actions.push({ ...base, text: formatActionText(bs, base, officerNames) });
    }
    return {
      actions,
      phase,
      expectedExp,
      sandbagSlot: NONE,
      winPct,
      summary: `[WASM·AZ-MCTS] ${actions.length}부대 · Policy+Value PUCT/MCTS(${simsRun}회) · 승률 ${winPct}% · 예상 +${expectedExp} EXP`,
    };
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(outPtr, outCap);
  }
}

/** Extracts exact 48-dim NNUE v2 feature vector from Rust/WASM for multi-head self-play training. */
export function extractNnueFeaturesWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  options: DirectPlanOptions = {},
): Float32Array | null {
  const exp = getWasmPlannerSync();
  if (!exp) return null;
  const { bytes } = encodePlannerInput(bs, mapTerrain, options);
  const outCap = 48 * 4;
  const inPtr = exp.alloc(bytes.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    const outLen = exp.extract_nnue_features_abi(inPtr, bytes.length, outPtr, outCap);
    if (outLen !== outCap) return null;
    const copy = new Uint8Array(outCap);
    copy.set(new Uint8Array(exp.memory.buffer, outPtr, outCap));
    return new Float32Array(copy.buffer);
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(outPtr, outCap);
  }
}

/** Runs 1 player DirectAction list + 1 full enemy AI phase in WASM for bit-exact parity testing. */
export function parityStepWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  actions: readonly DirectAction[],
  seed: number,
  options: DirectPlanOptions = {},
  fullTurn = false,
): {
  seed: number;
  units: { x: number; y: number; status: number; flags: number; morale: number; mp: number }[];
  officers: { hp: number; level: number; exp: number }[];
} | null {
  const exp = getWasmPlannerSync();
  if (!exp) return null;
  const { bytes } = encodePlannerInput(bs, mapTerrain, options, seed);
  const actBuf = new Uint8Array(1 + actions.length * 6);
  actBuf[0] = (actions.length & 0x7f) | (fullTurn ? 0x80 : 0);
  for (let i = 0; i < actions.length; i++) {
    const o = 1 + i * 6;
    actBuf[o] = actions[i].slot;
    actBuf[o + 1] = actions[i].destX;
    actBuf[o + 2] = actions[i].destY;
    actBuf[o + 3] = actions[i].kind;
    actBuf[o + 4] = actions[i].id;
    actBuf[o + 5] = actions[i].target;
  }
  const outCap = 4 + UNIT_SLOTS * 6 + 2 + 512 * 4;
  const inPtr = exp.alloc(bytes.length);
  const actPtr = exp.alloc(actBuf.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    new Uint8Array(exp.memory.buffer, actPtr, actBuf.length).set(actBuf);
    const outLen = exp.parity_step_abi(inPtr, bytes.length, actPtr, actBuf.length, outPtr, outCap);
    if (outLen < 4 + UNIT_SLOTS * 6 + 2) return null;
    const out = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const postSeed = dv.getUint32(0, true);
    const units: { x: number; y: number; status: number; flags: number; morale: number; mp: number }[] = [];
    let p = 4;
    for (let s = 0; s < UNIT_SLOTS; s++) {
      units.push({
        x: out[p],
        y: out[p + 1],
        status: out[p + 2] as Status,
        flags: out[p + 3],
        morale: out[p + 4],
        mp: out[p + 5],
      });
      p += 6;
    }
    const oc = dv.getUint16(p, true);
    p += 2;
    const officers: { hp: number; level: number; exp: number }[] = [];
    for (let i = 0; i < oc; i++) {
      officers.push({
        hp: dv.getUint16(p, true),
        level: out[p + 2],
        exp: out[p + 3],
      });
      p += 4;
    }
    return { seed: postSeed, units, officers };
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(actPtr, actBuf.length);
    exp.dealloc(outPtr, outCap);
  }
}

export interface CandidateRolloutMetrics {
  vipDeadPct: number;
  wonPct: number;
  wonByExitPct: number;
  duelPct: number;
  vipMinHpPct: number;
  allyHpPct: number;
  finalEscapeDist: number;
  allyDeathsAvg: number;
  expGainAvg: number;
  killsAvg: number;
  enemyHpRatioAvg: number;
  wonTurnAvg: number;
}

/**
 * Evaluates a batch of Turn-0 candidate DirectAction lists `min(horizon, remTurns)` full turns ahead (default 5 turns)
 * in a single compiled Rust/WASM call (~3-8ms total for 6 candidates!).
 * modeHint: 0=Combat(Combat/Defense), 1=ExitCloseout, 2=Farm, 3=Boss/DuelCloseout, 4=ClearNoEarlyWin.
 */
export function evalCandidatesRolloutWasm(
  bs: BattleState,
  mapTerrain: Uint8Array | null,
  candidates: readonly (readonly DirectAction[])[],
  options: DirectPlanOptions = {},
  horizon = 5,
  seedCount = 2,
  modeHint: 0 | 1 | 2 | 3 | 4 = 0,
): CandidateRolloutMetrics[] | null {
  if (candidates.length === 0) return [];
  const exp = getWasmPlannerSync();
  if (!exp || typeof exp.eval_candidates_rollout_abi !== 'function') return null;
  const { bytes } = encodePlannerInput(bs, mapTerrain, options);

  const w = new BinWriter(512);
  w.u8(Math.max(1, Math.min(10, horizon)));
  w.u8(Math.max(1, Math.min(5, seedCount)));
  w.u8(modeHint);
  w.u8(Math.min(255, candidates.length));
  const candCount = Math.min(255, candidates.length);
  for (let ci = 0; ci < candCount; ci++) {
    const acts = candidates[ci];
    const nActs = Math.min(255, acts.length);
    w.u8(nActs);
    for (let i = 0; i < nActs; i++) {
      const a = acts[i];
      w.u8(a.slot);
      w.u8(a.destX);
      w.u8(a.destY);
      w.u8(a.kind);
      w.u8(a.id);
      w.u8(a.target);
    }
  }
  const candBytes = w.finish();
  const outCap = candCount * 28;
  const inPtr = exp.alloc(bytes.length);
  const candPtr = exp.alloc(candBytes.length);
  const outPtr = exp.alloc(outCap);
  try {
    new Uint8Array(exp.memory.buffer, inPtr, bytes.length).set(bytes);
    new Uint8Array(exp.memory.buffer, candPtr, candBytes.length).set(candBytes);
    const outLen = exp.eval_candidates_rollout_abi(inPtr, bytes.length, candPtr, candBytes.length, outPtr, outCap);
    if (outLen !== outCap) return null;
    const out = new Uint8Array(exp.memory.buffer, outPtr, outLen);
    const dv = new DataView(exp.memory.buffer, outPtr, outLen);
    const results: CandidateRolloutMetrics[] = [];
    for (let ci = 0; ci < candCount; ci++) {
      const o = ci * 28;
      results.push({
        vipDeadPct: out[o],
        wonPct: out[o + 1],
        wonByExitPct: out[o + 2],
        duelPct: out[o + 3],
        vipMinHpPct: out[o + 4],
        allyHpPct: out[o + 5],
        finalEscapeDist: dv.getUint16(o + 6, true),
        allyDeathsAvg: dv.getFloat32(o + 8, true),
        expGainAvg: dv.getFloat32(o + 12, true),
        killsAvg: dv.getFloat32(o + 16, true),
        enemyHpRatioAvg: dv.getFloat32(o + 20, true),
        wonTurnAvg: dv.getFloat32(o + 24, true),
      });
    }
    return results;
  } finally {
    exp.dealloc(inPtr, bytes.length);
    exp.dealloc(candPtr, candBytes.length);
    exp.dealloc(outPtr, outCap);
  }
}
