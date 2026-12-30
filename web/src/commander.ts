// Classic DOS bridge protocol & AISTATE.BIN parser for 자동전투 (aiblob.asm / aibridge.ts).
//
// The patched MAIN.EXE writes AISTATE.BIN at the start of every player-side computer pass:
// one sequence byte followed by DGROUP:0000..fff0. This module decodes BattleState from that
// dump and provides the shared Classic DOS protocol constants and helpers.

import { maxHp } from './engine/battle/rules';
import {
  CLASS_COUNT,
  LEARN_TABLE_OFFSET,
  NONE,
  PLAYER_SLOTS,
  TACTIC_COUNT,
  UNIT_SLOTS,
  WEATHER_TYPE,
} from './engine/battle/types';
import { cstr } from './formats/tables';

export const STATE_FILE = 'AISTATE.BIN';
export const ORDER_FILE = 'AIORDER.BIN';
/** First byte of AIORDER.BIN when the custom AI is off: the game does not stop to wait. */
export const ORDERS_OFF = 0xff;

const UNITS = 0xe2a2;
const UNIT_SIZE = 14;
const OFFICERS = 0x7a94;
const OFFICER_SIZE = 0x2c;
const BATTLE = 0xe196;
const MASK = 0x3ad5;
const ON_RESERVE = 1;
const ON_FIELD = 2;
const ITEMS_DGROUP = 0xd09a;
const ITEM_RECORD_SIZE = 17;
const ITEM_SLOTS = 64;
const SCRIPT_CTX = 0xd4dc;

export const MODE_MOVE = 0;
export const MODE_ATTACK = 1;
export const MODE_HOLD = 2;
export const MODE_WAIT = 3;
export const MODE_MOVE_ONLY = 4;

export interface BattleUnit {
  slot: number;
  officer: number;
  name: string;
  x: number;
  y: number;
  target: number;
  tx: number;
  ty: number;
  mode: number;
  morale: number;
  troops: number;
  maxTroops: number;
  cls: number;
  level: number;
  exp: number;
  lead?: number;
  force?: number;
  intel: number;
  mp: number;
  flags: number;
  items?: number[];
}

export interface BattleState {
  seq: number;
  map: number;
  turn: number;
  turnLimit: number;
  width: number;
  height: number;
  /** Player units on the field that 자동전투 controls. */
  ours: BattleUnit[];
  enemies: BattleUnit[];
  /** Unspawned Status.Reserve units pre-loaded in slots 0..UNIT_SLOTS (reinforcements / ambushes). */
  reserves?: BattleUnit[];
  /** Every unit on the field, by slot. */
  bySlot: Map<number, BattleUnit>;
  /** The 15 player unit records as dumped (DS:0xe2a2, 14 bytes each). */
  playerRecords: Uint8Array;
  /** Slot of 유비 (DS:0), NONE when unknown. */
  leader: number;
  /** DS:0x4510 tactic learn table (36 * 19 bytes). */
  learnTable: Uint8Array;
  /** DS:0xe196 + 4 battle weather (0..5, see WEATHER_TYPE). */
  weather?: number;
  /** DS:0x7a84 & 0xf0 close-up battle scenes flag. */
  closeup?: boolean;
  /** DS:0xd09a live item table (64 entries: name at +0..+12, value at +0xf, type at +0x10). */
  itemTable?: { value: number; type: number; name?: string }[];
  /** DS:0xd4dc live scenario script context (chapter, stage, block, group, flags, victory/defeat targets). */
  scriptContext?: ScriptContextInfo;
  /** Live battle terrain copied from [DS:0x677a]:0x0f00 (reflects MAP_CHIP bridges/gates opened mid-battle). */
  liveTerrain?: Uint8Array;
}

/** Live scenario script state read from DS:0xd4dc (docs/SCRIPT.md). */
export interface ScriptContextInfo {
  chapter: number;
  stage: number;
  block: number;
  group: number;
  flags: Uint8Array;
  victoryEnabled: boolean;
  victoryOfficer: number;
  defeatEnabled: boolean;
  defeatOfficer: number;
}

export interface Order {
  slot: number;
  mode: number;
  target: number;
  tx: number;
  ty: number;
  text: string;
}

/** Base size of AISTATE.BIN: the sequence byte and DGROUP:0000..fff0. */
export const STATE_SIZE = 1 + 0xfff0;
/** Size of the live map terrain appended by aiblob.asm from [DS:0x677a]:0x0f00 (0x12c0 - 0x0f00). */
export const TERRAIN_DUMP_SIZE = 0x03c0;
/** Full size of AISTATE.BIN including live map terrain. */
export const STATE_SIZE_WITH_TERRAIN = STATE_SIZE + TERRAIN_DUMP_SIZE;

