// Shared types and lightweight helpers for the direct-action tactical battle planner.

import type { DirectAction } from '../direct';
import type { AiState } from '../engine/battle/ai';
import type { CombatState } from '../engine/battle/combat';
import type { Field } from '../engine/battle/hex';
import type { ItemLookup } from '../engine/battle/rules';
import type { StageIntel } from '../stageintel';

export type DirectPhase = 'COMBAT' | 'FARM' | 'FINISH' | 'ESCAPE';

export interface PlannerDirectiveWire {
  phase: 'CLEAR_THREATS' | 'HERD_SANDBAG' | 'FARM_CLOCK' | 'CLOSEOUT';
  winMethod: 'exit' | 'duel' | 'boss' | 'rout';
  focusTargets: readonly number[];
  keepAliveSlots: readonly number[];
  sandbagSlot: number | null;
  sandbagRecTile: readonly [number, number] | null;
  killPrioritySlots: readonly number[];
  forbidEarlyEnd: boolean;
  allowAmbush: boolean;
  collectTreasures: boolean;
  saveConsumables: boolean;
  closeoutTurn: number;
  duelActorSlot: number | null;
  duelTargetSlot: number | null;
  advanceAnchor: readonly [number, number] | null;
}

export interface DirectPlanOptions {
  items?: ItemLookup;
  stageIntel?: StageIntel | null;
  priorityOfficers?: readonly number[];
  /** Optional cohort set of officer IDs prioritized for Lv.99 EXP concentration. */
  cohortOfficers?: ReadonlySet<number>;
  /** Optional continuous per-officer EXP urgency weights (0.0 for Lv.99/doomed, 0.35..5.0 by remaining-turn deficit). */
  officerExpWeights?: ReadonlyMap<number, number>;
  /** Allow full-turn sandbag farming (default true). */
  allowFarm?: boolean;
  /** Verify safety against enemy counter-turn via multi-seed 2-turn rollout (default true). */
  verifySafety?: boolean;
  /** Use compiled Rust/WASM engine & Method 2/Phase 3 planner when available (default true). */
  useWasm?: boolean;
  /** Optional LLM StrategicDirective injected directly into Rust Coordinate Ascent & 50-turn playout search (magic 0x564C). */
  directive?: PlannerDirectiveWire | null;
}

export interface DirectPlanResult {
  actions: DirectAction[];
  phase: DirectPhase;
  expectedExp: number;
  sandbagSlot: number;
  summary: string;
  /** Full-battle (up to 50-turn) win percentage reported by Rust WASM search (0..100). */
  winPct?: number;
}

export type PolicyId = 'TERRAIN_PHALANX' | 'BAIT_ONE' | 'ASSAULT' | 'REGROUP_HEAL' | 'BOSS_STRIKE' | 'FARM' | 'ESCAPE';

export interface TacticalPolicy {
  id: PolicyId;
  phase: DirectPhase;
  label: string;
  /** Protect boss from early kill while non-boss enemies / farm remain. */
  protectBoss: boolean;
  /** Focus maximum fire & duels on bossSlot (and blockers). */
  focusBoss: boolean;
  /** Multiplier on incoming enemy damage penalty for non-VIPs. */
  threatWeight: number;
  /** Penalty per extra simultaneous attacker (>= 2) for non-VIPs. */
  crowdPenalty: number;
  /** Multiplier on terrain defence & recovery tile preference. */
  terrainWeight: number;
  /** Weight for advancing toward primary goals (0 in REGROUP_HEAL). */
  marchWeight: number;
  /** Pull back from enemies & shuttle wounded units to recovery villages/forts. */
  kiteMode: boolean;
  /** Full-map recovery-tile shuttle for battered units when sustain is scarce. */
  healShuttleMode: boolean;
  /** Surgical AiMode.Wait single-pull: 1 tank/duelist steps onto cellEnemyCount===1 while rest stage at 0 threat. */
  baitOneMode: boolean;
  /** Avoid unfavorable non-lethal melee counter-trades on low-defense terrain. */
  avoidBadTrade: boolean;
  /** Dedicated EXP farming mode (Band `+` crosses, sandbag preservation, #15..#35). */
  farmMode: boolean;
  /** Escape sprint mode (VIP sprints to exit; escorts screen). */
  escapeMode: boolean;
  /** Allow non-VIPs to take lethal risks in desperate finish pushes. */
  allowRiskyFinish: boolean;
  /** Threshold ratio for using healing items (higher = uses beans earlier). */
  beanHpThresh: number;
}

export interface WorkingState {
  field: Field;
  ai: AiState;
  cs: CombatState;
  controllable: Set<number>;
  officerNames: string[];
}

export interface ThreatInfo {
  atkCells: Uint8Array;
  maxPhysAtk: number;
  cls: number;
  intel: number;
  level: number;
  maxTacDmg: number;
}

export interface ThreatMaps {
  enemyReach: Map<number, ThreatInfo>;
  cellEnemyCount: Uint8Array;
}

export interface ActiveDuel {
  allySlot: number;
  enemySlot: number;
  endsBattle: boolean;
  priority: boolean;
  givesDuelExp: boolean;
  isDefect?: boolean;
  isMapUnlock?: boolean;
  mapChips?: { x: number; y: number; terrain: number }[];
  routsSlots?: number[];
}

export interface TreasureTarget {
  x: number;
  y: number;
  whoOfficer: number | null;
  isSwitch?: boolean;
  isVictorySwitch?: boolean;
  mapChips?: { x: number; y: number; terrain: number }[];
  spawnCount?: number;
  spawnCoords?: [number, number][];
  spawnOfficers?: number[];
}

