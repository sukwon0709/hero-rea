// Classic mode: the custom battle AI ("지휘형" commander) for 자동전투.
//
// The patched MAIN.EXE (autobattle.ts, asm/aiblob.asm) writes AISTATE.BIN at the start of every
// player-side computer pass while 자동전투 is on: one sequence byte, then DGROUP:0000..fff0. This
// module reads the battle from that dump and gives orders to the player's units. The orders are
// the unit fields the game's own AI already follows (docs/BATTLE.md "AI"): mode (+0xb), target
// slot (+5) and target cell (+6,+7). The game then moves and attacks with its usual rules, so the
// orders say where to go and whom to chase, not how to fight.
//
// Strategy:
// - Weak units (troops at or below 40% of the maximum, morale below 40, or 유비 at 60%) go to the
//   nearest free village, fortress or barracks (they recover there) without attacking, and hold
//   once they are on one.
// - The others pick one enemy together: the enemy commander when it is close enough, else the
//   enemy that is weakest for its distance. Units within reach chase it; the rest attack the
//   nearest enemy as usual.
//
// That is DEFAULT_STRATEGY. A Strategy changes the thresholds and the focus rule and gives single
// officers a role (charge, guard 유비, hold). Its situation rules change those settings while their
// conditions hold ("when the enemy commander is below half, everyone charges"); they are checked
// every turn here, so a battle never waits for the API. The page can make a Strategy from a
// prompt (strategyprompt.ts).