export function parseState(file: Uint8Array): BattleState | null {
  if (file.length !== STATE_SIZE && file.length !== STATE_SIZE_WITH_TERRAIN) return null;
  const ds = file.subarray(1, STATE_SIZE);
  const u16 = (o: number) => ds[o] | (ds[o + 1] << 8);
  const mask = u16(MASK);
  const ours: BattleUnit[] = [];
  const enemies: BattleUnit[] = [];
  const reserves: BattleUnit[] = [];
  const bySlot = new Map<number, BattleUnit>();
  for (let slot = 0; slot < UNIT_SLOTS; slot++) {
    const r = UNITS + slot * UNIT_SIZE;
    const st = ds[r + 9];
    if (st !== ON_FIELD && st !== ON_RESERVE) continue;
    const officer = u16(r);
    if (officer === 0xffff) continue;
    const o = OFFICERS + officer * OFFICER_SIZE;
    if (o + OFFICER_SIZE > ds.length) continue;
    const cls = ds[o + 0x20];
    const level = ds[o + 0x21];
    const rawItems = Array.from(ds.subarray(o + 0x23, o + 0x2b));
    const items = rawItems.every((b) => b === 0) ? new Array(8).fill(NONE) : rawItems;
    const u: BattleUnit = {
      slot,
      officer,
      name: cstr(ds.subarray(o + 6, o + 12)),
      x: ds[r + 3],
      y: ds[r + 4],
      target: ds[r + 5],
      tx: ds[r + 6],
      ty: ds[r + 7],
      mode: ds[r + 0xb],
      morale: ds[r + 0xc],
      troops: u16(o + 0x1e),
      maxTroops: cls < CLASS_COUNT && level > 0 ? maxHp({ cls, level } as Parameters<typeof maxHp>[0]) : 0,
      cls,
      level,
      exp: ds[o + 0x22],
      lead: ds[o + 0x18],
      force: ds[o + 0x19],
      intel: ds[o + 0x1a],
      mp: ds[r + 0xd],
      flags: ds[r + 0xa],
      items,
    };
    if (st === ON_RESERVE) {
      reserves.push(u);
      continue;
    }
    bySlot.set(slot, u);
    if (slot >= PLAYER_SLOTS) enemies.push(u);
    else if (mask & (1 << slot)) ours.push(u);
  }
  const itemTable: { value: number; type: number; name?: string }[] = [];
  let hasItems = false;
  for (let i = 0; i < ITEM_SLOTS; i++) {
    const base = ITEMS_DGROUP + i * ITEM_RECORD_SIZE;
    const value = ds[base + 0xf];
    const type = ds[base + 0x10];
    const name = cstr(ds.subarray(base, base + 13));
    if (value !== 0 || type !== 0 || name.length > 0) hasItems = true;
    itemTable.push(name ? { value, type, name } : { value, type });
  }
  const chapter = u16(SCRIPT_CTX);
  const stage = u16(SCRIPT_CTX + 2);
  const block = u16(SCRIPT_CTX + 4);
  const group = u16(SCRIPT_CTX + 6);
  const mapKind = (ds[SCRIPT_CTX + 0xb] & 0xf0) >> 4;
  const victoryEnabled = u16(SCRIPT_CTX + 0x3bc) !== 0;
  const victoryOfficer = u16(SCRIPT_CTX + 0x3be);
  const defeatEnabled = u16(SCRIPT_CTX + 0x3c0) !== 0;
  const defeatOfficer = u16(SCRIPT_CTX + 0x3c2);
  const hasScriptCtx =
    chapter <= 4 &&
    stage < 16 &&
    (mapKind === 3 || victoryEnabled || defeatEnabled || block > 0 || chapter > 0 || stage > 0);
  const scriptContext: ScriptContextInfo | undefined = hasScriptCtx
    ? {
        chapter,
        stage,
        block,
        group,
        flags: ds.slice(SCRIPT_CTX + 0x11, SCRIPT_CTX + 0x11 + 32),
        victoryEnabled,
        victoryOfficer,
        defeatEnabled,
        defeatOfficer,
      }
    : undefined;
  const width = ds[0xe194];
  const height = ds[0xe195];
  const cellCount = width * height;
  const liveTerrain =
    file.length === STATE_SIZE_WITH_TERRAIN && cellCount > 0 && cellCount <= TERRAIN_DUMP_SIZE
      ? file.slice(STATE_SIZE, STATE_SIZE + cellCount)
      : undefined;
  return {
    seq: file[0],
    map: ds[BATTLE],
    turn: ds[BATTLE + 2],
    turnLimit: ds[BATTLE + 3],
    width,
    height,
    ours,
    enemies,
    ...(reserves.length ? { reserves } : {}),
    bySlot,
    playerRecords: ds.slice(UNITS, UNITS + PLAYER_SLOTS * UNIT_SIZE),
    leader: ds[0] < PLAYER_SLOTS ? ds[0] : NONE,
    learnTable: ds.slice(LEARN_TABLE_OFFSET, LEARN_TABLE_OFFSET + TACTIC_COUNT * CLASS_COUNT),
    weather: ds[BATTLE + 4] < WEATHER_TYPE.length ? ds[BATTLE + 4] : 0,
    closeup: (ds[0x7a84] & 0xf0) === 0,
    itemTable: hasItems ? itemTable : undefined,
    scriptContext,
    liveTerrain,
  };
}

/** True if advancing this officer to Lv.99 wraps maxMp (256 -> 0 in the u8 MP field). */
export function hasMpOverflowRisk(u: Pick<BattleUnit, 'intel' | 'level'>): boolean {
  return u.intel === 94 && u.level >= 98;
}

/** True when an enemy is stationary (MODE_HOLD) or reactive/asleep until entered (MODE_WAIT). */
export function isSleepingEnemy(e: Pick<BattleUnit, 'mode'>): boolean {
  return e.mode === MODE_HOLD || e.mode === MODE_WAIT;
}

/** Encodes a legacy Format v1 AIORDER.BIN packet (1 + 210 bytes, never emits ghost-prone preMoves). */
export function orderFile(
  s: BattleState,
  orders: Order[],
  _actions: unknown[] = [],
  _itemActions: unknown[] = [],
  _preMoves: unknown[] = [],
): Uint8Array {
  const out = new Uint8Array(1 + s.playerRecords.length);
  out[0] = s.seq;
  out.set(s.playerRecords, 1);
  for (const o of orders) {
    const r = 1 + o.slot * UNIT_SIZE;
    out[r + 5] = o.target;
    out[r + 6] = o.tx;
    out[r + 7] = o.ty;
    out[r + 0xb] = o.mode;
  }
  return out;
}