export interface BattleContext {
  width: number;
  height: number;
  remTurns: number;
  leaderSlot: number;
  defeatOfficer: number;
  victoryOfficer: number;
  victoryOfficerOnField: boolean;
  bossSlot: number;
  routVictoryOnly: boolean;
  preferredVictory: StageIntel['preferredVictory'] | undefined;
  hasMultipleVictory: boolean;
  allowFarmNow: boolean;
  finishBuffer: number;
  sandbagSlot: number;
  escapeCells: Set<number>;
  escapeCoords: [number, number][];
  /** True when any ally (officer 0x400) can trigger an exit/capture victory zone. */
  anyAllyExit: boolean;
  ambushCells: Set<number>;
  allRecCoords: [number, number][];
  activeDuels: ActiveDuel[];
  endingDuelEnemySlots: Set<number>;
  treasures: TreasureTarget[];
  expWeights: Map<number, number>;
  hasBandUnit: boolean;
  hasHealTactic: boolean;
  hasAreaHealNow: boolean;
  hasFarmTacticNow: boolean;
  hasRangedChipper: boolean;
  hasAoECaster: boolean;
  totalTeamHpItems: number;
  alliedNpcCount: number;
  npcThreatensBoss: boolean;
  bossActivelyCharging: boolean;
  bossMinDistToSquad: number;
  nearbyChargingEnemies: number;
  nearbyEnemies: number;
  /** Renewable team HP recovery capacity (HP items + castable HP-heal MP pool). */
  healPool: number;
  /** Resource-adaptive marginal value of 1 ally concave HP bar (high at 0 items/healers, lower with deep heal pool). */
  hpShadowPrice: number;
  /** Ratio of estimated turns needed to complete objective over remaining turns (0..3+). */
  paceRatio: number;
  /** True when turn budget is tight (paceRatio >= 0.85): Tier 1 pace constraint gates out Tier 3 EXP/idle-heal farming. */
  paceTight: boolean;
  avgSquadHpRatio: number;
  anyUnitCritical: boolean;
  ambushList: {
    officer: number;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    spawnCount?: number;
    spawnCoords?: [number, number][];
    spawnOfficers?: number[];
    wakeups?: { officer: number; mode: number; tx: number; ty: number; targetOfficer: number }[];
    effectFlags?: number;
  }[];
  ambushAreaSpawnCount: number;
  currentTurn1Based: number;
  turnReinforcements: {
    turn: number;
    spawnCount: number;
    spawnCoords: [number, number][];
    spawnOfficers?: number[];
    wakeups?: { officer: number; mode: number; tx: number; ty: number; targetOfficer: number }[];
    effectFlags?: number;
  }[];
  surviveVictoryTurn: number;
  npcExits: { officer: number; x1: number; y1: number; x2: number; y2: number }[];
  exitBonusExp?: number;
  combatBonusExp?: number;
  isVipSlot: (ai: AiState, cs: CombatState, slot: number) => boolean;
  canUnitTriggerExit: (ai: AiState, cs: CombatState, slot: number) => boolean;
  isFarmableSandbag: (ai: AiState, es: number, enemyCount: number, ourCount: number) => boolean;
}

export interface ScoredCandidate {
  action: DirectAction;
  score: number;
  expectedExp: number;
  expectedDmg: number;
  killsTarget: boolean;
  targetSlot: number;
  isChipSetup: boolean;
}

export interface SearchSnapshot {
  initEnemyCount: number;
  initBossHp: number;
  initEnemyHpBars: number;
  trackedOurs: number[];
  initAllyExp: Int32Array;
  initCombatDist: Int32Array;
  initEscapeDist: Int32Array;
}

export interface BeamNode {
  state: WorkingState;
  rootIndex: number;
  depth: number;
  policyChain: PolicyId[];
  wonTurn: number;
  wonByEarlyExit: boolean;
  wonEarlyWhileFarmable: boolean;
  vipDeadTurn: number;
  vipMinHpRatio: number;
  deadAllySlots: number[];
  allyDeathsT1: number;
  itemsUsed: number;
  tacticBooksUsed?: number;
  ambushPopped: boolean;
  duelTriggered: boolean;
  defectTriggered: boolean;
  duelBonusExp: number;
  treasureCollected: boolean;
  switchActivated?: boolean;
  enemiesKilled: number;
  enemyHpBarsRemoved: number;
  bossDmgRatio: number;
  weightedExpGained: number;
  combatProgress: number;
  escapeProgress: number;
  score: number;
}

export interface MultiSeedEval {
  score: number;
  vipDeadCount: number;
  vipMinHpRatio: number;
  maxAllyDeaths: number;
  wonRate: number;
  avgWeightedExp: number;
  deadAllySlots: number[];
}

export const DEFAULT_ITEM_LOOKUP: ItemLookup = () => ({ value: 0, type: 0 });
export const tdiv = (a: number, b: number) => Math.trunc(a / b);
export const u16 = (v: number) => v & 0xffff;

export function manhattan(x1: number, y1: number, x2: number, y2: number): number {
  return Math.abs(x1 - x2) + Math.abs(y1 - y2);
}

export type MacroDirectiveKind = 'COMBAT' | 'BOSS_RUSH' | 'ESCAPE';

export interface MacroPlayoutOutcome {
  won: boolean;
  wonTurn: number;
  wonByExit: boolean;
  vipDead: boolean;
  deadAllies: number;
  enemiesKilled: number;
  bossDmgRatio: number;
  expGained: number;
  vipMinHpRatio: number;
  escapeProgress: number;
}

export interface MacroDecision {
  directive: MacroDirectiveKind;
  combatWon: boolean;
  bossRushWon: boolean;
  escapeWon: boolean;
  tag: string;
}

export interface MacroCacheEntry {
  map: number;
  turn: number;
  ourCount: number;
  enemyCount: number;
  decision: MacroDecision;
}