import { healingItemSpec, healUseful } from './engine/battle/combat';
import { rangeCells, type Field } from './engine/battle/hex';
import {
  attackPower,
  castableTactics,
  combatExp,
  defencePower,
  healAmounts,
  healKind,
  type ItemLookup,
  maxHp,
  moraleDrop,
  moraleLoss,
  physicalDamage,
  Rng,
  tacticDamage,
  tacticSucceeds,
  tacticTerrainOk,
  tryCure,
} from './engine/battle/rules';
import { tacticBookSpec } from './level99';
import {
  CLASS_BAND,
  CLASS_COUNT,
  CLASS_MOVE,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SORCERER,
  CLASS_SUPPLY,
  LEARN_TABLE_OFFSET,
  moveCost,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  TACTIC_COUNT,
  TACTIC_MP,
  TACTIC_POWER,
  TERRAIN_BARRACKS,
  TERRAIN_FOREST,
  TERRAIN_FORTRESS,
  TERRAIN_VILLAGE,
  terrainDefence,
  UNIT_SLOTS,
  UnitFlag,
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
const MASK = 0x3ad5; // player units that were player-controlled when 자동전투 started (autobattle.ts)
const ON_FIELD = 2;

export const MODE_MOVE = 0;
export const MODE_ATTACK = 1;
export const MODE_HOLD = 2;
export const MODE_WAIT = 3; // stay, attack only what is in reach
export const MODE_MOVE_ONLY = 4;

export const RECOVERY = new Set([TERRAIN_VILLAGE, TERRAIN_FORTRESS, TERRAIN_BARRACKS]);
const ITEMS_DGROUP = 0xd09a; // 64 x 17-byte live item table in DGROUP (types.ts: ItemInfo)
const ITEM_RECORD_SIZE = 17;
const ITEM_SLOTS = 64;
/** Cells within which a unit chases the focus target instead of its nearest enemy. */
const CHASE_RANGE = 8;
/** Cells within which the enemy commander becomes the focus. */
const COMMANDER_RANGE = 12;
const ENEMY_COMMANDER = PLAYER_SLOTS; // slot 15

const FINISH_TURNS = 3; // switch from EXP farming to boss kill with <= 3 turns left
const MAX_ACTIONS = 15; // max tactic actions accepted by aiblob.asm
const MAX_ITEM_RECORDS = 15; // max healing-item records accepted by aiblob.asm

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

/** Direct tactic cast sent in extended AIORDER.BIN (executed safely in DGROUP by aiblob.asm). */
export interface TacticAction {
  slot: number;
  tactic: number;
  target: number;
  exp: number;
  /** Korean, for the page's log. */
  text: string;
}

/** Direct healing item use sent in trailing AIORDER.BIN item queue (executed in DGROUP by aiblob.asm). */
export interface ItemAction {
  slot: number;
  itemIdx: number;
  itemId: number;
  target: number;
  /** Korean, for the page's log. */
  text: string;
}

/** Direct pre-move sent in AIORDER.BIN pre-move queue (executed in DGROUP + mapSeg:unitAt before tactics/items). */
export interface PreMove {
  slot: number;
  x: number;
  y: number;
  /** Korean, for the page's log. */
  text: string;
}

/** Size of AISTATE.BIN: the sequence byte and DGROUP:0000..fff0. */
export const STATE_SIZE = 1 + 0xfff0;
const SCRIPT_CTX = 0xd4dc;

export function parseState(file: Uint8Array): BattleState | null {
  if (file.length !== STATE_SIZE) return null;
  const ds = file.subarray(1);
  const u16 = (o: number) => ds[o] | (ds[o + 1] << 8);
  const mask = u16(MASK);
  const ours: BattleUnit[] = [];
  const enemies: BattleUnit[] = [];
  const bySlot = new Map<number, BattleUnit>();
  for (let slot = 0; slot < UNIT_SLOTS; slot++) {
    const r = UNITS + slot * UNIT_SIZE;
    if (ds[r + 9] !== ON_FIELD) continue;
    const officer = u16(r);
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
  return {
    seq: file[0],
    map: ds[BATTLE],
    turn: ds[BATTLE + 2],
    turnLimit: ds[BATTLE + 3],
    width: ds[0xe194],
    height: ds[0xe195],
    ours,
    enemies,
    bySlot,
    playerRecords: ds.slice(UNITS, UNITS + PLAYER_SLOTS * UNIT_SIZE),
    leader: ds[0] < PLAYER_SLOTS ? ds[0] : NONE,
    learnTable: ds.slice(LEARN_TABLE_OFFSET, LEARN_TABLE_OFFSET + TACTIC_COUNT * CLASS_COUNT),
    weather: ds[BATTLE + 4] < WEATHER_TYPE.length ? ds[BATTLE + 4] : 0,
    closeup: (ds[0x7a84] & 0xf0) === 0,
    itemTable: hasItems ? itemTable : undefined,
    scriptContext,
  };
}

/** True if advancing this officer to Lv.99 wraps maxMp (256 -> 0 in the u8 MP field). */
export function hasMpOverflowRisk(u: Pick<BattleUnit, 'intel' | 'level'>): boolean {
  return u.intel === 94 && u.level >= 98;
}

export interface Order {
  slot: number;
  mode: number;
  target: number;
  tx: number;
  ty: number;
  /** Korean, for the page's log. */
  text: string;
}

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const ratio = (u: BattleUnit) => (u.maxTroops ? u.troops / u.maxTroops : 1);

/** What a unit does when it is not retreating. */
export type Role = 'free' | 'charge' | 'guard' | 'hold';
export const ROLES: Role[] = ['free', 'charge', 'guard', 'hold'];
/** Which enemy the units attack together. */
export type FocusRule = 'commander' | 'weakest' | 'nearest';
export const FOCUS_RULES: FocusRule[] = ['commander', 'weakest', 'nearest'];

export interface UnitRule {
  /** Officer name as the game shows it (유비, 관우, ...). */
  name: string;
  role: Role;
  /** Troop fraction at which this unit retreats; null = the strategy's value. 0 = never. */
  retreatAt: number | null;
}

export type TacticOrder = 'support-first' | 'area-first' | 'debuff-first' | 'balanced';
export const TACTIC_ORDERS: TacticOrder[] = ['support-first', 'area-first', 'debuff-first', 'balanced'];
export type BandRole = 'hold' | 'safe-follow';
export const BAND_ROLES: BandRole[] = ['hold', 'safe-follow'];
export type MidCombatMode = 'clear-adds' | 'attack-nearest' | 'focus-commander';
export const MID_COMBAT_MODES: MidCombatMode[] = ['clear-adds', 'attack-nearest', 'focus-commander'];
export type LeaderRole = 'normal' | 'safe-rear' | 'evasive';
export const LEADER_ROLES: LeaderRole[] = ['normal', 'safe-rear', 'evasive'];
export type TerrainSense = 'off' | 'smart' | 'cautious';
export const TERRAIN_SENSES: TerrainSense[] = ['off', 'smart', 'cautious'];

export interface FarmingParams {
  /** Stop killing enemies when at most this many remain (1..4). */
  spareEnemies: number;
  /** Switch to boss finish when remaining turns <= this (1..8). */
  finishTurns: number;
  /** Priority ordering for direct EXP-farming tactic casts. */
  tacticOrder: TacticOrder;
  /** Whether the 군악대 holds position or gently walks toward isolated casters. */
  bandRole?: BandRole;
  /** Enemy commander HP fraction below which non-finishers yield the +48 kill bonus (0.15..0.5). */
  bossMargin?: number;
  /** Allow queueing +8/+12 EXP tactics even while more than spareEnemies remain. */
  allowEarlyFarm?: boolean;
  /** Mid-battle targeting mode while more than spareEnemies remain. */
  midCombat?: MidCombatMode;
  /** How strictly the player leader (유비) avoids danger (game over if leader falls). */
  leaderRole?: LeaderRole;
  /** Avoid enemy tactic-vulnerable terrain (plains/wasteland/water/forest) and stage outside enemy range. */
  terrainSense?: TerrainSense;
}

export const DEFAULT_FARMING_PARAMS: Required<FarmingParams> = {
  spareEnemies: 2,
  finishTurns: FINISH_TURNS,
  tacticOrder: 'support-first',
  bandRole: 'hold',
  bossMargin: 0.25,
  allowEarlyFarm: false,
  midCombat: 'clear-adds',
  leaderRole: 'normal',
  terrainSense: 'smart',
};

/**
 * The commander's settings. The page can fill them from a player's prompt (strategyprompt.ts);
 * DEFAULT_STRATEGY is the behaviour described at the top of this file.
 */
export interface Strategy {
  /** Korean one-line description, shown in the page. */
  summary: string;
  focus: FocusRule;
  /** Cells within which units chase the focus target (role free). */
  chaseRange: number;
  /** Troop fraction at or below which a unit retreats to recover; 0 = never. */
  retreatAt: number;
  /** The same for 유비. */
  leaderRetreatAt: number;
  /** Enable EXP/tactic farming mode (band battery, spare last enemy, direct tactic queue). */
  farming: boolean;
  /** Evolvable tuning knobs used when farming is true. */
  farmingParams?: FarmingParams;
  units: UnitRule[];
  /** Situational changes, checked every turn in order; a later rule that holds wins. */
  rules: SituationRule[];
  /** Korean notes on the parts of the player's prompt these settings cannot express. */
  ignored: string[];
}

/** A battle situation a rule can test. `value` and `name` are read only by the kinds that need them. */
export type ConditionKind =
  | 'turnAtLeast' // the turn shown in the game (1, 2, ...) >= value
  | 'turnBelow' // ... < value
  | 'enemyCommanderBelow' // enemy commander's troop fraction <= value
  | 'enemyCommanderWithin' // some unit of ours within value cells of the enemy commander
  | 'leaderBelow' // 유비's troop fraction <= value
  | 'unitBelow' // the officer `name`: troop fraction <= value
  | 'unitGone' // the officer `name` is not on the field any more
  | 'oursAtMost' // our units on the field <= value
  | 'enemiesAtMost' // enemy units on the field <= value
  | 'outnumbered' // fewer units than the enemy
  | 'strengthBelow'; // our total troops / enemy total troops <= value
export const CONDITION_KINDS: ConditionKind[] = [
  'turnAtLeast',
  'turnBelow',
  'enemyCommanderBelow',
  'enemyCommanderWithin',
  'leaderBelow',
  'unitBelow',
  'unitGone',
  'oursAtMost',
  'enemiesAtMost',
  'outnumbered',
  'strengthBelow',
];

export interface Condition {
  kind: ConditionKind;
  value: number;
  name: string;
}

/** While every condition holds, the given settings replace the strategy's. */
export interface SituationRule {
  /** Korean, for the page and the log. */
  note: string;
  when: Condition[];
  focus: FocusRule | null;
  chaseRange: number | null;
  retreatAt: number | null;
  leaderRetreatAt: number | null;
  /** One role for every unit (unit rules below still win). */
  allRole: Role | null;
  /** Replace these officers' rules. */
  units: UnitRule[];
}

export const DEFAULT_STRATEGY: Strategy = {
  summary: '기본 전략: 적 대장이나 약한 적을 집중 공격하고, 약해진 부대는 회복 지형으로 후퇴',
  focus: 'commander',
  chaseRange: CHASE_RANGE,
  retreatAt: 0.4,
  leaderRetreatAt: 0.6,
  farming: false,
  units: [],
  rules: [],
  ignored: [],
};

/** Ready-made preset for leveling officers toward Lv.99 before clearing the battle. */
export const FARMING_STRATEGY: Strategy = {
  summary: 'Lv.99 파밍 전략: 적 2기 이하 시 보존·군악대 집결 후 책략(+8/+12 EXP) 시전, 종료 3턴 전 보스 마무리',
  focus: 'weakest',
  chaseRange: 10,
  retreatAt: 0.5,
  leaderRetreatAt: 0.7,
  farming: true,
  units: [],
  rules: [],
  ignored: [],
};

/** Champion strategy evolved across 9 scenarios × 8 seeds (G480/8192 converged, 4,296 unique genomes, terrainSense: 'smart'): 97.2% win (70/72), 2/72 leader deaths, 76% leader min HP, +411 EXP (+1.99 Lv), 0 MP overflows. */
export const EVOLVED_STRATEGY: Strategy = {
  summary: '진화 챔피언 (지형·사정거리·유비보호 9×8): 승률 97.2%, 유비사망 2/72 (최소HP 76%), +411 EXP (+1.99 Lv)',
  focus: 'commander',
  chaseRange: 11,
  retreatAt: 0.15,
  leaderRetreatAt: 0.75,
  farming: true,
  farmingParams: {
    spareEnemies: 1,
    finishTurns: 4,
    tacticOrder: 'balanced',
    bandRole: 'hold',
    bossMargin: 0.3,
    allowEarlyFarm: false,
    midCombat: 'attack-nearest',
    leaderRole: 'safe-rear',
    terrainSense: 'smart',
  },
  units: [],
  rules: [],
  ignored: [],
};

const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;

const objects = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : [])
    .filter((x) => x && typeof x === 'object')
    .slice(0, max) as Record<string, unknown>[];
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/** A number in [lo, hi], or null when it is missing or negative ("keep"). */
const optional = (v: unknown, lo: number, hi: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(hi, Math.max(lo, v)) : null;

function sanitizeUnits(v: unknown): UnitRule[] {
  return objects(v, 30)
    .filter((u) => text(u.name, 12) !== '')
    .map((u) => ({
      name: text(u.name, 12),
      role: ROLES.includes(u.role as Role) ? (u.role as Role) : 'free',
      retreatAt: optional(u.retreatAt, 0, 1),
    }));
}

function sanitizeRule(r: Record<string, unknown>): SituationRule {
  const chase = optional(r.chaseRange, 0, 40);
  return {
    note: text(r.note, 120),
    when: objects(r.when, 4)
      .filter((c) => CONDITION_KINDS.includes(c.kind as ConditionKind))
      .map((c) => ({
        kind: c.kind as ConditionKind,
        value: typeof c.value === 'number' && Number.isFinite(c.value) ? c.value : 0,
        name: text(c.name, 12),
      })),
    focus: FOCUS_RULES.includes(r.focus as FocusRule) ? (r.focus as FocusRule) : null,
    chaseRange: chase === null ? null : Math.round(chase),
    retreatAt: optional(r.retreatAt, 0, 1),
    leaderRetreatAt: optional(r.leaderRetreatAt, 0, 1),
    allRole: ROLES.includes(r.allRole as Role) ? (r.allRole as Role) : null,
    units: sanitizeUnits(r.units),
  };
}

export function sanitizeFarmingParams(raw: unknown): FarmingParams {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_FARMING_PARAMS;
  const out: FarmingParams = {
    spareEnemies: Math.round(clamp(o.spareEnemies, 1, 4, d.spareEnemies)),
    finishTurns: Math.round(clamp(o.finishTurns, 1, 8, d.finishTurns)),
    tacticOrder: TACTIC_ORDERS.includes(o.tacticOrder as TacticOrder) ? (o.tacticOrder as TacticOrder) : d.tacticOrder,
  };
  if (o.bandRole !== undefined) out.bandRole = BAND_ROLES.includes(o.bandRole as BandRole) ? (o.bandRole as BandRole) : d.bandRole;
  if (o.bossMargin !== undefined) out.bossMargin = Number(clamp(o.bossMargin, 0.15, 0.5, d.bossMargin).toFixed(2));
  if (o.allowEarlyFarm !== undefined) out.allowEarlyFarm = o.allowEarlyFarm === true;
  if (o.midCombat !== undefined) out.midCombat = MID_COMBAT_MODES.includes(o.midCombat as MidCombatMode) ? (o.midCombat as MidCombatMode) : d.midCombat;
  if (o.leaderRole !== undefined) out.leaderRole = LEADER_ROLES.includes(o.leaderRole as LeaderRole) ? (o.leaderRole as LeaderRole) : d.leaderRole;
  if (o.terrainSense !== undefined) out.terrainSense = TERRAIN_SENSES.includes(o.terrainSense as TerrainSense) ? (o.terrainSense as TerrainSense) : d.terrainSense;
  return out;
}

/** A Strategy from untrusted JSON (the model's answer, localStorage): unknown values fall back to the default. */
export function sanitizeStrategy(raw: unknown): Strategy {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_STRATEGY;
  const out: Strategy = {
    summary: text(o.summary, 200) || d.summary,
    focus: FOCUS_RULES.includes(o.focus as FocusRule) ? (o.focus as FocusRule) : d.focus,
    chaseRange: Math.round(clamp(o.chaseRange, 0, 40, d.chaseRange)),
    retreatAt: clamp(o.retreatAt, 0, 1, d.retreatAt),
    leaderRetreatAt: clamp(o.leaderRetreatAt, 0, 1, d.leaderRetreatAt),
    farming: o.farming === true,
    units: sanitizeUnits(o.units),
    // A rule without conditions would always hold: it belongs in the base settings, so drop it.
    rules: objects(o.rules, 20)
      .map(sanitizeRule)
      .filter((r) => r.when.length > 0),
    ignored: (Array.isArray(o.ignored) ? o.ignored : [])
      .map((x) => text(x, 200))
      .filter(Boolean)
      .slice(0, 10),
  };
  if (o.farmingParams && typeof o.farmingParams === 'object') {
    out.farmingParams = sanitizeFarmingParams(o.farmingParams);
  }
  return out;
}

function holds(c: Condition, s: BattleState): boolean {
  const commander = s.enemies.find((e) => e.slot === ENEMY_COMMANDER);
  const named = s.ours.find((u) => u.name === c.name) ?? [...s.bySlot.values()].find((u) => u.slot < PLAYER_SLOTS && u.name === c.name);
  const total = (us: BattleUnit[]) => us.reduce((a, u) => a + u.troops, 0);
  const leader = s.bySlot.get(s.leader);
  switch (c.kind) {
    case 'turnAtLeast':
      return s.turn + 1 >= c.value;
    case 'turnBelow':
      return s.turn + 1 < c.value;
    case 'enemyCommanderBelow':
      return !!commander && ratio(commander) <= c.value;
    case 'enemyCommanderWithin':
      return !!commander && s.ours.some((u) => dist(u, commander) <= c.value);
    case 'leaderBelow':
      return !!leader && ratio(leader) <= c.value;
    case 'unitBelow':
      return !!named && ratio(named) <= c.value;
    case 'unitGone':
      return c.name !== '' && !named;
    case 'oursAtMost':
      return s.ours.length <= c.value;
    case 'enemiesAtMost':
      return s.enemies.length <= c.value;
    case 'outnumbered':
      return s.ours.length < s.enemies.length;
    case 'strengthBelow':
      return total(s.enemies) > 0 && total(s.ours) / total(s.enemies) <= c.value;
  }
}

/** The settings for this turn: `st` with every rule whose conditions hold applied in order. */
export function resolveStrategy(s: BattleState, st: Strategy): { strategy: Strategy; active: SituationRule[] } {
  const active = st.rules.filter((r) => r.when.every((c) => holds(c, s)));
  if (!active.length) return { strategy: st, active };
  const out: Strategy = { ...st, units: [...st.units] };
  for (const r of active) {
    if (r.focus) out.focus = r.focus;
    if (r.chaseRange !== null) out.chaseRange = r.chaseRange;
    if (r.retreatAt !== null) out.retreatAt = r.retreatAt;
    if (r.leaderRetreatAt !== null) out.leaderRetreatAt = r.leaderRetreatAt;
    if (r.allRole) {
      const role = r.allRole;
      const others = out.units.filter((x) => !s.ours.some((u) => u.name === x.name));
      // Every unit takes the role; an officer keeps their own retreat threshold.
      out.units = [...s.ours.map((u) => ({ name: u.name, role, retreatAt: ruleOf(out, u)?.retreatAt ?? null })), ...others];
    }
    for (const u of r.units) out.units = [u, ...out.units.filter((x) => x.name !== u.name)];
  }
  return { strategy: out, active };
}

function ruleOf(st: Strategy, u: BattleUnit): UnitRule | undefined {
  return st.units.find((r) => r.name === u.name);
}

function isWeak(u: BattleUnit, s: BattleState, st: Strategy, finishNow = false, remaining = Infinity): boolean {
  const rule = ruleOf(st, u);
  const at = rule?.retreatAt ?? (u.slot === s.leader ? st.leaderRetreatAt : st.retreatAt);
  if (at <= 0) return false;
  if (u.slot !== s.leader && finishNow) {
    // Never pull fighters off the boss in the final 4 turns (no time to walk to a fort and return)
    // and never retreat purely on low morale during finish breakthrough.
    if (remaining <= 4) return false;
    return ratio(u) <= Math.min(at, 0.25);
  }
  // Low morale alone should only trigger retreat when the unit is also meaningfully hurt (< 70% HP),
  // preventing healthy frontliners from trekking 20 tiles to a corner village late in long battles.
  return ratio(u) <= at || (u.morale < 40 && ratio(u) < 0.7);
}

function needsExp(u: BattleUnit): boolean {
  return u.level < 99 && !hasMpOverflowRisk(u);
}

function getFarmingParams(st: Strategy): Required<FarmingParams> {
  return { ...DEFAULT_FARMING_PARAMS, ...(st.farmingParams ?? {}) };
}

export function estimateFinishTurns(s: BattleState, baseFinishTurns: number, terrain: Uint8Array | null = null): number {
  const cmd = s.enemies.find((e) => e.slot === ENEMY_COMMANDER) ?? s.enemies[0];
  if (!cmd || !s.ours.length) return baseFinishTurns;
  const dists = s.ours.map((u) => dist(u, cmd));
  const minDistToCmd = Math.min(...dists);
  const avgDistToCmd = dists.reduce((a, b) => a + b, 0) / dists.length;
  // Account for terrain-slowed squad march (~2.3 tiles/turn avg), boss regen on fortress/recovery tiles, and guard breach.
  const cmdOnRecovery = terrain ? RECOVERY.has(terrain[cmd.y * s.width + cmd.x]) : false;
  const regenExtra = cmdOnRecovery ? 2 : 0;
  const travelNeeded = Math.max(Math.ceil(avgDistToCmd / 2.3) + 3, Math.ceil(minDistToCmd / 2.6) + 2) + regenExtra;
  const cap = s.turnLimit > 0 ? Math.max(baseFinishTurns, Math.floor(s.turnLimit * 0.65)) : baseFinishTurns;
  return Math.max(baseFinishTurns, Math.min(18, cap, travelNeeded));
}

function inFinishPhase(s: BattleState, params: Required<FarmingParams>, terrain: Uint8Array | null = null): boolean {
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  return remaining <= estimateFinishTurns(s, params.finishTurns, terrain) || !s.ours.some(needsExp);
}

export function minEnemyDist(s: BattleState, cell: { x: number; y: number }): number {
  let d = Infinity;
  for (const e of s.enemies) d = Math.min(d, dist(e, cell));
  return d;
}

/** Max Manhattan attack distance matching hex.ts rangeCells for CLASS_RANGE 0..4. */
export function classReach(cls: number): number {
  const r = CLASS_RANGE[cls] ?? 0;
  if (r === 0xff) return 0;
  return [1, 2, 2, 3, 4][r] ?? 1;
}

export function isSleepingEnemy(e: Pick<BattleUnit, 'mode'>): boolean {
  return e.mode === MODE_HOLD || e.mode === MODE_WAIT;
}

export interface EnemyThreatInfo {
  unit: BattleUnit;
  move: number;
  moveType: number;
  atkReach: number;
  atkRangeType: number;
  atkPower: number;
  tacReach: number;
  tacShape: number;
  elems: number[]; // castable attack elements: 0 fire, 1 water(탁류), 2 rock
  bestElemPower: number;
  hasDebuff: boolean;
  /** True when the enemy is stationary (MODE_HOLD) or reactive/asleep until entered (MODE_WAIT). */
  sleeping: boolean;
  /** Exact terrain-cost attackable cell mask (computed when buildTacticalMap opts.exactReach = true). */
  atkMask?: Uint8Array;
  /** Exact terrain-cost tactic-reachable cell mask (computed when buildTacticalMap opts.exactReach = true). */
  tacMask?: Uint8Array;
}

export interface TacticalMap {
  rain: boolean;
  threats: EnemyThreatInfo[];
  hasMobileEnemies: boolean;
  hasSleepingEnemies: boolean;
  defAt(idx: number): number;
  attackersAt(x: number, y: number): number;
  /** Number of actively advancing (non-HOLD/WAIT) enemies able to strike (x, y). */
  activeAttackersAt(x: number, y: number): number;
  /** Number of sleeping (MODE_WAIT) or fixed (MODE_HOLD) enemies triggered/able to strike (x, y). */
  sleepingAttackersAt(x: number, y: number): number;
  /** Elemental (and when `unitIntel` is given, intel-scaled + confusion) tactic hazard at `(x, y)`. */
  elemHazardAt(x: number, y: number, idx: number, unitIntel?: number): number;
  /** Estimated worst-case 1-turn incoming damage if `u` stands at `(x, y)` (chokepoint- & intel-aware). */
  incomingDamageAt(u: BattleUnit, x: number, y: number, idx: number, activeOnly?: boolean): number;
  /** Number of passable orthogonal neighbors (0..4); 1..2 indicates a strong chokepoint/bridge/gate. */
  openNeighborsAt(x: number, y: number): number;
  /** Relative terrain & chokepoint value: own DEF + (own DEF - avg attacker tile DEF) + choke + recovery. */
  terrainAdvantageAt(x: number, y: number, idx: number): number;
}

export interface TacticalMapOptions {
  /** Precompute exact terrain-cost BFS reachability masks per enemy (fast for once-per-turn planning). */
  exactReach?: boolean;
  items?: ItemLookup;
}

const TERRAIN_GEOM_CACHE = new WeakMap<
  Uint8Array,
  { w: number; h: number; openMap: Uint8Array; advMap: Int16Array }
>();

export function buildTacticalMap(
  s: BattleState,
  terrain: Uint8Array,
  opts: TacticalMapOptions = {},
): TacticalMap {
  const rain = WEATHER_TYPE[s.weather ?? 0] === RAIN;
  const nCells = s.width * s.height;
  const gridField = { width: s.width, height: s.height } as Field;
  const lookup: ItemLookup = opts.items ?? (s.itemTable ? (id: number) => s.itemTable?.[id] : () => undefined);
  const exactReach = Boolean(opts.exactReach);

  const threats: EnemyThreatInfo[] = s.enemies.map((e) => {
    const sleeping = isSleepingEnemy(e);
    // MODE_HOLD never moves (ai.ts: evaluateReachable(s, u, 0)); MODE_WAIT moves only once a foe enters range.
    const move = e.mode === MODE_HOLD ? 0 : (CLASS_MOVE[e.cls] ?? 4);
    const moveType = CLASS_MOVE_TYPE[e.cls] ?? 0;
    const atkRangeType = CLASS_RANGE[e.cls] ?? 0;
    const atkReach = classReach(e.cls);
    const atkPower = exactReach && atkReach > 0 ? attackPower(unitToOfficer(e), e.morale, lookup) : -1;
    const elems: number[] = [];
    let bestElemPower = 0;
    let hasDebuff = false;
    let tacRange = 0;
    let tacShape = 0;
    if (e.mp >= 4 && (e.flags & UnitFlag.Confused) === 0) {
      const avail = castableTactics({ cls: e.cls, level: e.level } as Parameters<typeof castableTactics>[0], e.mp, s.learnTable);
      for (const t of avail) {
        if (t <= 14) {
          const el = Math.trunc(t / 5);
          if (el === 0 && rain) continue;
          if (!elems.includes(el)) elems.push(el);
          const pw = TACTIC_POWER[t] ?? 0;
          if (pw > bestElemPower) bestElemPower = pw;
          if (pw > tacShape) tacShape = pw;
        } else if (t <= 20) {
          hasDebuff = true;
          const pw = TACTIC_POWER[t] ?? 0;
          if (pw > tacShape) tacShape = pw;
        }
      }
      if (elems.length || hasDebuff) {
        tacRange = e.cls === CLASS_SORCERER || tacShape >= 1 ? 3 : 2;
      }
      // Fallback: if learnTable wasn't populated for an enemy sorcerer with MP, still respect fire/water risk.
      if (!elems.length && !hasDebuff && e.cls === CLASS_SORCERER && s.learnTable.every((v) => v === 0xff)) {
        if (!rain) elems.push(0);
        elems.push(1);
        bestElemPower = 1;
        tacShape = 1;
        tacRange = 3;
      }
    }

    let atkMask: Uint8Array | undefined;
    let tacMask: Uint8Array | undefined;
    if (exactReach && (e.flags & UnitFlag.Confused) === 0 && (atkReach > 0 || tacRange > 0)) {
      const startIdx = e.y * s.width + e.x;
      const distCost = new Int16Array(nCells).fill(999);
      distCost[startIdx] = 0;
      const qx: number[] = [e.x];
      const qy: number[] = [e.y];
      const qc: number[] = [0];
      for (let qi = 0; qi < qx.length; qi++) {
        const cx = qx[qi];
        const cy = qy[qi];
        const cc = qc[qi];
        if (cc >= move) continue;
        for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= s.width || ny >= s.height) continue;
          const nIdx = ny * s.width + nx;
          const step = moveCost(moveType, terrain[nIdx]);
          if (step >= 255) continue;
          const nc = cc + step;
          if (nc > move || nc >= distCost[nIdx]) continue;
          distCost[nIdx] = nc;
          qx.push(nx);
          qy.push(ny);
          qc.push(nc);
        }
      }
      if (atkReach > 0 && atkRangeType !== 0xff) {
        atkMask = new Uint8Array(nCells);
        for (let i = 0; i < qx.length; i++) {
          for (const [rx, ry] of rangeCells(gridField, qx[i], qy[i], atkRangeType, false)) {
            atkMask[ry * s.width + rx] = 1;
          }
        }
      }
      if (tacRange > 0) {
        tacMask = new Uint8Array(nCells);
        const shape = (tacShape > 0 ? tacShape : e.cls === CLASS_SORCERER ? 1 : 0) | 0x80;
        for (let i = 0; i < qx.length; i++) {
          for (const [rx, ry] of rangeCells(gridField, qx[i], qy[i], shape, false)) {
            tacMask[ry * s.width + rx] = 1;
          }
        }
      }
    }

    return {
      unit: e,
      move,
      moveType,
      atkReach,
      atkRangeType,
      atkPower,
      tacReach: tacRange > 0 ? move + tacRange : 0,
      tacShape,
      elems,
      bestElemPower,
      hasDebuff,
      sleeping,
      atkMask,
      tacMask,
    };
  });

  const hasMobileEnemies = threats.some((th) => !th.sleeping);
  const hasSleepingEnemies = threats.some((th) => th.sleeping);

  const defAt = (idx: number) => {
    const d = terrainDefence(terrain[idx]);
    return d >= 255 ? -1 : d;
  };

  // Static terrain geometry (open orthogonal neighbors + relative terrain/chokepoint advantage) is invariant
  // across rollouts for a given map terrain buffer — cache it once in O(W*H) instead of recomputing 7,000x/turn!
  let geom = TERRAIN_GEOM_CACHE.get(terrain);
  if (!geom || geom.w !== s.width || geom.h !== s.height) {
    const openMap = new Uint8Array(nCells);
    const advMap = new Int16Array(nCells);
    for (let y = 0; y < s.height; y++) {
      for (let x = 0; x < s.width; x++) {
        const idx = y * s.width + x;
        const myRaw = terrainDefence(terrain[idx]);
        if (myRaw >= 255) continue;
        let open = 0;
        let adjDefSum = 0;
        for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= s.width || ny >= s.height) continue;
          const nd = terrainDefence(terrain[ny * s.width + nx]);
          if (nd >= 255) continue;
          open++;
          adjDefSum += nd;
        }
        openMap[idx] = open;
        const avgAdjDef = open > 0 ? adjDefSum / open : myRaw;
        const relAdv = myRaw - avgAdjDef;
        const chokeBonus = open <= 1 ? 22 : open === 2 ? 12 : open === 3 ? 4 : 0;
        const recBonus = RECOVERY.has(terrain[idx]) ? 18 : 0;
        advMap[idx] = Math.round(myRaw * 1.1 + relAdv * 0.6 + chokeBonus + recBonus);
      }
    }
    geom = { w: s.width, h: s.height, openMap, advMap };
    TERRAIN_GEOM_CACHE.set(terrain, geom);
  }
  const { openMap, advMap } = geom;

  const canPhysHit = (th: EnemyThreatInfo, x: number, y: number, idx: number): boolean => {
    if (th.atkReach <= 0) return false;
    if (th.atkMask) return th.atkMask[idx] === 1;
    return Math.abs(th.unit.x - x) + Math.abs(th.unit.y - y) <= th.move + th.atkReach;
  };

  const canTacHit = (th: EnemyThreatInfo, x: number, y: number, idx: number): boolean => {
    if (th.tacReach <= 0) return false;
    if (th.tacMask) return th.tacMask[idx] === 1;
    return Math.abs(th.unit.x - x) + Math.abs(th.unit.y - y) <= th.tacReach;
  };

  const countThreats = (x: number, y: number, filter: 'all' | 'active' | 'sleeping') => {
    const idx = y * s.width + x;
    let n = 0;
    for (const th of threats) {
      if (filter === 'active' && th.sleeping) continue;
      if (filter === 'sleeping' && !th.sleeping) continue;
      if ((th.unit.flags & UnitFlag.Confused) !== 0) continue;
      if (canPhysHit(th, x, y, idx) || canTacHit(th, x, y, idx)) n++;
    }
    return n;
  };

  const attackersAt = (x: number, y: number) => countThreats(x, y, 'all');
  const activeAttackersAt = (x: number, y: number) => countThreats(x, y, 'active');
  const sleepingAttackersAt = (x: number, y: number) => countThreats(x, y, 'sleeping');

  const elemHazardAt = (x: number, y: number, idx: number, unitIntel?: number) => {
    const t = terrain[idx];
    const isRecovery = RECOVERY.has(t);
    if (isRecovery && unitIntel === undefined) return 0; // Village, fortress, barracks are immune to fire/water/rock.
    let haz = 0;
    for (const th of threats) {
      if ((th.unit.flags & UnitFlag.Confused) !== 0) continue;
      if (!th.elems.length && !th.hasDebuff) continue;
      if (!canTacHit(th, x, y, idx)) continue;
      let worst = 0;
      if (!isRecovery && th.elems.length) {
        for (const el of th.elems) {
          if (!tacticTerrainOk(el, t)) continue;
          const pts = el === 1 ? (rain ? 38 : 24) : el === 0 ? (t === TERRAIN_FOREST ? 30 : 20) : 18;
          if (pts > worst) worst = pts;
        }
      }
      if (unitIntel !== undefined) {
        const intelDiff = th.unit.intel - unitIntel;
        if (worst > 0) {
          const intelMul = Math.max(0.7, Math.min(2.4, 1.0 + (intelDiff > 0 ? intelDiff * 0.022 : intelDiff * 0.008)));
          worst = Math.round(worst * intelMul);
        }
        // Confusion ignores terrain immunity and scales steeply against low-intel frontliners (e.g. 장비 vs 진궁)!
        if (th.hasDebuff && intelDiff >= 16) {
          const confPts = Math.min(34, Math.round((intelDiff - 10) * 0.45));
          worst = Math.max(worst, confPts) + (worst > 0 ? Math.round(confPts * 0.35) : 0);
        }
      }
      haz += worst;
    }
    return Math.min(haz, unitIntel !== undefined ? 260 : 140);
  };

  const unitDefCache = new Map<number, number>();
  const incomingDamageAt = (u: BattleUnit, x: number, y: number, idx: number, activeOnly = false): number => {
    const t = terrain[idx];
    const isRecovery = RECOVERY.has(t);
    let uDef = unitDefCache.get(u.slot);
    if (uDef === undefined) {
      uDef = defencePower(unitToOfficer(u), u.morale, lookup);
      unitDefCache.set(u.slot, uDef);
    }
    const resistsTac = u.cls === CLASS_SORCERER || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
    const meleeHits: number[] = [];
    let rangedOrTacSum = 0;

    for (const th of threats) {
      if (activeOnly && th.sleeping) continue;
      if ((th.unit.flags & UnitFlag.Confused) !== 0) continue;
      let physDmg = 0;
      if (canPhysHit(th, x, y, idx)) {
        if (th.atkPower < 0) {
          th.atkPower = th.atkReach > 0 ? attackPower(unitToOfficer(th.unit), th.unit.morale, lookup) : 0;
        }
        physDmg = physicalDamage({
          attack: th.atkPower,
          defence: uDef,
          attackerClass: th.unit.cls,
          defenderClass: u.cls,
          defenderTerrain: t,
          defenderHp: u.troops,
          counter: false,
        });
      }
      let tacDmg = 0;
      if (!isRecovery && th.elems.length && canTacHit(th, x, y, idx)) {
        const pc = th.unit.intel + Math.trunc((th.unit.level * th.unit.intel) / 50);
        const pt = Math.trunc((u.level * u.intel) / 50);
        for (const el of th.elems) {
          if (!tacticTerrainOk(el, t)) continue;
          let v = (((th.bestElemPower + 1) * 4 + el) * 50 + pc) * 2 - pt - u.intel;
          if ((el === 0 && t === TERRAIN_FOREST) || (el === 1 && rain)) v += v >> 2;
          if (resistsTac) v = Math.trunc(v / 2);
          if (v > tacDmg) tacDmg = Math.max(40, v);
        }
      }
      const best = Math.max(physDmg, tacDmg);
      if (best <= 0) continue;
      // Melee-only enemies compete for the tile's orthogonal neighbor slots (chokepoints limit simultaneous melee hits!).
      const isMeleeOnly = th.atkReach === 1 && tacDmg < physDmg;
      if (isMeleeOnly) meleeHits.push(best);
      else rangedOrTacSum += best;
    }

    if (meleeHits.length > 1) meleeHits.sort((a, b) => b - a);
    const meleeCap = Math.max(1, openMap[idx] || 4);
    let meleeSum = 0;
    for (let i = 0; i < Math.min(meleeHits.length, meleeCap); i++) meleeSum += meleeHits[i];
    return meleeSum + rangedOrTacSum;
  };

  const openNeighborsAt = (x: number, y: number) => openMap[y * s.width + x] ?? 4;
  const terrainAdvantageAt = (_x: number, _y: number, idx: number) => advMap[idx] ?? 0;

  return {
    rain,
    threats,
    hasMobileEnemies,
    hasSleepingEnemies,
    defAt,
    attackersAt,
    activeAttackersAt,
    sleepingAttackersAt,
    elemHazardAt,
    incomingDamageAt,
    openNeighborsAt,
    terrainAdvantageAt,
  };
}

/** BFS reachable tiles for `u` respecting moveCost, CLASS_MOVE, and occupied cells. */
export function reachableCells(
  u: BattleUnit,
  s: BattleState,
  terrain: Uint8Array,
  occupied: Set<number>,
  claimed: Set<number>,
): { x: number; y: number; idx: number }[] {
  const mt = CLASS_MOVE_TYPE[u.cls] ?? 0;
  const maxCost = CLASS_MOVE[u.cls] ?? 4;
  const startIdx = u.y * s.width + u.x;
  const best = new Map<number, number>([[startIdx, 0]]);
  const queue: { x: number; y: number; cost: number }[] = [{ x: u.x, y: u.y, cost: 0 }];
  const enemyCells = new Set(s.enemies.map((e) => e.y * s.width + e.x));
  const out: { x: number; y: number; idx: number }[] = [{ x: u.x, y: u.y, idx: startIdx }];

  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi];
    for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      if (nx < 0 || ny < 0 || nx >= s.width || ny >= s.height) continue;
      const nIdx = ny * s.width + nx;
      if (enemyCells.has(nIdx)) continue;
      const step = moveCost(mt, terrain[nIdx]);
      if (step >= 255) continue;
      const nc = cur.cost + step;
      if (nc > maxCost) continue;
      const prev = best.get(nIdx);
      if (prev !== undefined && prev <= nc) continue;
      best.set(nIdx, nc);
      queue.push({ x: nx, y: ny, cost: nc });
      if (!occupied.has(nIdx) && !claimed.has(nIdx)) out.push({ x: nx, y: ny, idx: nIdx });
    }
  }
  return out;
}

/**
 * Class-specific terrain affinity bonus:
 * - Mountain specialists (moveType 3: 산적/흉적/의적/무도가/맹수 like 동량, 번궁) thrive on mountains
 *   (terrain 2: +30% DEF, impassable to enemy infantry/cavalry/archers/sorcerers, fire/water immune)
 *   and forests (terrain 1: +20% DEF, impassable to enemy cavalry).
 * - Foot/archers/sorcerers (moveType 0: 유비, 관순, 간옹) gain strong defensive cover in forests
 *   where enemy cavalry cannot enter.
 */
export function classTerrainBonus(cls: number, terrainId: number): number {
  const mt = CLASS_MOVE_TYPE[cls] ?? 0;
  if (mt === 3) {
    if (terrainId === 2) return 38; // mountain ridge (+30% DEF, infantry/cavalry cannot enter!)
    if (terrainId === 1) return 18; // forest (+20% DEF, cavalry cannot enter!)
    return 0;
  }
  if (mt === 0) {
    if (terrainId === 1) return 16; // forest cover (impassable to cavalry)
    return 0;
  }
  if (mt === 2) {
    if (terrainId === 1) return 10; // forest cover (cost 2, impassable to cavalry)
    return 0;
  }
  return 0;
}

function unitToOfficer(u: BattleUnit): Parameters<typeof attackPower>[0] {
  return {
    lead: u.lead && u.lead > 0 ? u.lead : 65,
    force: u.force && u.force > 0 ? u.force : 65,
    intel: u.intel,
    hp: u.troops,
    cls: u.cls,
    level: Math.max(1, u.level),
    exp: u.exp,
    items: u.items && u.items.length === 8 ? u.items : [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE],
  };
}

/** Exact deterministic physical damage `u` deals to `foe` on `foeTerrain` (1cb6:df14). */
export function estimateUnitPhysicalDamage(
  u: BattleUnit,
  foe: BattleUnit,
  foeTerrain: number,
  items?: ItemLookup,
): number {
  const lookup: ItemLookup = items ?? ((id: number) => undefined);
  const ou = unitToOfficer(u);
  const of = unitToOfficer(foe);
  return physicalDamage({
    attack: attackPower(ou, u.morale, lookup),
    defence: defencePower(of, foe.morale, lookup),
    attackerClass: ou.cls,
    defenderClass: of.cls,
    defenderTerrain: foeTerrain,
    defenderHp: foe.troops,
    counter: false,
  });
}

/**
 * Returns the highest-value enemy that `u` can guaranteed 1-hit kill via physical attack from `(x, y)`
 * (0 MP spent, zero counterattack per rules.ts:214, full kill EXP), or null if none.
 */
export function findGuaranteedPhysicalKill(
  s: BattleState,
  u: BattleUnit,
  x: number,
  y: number,
  terrain: Uint8Array | null,
  items?: ItemLookup,
): BattleUnit | null {
  const rt = CLASS_RANGE[u.cls];
  if (rt === undefined || rt === 0xff || u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY) return null;
  const gridField = { width: s.width, height: s.height } as Field;
  const cells = new Set(rangeCells(gridField, x, y, rt, false).map(([cx, cy]) => cy * s.width + cx));
  const lookup: ItemLookup = items ?? (s.itemTable ? (id: number) => s.itemTable?.[id] : () => undefined);
  let best: BattleUnit | null = null;
  let bestVal = -1;
  for (const foe of s.enemies) {
    const fIdx = foe.y * s.width + foe.x;
    if (!cells.has(fIdx)) continue;
    const fTerr = terrain ? terrain[fIdx] : 0;
    const dmg = estimateUnitPhysicalDamage(u, foe, fTerr, lookup);
    if (dmg >= foe.troops) {
      const val = (foe.slot === ENEMY_COMMANDER ? 500 : 0) + (foe.cls === CLASS_SORCERER ? 120 : 0) + foe.level * 10 + foe.troops * 0.05;
      if (val > bestVal) {
        bestVal = val;
        best = foe;
      }
    }
  }
  return best;
}

/**
 * Picks a terrain- and range-aware order for `u`:
 * - If already in attack range on high-DEF / tactic-immune ground, WAIT (fight from cover, don't walk off).
 * - If not yet in attack range and advancing blindly walks onto tactic-vulnerable ground or eats a free hit,
 *   stage on the best safe/high-DEF tile (preferring outside enemy range so we strike first next turn).
 */
function tacticalAdvanceOrder(
  u: BattleUnit,
  s: BattleState,
  terrain: Uint8Array,
  tmap: TacticalMap,
  occupied: Set<number>,
  claimed: Set<number>,
  sense: TerrainSense,
): Order | null {
  if (sense === 'off' || !s.enemies.length) return null;
  const myReach = classReach(u.cls);
  const myMove = CLASS_MOVE[u.cls] ?? 4;
  const curIdx = u.y * s.width + u.x;
  const curEnemyDist = minEnemyDist(s, u);
  const curDef = tmap.defAt(curIdx);
  const curHaz = tmap.elemHazardAt(u.x, u.y, curIdx, u.intel);
  const curAtk = tmap.attackersAt(u.x, u.y);

  // Already in attack range: stay on a tactic-immune recovery tile (village/fortress/barracks); otherwise attack normally!
  if (myReach > 0 && curEnemyDist <= myReach) {
    if (RECOVERY.has(terrain[curIdx]) && curHaz === 0) {
      return {
        slot: u.slot,
        mode: u.slot === s.leader ? MODE_HOLD : MODE_WAIT,
        target: NONE,
        tx: u.x,
        ty: u.y,
        text: `${u.name}: 면역 회복 지형(방어+${curDef}%) 사수`,
      };
    }
    return null;
  }

  // Only perform tactical staging while advancing with comfortable turn margin so we never time out.
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  if (remaining <= estimateFinishTurns(s, 5) + 1) return null;

  const closest = s.enemies.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
  const closestThreat = tmap.threats.find((th) => th.unit.slot === closest.slot);
  const enemyMaxThreat = closestThreat ? closestThreat.move + Math.max(closestThreat.atkReach, closestThreat.elems.length ? 2 : 0) : 5;
  const cautious = sense === 'cautious';
  const allStaticEnemies = s.enemies.every((e) => e.mode === MODE_HOLD || e.mode === MODE_WAIT);

  // Far away with zero hazard -> advance normally without wasting turns.
  if (curEnemyDist > enemyMaxThreat + myMove && curHaz === 0) return null;

  // Support/casters (band, supply, sorcerer): prioritize immune recovery / safe rear cover without eating hits.
  const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
  if (!isSupport && curAtk === 0 && curHaz === 0 && curEnemyDist > enemyMaxThreat + 1) return null;

  const cells = reachableCells(u, s, terrain, occupied, claimed);
  const progressW = cautious ? 5.0 : 6.5;
  const defW = cautious ? 1.0 : 0.8;
  const hazW = cautious ? 1.3 : 1.0;
  const threatW = cautious ? 10 : 6;

  let bestCell: { x: number; y: number; idx: number } | null = null;
  let bestScore = -Infinity;
  let bestInfo = { def: 0, haz: 0, atk: 0, canHit: false, forward: false };

  for (const c of cells) {
    if (c.idx === curIdx) continue;
    const t = terrain[c.idx];
    const def = Math.max(0, tmap.defAt(c.idx));
    const clsAff = classTerrainBonus(u.cls, t);
    const haz = tmap.elemHazardAt(c.x, c.y, c.idx, u.intel);
    const atk = tmap.attackersAt(c.x, c.y);
    const ed = minEnemyDist(s, c);
    const canHit = myReach > 0 && ed <= myReach;
    const forward = dist(c, closest) < curEnemyDist;
    // Must either advance closer to the enemy OR escape a tactic-hazard tile onto immune/high-DEF ground.
    if (!forward && !(curHaz > 0 && haz < curHaz && (RECOVERY.has(t) || def >= 10))) continue;

    const progress = (curEnemyDist - dist(c, closest)) * progressW;
    const rec = RECOVERY.has(t) ? 14 : 0;
    const baitBonus = !allStaticEnemies && atk === 0 && ed <= enemyMaxThreat + 2 ? (cautious ? 16 : 10) : 0;
    const freeHitPen = atk >= 1 && !canHit ? (cautious ? 16 : 10) : 0;
    const hitBonus = canHit && haz === 0 ? 14 : canHit ? 6 : 0;
    const score = progress + def * defW + clsAff * 0.55 + rec + baitBonus + hitBonus - haz * hazW - atk * threatW - freeHitPen;
    if (score > bestScore) {
      bestScore = score;
      bestCell = c;
      bestInfo = { def, haz, atk, canHit, forward };
    }
  }

  // Never issue MODE_MOVE_ONLY onto a tile where we could have attacked!
  if (!bestCell || bestInfo.canHit) return null;

  // One-turn bait: only hold OUTSIDE enemy range on odd turns against mobile enemies (static Hold/Wait enemies never walk out).
  if (!allStaticEnemies && curAtk === 0 && curHaz === 0 && bestInfo.atk > 0 && s.turn % 2 === 0 && curEnemyDist <= enemyMaxThreat + 1 && !isSupport) {
    return {
      slot: u.slot,
      mode: MODE_WAIT,
      target: NONE,
      tx: u.x,
      ty: u.y,
      text: `${u.name}: 적 사정거리 밖(${curEnemyDist}칸) 유인 대기`,
    };
  }

  // Only step with MODE_MOVE_ONLY when it is genuinely SAFE (outside enemy strike range AND zero tactic hazard),
  // OR when escaping an active high-hazard tile onto a tactic-immune recovery tile.
  const safeStaging = bestInfo.atk === 0 && bestInfo.haz === 0 && bestInfo.forward;
  const escapeHazard = curHaz >= 20 && bestInfo.haz === 0 && RECOVERY.has(terrain[bestCell.idx]);
  if (safeStaging || escapeHazard) {
    claimed.add(bestCell.idx);
    const tag = escapeHazard
      ? '탁류·화계 회피(면역 지형)'
      : RECOVERY.has(terrain[bestCell.idx])
        ? '면역 지형·사정거리 밖 선점'
        : `사정거리 밖 대기(방어+${bestInfo.def}%)`;
    return {
      slot: u.slot,
      mode: MODE_MOVE_ONLY,
      target: NONE,
      tx: bestCell.x,
      ty: bestCell.y,
      text: `${u.name}: ${tag} (${bestCell.x},${bestCell.y})`,
    };
  }
  return null;
}

function safeLeaderRetreat(
  u: BattleUnit,
  s: BattleState,
  terrain: Uint8Array | null,
  occupied: Set<number>,
  claimed: Set<number>,
  reason: string,
): Order {
  const here = u.y * s.width + u.x;
  const hereEnemyDist = minEnemyDist(s, u);
  // On a recovery tile: hold so 유비 gets terrain DEF + HP regen + counterattack/self-heal!
  if (terrain && RECOVERY.has(terrain[here])) {
    claimed.add(here);
    return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 회복 지형 방어 대기 (${reason})` };
  }

  let bestIdx = -1;
  let bestScore = Infinity;
  if (terrain) {
    for (let i = 0; i < terrain.length; i++) {
      if (!RECOVERY.has(terrain[i]) || (i !== here && (occupied.has(i) || claimed.has(i)))) continue;
      const cell = { x: i % s.width, y: Math.floor(i / s.width) };
      const ed = minEnemyDist(s, cell);
      const threat = Math.max(0, 4 - ed);
      const score = dist(u, cell) + 3 * threat;
      if (score < bestScore) {
        bestIdx = i;
        bestScore = score;
      }
    }
  }
  if (bestIdx >= 0) {
    claimed.add(bestIdx);
    const tx = bestIdx % s.width;
    const ty = Math.floor(bestIdx / s.width);
    return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx, ty, text: `${u.name}: 회복 지형 (${tx},${ty}) 후퇴 (${reason})` };
  }

  // Fallback when no recovery tile exists: hold in place unless critically hurt and adjacent.
  if (hereEnemyDist <= 1 && ratio(u) < 0.45) {
    const allies = s.ours.filter((a) => a.slot !== u.slot && !hasMpOverflowRisk(a));
    let fleeX = u.x;
    let fleeY = u.y;
    let fleeScore = -Infinity;
    for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const x = u.x + dx;
      const y = u.y + dy;
      if (x < 0 || y < 0 || x >= s.width || y >= s.height) continue;
      const idx = y * s.width + x;
      if (occupied.has(idx) || claimed.has(idx)) continue;
      const ed = minEnemyDist(s, { x, y });
      const allyDist = allies.length ? Math.min(...allies.map((a) => dist(a, { x, y }))) : 0;
      const score = ed * 4 - allyDist;
      if (score > fleeScore) {
        fleeScore = score;
        fleeX = x;
        fleeY = y;
      }
    }
    if (fleeX !== u.x || fleeY !== u.y) {
      claimed.add(fleeY * s.width + fleeX);
      return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: fleeX, ty: fleeY, text: `${u.name}: 위기 이탈 (${fleeX},${fleeY}) (${reason})` };
    }
  }
  return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 방어 대기 (${reason})` };
}

function decideFarming(
  s: BattleState,
  terrain: Uint8Array | null,
  st: Strategy,
  fighters: BattleUnit[],
  occupied: Set<number>,
  claimed: Set<number>,
  orders: Order[],
): void {
  const params = getFarmingParams(st);
  const commander = s.enemies.find((e) => e.slot === ENEMY_COMMANDER);
  const hasBodyguards = fighters.some((a) => a.slot !== s.leader && !hasMpOverflowRisk(a));

  const safeAwayOrder = (u: BattleUnit): Order => {
    const far = s.enemies.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
    const dx = u.x >= far.x ? 1 : -1;
    const dy = u.y >= far.y ? 1 : -1;
    const tx = Math.max(0, Math.min(s.width - 1, u.x + dx));
    const ty = Math.max(0, Math.min(s.height - 1, u.y + dy));
    return { slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx, ty, text: `${u.name}: 지력94·Lv.98 보호 이동 (공격·책략 금지)` };
  };

  const guardLeaderOrder = (u: BattleUnit, phase: 'finish' | 'farm' | 'mid'): Order | null => {
    if (u.slot !== s.leader || params.leaderRole === 'normal' || !hasBodyguards) return null;
    const ed = minEnemyDist(s, u);
    const hp = ratio(u);
    const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
    if (params.leaderRole === 'evasive') {
      if (hp < 0.75 || (ed <= 1 && hp < 0.88)) return safeLeaderRetreat(u, s, terrain, occupied, claimed, '유비 보호');
      if (phase === 'finish') {
        // When healthy in finish crunch, let 유비 join the assault instead of idling at 100% HP for 10+ turns!
        if (hp >= 0.78 && remaining <= 8) return null;
        return { slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 후방 대기 (아군 마무리)` };
      }
      return null;
    }
    // safe-rear: let 유비 stay in formation and fight when healthy; hold/retreat only when hurt or finishing.
    if (phase === 'finish' && hp < 0.65) return safeLeaderRetreat(u, s, terrain, occupied, claimed, '마무리 보호');
    if (phase === 'mid' && hp < 0.6) return safeLeaderRetreat(u, s, terrain, occupied, claimed, '전선 보호');
    return null;
  };

  // Finish phase: converge on the enemy commander so the highest-level non-overflow officer can take the +48 kill bonus.
  if (inFinishPhase(s, params, terrain)) {
    const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
    const target = commander ?? s.enemies[0];
    const finishers = fighters
      .filter((u) => needsExp(u) && (params.leaderRole === 'normal' || !hasBodyguards || u.slot !== s.leader))
      .sort((a, b) => b.level - a.level || b.exp - a.exp);
    const preferred = finishers[0]?.slot ?? null;
    for (const u of fighters) {
      if (hasMpOverflowRisk(u)) {
        orders.push(safeAwayOrder(u));
        continue;
      }
      const lp = guardLeaderOrder(u, 'finish');
      if (lp) {
        orders.push(lp);
        continue;
      }
      if (remaining > 4 && preferred !== null && u.slot !== preferred && ratio(target) <= params.bossMargin && dist(u, target) <= 2) {
        orders.push({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 막타 양보 대기 (${target.name})` });
      } else {
        orders.push({ slot: u.slot, mode: MODE_MOVE, target: target.slot, tx: target.x, ty: target.y, text: `${u.name}: 마무리 돌격 → ${target.name}` });
      }
    }
    return;
  }

  const tmap = terrain && params.terrainSense !== 'off' ? buildTacticalMap(s, terrain) : null;

  // Only <= spareEnemies enemies left: spare them ONLY if we actually have active tactic-farming potential
  // (a live 군악대 MP battery, or at least one non-overflow ally with MP for support/area farming tactics).
  // Otherwise, don't sit idle for 10+ dead turns while a fortress boss chips us down!
  const band = [...s.bySlot.values()].find((u) => u.slot < PLAYER_SLOTS && u.cls === CLASS_BAND);
  const hasActiveFarmPotential =
    Boolean(band) ||
    s.ours.some(
      (u) =>
        needsExp(u) &&
        (u.flags & (UnitFlag.Confused | UnitFlag.Acted)) === 0 &&
        castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable).some(
          (t) => t >= 21 && t <= 35,
        ),
    );
  if (s.enemies.length <= params.spareEnemies && hasActiveFarmPotential) {
    const adjSlots: { x: number; y: number }[] = [];
    if (band) {
      for (const [dx, dy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) {
        const ax = band.x + dx;
        const ay = band.y + dy;
        if (ax >= 0 && ay >= 0 && ax < s.width && ay < s.height) adjSlots.push({ x: ax, y: ay });
      }
    }
    for (const u of fighters) {
      if (hasMpOverflowRisk(u)) {
        orders.push(safeAwayOrder(u));
        continue;
      }
      const lp = guardLeaderOrder(u, 'farm');
      if (lp) {
        orders.push(lp);
        continue;
      }
      if (band && u.slot === band.slot) {
        if (params.bandRole === 'safe-follow') {
          const isolated = fighters.filter((a) => a.slot !== band.slot && needsExp(a) && dist(a, band) > 1);
          const hasAdjacent = fighters.some((a) => a.slot !== band.slot && dist(a, band) === 1);
          if (!hasAdjacent && isolated.length) {
            const ally = isolated.reduce((a, c) => (dist(c, band) < dist(a, band) ? c : a));
            orders.push({ slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: ally.x, ty: ally.y, text: `${u.name}: 군악대 아군 합류 이동` });
            continue;
          }
        }
        orders.push({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 배터리 대기` });
        continue;
      }
      if (band && dist(u, band) === 1) {
        claimed.add(u.y * s.width + u.x);
        orders.push({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 군악대 옆 MP 충전 파밍` });
        continue;
      }
      if (band) {
        const open = adjSlots.filter((c) => {
          const idx = c.y * s.width + c.x;
          return !occupied.has(idx) && !claimed.has(idx);
        });
        if (open.length) {
          const scoreAdj = (c: { x: number; y: number }) => {
            const idx = c.y * s.width + c.x;
            const dPen = dist(u, c) * 2;
            if (!tmap) return -dPen;
            const def = Math.max(0, tmap.defAt(idx));
            const haz = tmap.elemHazardAt(c.x, c.y, idx, u.intel);
            const atk = tmap.attackersAt(c.x, c.y);
            return def * 0.5 - haz - atk * 10 - dPen;
          };
          const best = open.reduce((a, c) => (scoreAdj(c) > scoreAdj(a) ? c : a));
          claimed.add(best.y * s.width + best.x);
          orders.push({ slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx: best.x, ty: best.y, text: `${u.name}: 군악대 곁 (${best.x},${best.y}) 집결` });
          continue;
        }
      }
      orders.push({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 적 보존 대기 (파밍 중)` });
    }
    return;
  }

  // Mid-battle: follow terrain- & range-aware staging when advancing, and evolved midCombat mode when engaging.
  const pool = s.enemies.filter((e) => e.slot !== ENEMY_COMMANDER);
  const cx = fighters.reduce((a, u) => a + u.x, 0) / fighters.length;
  const cy = fighters.reduce((a, u) => a + u.y, 0) / fighters.length;
  const centre = { x: cx, y: cy };
  const target =
    params.midCombat === 'focus-commander' && commander
      ? commander
      : params.midCombat === 'attack-nearest'
        ? s.enemies.reduce((a, e) => (dist(centre, e) < dist(centre, a) ? e : a))
        : (pool.length ? pool : s.enemies).reduce((a, e) => (dist(centre, e) + 10 * ratio(e) < dist(centre, a) + 10 * ratio(a) ? e : a));
  for (const u of fighters) {
    if (hasMpOverflowRisk(u)) {
      orders.push(safeAwayOrder(u));
      continue;
    }
    const lp = guardLeaderOrder(u, 'mid');
    if (lp) {
      orders.push(lp);
      continue;
    }
    if (terrain && tmap) {
      const smart = tacticalAdvanceOrder(u, s, terrain, tmap, occupied, claimed, params.terrainSense);
      if (smart) {
        orders.push(smart);
        continue;
      }
    }
    if (params.midCombat === 'attack-nearest') {
      orders.push({ slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.tx, ty: u.ty, text: `${u.name}: 가까운 적 교전` });
    } else if (dist(u, target) <= st.chaseRange) {
      orders.push({ slot: u.slot, mode: MODE_MOVE, target: target.slot, tx: target.x, ty: target.y, text: `${u.name}: ${target.name} ${params.midCombat === 'focus-commander' ? '집중' : '정리 (보스 보존)'}` });
    } else {
      orders.push({ slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.tx, ty: u.ty, text: `${u.name}: 가까운 적 공격` });
    }
  }
}

/**
 * Orders for the player's units. `terrain` is the battle map's terrain (width*height, row-major),
 * or null when it is not known (then weak units only hold).
 */
export function decide(s: BattleState, terrain: Uint8Array | null, base: Strategy = DEFAULT_STRATEGY): Order[] {
  const st = resolveStrategy(s, base).strategy;
  const orders: Order[] = [];
  if (!s.enemies.length) return orders;
  const occupied = new Set([...s.bySlot.values()].map((u) => u.y * s.width + u.x));
  const claimed = new Set<number>();
  const remaining = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
  const finishNow = st.farming ? inFinishPhase(s, getFarmingParams(st), terrain) : remaining <= 6;

  const fighters: BattleUnit[] = [];
  for (const u of s.ours) {
    if (!isWeak(u, s, st, finishNow, remaining)) {
      fighters.push(u);
      continue;
    }
    const here = u.y * s.width + u.x;
    if (terrain && RECOVERY.has(terrain[here])) {
      claimed.add(here);
      orders.push({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 회복 지형에서 대기` });
      continue;
    }
    let best = -1;
    let bestD = Infinity;
    const maxRetreatDist = u.slot === s.leader ? Infinity : finishNow ? 6 : 11;
    const curEnemyDist = minEnemyDist(s, u);
    if (terrain) {
      for (let i = 0; i < terrain.length; i++) {
        if (!RECOVERY.has(terrain[i]) || occupied.has(i) || claimed.has(i)) continue;
        const cell = { x: i % s.width, y: Math.floor(i / s.width) };
        const rawDist = dist(u, cell);
        if (rawDist > maxRetreatDist) continue;
        const cellEnemyDist = Math.min(...s.enemies.map((e) => dist(e, cell)));
        // Never retreat into an enemy-held fortress or march past enemies to reach a recovery tile behind enemy lines!
        if (cellEnemyDist <= 2) continue;
        if (rawDist > 4 && cellEnemyDist < curEnemyDist) continue;
        // Avoid cells next to the enemy: each cell closer than 4 to an enemy counts as 3 more; prefer high-DEF fortress.
        const threat = Math.max(0, 4 - cellEnemyDist);
        const defBonus = terrainDefence(terrain[i]) * 0.08;
        const d = rawDist + 3 * threat - defBonus;
        if (d < bestD) [best, bestD] = [i, d];
      }
    }
    if (best >= 0) {
      claimed.add(best);
      const tx = best % s.width;
      const ty = Math.floor(best / s.width);
      orders.push({ slot: u.slot, mode: MODE_MOVE_ONLY, target: NONE, tx, ty, text: `${u.name}: 후퇴해서 (${tx},${ty}) 회복` });
    } else if (u.slot !== s.leader && finishNow) {
      // No nearby recovery tile during finish breakthrough: keep fighting instead of idling away from the boss!
      fighters.push(u);
    } else {
      orders.push({ slot: u.slot, mode: MODE_HOLD, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 약해서 제자리 대기` });
    }
  }
  if (!fighters.length) return orders;

  if (st.farming) {
    decideFarming(s, terrain, st, fighters, occupied, claimed, orders);
    return orders;
  }

  const cx = fighters.reduce((a, u) => a + u.x, 0) / fighters.length;
  const cy = fighters.reduce((a, u) => a + u.y, 0) / fighters.length;
  const centre = { x: cx, y: cy };
  const commander = s.enemies.find((e) => e.slot === ENEMY_COMMANDER);
  const weakest = () => {
    const score = (e: BattleUnit) => dist(centre, e) + 10 * ratio(e);
    return s.enemies.reduce((a, e) => (score(e) < score(a) ? e : a));
  };
  let focus: BattleUnit | null = null;
  if (st.focus === 'commander') {
    focus = commander && Math.min(...fighters.map((u) => dist(u, commander))) <= COMMANDER_RANGE ? commander : weakest();
  } else if (st.focus === 'weakest') focus = weakest();
  const leader = s.bySlot.get(s.leader);

  const attackNearest = (u: BattleUnit) =>
    orders.push({ slot: u.slot, mode: MODE_ATTACK, target: NONE, tx: u.tx, ty: u.ty, text: `${u.name}: 가까운 적 공격` });
  const chase = (u: BattleUnit, f: BattleUnit) =>
    orders.push({ slot: u.slot, mode: MODE_MOVE, target: f.slot, tx: f.x, ty: f.y, text: `${u.name}: ${f.name} 집중 공격` });

  for (const u of fighters) {
    const role = ruleOf(st, u)?.role ?? 'free';
    if (role === 'hold') {
      orders.push({ slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: 제자리 방어` });
    } else if (role === 'guard' && leader && leader !== u) {
      if (dist(u, leader) > 2) {
        orders.push({ slot: u.slot, mode: MODE_MOVE, target: NONE, tx: leader.x, ty: leader.y, text: `${u.name}: ${leader.name} 곁으로 이동` });
      } else {
        orders.push({ slot: u.slot, mode: MODE_WAIT, target: NONE, tx: u.x, ty: u.y, text: `${u.name}: ${leader.name} 호위` });
      }
    } else if (role === 'charge') {
      // Without a focus rule, the enemy commander, else the nearest enemy.
      const f = focus ?? commander ?? s.enemies.reduce((a, e) => (dist(u, e) < dist(u, a) ? e : a));
      chase(u, f);
    } else if (focus && dist(u, focus) <= st.chaseRange) {
      chase(u, focus);
    } else {
      attackNearest(u);
    }
  }
  return orders;
}

/**
 * Direct tactic actions for Step-2 EXP farming (executed by aiblob.asm via 1cb6:b2d6).
 * Returns [] unless farming mode is enabled and the battle is still in the farming phase.
 *
 * Priority per unit (highest guaranteed EXP per MP):
 *  1. 군악대(12)/수송대(18) single heal/boost (t 21..29) on a needy ally -> +12 EXP
 *  2. Area heal/boost (t 30..35, no healUseful check!) with self in range -> +8 EXP
 *  3. Confusion (15..17) / morale drop (18..20) on any surviving enemy -> +8 EXP
 *  4. Single heal/boost (t 21..29) for other classes on a needy ally -> +8 EXP
 */
export function decideActions(
  s: BattleState,
  base: Strategy = DEFAULT_STRATEGY,
  orders: Order[] = [],
  vipSlot: number = NONE,
): TacticAction[] {
  const st = resolveStrategy(s, base).strategy;
  const params = getFarmingParams(st);
  if (!st.farming || !s.enemies.length) return [];

  const movingOnly = new Set(orders.filter((o) => o.mode === MODE_MOVE_ONLY).map((o) => o.slot));
  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((u) => u.slot < PLAYER_SLOTS);
  const actions: TacticAction[] = [];
  const usedCasters = new Set<number>();

  const unitsInShape = (u: BattleUnit, shape: number, wantAllies: boolean): BattleUnit[] => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, wantAllies).map(([x, y]) => y * s.width + x));
    const pool = wantAllies ? allies : s.enemies;
    return pool.filter((t) => cells.has(t.y * s.width + t.x));
  };

  const canHeal = (t: BattleUnit, tactic: number) =>
    healUseful(
      healKind(tactic),
      { cls: t.cls, level: t.level, hp: t.troops } as Parameters<typeof healUseful>[1],
      t.morale,
      (t.flags & UnitFlag.Confused) !== 0,
    );

  // Emergency protection pass (runs in ALL phases, even before allowEarlyFarm):
  // Protects both leader and any separate defeat-condition VIP (vipSlot), plus cures confusion using actual morale/cure tactics (healKind & 2).
  const protectedUnits: BattleUnit[] = [];
  const leader = s.bySlot.get(s.leader);
  if (leader) protectedUnits.push(leader);
  if (vipSlot !== NONE && vipSlot !== s.leader) {
    const vip = s.bySlot.get(vipSlot);
    if (vip) protectedUnits.push(vip);
  }

  for (const pUnit of protectedUnits) {
    const pThreatened = s.enemies.some((e) => dist(e, pUnit) <= 4);
    const needHp = ratio(pUnit) < (pThreatened ? 0.85 : 0.7);
    const isConfused = (pUnit.flags & UnitFlag.Confused) !== 0;
    if (!needHp && !isConfused) continue;
    const isLeader = pUnit.slot === s.leader;
    const tag = isLeader ? '유비' : 'VIP';
    for (const u of s.ours) {
      if (actions.length >= MAX_ACTIONS) break;
      if (usedCasters.has(u.slot) || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) continue;
      // Never let a non-urgent move order block an in-range healer from saving a wounded/confused 유비 or VIP!
      if (movingOnly.has(u.slot) && u.slot === pUnit.slot) continue;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      const isCaster = isSupport || u.cls === 15;
      const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
      if (!avail.length) continue;

      if (isConfused) {
        // Any ally who can cure confusion on leader/VIP should do so immediately!
        const singleCures = avail
          .filter((t) => t >= 21 && t <= 29 && (healKind(t) & 2) !== 0)
          .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
        for (const t of singleCures) {
          if (unitsInShape(u, TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === pUnit.slot) && canHeal(pUnit, t)) {
            const exp = isSupport ? 12 : 8;
            actions.push({ slot: u.slot, tactic: t, target: pUnit.slot, exp, text: `${u.name}: [${tag} 혼란 해제] #${t} → ${pUnit.name} (+${exp} EXP)` });
            usedCasters.add(u.slot);
            break;
          }
        }
        if (usedCasters.has(u.slot)) continue;
        const areaCures = avail
          .filter((t) => t >= 30 && t <= 35 && (healKind(t) & 2) !== 0)
          .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
        for (const t of areaCures) {
          if (unitsInShape(u, ((t - 30) % 3) | 0x80, true).some((a) => a.slot === pUnit.slot)) {
            actions.push({ slot: u.slot, tactic: t, target: u.slot, exp: 8, text: `${u.name}: [${tag} 광역 혼란 해제] #${t} (+8 EXP)` });
            usedCasters.add(u.slot);
            break;
          }
        }
        if (usedCasters.has(u.slot)) continue;
      }

      if (!isCaster && u.slot !== pUnit.slot) continue;
      if (u.slot === pUnit.slot && ratio(pUnit) >= 0.5) continue;
      const hpHeals = avail.filter((t) => t >= 24 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
      if (needHp) {
        for (const t of hpHeals) {
          if (unitsInShape(u, TACTIC_POWER[t] | 0x80, true).some((a) => a.slot === pUnit.slot) && canHeal(pUnit, t)) {
            const exp = isSupport ? 12 : 8;
            actions.push({ slot: u.slot, tactic: t, target: pUnit.slot, exp, text: `${u.name}: [${tag} 긴급 치유] #${t} → ${pUnit.name} (+${exp} EXP)` });
            usedCasters.add(u.slot);
            break;
          }
        }
        if (usedCasters.has(u.slot)) continue;
      }
      if (isCaster && ratio(pUnit) < 0.65 && !movingOnly.has(u.slot)) {
        const threats = s.enemies.filter((e) => dist(e, pUnit) <= 2 && (e.flags & UnitFlag.Confused) === 0);
        if (threats.length) {
          const confusions = avail.filter((t) => t >= 15 && t <= 17).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
          for (const t of confusions) {
            const foe = unitsInShape(u, TACTIC_POWER[t] | 0x80, false).find((e) => threats.some((th) => th.slot === e.slot));
            if (foe) {
              actions.push({ slot: u.slot, tactic: t, target: foe.slot, exp: 8, text: `${u.name}: [${tag} 보호 혼란] #${t} → ${foe.name} (+8 EXP)` });
              usedCasters.add(u.slot);
              break;
            }
          }
        }
      }
    }
  }

  // Also cure any other confused ally using support/caster units (prevents paralyzed frontliners from dying without counterattack!)
  const confusedAllies = allies.filter((a) => (a.flags & UnitFlag.Confused) !== 0 && !protectedUnits.some((p) => p.slot === a.slot));
  if (confusedAllies.length) {
    const curedSlots = new Set<number>();
    for (const u of s.ours) {
      if (actions.length >= MAX_ACTIONS) break;
      if (usedCasters.has(u.slot) || movingOnly.has(u.slot) || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) continue;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      const isCaster = isSupport || u.cls === 15;
      if (!isCaster) continue;
      const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
      const singleCures = avail
        .filter((t) => t >= 21 && t <= 29 && (healKind(t) & 2) !== 0)
        .sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
      for (const t of singleCures) {
        const target = unitsInShape(u, TACTIC_POWER[t] | 0x80, true).find(
          (a) => !curedSlots.has(a.slot) && confusedAllies.some((ca) => ca.slot === a.slot) && canHeal(a, t),
        );
        if (target) {
          const exp = isSupport ? 12 : 8;
          actions.push({ slot: u.slot, tactic: t, target: target.slot, exp, text: `${u.name}: [아군 혼란 해제] #${t} → ${target.name} (+${exp} EXP)` });
          usedCasters.add(u.slot);
          curedSlots.add(target.slot);
          break;
        }
      }
    }
  }

  // Emergency HP heal pass for critically wounded non-leader frontliners (<55% HP) so supports/casters
  // cast actual HP heals (#24..#29) instead of +0 HP morale buffs (#21 격려) while frontliners are dying!
  const criticalAllies = allies
    .filter((a) => !protectedUnits.some((p) => p.slot === a.slot) && ratio(a) < 0.55)
    .sort((a, b) => ratio(a) - ratio(b));
  if (criticalAllies.length) {
    const healedSlots = new Set<number>();
    for (const u of s.ours) {
      if (actions.length >= MAX_ACTIONS) break;
      if (usedCasters.has(u.slot) || movingOnly.has(u.slot) || (u.flags & (UnitFlag.Confused | UnitFlag.Acted))) continue;
      const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;
      const isCaster = isSupport || u.cls === CLASS_SORCERER;
      if (!isCaster) continue;
      const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
      const hpHeals = avail.filter((t) => t >= 24 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
      for (const t of hpHeals) {
        const target = unitsInShape(u, TACTIC_POWER[t] | 0x80, true)
          .filter((a) => !healedSlots.has(a.slot) && criticalAllies.some((ca) => ca.slot === a.slot) && canHeal(a, t))
          .sort((a, b) => ratio(a) - ratio(b))[0];
        if (target) {
          const exp = isSupport ? 12 : 8;
          actions.push({ slot: u.slot, tactic: t, target: target.slot, exp, text: `${u.name}: [선봉 긴급 치유] #${t} → ${target.name} (+${exp} EXP)` });
          usedCasters.add(u.slot);
          healedSlots.add(target.slot);
          break;
        }
      }
    }
  }

  if (inFinishPhase(s, params)) return actions;
  const inEarlyCombat = s.enemies.length > params.spareEnemies;
  if (inEarlyCombat && !params.allowEarlyFarm) return actions;

  for (const u of s.ours) {
    if (actions.length >= MAX_ACTIONS) break;
    if (usedCasters.has(u.slot) || !needsExp(u) || movingOnly.has(u.slot)) continue;
    if (u.flags & (UnitFlag.Confused | UnitFlag.Acted)) continue;

    const avail = castableTactics({ cls: u.cls, level: u.level } as Parameters<typeof castableTactics>[0], u.mp, s.learnTable);
    if (!avail.length) continue;

    const isSupport = u.cls === CLASS_BAND || u.cls === CLASS_SUPPLY;

    const singleHeals = avail.filter((t) => t >= 21 && t <= 29).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    const hpHealsOnly = singleHeals.filter((t) => t >= 24);
    const areaHeals = avail.filter((t) => t >= 30 && t <= 35).sort((a, b) => TACTIC_MP[a] - TACTIC_MP[b]);
    const debuffs = avail
      .filter((t) => t >= 15 && t <= 20)
      .sort((a, b) => (!inEarlyCombat ? (a <= 17 ? 0 : 1) - (b <= 17 ? 0 : 1) : 0) || TACTIC_MP[a] - TACTIC_MP[b]);

    // During early combat when allowEarlyFarm is on, let melee attackers fight unless they are support/casters.
    if (inEarlyCombat && !isSupport && u.cls !== 15) continue;
    const anyAllyHurt = inEarlyCombat && allies.some((a) => ratio(a) < 0.7);

    const trySupport = (): TacticAction | null => {
      const exp = isSupport ? 12 : 8;
      if (anyAllyHurt) {
        for (const t of hpHealsOnly) {
          const needy = unitsInShape(u, TACTIC_POWER[t] | 0x80, true)
            .filter((a) => ratio(a) < 0.75 && canHeal(a, t))
            .sort((a, b) => ratio(a) - ratio(b))[0];
          if (needy) return { slot: u.slot, tactic: t, target: needy.slot, exp, text: `${u.name}: 책략 치유 #${t} → ${needy.name} (+${exp} EXP)` };
        }
      }
      for (const t of singleHeals) {
        const needy = unitsInShape(u, TACTIC_POWER[t] | 0x80, true).find((a) => canHeal(a, t));
        if (needy) return { slot: u.slot, tactic: t, target: needy.slot, exp, text: `${u.name}: 책략 #${t} → ${needy.name} (+${exp} EXP)` };
      }
      return null;
    };
    const tryArea = (): TacticAction | null => {
      if (anyAllyHurt || !areaHeals.length) return null;
      const t = areaHeals[0];
      return { slot: u.slot, tactic: t, target: u.slot, exp: 8, text: `${u.name}: 광역 책략 #${t} (+8 EXP)` };
    };
    const tryDebuff = (): TacticAction | null => {
      for (const t of debuffs) {
        const foes = unitsInShape(u, TACTIC_POWER[t] | 0x80, false);
        const foe =
          !inEarlyCombat && t >= 18
            ? foes.find((e) => (e.flags & UnitFlag.Confused) === 0 || e.morale > 25)
            : foes[0];
        if (foe) return { slot: u.slot, tactic: t, target: foe.slot, exp: 8, text: `${u.name}: 방해 책략 #${t} → ${foe.name} (+8 EXP)` };
      }
      return null;
    };

    const orderFns =
      params.tacticOrder === 'area-first'
        ? [tryArea, trySupport, tryDebuff]
        : params.tacticOrder === 'debuff-first'
          ? [tryDebuff, trySupport, tryArea]
          : params.tacticOrder === 'balanced'
            ? isSupport
              ? [trySupport, tryArea, tryDebuff]
              : s.turn % 2 === 0
                ? [tryArea, tryDebuff, trySupport]
                : [tryDebuff, tryArea, trySupport]
            : isSupport
              ? [trySupport, tryArea, tryDebuff]
              : [tryArea, tryDebuff, trySupport];

    let pick: TacticAction | null = null;
    for (const fn of orderFns) {
      pick = fn();
      if (pick) break;
    }

    if (pick) actions.push(pick);
  }

  return actions;
}

/** Display name for an item id using live DS:0xd09a table when available, else Korean default. */
export function itemDisplayName(s: BattleState, itemId: number): string {
  const live = s.itemTable?.[itemId]?.name?.trim();
  if (live) return live;
  return healingItemSpec(itemId)?.defaultName ?? tacticBookSpec(itemId)?.defaultName ?? `도구#${itemId}`;
}

/**
 * Gold-conscious battle healing item decisions (콩/보리/쌀, 술류, 상약류, 원군서/격려서).
 * Runs in ALL modes (not just farming), prefers free tactic heals first, and conserves rarer
 * items by picking the smallest sufficient tier for emergencies (saving 유비 or dying allies).
 */
export function decideItemActions(
  s: BattleState,
  orders: Order[] = [],
  tacticActions: TacticAction[] = [],
  vipSlot: number = NONE,
): ItemAction[] {
  if (!s.ours.length || !s.enemies.length) return [];

  const gridField = { width: s.width, height: s.height } as Field;
  const allies = [...s.bySlot.values()].filter((u) => u.slot < PLAYER_SLOTS);
  const movingOnly = new Set(orders.filter((o) => o.mode === MODE_MOVE_ONLY).map((o) => o.slot));
  const usedActors = new Set(tacticActions.map((a) => a.slot));

  // Track allies already receiving a free tactic heal/cure this turn so we don't waste consumables.
  const tacticHpHealed = new Set<number>();
  const tacticMoraleHealed = new Set<number>();
  for (const a of tacticActions) {
    if (a.tactic >= 21 && a.tactic <= 29) {
      const k = healKind(a.tactic);
      if (k & 1) tacticHpHealed.add(a.target);
      if (k & 2) tacticMoraleHealed.add(a.target);
    } else if (a.tactic >= 30 && a.tactic <= 35) {
      const caster = s.bySlot.get(a.slot);
      if (!caster) continue;
      const k = healKind(a.tactic);
      const cells = new Set(rangeCells(gridField, caster.x, caster.y, ((a.tactic - 30) % 3) | 0x80, true).map(([x, y]) => y * s.width + x));
      for (const al of allies) {
        if (!cells.has(al.y * s.width + al.x)) continue;
        if (k & 1) tacticHpHealed.add(al.slot);
        if (k & 2) tacticMoraleHealed.add(al.slot);
      }
    }
  }

  const actions: ItemAction[] = [];
  const itemHpHealed = new Set<number>();
  const itemMoraleHealed = new Set<number>();

  const inRangeAllies = (u: BattleUnit, shape: number): BattleUnit[] => {
    const cells = new Set(rangeCells(gridField, u.x, u.y, shape, true).map(([x, y]) => y * s.width + x));
    return allies.filter((a) => cells.has(a.y * s.width + a.x));
  };

  const canUseOn = (u: BattleUnit, target: BattleUnit, kind: number, shape: number): boolean => {
    if (!inRangeAllies(u, shape).some((a) => a.slot === target.slot)) return false;
    return healUseful(
      kind,
      { cls: target.cls, level: target.level, hp: target.troops } as Parameters<typeof healUseful>[1],
      target.morale,
      (target.flags & UnitFlag.Confused) !== 0,
    );
  };

  const pickBestItemForTarget = (
    target: BattleUnit,
    wantKind: 1 | 2,
    allowMovingSelf: boolean,
  ): ItemAction | null => {
    const missingHp = Math.max(0, target.maxTroops - target.troops);
    // Prefer non-leader teammates first so 유비 keeps his action when an ally can feed him a bean.
    const users = s.ours
      .filter((u) => {
        if (usedActors.has(u.slot) || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) return false;
        if (movingOnly.has(u.slot) && !(allowMovingSelf && u.slot === target.slot)) return false;
        return Boolean(u.items && u.items.some((id) => id !== NONE && healingItemSpec(id) !== null));
      })
      .sort((a, b) => {
        const aIsLeader = a.slot === s.leader ? 1 : 0;
        const bIsLeader = b.slot === s.leader ? 1 : 0;
        if (aIsLeader !== bIsLeader) return aIsLeader - bIsLeader;
        return dist(a, target) - dist(b, target);
      });

    let best: { action: ItemAction; costRank: number } | null = null;
    for (const u of users) {
      const inv = u.items ?? [];
      for (let idx = 0; idx < inv.length; idx++) {
        const id = inv[idx];
        const spec = healingItemSpec(id);
        if (!spec || spec.area) continue;
        if ((spec.kind & wantKind) === 0) continue;
        if (!canUseOn(u, target, spec.kind, spec.rangeShape)) continue;

        // Cost rank: smaller is preferred. Prefer pure HP (콩/보리/쌀) over rare multi-stat (상약/명약/선약),
        // and pick the cheapest tier that covers most of the missing HP.
        let costRank: number;
        if (wantKind === 1) {
          const pureBonus = spec.kind === 1 ? 0 : 30;
          const covers = spec.baseHp >= Math.min(missingHp, 1800) * 0.72;
          const overhealWaste = Math.max(0, spec.baseHp - missingHp) / 400;
          costRank = pureBonus + (covers ? spec.power * 3 + overhealWaste : 15 + (2 - spec.power) * 4);
        } else {
          const pureBonus = spec.kind === 2 ? 0 : 25;
          costRank = pureBonus + spec.power * 4;
        }
        if (u.slot === s.leader) costRank += 2; // slight preference for an ally using their item instead of 유비

        if (!best || costRank < best.costRank) {
          const name = itemDisplayName(s, id);
          const effectLabel = wantKind === 1 ? `+${Math.min(spec.baseHp, missingHp)} HP` : '사기·혼란 회복';
          const tag = target.slot === s.leader ? '[유비 회복 도구]' : '[긴급 회복 도구]';
          best = {
            costRank,
            action: {
              slot: u.slot,
              itemIdx: idx,
              itemId: id,
              target: target.slot,
              text: `${u.name}: ${tag} ${name} → ${target.name} (${effectLabel})`,
            },
          };
        }
      }
    }
    return best?.action ?? null;
  };

  // 1) Emergency 유비 & VIP protection (HP < 62%, or < 78% with enemy threat within 6 tiles; or confused)
  const leader = s.bySlot.get(s.leader);
  const protectedTargets: BattleUnit[] = [];
  if (leader) protectedTargets.push(leader);
  if (vipSlot !== NONE && vipSlot !== s.leader) {
    const vip = s.bySlot.get(vipSlot);
    if (vip) protectedTargets.push(vip);
  }
  for (const pUnit of protectedTargets) {
    const pThreat = minEnemyDist(s, pUnit) <= 6;
    const pHpUrgent = ratio(pUnit) < 0.62 || (ratio(pUnit) < 0.78 && pThreat);
    if (pHpUrgent && (!tacticHpHealed.has(pUnit.slot) || ratio(pUnit) < 0.42)) {
      const act = pickBestItemForTarget(pUnit, 1, ratio(pUnit) < (pThreat ? 0.65 : 0.45));
      if (act) {
        actions.push(act);
        usedActors.add(act.slot);
        itemHpHealed.add(pUnit.slot);
      }
    }
    if ((pUnit.flags & UnitFlag.Confused) !== 0 && !tacticMoraleHealed.has(pUnit.slot)) {
      const act = pickBestItemForTarget(pUnit, 2, false);
      if (act) {
        actions.push(act);
        usedActors.add(act.slot);
        itemMoraleHealed.add(pUnit.slot);
      }
    }
  }

  // 2) Area HP healing items (원군서 0x2e..0x30) when 2+ allies in range are hurt
  for (const u of s.ours) {
    if (actions.length >= 6) break;
    if (usedActors.has(u.slot) || movingOnly.has(u.slot) || (u.flags & (UnitFlag.Acted | UnitFlag.Confused))) continue;
    const inv = u.items ?? [];
    for (let idx = 0; idx < inv.length; idx++) {
      const id = inv[idx];
      const spec = healingItemSpec(id);
      if (!spec || !spec.area || spec.kind !== 1) continue;
      const targets = inRangeAllies(u, spec.rangeShape).filter(
        (a) => !tacticHpHealed.has(a.slot) && !itemHpHealed.has(a.slot) && ratio(a) < 0.7,
      );
      const totalMissing = targets.reduce((acc, a) => acc + Math.min(spec.baseHp, Math.max(0, a.maxTroops - a.troops)), 0);
      const leaderHurt = leader && targets.some((a) => a.slot === leader.slot && ratio(leader) < 0.6);
      if (targets.length >= 2 && (totalMissing >= 900 || leaderHurt)) {
        const name = itemDisplayName(s, id);
        actions.push({
          slot: u.slot,
          itemIdx: idx,
          itemId: id,
          target: u.slot,
          text: `${u.name}: [광역 회복 도구] ${name} (${targets.length}부대)`,
        });
        usedActors.add(u.slot);
        for (const t of targets) itemHpHealed.add(t.slot);
        break;
      }
    }
  }

  // 3) Dying frontline allies (HP < 40%, or < 50% when adjacent to enemies)
  const hurtAllies = allies
    .filter((a) => a.slot !== s.leader && !tacticHpHealed.has(a.slot) && !itemHpHealed.has(a.slot))
    .filter((a) => ratio(a) < 0.4 || (ratio(a) < 0.5 && minEnemyDist(s, a) <= 2))
    .sort((a, b) => ratio(a) - ratio(b));
  for (const ally of hurtAllies) {
    if (actions.length >= 6) break;
    const act = pickBestItemForTarget(ally, 1, ratio(ally) < 0.35);
    if (act) {
      actions.push(act);
      usedActors.add(act.slot);
      itemHpHealed.add(ally.slot);
    }
  }

  // 4) Confused allies at risk of low-morale retreat (morale < 45)
  const confusedAllies = allies.filter(
    (a) =>
      a.slot !== s.leader &&
      (a.flags & UnitFlag.Confused) !== 0 &&
      a.morale < 45 &&
      !tacticMoraleHealed.has(a.slot) &&
      !itemMoraleHealed.has(a.slot),
  );
  for (const ally of confusedAllies) {
    if (actions.length >= 6) break;
    const act = pickBestItemForTarget(ally, 2, false);
    if (act) {
      actions.push(act);
      usedActors.add(act.slot);
      itemMoraleHealed.add(ally.slot);
    }
  }

  return actions;
}

interface EncodedItemRecord {
  userSlot: number; // 0..14 primary, 0xfe area continuation
  itemIdx: number;
  itemId: number;
  targetSlot: number;
  hpAdd: number;
  maxHp: number;
  moraleAdd: number;
  flags: number; // bit 0 = clear UnitFlag.Confused
}

interface EncodedTacticRecord {
  casterSlot: number; // 0..14 primary, 0xfe area continuation
  mpCost: number;
  expAdd: number;
  targetSlot: number; // 0..14 allies (heals), 15..44 enemies (debuffs)
  hpAdd: number;
  maxHp: number;
  moraleAdd: number;
  moraleSub: number;
  flagSet: number;
  flagClr: number;
}

function posMapWithPreMoves(s: BattleState, preMoves: PreMove[]): Map<number, { x: number; y: number }> {
  const map = new Map<number, { x: number; y: number }>();
  for (const u of s.bySlot.values()) map.set(u.slot, { x: u.x, y: u.y });
  for (const pm of preMoves) {
    if (pm.slot >= 0 && pm.slot < PLAYER_SLOTS && pm.x >= 0 && pm.y >= 0 && pm.x < s.width && pm.y < s.height) {
      map.set(pm.slot, { x: pm.x, y: pm.y });
    }
  }
  return map;
}

/**
 * Encodes direct tactics (15..35: confusion, morale drop, single/area heals) into 12-byte pure-DGROUP
 * records executed safely by aiblob.asm without calling unverified MAIN.EXE far functions.
 * Enforces strict side separation: heals ONLY target allies (<15), debuffs ONLY target enemies (>=15).
 */
function encodeTacticActions(
  s: BattleState,
  actions: TacticAction[],
  preMoves: PreMove[] = [],
): EncodedTacticRecord[] {
  const records: EncodedTacticRecord[] = [];
  const gridField = { width: s.width, height: s.height } as Field;
  const posOf = posMapWithPreMoves(s, preMoves);
  const allies = [...s.bySlot.values()].filter((u) => u.slot < PLAYER_SLOTS);
  const rng = new Rng(((s.seq + 1) * 521 + (s.turn + 1) * 67 + 29) & 0x7fffffff);

  for (const act of actions) {
    if (records.length >= MAX_ACTIONS) break;
    const caster = s.bySlot.get(act.slot);
    if (!caster || act.slot < 0 || act.slot >= PLAYER_SLOTS) continue;
    const t = act.tactic;
    if (t < 15 || t >= TACTIC_COUNT) continue; // damage tactics (0..14) are handled by DOS AI, never direct queue
    const mpCost = TACTIC_MP[t];
    if (caster.mp < mpCost) continue;
    const cPos = posOf.get(caster.slot) ?? { x: caster.x, y: caster.y };
    const oc = {
      lead: caster.lead ?? 65,
      force: caster.force ?? 65,
      intel: caster.intel,
      hp: caster.troops,
      cls: caster.cls,
      level: Math.max(1, caster.level),
      exp: caster.exp,
      items: caster.items ?? [],
    };
    const expAdd = needsExp(caster)
      ? Math.max(
          0,
          Math.min(
            255,
            act.exp || (t >= 21 && t <= 29 && (caster.cls === CLASS_BAND || caster.cls === CLASS_SUPPLY) ? 12 : 8),
          ),
        )
      : 0;

    if (t <= 20) {
      // Hostile debuffs (15..17 confusion, 18..20 morale drop): ENEMY targets (15..44) ONLY!
      const mainTarget = s.bySlot.get(act.target);
      if (!mainTarget || mainTarget.slot < PLAYER_SLOTS || mainTarget.slot >= UNIT_SLOTS) continue;
      const targets: BattleUnit[] = [mainTarget];
      if (t === 17) {
        const mtPos = posOf.get(mainTarget.slot) ?? { x: mainTarget.x, y: mainTarget.y };
        for (const e of s.enemies) {
          if (e.slot === mainTarget.slot) continue;
          const ep = posOf.get(e.slot) ?? { x: e.x, y: e.y };
          if (Math.abs(ep.x - mtPos.x) + Math.abs(ep.y - mtPos.y) === 1) targets.push(e);
        }
      }
      let first = true;
      for (const tu of targets) {
        if (records.length >= MAX_ACTIONS) break;
        const ot = {
          lead: tu.lead ?? 60,
          force: tu.force ?? 60,
          intel: tu.intel,
          hp: tu.troops,
          cls: tu.cls,
          level: Math.max(1, tu.level),
          exp: tu.exp,
          items: tu.items ?? [],
        };
        let flagSet = 0;
        let mSub = 0;
        if (t <= 17) {
          if (tacticSucceeds(rng, oc, ot, 2)) flagSet = UnitFlag.Confused;
        } else {
          // Never drop a DOS unit's morale to 0 directly inside aiblob.asm (which does not invoke MAIN.EXE's
          // native unitLeaves/sprite-erase routine); clamp to >= 1 so the enemy is crippled and routes cleanly in combat!
          if (tacticSucceeds(rng, oc, ot, 4)) {
            mSub = Math.min(Math.max(0, tu.morale - 1), moraleDrop(oc, ot, TACTIC_POWER[t], tu.morale));
          }
        }
        records.push({
          casterSlot: first ? act.slot : 0xfe,
          mpCost: first ? mpCost : 0,
          expAdd: first ? expAdd : 0,
          targetSlot: tu.slot,
          hpAdd: 0,
          maxHp: 0,
          moraleAdd: 0,
          moraleSub: mSub,
          flagSet,
          flagClr: 0,
        });
        first = false;
      }
    } else {
      // Single heal (21..29) or Area heal (30..35): ALLY targets (<15) ONLY!
      const isArea = t >= 30;
      const kind = healKind(t);
      const power = isArea ? (t - 30) % 3 : TACTIC_POWER[t];
      const targetList: BattleUnit[] = isArea
        ? allies.filter((a) => {
            const ap = posOf.get(a.slot) ?? { x: a.x, y: a.y };
            const cells = rangeCells(gridField, cPos.x, cPos.y, power | 0x80, true);
            return cells.some(([x, y]) => x === ap.x && y === ap.y);
          })
        : s.bySlot.has(act.target)
          ? [s.bySlot.get(act.target)!]
          : [];

      let first = true;
      for (const target of targetList) {
        if (records.length >= MAX_ACTIONS) break;
        if (target.slot < 0 || target.slot >= PLAYER_SLOTS) continue;
        const ot = {
          lead: target.lead ?? 65,
          force: target.force ?? 65,
          intel: target.intel,
          hp: target.troops,
          cls: target.cls,
          level: Math.max(1, target.level),
          exp: target.exp,
          items: target.items ?? [],
        };
        if (!isArea && !healUseful(kind, ot, target.morale, (target.flags & UnitFlag.Confused) !== 0)) continue;
        const h = healAmounts(rng, power, kind, oc, ot, target.morale);
        let cured = false;
        if (kind & 2) {
          const newMorale = Math.min(100, target.morale + h.morale);
          const simUnit = { morale: newMorale, flags: target.flags, status: ON_FIELD };
          if ((newMorale > target.morale || newMorale === 100) && tryCure(rng, simUnit, ot.lead)) {
            cured = true;
          }
        }
        records.push({
          casterSlot: first ? act.slot : 0xfe,
          mpCost: first ? mpCost : 0,
          expAdd: first ? expAdd : 0,
          targetSlot: target.slot,
          hpAdd: h.hp,
          maxHp: target.maxTroops || maxHp(ot),
          moraleAdd: h.morale,
          moraleSub: 0,
          flagSet: 0,
          flagClr: cured ? UnitFlag.Confused : 0,
        });
        first = false;
      }
    }
  }
  return records;
}

function encodeItemActions(
  s: BattleState,
  itemActions: ItemAction[],
  preMoves: PreMove[] = [],
  terrain?: Uint8Array | null,
): EncodedItemRecord[] {
  const records: EncodedItemRecord[] = [];
  const gridField = { width: s.width, height: s.height } as Field;
  const posOf = posMapWithPreMoves(s, preMoves);
  const allies = [...s.bySlot.values()].filter((u) => u.slot < PLAYER_SLOTS);
  const rng = new Rng(((s.seq + 1) * 257 + (s.turn + 1) * 31 + 17) & 0x7fffffff);

  for (const act of itemActions) {
    if (records.length >= MAX_ITEM_RECORDS) break;
    const user = s.bySlot.get(act.slot);
    if (!user || act.slot >= PLAYER_SLOTS || act.itemIdx < 0 || act.itemIdx >= 8) continue;
    const spec = healingItemSpec(act.itemId);
    if (!spec) {
      // Non-lethal offensive tactic book chip (0x22..0x2a, flags bit 1 = 2, hardware-clamped HP & morale >= 1 in aiblob.asm)
      const bSpec = tacticBookSpec(act.itemId);
      if (!bSpec) continue;
      if (user.items && user.items[act.itemIdx] !== act.itemId) continue;
      if (bSpec.element === 0 && WEATHER_TYPE[s.weather ?? 0] === RAIN) continue;
      const target = s.bySlot.get(act.target);
      if (!target || target.slot < PLAYER_SLOTS || target.troops <= 1) continue;
      const uPos = posOf.get(user.slot) ?? { x: user.x, y: user.y };
      const tPos = posOf.get(target.slot) ?? { x: target.x, y: target.y };
      const cells = rangeCells(gridField, uPos.x, uPos.y, bSpec.rangeShape, false);
      if (!cells.some(([x, y]) => x === tPos.x && y === tPos.y)) continue;
      const tTerr = terrain ? (terrain[tPos.y * s.width + tPos.x] ?? 0) : 0;
      if (terrain && !tacticTerrainOk(bSpec.element, tTerr)) continue;
      const oc = {
        lead: user.lead ?? 65,
        force: user.force ?? 65,
        intel: user.intel,
        hp: user.troops,
        cls: user.cls,
        level: Math.max(1, user.level),
        exp: user.exp,
        items: user.items ?? [],
      };
      const ot = {
        lead: target.lead ?? 65,
        force: target.force ?? 65,
        intel: target.intel,
        hp: target.troops,
        cls: target.cls,
        level: Math.max(1, target.level),
        exp: target.exp,
        items: target.items ?? [],
      };
      const dmgRaw = tacticDamage(rng, {
        kind: 3,
        element: bSpec.element,
        power: bSpec.power,
        caster: oc,
        target: ot,
        targetTerrain: tTerr,
        weather: s.weather ?? 0,
        targetHp: target.troops,
      });
      const hpSub = Math.max(1, Math.min(dmgRaw, target.troops - 1));
      const mSub = Math.min(moraleLoss(3, hpSub, target.troops, ot.level, target.morale), Math.max(0, target.morale - 1));
      const expAdd = combatExp(true, oc.level, ot.level, false, target.slot);
      records.push({
        userSlot: act.slot,
        itemIdx: act.itemIdx,
        itemId: act.itemId,
        targetSlot: target.slot,
        hpAdd: hpSub,
        maxHp: expAdd,
        moraleAdd: mSub,
        flags: 2,
      });
      continue;
    }
    if (user.items && user.items[act.itemIdx] !== act.itemId) continue;

    const uPos = posOf.get(user.slot) ?? { x: user.x, y: user.y };
    const targetList: BattleUnit[] = spec.area
      ? allies.filter((a) => {
          const ap = posOf.get(a.slot) ?? { x: a.x, y: a.y };
          const cells = rangeCells(gridField, uPos.x, uPos.y, spec.rangeShape, true);
          return cells.some(([x, y]) => x === ap.x && y === ap.y);
        })
      : s.bySlot.has(act.target)
        ? [s.bySlot.get(act.target)!]
        : [];

    let first = true;
    for (const target of targetList) {
      if (records.length >= MAX_ITEM_RECORDS) break;
      if (target.slot >= PLAYER_SLOTS) continue;
      const o = {
        lead: target.lead ?? 65,
        force: target.force ?? 65,
        intel: target.intel,
        hp: target.troops,
        cls: target.cls,
        level: Math.max(1, target.level),
        exp: target.exp,
        items: target.items ?? [],
      };
      const useful = healUseful(spec.kind, o, target.morale, (target.flags & UnitFlag.Confused) !== 0);
      if (!spec.area && !useful) continue;
      const h = healAmounts(rng, spec.power, spec.kind, null, o, target.morale);
      let cured = false;
      if (spec.kind & 2) {
        const newMorale = Math.min(100, target.morale + h.morale);
        const simUnit = { morale: newMorale, flags: target.flags, status: ON_FIELD };
        if ((newMorale > target.morale || newMorale === 100) && tryCure(rng, simUnit, o.lead)) {
          cured = true;
        }
      }
      records.push({
        userSlot: first ? act.slot : 0xfe,
        itemIdx: act.itemIdx,
        itemId: act.itemId,
        targetSlot: target.slot,
        hpAdd: h.hp,
        maxHp: target.maxTroops || maxHp(o),
        moraleAdd: h.morale,
        flags: cured ? 1 : 0,
      });
      first = false;
    }
  }
  return records;
}

/**
 * AIORDER.BIN answering `s`.
 * Legacy (no tactics, no items, no pre-moves): 1 + 210 bytes (seq + 15 player records).
 * Tactic-extended: + tacticCount byte + 12 bytes per pure-DGROUP tactic effect record.
 * Item-extended: + itemCount byte + 10 bytes per pure-DGROUP healing-item record.
 * PreMove-extended: + moveCount byte + 3 bytes per pre-move { slot, destX, destY }.
 */
export function orderFile(
  s: BattleState,
  orders: Order[],
  actions: TacticAction[] = [],
  itemActions: ItemAction[] = [],
  _preMoves: PreMove[] = [],
  terrain?: Uint8Array | null,
): Uint8Array {
  // Never emit silent RAM-teleport PreMove records: MAIN.EXE caches unit sprites across 4 tile layers
  // and only erases/redraws them via native movement (1cb6:c3f4). Standing tactics & items stay 100% pure DGROUP.
  const encodedTactics = actions.length > 0 ? encodeTacticActions(s, actions, []) : [];
  const tacticCount = encodedTactics.length;
  const encodedItems = itemActions.length > 0 ? encodeItemActions(s, itemActions, [], terrain) : [];
  const itemCount = encodedItems.length;

  const hasExtended = tacticCount > 0 || itemCount > 0;
  const hasItemSection = itemCount > 0;
  const tacticExtra = hasExtended ? 1 + tacticCount * 12 : 0;
  const itemExtra = hasItemSection ? 1 + itemCount * 10 : 0;

  const out = new Uint8Array(1 + s.playerRecords.length + tacticExtra + itemExtra);
  out[0] = s.seq;
  out.set(s.playerRecords, 1);
  for (const o of orders) {
    const r = 1 + o.slot * UNIT_SIZE;
    out[r + 5] = o.target;
    out[r + 6] = o.tx;
    out[r + 7] = o.ty;
    out[r + 0xb] = o.mode;
  }
  if (hasExtended) {
    const base = 1 + s.playerRecords.length;
    out[base] = tacticCount;
    for (let i = 0; i < tacticCount; i++) {
      const rec = encodedTactics[i];
      const p = base + 1 + i * 12;
      out[p] = rec.casterSlot;
      out[p + 1] = rec.mpCost;
      out[p + 2] = rec.expAdd;
      out[p + 3] = rec.targetSlot;
      out[p + 4] = rec.hpAdd & 0xff;
      out[p + 5] = (rec.hpAdd >> 8) & 0xff;
      out[p + 6] = rec.maxHp & 0xff;
      out[p + 7] = (rec.maxHp >> 8) & 0xff;
      out[p + 8] = rec.moraleAdd & 0xff;
      out[p + 9] = rec.moraleSub & 0xff;
      out[p + 10] = rec.flagSet & 0xff;
      out[p + 11] = rec.flagClr & 0xff;
    }
    if (hasItemSection) {
      const ibase = base + 1 + tacticCount * 12;
      out[ibase] = itemCount;
      for (let i = 0; i < itemCount; i++) {
        const rec = encodedItems[i];
        const p = ibase + 1 + i * 10;
        out[p] = rec.userSlot;
        out[p + 1] = rec.itemIdx;
        out[p + 2] = rec.itemId;
        out[p + 3] = rec.targetSlot;
        out[p + 4] = rec.hpAdd & 0xff;
        out[p + 5] = (rec.hpAdd >> 8) & 0xff;
        out[p + 6] = rec.maxHp & 0xff;
        out[p + 7] = (rec.maxHp >> 8) & 0xff;
        out[p + 8] = rec.moraleAdd & 0xff;
        out[p + 9] = rec.flags & 0xff;
      }
    }
  }
  return out;
}

// Korean text for the page.

const pct = (v: number) => `${Math.round(v * 100)}%`;
const FOCUS_TEXT: Record<FocusRule, string> = {
  commander: '적 대장 (멀면 약한 적)',
  weakest: '가까운 약한 적',
  nearest: '각자 가까운 적',
};
const ROLE_TEXT: Record<Role, string> = { free: '자유', charge: '돌격', guard: '유비 호위', hold: '제자리 고수' };
const retreatText = (v: number) => (v <= 0 ? '후퇴 안 함' : `병력 ${pct(v)} 이하면 후퇴`);

export function describeCondition(c: Condition): string {
  switch (c.kind) {
    case 'turnAtLeast':
      return `${c.value}턴부터`;
    case 'turnBelow':
      return `${c.value}턴 전까지`;
    case 'enemyCommanderBelow':
      return `적 대장 병력 ${pct(c.value)} 이하`;
    case 'enemyCommanderWithin':
      return `적 대장이 ${c.value}칸 안`;
    case 'leaderBelow':
      return `유비 병력 ${pct(c.value)} 이하`;
    case 'unitBelow':
      return `${c.name} 병력 ${pct(c.value)} 이하`;
    case 'unitGone':
      return `${c.name} 퇴각`;
    case 'oursAtMost':
      return `아군 ${c.value}부대 이하`;
    case 'enemiesAtMost':
      return `적 ${c.value}부대 이하`;
    case 'outnumbered':
      return '아군 부대 수가 적보다 적음';
    case 'strengthBelow':
      return `아군 총병력이 적의 ${pct(c.value)} 이하`;
  }
}

function describeUnit(u: UnitRule): string {
  return `${u.name}: ${ROLE_TEXT[u.role]}${u.retreatAt === null ? '' : `, ${retreatText(u.retreatAt)}`}`;
}

/** What a rule changes, in Korean. */
export function describeChanges(r: SituationRule): string {
  const parts: string[] = [];
  if (r.allRole) parts.push(`전원 ${ROLE_TEXT[r.allRole]}`);
  if (r.focus) parts.push(`집중 대상 ${FOCUS_TEXT[r.focus]}`);
  if (r.chaseRange !== null) parts.push(`추격 ${r.chaseRange}칸`);
  if (r.retreatAt !== null) parts.push(`부대 ${retreatText(r.retreatAt)}`);
  if (r.leaderRetreatAt !== null) parts.push(`유비 ${retreatText(r.leaderRetreatAt)}`);
  for (const u of r.units) parts.push(describeUnit(u));
  return parts.join(', ') || '변경 없음';
}

/** The whole strategy as Korean lines, for 설정 보기. */
export function describeStrategy(st: Strategy): string[] {
  const lines = [
    `집중 대상: ${FOCUS_TEXT[st.focus]}`,
    `추격 거리: ${st.chaseRange}칸`,
    `후퇴: 부대 ${retreatText(st.retreatAt)}, 유비 ${retreatText(st.leaderRetreatAt)}`,
  ];
  if (st.farming) {
    const fp = getFarmingParams(st);
    lines.push(
      `파밍 모드: 켜짐 (적 보존 ${fp.spareEnemies}기 / 마무리 ${fp.finishTurns}턴 전 / 교전 ${fp.midCombat} / 지형·사정거리 ${fp.terrainSense} / 책략 ${fp.tacticOrder} / 군악대 ${fp.bandRole} / 유비보호 ${fp.leaderRole} / 보스양보 ${Math.round(fp.bossMargin * 100)}% / 조기파밍 ${fp.allowEarlyFarm ? 'ON' : 'OFF'})`,
    );
  }
  if (st.units.length) lines.push('장수별 역할:', ...st.units.map((u) => `  ${describeUnit(u)}`));
  if (st.rules.length) {
    lines.push('상황별 규칙 (매 턴 확인, 뒤의 규칙이 우선):');
    st.rules.forEach((r, i) =>
      lines.push(`  ${i + 1}. ${r.when.map(describeCondition).join(' 그리고 ')} → ${describeChanges(r)}${r.note ? ` (${r.note})` : ''}`),
    );
  }
  if (st.ignored.length) lines.push('반영하지 못한 부분:', ...st.ignored.map((x) => `  - ${x}`));
  return lines;
}
