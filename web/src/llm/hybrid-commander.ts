// LLM Strategic+Tactical Commander + Rust WASM 5-Seed Safety Verifier Hybrid.
//
// Architecture (100% general — ZERO battle/map/officer/coordinate hardcoding):
//   1. Turn 1 Master Strategist (`gemini-4-neon`, HIGH): sees the full ASCII map, exact unit
//      stats, stage intel (exits, duels, ambushes, reinforcements, recovery tiles, turn limit)
//      and produces a 30-40 turn Battle Master Plan.
//   2. Per-Turn Tactical Micro-Commander (`gemini-4-neon`, HIGH): sees the Master Plan,
//      rolling 4-turn journal, live ASCII map, per-unit EXACT legal action menus (pre-computed
//      from MAIN.EXE rules with exact damage, counter, threat, and EXP), and the Rust 50-turn
//      baseline recommendation. Chooses exact unit actions + execution order.
//   3. Rust WASM 5-Seed What-If Verifier (`parityStepWasm`): simulates the proposed turn across
//      5 RNG seeds in ~1ms BEFORE committing. If illegal, lethal to VIP, needlessly kills an ally,
//      prematurely kills an exit-map boss, or triggers an unintended ambush, feeds the exact
//      simulation autopsy back to the LLM for self-correction (up to 2 retries), with safe
//      fallback to the proven Rust WASM plan if still unsafe.

import type { BattleState } from '../commander';
import { computeReachGrid, DirectKind, executeDirectUnit, type DirectAction } from '../direct';
import { actionOrder, aiTakeTurn, createAiState, onRecoveryTerrain, rebuildUnitMap, type AiState } from '../engine/battle/ai';
import { healingItemSpec, type CombatState } from '../engine/battle/combat';
import { terrainAt, unitAt, unitsInRange } from '../engine/battle/hex';
import {
  attackPower,
  castableTactics,
  combatExp,
  defencePower,
  healKind,
  maxHp,
  maxMp,
  movePoints,
  physicalDamage,
  regenerate,
  Rng,
  setMorale,
  tacticTerrainOk,
  tryCure,
} from '../engine/battle/rules';
import {
  AiMode,
  CLASS_ATTACK_TYPE,
  CLASS_BAND,
  CLASS_MOVE_TYPE,
  CLASS_RANGE,
  CLASS_SUPPLY,
  DIRS,
  moveCost,
  NONE,
  PLAYER_SLOTS,
  RAIN,
  Status,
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
} from '../engine/battle/types';
import { buildWorkingState } from '../planner/context';
import { DEFAULT_ITEM_LOOKUP, type DirectPlanOptions, type DirectPlanResult } from '../planner/types';
import type { StageIntel } from '../stageintel';
import { evalCandidatesRolloutWasm, parityStepWasm, planDirectTurnWasm } from '../wasmplanner';
import {
  buildDefaultDirective,
  computeDuelClock,
  computeSafeExitDistMap,
  computeTerrainBfsDist,
  effectiveTurnLimit,
  evaluateDirectiveTransition,
  findOpenRecoveryTiles,
  isChargingBossDangerous,
  parseStrategicDirective,
  passableAdjTiles,
  solveDirectiveTurn,
  upgradePlanFreeCasts,
  type FiveTurnRolloutMetrics,
  type StrategicDirective,
  type TwoPlyMetrics,
} from './tactical-solver';

export interface LlmCacheStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface LlmLiveEvent {
  type: 'planning_start' | 'master_plan' | 'thinking_start' | 'verify_reject' | 'turn_done' | 'api_error';
  battleName: string;
  turn?: number;
  turnLimit?: number;
  model?: string;
  thinkingLevel?: string;
  tier?: string;
  attempt?: number;
  ms?: number;
  masterPlan?: Record<string, unknown> | null;
  reasoning?: string;
  actions?: string[];
  outcome?: string;
  rejectReasons?: string[];
  source?: string;
  error?: string;
}

export interface LlmHybridOptions {
  /** When true (default in pure local solver mode), NEVER reads GEMINI_API_KEY or makes any LLM API calls. */
  solverOnly?: boolean;
  apiKey?: string;
  plannerModel?: string;
  turnModel?: string;
  fastModel?: string;
  adaptive?: boolean;
  plannerThinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
  turnThinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
  maxRetries?: number;
  verbose?: boolean;
  cache?: LlmCacheStore;
  onEvent?: (evt: LlmLiveEvent) => void;
}

interface MenuEntry {
  id: string;
  action: DirectAction;
  desc: string;
  tags: string[];
  scoreHint: number;
}

interface MpcOrder {
  slot: number;
  intent: 'attack' | 'poke' | 'kill' | 'heal' | 'recover' | 'move' | 'exit' | 'duel' | 'hold' | 'rust';
  target?: number;
  x?: number;
  y?: number;
}

interface MpcTurnPlan {
  goal: string;
  orders: MpcOrder[];
  allowEarlyEnd?: boolean;
  allowAmbush?: boolean;
}

interface VerifySummary {
  valid: boolean;
  errors: string[];
  warnings: string[];
  vipDeaths: number;
  vipWorstHp: number;
  vipWorstHpPct: number;
  allyDeaths: { slot: number; name: string; deaths: number }[];
  totalAllyDeaths: number;
  expAvg: number;
  killsAvg: number;
  itemsUsed: number;
  bossKilledInSim: boolean;
  triggeredEndingDuel: boolean;
  triggeredExit: boolean;
  triggeredAmbush: boolean;
  npcBossStealRisk: boolean;
  killedEnemySlots: number[];
  allyWorstHpBySlot: Record<number, number>;
  postAllySummary: string;
  postBossSummary: string;
}

interface JournalEntry {
  turn: number;
  source: 'LLM' | 'LLM-RUST' | 'FALLBACK';
  reasoning: string;
  actions: string;
  outcome: string;
}

const CLASS_NAMES: Record<number, string> = {
  0: '단병',
  1: '장병',
  2: '전차',
  3: '궁병',
  4: '연노',
  5: '발석',
  6: '경기',
  7: '중기',
  8: '근위',
  9: '산적',
  10: '흉적',
  11: '의적',
  12: '무도가',
  13: '적병',
  14: '요술사',
  15: '군악대',
  16: '수송대',
  17: '맹수',
  18: '이민족',
};

const MODE_NAMES: Record<number, string> = {
  [AiMode.MoveTo]: 'MOVE',
  [AiMode.AttackNearest]: 'CHARGE',
  [AiMode.Hold]: 'HOLD',
  [AiMode.Wait]: 'WAIT',
  [AiMode.MoveNoAttack]: 'NOATK',
  [AiMode.Confused]: 'CONF',
  [AiMode.Paralysed]: 'PARA',
  [AiMode.Player]: 'PLY',
};

const VERIFY_SEEDS = [98765, 424242, 77777, 13579, 24681];

function manhattan(x1: number, y1: number, x2: number, y2: number): number {
  return Math.abs(x1 - x2) + Math.abs(y1 - y2);
}

/** Exact terrain-weighted shortest movement-point distance to nearest exit (Dijkstra over 4-way grid). */
function computeExitMpCost(ai: AiState, moveType: number, exitCoords: [number, number][]): Int32Array {
  const n = ai.width * ai.height;
  const dist = new Int32Array(n);
  dist.fill(1e9);
  if (exitCoords.length === 0) return dist;
  // Simple bucketed queue / priority scan (maps are <= 40x40 = 1600 tiles, <0.2ms)
  const qx: number[] = [];
  const qy: number[] = [];
  for (const [ex, ey] of exitCoords) {
    if (ex < 0 || ey < 0 || ex >= ai.width || ey >= ai.height) continue;
    dist[ey * ai.width + ex] = 0;
    qx.push(ex);
    qy.push(ey);
  }
  let head = 0;
  while (head < qx.length) {
    const cx = qx[head];
    const cy = qy[head];
    head++;
    const cd = dist[cy * ai.width + cx];
    // Cost of stepping FROM neighbor (nx,ny) INTO (cx,cy) is moveCost(moveType, terrain(cx,cy))
    const stepCost = moveCost(moveType, terrainAt(ai, cx, cy));
    if (stepCost >= 255) continue;
    for (let d = 0; d < 4; d++) {
      const nx = cx + DIRS[d][0];
      const ny = cy + DIRS[d][1];
      if (nx < 0 || ny < 0 || nx >= ai.width || ny >= ai.height) continue;
      // Neighbor tile must also be passable to stand on
      if (moveCost(moveType, terrainAt(ai, nx, ny)) >= 255) continue;
      const nd = cd + stepCost;
      const idx = ny * ai.width + nx;
      if (nd < dist[idx]) {
        dist[idx] = nd;
        qx.push(nx);
        qy.push(ny);
      }
    }
  }
  return dist;
}

/** Deterministic fingerprint of current battle state for exact replay-safe turn caching. */
function stateFingerprint(bs: BattleState, ai: AiState, triggeredAmbushes: Set<number>): string {
  const ours = bs.ours
    .map((u) => {
      const au = ai.units[u.slot];
      const ao = ai.officers[au.officer];
      return `${u.slot}:${u.x},${u.y},${u.troops},${au.mp},${u.level}.${u.exp},${ao.items.join('.')}`;
    })
    .join('|');
  const foes = bs.enemies
    .map((e) => {
      const eu = ai.units[e.slot];
      return `${e.slot}:${e.x},${e.y},${e.troops},${eu.mode},${eu.flags}`;
    })
    .join('|');
  const amb = [...triggeredAmbushes].sort((a, b) => a - b).join(',');
  return `t${bs.turn}|a[${amb}]|o[${ours}]|e[${foes}]`;
}

function terrainChar(t: number): string {
  if (t === TERRAIN_VILLAGE) return 'V';
  if (t === TERRAIN_FORTRESS) return 'F';
  if (t === TERRAIN_BARRACKS) return 'B';
  if (t === TERRAIN_FOREST) return 'f';
  if (t === 4 || t === 5 || t === 9 || t === 10 || t === 12) return '~';
  if (terrainDefence(t) === 255) return '#';
  if (t === 2) return '^';
  return '.';
}

function terrainShortName(t: number): string {
  if (t === TERRAIN_VILLAGE) return '마을+20%HP';
  if (t === TERRAIN_FORTRESS) return '성채+20%HP/30%방';
  if (t === TERRAIN_BARRACKS) return '병영+20%HP';
  if (t === TERRAIN_FOREST) return '숲20%방';
  if (t === 2) return '황무지30%방';
  return '평지';
}

function itemLabel(id: number, itemTable?: { name?: string }[]): string {
  const realName = itemTable?.[id]?.name;
  if (realName) return realName;
  if (id === 0x1b) return '콩';
  if (id === 0x1c) return '보리';
  if (id === 0x1d) return '쌀';
  if (id === 0x1e) return '콩';
  if (id >= 0x22 && id <= 0x2a) return `책략서#${id}`;
  return `item#${id}`;
}

function tacticLabel(tid: number): string {
  if (tid <= 4) return `화계#${tid}`;
  if (tid <= 9) return `수계#${tid}`;
  if (tid <= 14) return `낙석#${tid}`;
  if (tid <= 17) return `견제#${tid}`;
  if (tid <= 20) return `혼란#${tid}`;
  if (tid <= 23) return `고무#${tid}`;
  if (tid <= 29) return `회복#${tid}`;
  return `광역#${tid}`;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callGeminiJson(
  apiKey: string,
  model: string,
  systemPrompt: string,
  messages: { role: 'user' | 'model'; text: string }[],
  thinkingLevel?: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH',
): Promise<{ json: Record<string, unknown> | null; raw: string; ms: number; error?: string; hardRateLimited?: boolean }> {
  const t0 = Date.now();
  const genCfg: Record<string, unknown> = {
    responseMimeType: 'application/json',
    temperature: 0.25,
  };
  if (thinkingLevel && (model.includes('gemini-3') || model.includes('gemini-4'))) {
    genCfg.thinkingConfig = { thinkingLevel };
  }
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] })),
    generationConfig: genCfg,
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await resp.json()) as {
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
        error?: { code?: number; message?: string };
      };
      if (!resp.ok) {
        const msg = data.error?.message ?? `HTTP ${resp.status}`;
        const hardCap = resp.status === 429 && /spending cap|quota|billing|exhausted/i.test(msg);
        if ((resp.status === 429 || resp.status >= 500) && !hardCap && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          continue;
        }
        return { json: null, raw: '', ms: Date.now() - t0, error: msg, hardRateLimited: hardCap };
      }
      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const text = parts
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text!)
        .join('');
      return { json: extractJsonObject(text), raw: text, ms: Date.now() - t0 };
    } catch (err) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      return { json: null, raw: '', ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { json: null, raw: '', ms: Date.now() - t0, error: 'retries exhausted' };
}

/** Zero-token connectivity & model-access probe for browser Classic Mode UI. */
export async function testGeminiApiKey(
  apiKey: string,
  model: string,
): Promise<{ ok: boolean; status: number; displayName?: string; message: string }> {
  const key = apiKey.trim();
  const mdl = model.trim();
  if (!key) return { ok: false, status: 0, message: 'API 키를 입력해 주세요.' };
  if (!mdl) return { ok: false, status: 0, message: '모델명을 입력해 주세요.' };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mdl)}?key=${encodeURIComponent(key)}`;
  try {
    const resp = await fetch(url, { method: 'GET' });
    const data = (await resp.json().catch(() => ({}))) as {
      displayName?: string;
      name?: string;
      error?: { message?: string };
    };
    if (resp.ok) {
      return {
        ok: true,
        status: resp.status,
        displayName: data.displayName ?? data.name ?? mdl,
        message: `연결 성공 (${data.displayName ?? mdl})`,
      };
    }
    const detail = data.error?.message ?? `HTTP ${resp.status}`;
    const hint =
      resp.status === 404
        ? ' — 해당 API 키에서 접근할 수 없는 모델입니다. "표준 공개키 추천 (gemini-2.5-flash)" 프리셋을 사용해 보세요.'
        : resp.status === 400 || resp.status === 403
          ? ' — API 키가 올바른지 확인해 주세요.'
          : '';
    return { ok: false, status: resp.status, message: `오류 (${resp.status}): ${detail}${hint}` };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      message: `네트워크 오류: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function unitNameMap(bs: BattleState): Map<number, string> {
  const names = new Map<number, string>();
  for (const [slot, u] of bs.bySlot) {
    names.set(slot, u.name);
  }
  for (const u of [...bs.ours, ...bs.enemies]) {
    names.set(u.slot, u.name);
  }
  return names;
}

function findRecoveryCoords(ai: AiState): [number, number, number][] {
  const recs: [number, number, number][] = [];
  for (let y = 0; y < ai.height; y++) {
    for (let x = 0; x < ai.width; x++) {
      const t = terrainAt(ai, x, y);
      if (t === TERRAIN_VILLAGE || t === TERRAIN_FORTRESS || t === TERRAIN_BARRACKS) {
        recs.push([x, y, t]);
      }
    }
  }
  return recs;
}

function findExitCoords(intel: StageIntel | null, ai: AiState, controllableOids: Set<number>): { coords: [number, number][]; exitBonus: number; anyAllyExit: boolean } {
  const coords: [number, number][] = [];
  const seen = new Set<number>();
  let exitBonus = 0;
  let anyAllyExit = false;
  if (intel?.exits) {
    for (const z of intel.exits) {
      if (z.officer !== undefined && z.officer !== 0x400 && !controllableOids.has(z.officer)) continue;
      if (z.officer === 0x400) anyAllyExit = true;
      if ((z.teamBonusExp ?? 0) > exitBonus) exitBonus = z.teamBonusExp ?? 0;
      for (let y = z.y1; y <= z.y2; y++) {
        for (let x = z.x1; x <= z.x2; x++) {
          if (x >= 0 && y >= 0 && x < ai.width && y < ai.height) {
            const k = y * ai.width + x;
            if (!seen.has(k)) {
              seen.add(k);
              coords.push([x, y]);
            }
          }
        }
      }
    }
  }
  return { coords, exitBonus, anyAllyExit };
}

function estimateIncomingThreatAt(
  ai: AiState,
  slot: number,
  tx: number,
  ty: number,
  aliveEnemies: number[],
): { totalThreat: number; attackers: number; maxSingle: number; threatNames: string[] } {
  const u = ai.units[slot];
  const o = ai.officers[u.officer];
  const def = defencePower(o, u.morale, ai.items);
  const myTerrain = terrainAt(ai, tx, ty);
  let totalThreat = 0;
  let attackers = 0;
  let maxSingle = 0;
  const threatNames: string[] = [];
  for (const es of aliveEnemies) {
    const eu = ai.units[es];
    if (eu.status !== Status.Field || (eu.flags & UnitFlag.Confused)) continue;
    const eo = ai.officers[eu.officer];
    if (eo.cls === CLASS_BAND || eo.cls === CLASS_SUPPLY || eo.cls === 17) continue;
    const emp = eu.mode === AiMode.Hold ? 0 : movePoints(eo, ai.items);
    const rng = CLASS_ATTACK_TYPE[eo.cls] === 1 ? 2 : 1;
    const dist = manhattan(eu.x, eu.y, tx, ty);
    if (dist > emp + rng) continue;
    if (eu.mode === AiMode.Hold && dist > rng) continue;
    const dmg = physicalDamage({
      attack: attackPower(eo, eu.morale, ai.items),
      defence: def,
      attackerClass: eo.cls,
      defenderClass: o.cls,
      defenderTerrain: myTerrain,
      defenderHp: o.hp,
      counter: false,
    });
    totalThreat += dmg;
    attackers++;
    if (dmg > maxSingle) maxSingle = dmg;
    threatNames.push(`e${es}(~${dmg})`);
  }
  return { totalThreat, attackers, maxSingle, threatNames };
}

function buildAsciiMap(
  ai: AiState,
  bs: BattleState,
  intel: StageIntel | null,
  exitCoords: [number, number][],
  triggeredAmbushes: Set<number>,
  bossSlot: number,
  vipSlot: number,
): string {
  const controllableSlots = new Set(bs.ours.map((u) => u.slot));
  let minX = ai.width - 1;
  let maxX = 0;
  let minY = ai.height - 1;
  let maxY = 0;
  const touch = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (let s = 0; s < UNIT_SLOTS; s++) {
    const u = ai.units[s];
    if (u && u.status === Status.Field) touch(u.x, u.y);
  }
  for (const [ex, ey] of exitCoords) touch(ex, ey);
  for (const tr of intel?.treasures ?? []) touch(tr.x1, tr.y1);
  minX = Math.max(0, minX - 2);
  minY = Math.max(0, minY - 2);
  maxX = Math.min(ai.width - 1, maxX + 2);
  maxY = Math.min(ai.height - 1, maxY + 2);

  const exitSet = new Set(exitCoords.map(([x, y]) => y * ai.width + x));
  const treasureSet = new Set((intel?.treasures ?? []).map((t) => t.y1 * ai.width + t.x1));
  const ambushSet = new Set<number>();
  (intel?.ambushes ?? []).forEach((a, idx) => {
    if (a.kind !== 'area' || triggeredAmbushes.has(idx)) return;
    for (let y = a.y1; y <= a.y2; y++) {
      for (let x = a.x1; x <= a.x2; x++) {
        if (x >= 0 && y >= 0 && x < ai.width && y < ai.height) ambushSet.add(y * ai.width + x);
      }
    }
  });

  const occ = new Map<number, string>();
  for (let s = 0; s < UNIT_SLOTS; s++) {
    const u = ai.units[s];
    if (!u || u.status !== Status.Field) continue;
    const k = u.y * ai.width + u.x;
    if (s < PLAYER_SLOTS) {
      if (controllableSlots.has(s)) {
        occ.set(k, s === vipSlot ? 'V0' : `A${s < 10 ? s : String.fromCharCode(55 + s)}`);
      } else {
        occ.set(k, `N${s < 10 ? s : String.fromCharCode(55 + s)}`);
      }
    } else {
      occ.set(k, s === bossSlot ? 'B*' : `e${(s - PLAYER_SLOTS).toString(36).slice(0, 1)}`);
    }
  }

  const lines: string[] = [];
  let header = '    ';
  for (let x = minX; x <= maxX; x++) header += String(x).padStart(2, ' ') + ' ';
  lines.push(header);
  for (let y = minY; y <= maxY; y++) {
    let row = String(y).padStart(2, ' ') + ': ';
    for (let x = minX; x <= maxX; x++) {
      const k = y * ai.width + x;
      const uTok = occ.get(k);
      if (uTok) {
        row += uTok.padStart(2, ' ') + ' ';
      } else if (exitSet.has(k)) {
        row += 'EX ';
      } else if (treasureSet.has(k)) {
        row += 'TR ';
      } else {
        const ch = terrainChar(terrainAt(ai, x, y));
        const amb = ambushSet.has(k) ? 'z' : ' ';
        row += `${amb}${ch} `;
      }
    }
    lines.push(row);
  }
  return lines.join('\n');
}

interface ActiveAdjacencyDuel {
  aSlot: number;
  anyActor: boolean;
  eSlot: number;
  defeatsEnemy: boolean;
  endsBattle: boolean;
  isDefect: boolean;
  isMapUnlock: boolean;
  routsSlots: number[];
}

function collectActiveAdjacencyDuels(
  bs: BattleState,
  intel: StageIntel | null,
  vipSlot: number,
  bossSlot: number,
): ActiveAdjacencyDuel[] {
  const out: ActiveAdjacencyDuel[] = [];
  const resolveRouts = (routsOfficers?: number[]): number[] => {
    if (!routsOfficers?.length) return [];
    const res: number[] = [];
    for (const offId of routsOfficers) {
      const m = bs.enemies.find((e) => e.officer === offId);
      if (m) res.push(m.slot);
    }
    return res;
  };
  for (const d of intel?.duels ?? []) {
    const anyActor = d.actorOfficer === 0x400;
    const aSlot = anyActor ? vipSlot : (bs.ours.find((u) => u.officer === d.actorOfficer)?.slot ?? NONE);
    const eSlot = bs.enemies.find((u) => u.officer === d.enemyOfficer)?.slot ?? NONE;
    const endsBattle = Boolean(d.endsBattle || (d.defeatsEnemy && eSlot === bossSlot && !intel?.routVictoryOnly));
    out.push({
      aSlot,
      anyActor,
      eSlot,
      defeatsEnemy: Boolean(d.defeatsEnemy),
      endsBattle,
      isDefect: false,
      isMapUnlock: false,
      routsSlots: resolveRouts(d.routsOfficers),
    });
  }
  for (const ev of intel?.adjEvents ?? []) {
    if (ev.kind !== 'defect' && ev.kind !== 'remove' && ev.kind !== 'halve' && ev.kind !== 'victory' && !ev.unlocksMap) {
      continue;
    }
    const anyActor = ev.actorOfficer === 0x400;
    const aSlot = anyActor ? vipSlot : (bs.ours.find((u) => u.officer === ev.actorOfficer)?.slot ?? NONE);
    const eSlot = bs.enemies.find((u) => u.officer === ev.enemyOfficer)?.slot ?? NONE;
    if (eSlot === NONE || (!anyActor && aSlot === NONE)) continue;
    const defeatsEnemy = ev.kind === 'defect' || ev.kind === 'remove' || ev.kind === 'victory';
    const endsBattle = Boolean(
      ev.endsBattle || ev.kind === 'victory' || (defeatsEnemy && eSlot === bossSlot && !intel?.routVictoryOnly),
    );
    out.push({
      aSlot,
      anyActor,
      eSlot,
      defeatsEnemy,
      endsBattle,
      isDefect: ev.kind === 'defect',
      isMapUnlock: Boolean(ev.unlocksMap),
      routsSlots: resolveRouts(ev.routsOfficers),
    });
  }
  return out;
}

function buildUnitActionMenus(
  ai: AiState,
  bs: BattleState,
  intel: StageIntel | null,
  exitCoords: [number, number][],
  exitBonus: number,
  combatBonus: number,
  triggeredAmbushes: Set<number>,
  bossSlot: number,
  vipSlot: number,
  rustActions: readonly DirectAction[],
  directive?: StrategicDirective | null,
): Map<number, MenuEntry[]> {
  const menus = new Map<number, MenuEntry[]>();
  const names = unitNameMap(bs);
  const controllableSlots = new Set(bs.ours.map((u) => u.slot));
  const aliveEnemies: number[] = [];
  for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
    if (ai.units[s]?.status === Status.Field) aliveEnemies.push(s);
  }
  const aliveOurs: number[] = [];
  for (let s = 0; s < PLAYER_SLOTS; s++) {
    if (ai.units[s]?.status === Status.Field) aliveOurs.push(s);
  }
  const recCoords = findRecoveryCoords(ai);
  const exitSet = new Set(exitCoords.map(([x, y]) => y * ai.width + x));
  const activeDuels = collectActiveAdjacencyDuels(bs, intel, vipSlot, bossSlot);

  const inUntriggeredAmbush = (x: number, y: number, actorOfficer?: number): boolean => {
    const ambs = intel?.ambushes ?? [];
    for (let i = 0; i < ambs.length; i++) {
      const a = ambs[i];
      if (a.kind !== 'area' || a.spawnCount <= 0 || triggeredAmbushes.has(i)) continue;
      if (actorOfficer !== undefined && a.officer !== 0x400 && a.officer !== actorOfficer) continue;
      if (x >= a.x1 && x <= a.x2 && y >= a.y1 && y <= a.y2) return true;
    }
    return false;
  };

  for (const our of bs.ours) {
    const slot = our.slot;
    const u = ai.units[slot];
    if (!u || u.status !== Status.Field || (u.flags & (UnitFlag.Acted | UnitFlag.Confused | UnitFlag.Scripted))) {
      continue;
    }
    const o = ai.officers[u.officer];
    const atk = attackPower(o, u.morale, ai.items);
    const atkRange = CLASS_RANGE[o.cls];
    const myAt = CLASS_ATTACK_TYPE[o.cls];
    const canBeCountered = myAt === 0 || myAt === 2 || myAt === 5;
    const castable = castableTactics(o, u.mp, ai.learn);
    const grid = computeReachGrid(ai, slot);

    const reachable: [number, number][] = [];
    for (let y = 0; y < ai.height; y++) {
      for (let x = 0; x < ai.width; x++) {
        if (grid[y * ai.width + x] === NONE) continue;
        const occ = unitAt(ai, x, y);
        // Allow our own current tile OR empty tile (note: if another ally vacates a tile, LLM can also specify custom wait)
        if (occ !== NONE && occ !== slot) continue;
        reachable.push([x, y]);
      }
    }

    const threatCache = new Map<number, ReturnType<typeof estimateIncomingThreatAt>>();
    const threatAt = (x: number, y: number, excludeSlot: number = NONE, extraExclude?: readonly number[]) => {
      if (excludeSlot !== NONE || (extraExclude && extraExclude.length > 0)) {
        return estimateIncomingThreatAt(
          ai,
          slot,
          x,
          y,
          aliveEnemies.filter((es) => es !== excludeSlot && (!extraExclude || !extraExclude.includes(es))),
        );
      }
      const k = y * ai.width + x;
      let t = threatCache.get(k);
      if (!t) {
        t = estimateIncomingThreatAt(ai, slot, x, y, aliveEnemies);
        threatCache.set(k, t);
      }
      return t;
    };

    const entries: MenuEntry[] = [];
    const seenKey = new Set<string>();
    const pushEntry = (act: DirectAction, desc: string, tags: string[], scoreHint: number) => {
      const key = `${act.destX},${act.destY},${act.kind},${act.id},${act.target}`;
      if (seenKey.has(key)) return;
      seenKey.add(key);
      entries.push({ id: '', action: act, desc, tags, scoreHint });
    };

    // 1) Physical Attacks: for each reachable target enemy, keep best-safe tile + best-rec/def tile
    const atkByTarget = new Map<number, { act: DirectAction; desc: string; tags: string[]; sc: number }[]>();
    if (atkRange !== NONE && o.cls !== CLASS_BAND && o.cls !== CLASS_SUPPLY) {
      for (const [tx, ty] of reachable) {
        const inR = unitsInRange(ai, u, atkRange, tx, ty, false);
        if (inR.length === 0) continue;
        const th = threatAt(tx, ty);
        const tTerr = terrainAt(ai, tx, ty);
        const isRec = onRecoveryTerrain(ai, tx, ty);
        const amb = inUntriggeredAmbush(tx, ty);
        for (const es of inR) {
          const eu = ai.units[es];
          if (!eu || eu.status !== Status.Field) continue;
          const eo = ai.officers[eu.officer];
          const dmg = physicalDamage({
            attack: atk,
            defence: defencePower(eo, eu.morale, ai.items),
            attackerClass: o.cls,
            defenderClass: eo.cls,
            defenderTerrain: terrainAt(ai, eu.x, eu.y),
            defenderHp: eo.hp,
            counter: false,
          });
          const kills = dmg >= eo.hp;
          const leftHp = Math.max(0, eo.hp - dmg);
          const eZeroCnt = CLASS_ATTACK_TYPE[eo.cls] !== 0 || eo.cls === CLASS_BAND || eo.cls === CLASS_SUPPLY || eo.cls === 17;
          const counter =
            kills || !canBeCountered || eZeroCnt || (eu.flags & UnitFlag.Confused)
              ? 0
              : physicalDamage({
                  attack: attackPower(eo, eu.morale, ai.items),
                  defence: defencePower(o, u.morale, ai.items),
                  attackerClass: eo.cls,
                  defenderClass: o.cls,
                  defenderTerrain: tTerr,
                  defenderHp: o.hp,
                  counter: true,
                });
          const duelHere = activeDuels.find((d) => (d.anyActor || d.aSlot === slot) && d.eSlot === es && manhattan(tx, ty, eu.x, eu.y) === 1);
          const duelKills = Boolean(duelHere?.defeatsEnemy);
          const effKills = kills || duelKills;
          const effCounter = duelKills ? 0 : counter;
          const effThreat =
            duelHere && (duelKills || duelHere.routsSlots.length > 0)
              ? threatAt(tx, ty, duelKills ? es : NONE, duelHere.routsSlots).totalThreat
              : th.totalThreat;
          const remNow = Math.max(1, bs.turnLimit - bs.turn);
          if (
            exitBonus > combatBonus &&
            !intel?.routVictoryOnly &&
            remNow > 3 &&
            ((effKills && es === bossSlot) || duelHere?.endsBattle)
          ) {
            continue;
          }
          const exp = combatExp(true, o.level, eo.level, effKills, es);
          const tags: string[] = [];
          const enemyOnRec = onRecoveryTerrain(ai, eu.x, eu.y);
          if (effKills) tags.push(enemyOnRec ? 'KILLS-SANDBAG!' : 'KILLS');
          else if (enemyOnRec) tags.push('SANDBAG-POKE');
          if (effKills && es === bossSlot && !intel?.routVictoryOnly) {
            tags.push(exitBonus > combatBonus ? 'BOSS-KILL-LOSES-EXIT-BONUS!' : 'ENDS-BATTLE-BOSS-WIN');
          }
          if (isRec) tags.push('ON-REC');
          if (amb) tags.push('AMBUSH!');
          if (o.hp - effCounter - effThreat <= 0) tags.push('LETHAL-RISK!');
          if (duelHere) tags.push(duelHere.endsBattle ? 'ENDS-BATTLE-INSTANTLY-DUEL!' : 'DUEL!');
          const eName = names.get(es) ?? `e${es}`;
          const act: DirectAction = {
            slot,
            destX: tx,
            destY: ty,
            kind: DirectKind.Attack,
            id: 0,
            target: es,
            text: `${eName} 공격`,
          };
          const desc = `ATK s${es}(${eName},lv${eo.level}) from (${tx},${ty})[${terrainShortName(tTerr)}] -> dmg=${duelKills ? eo.hp : dmg}(left=${duelKills ? 0 : leftHp}/${maxHp(eo)}), cnt=${effCounter}, exp=+${exp}, thr=${effThreat}${tags.length ? ' [' + tags.join(',') + ']' : ''}`;
          const sc =
            exp * 20 +
            (effKills ? 250 : 0) +
            (duelKills && !duelHere?.endsBattle ? 600 : 0) +
            (isRec ? 180 : 0) +
            terrainDefence(tTerr) * 4 -
            effCounter * 2 -
            effThreat * 2.5 -
            (amb ? 500 : 0);
          const list = atkByTarget.get(es) ?? [];
          list.push({ act, desc, tags, sc });
          atkByTarget.set(es, list);
        }
      }
      for (const [, list] of atkByTarget) {
        list.sort((a, b) => b.sc - a.sc);
        // Keep top 2 distinct tiles per target enemy
        for (const item of list.slice(0, 2)) {
          pushEntry(item.act, item.desc, item.tags, item.sc);
        }
      }
    }

    // 2) Tactics (Heals, Support, Offense, Confuse, AoE)
    const aliveBandCoords: [number, number][] = [];
    for (const aslot of aliveOurs) {
      if (aslot === slot) continue;
      const au = ai.units[aslot];
      if (au && au.status === Status.Field && ai.officers[au.officer]?.cls === CLASS_BAND) {
        aliveBandCoords.push([au.x, au.y]);
      }
    }
    const isBandAdj = (tx: number, ty: number): boolean =>
      aliveBandCoords.some(([bx, by]) => manhattan(tx, ty, bx, by) === 1);
    const casterNeedsMp = maxMp(o) > 0 && u.mp < maxMp(o);

    if (castable.length > 0) {
      const isFarmMenu = directive?.phase === 'FARM_CLOCK' || directive?.phase === 'HERD_SANDBAG' || bs.enemies.length <= 2;
      const bestTactic = new Map<string, { act: DirectAction; desc: string; tags: string[]; sc: number }>();
      for (const [tx, ty] of reachable) {
        const th = threatAt(tx, ty);
        const tTerr = terrainAt(ai, tx, ty);
        const isRec = onRecoveryTerrain(ai, tx, ty);
        const bAdj = isBandAdj(tx, ty);
        for (const tid of castable) {
          const mpCost = TACTIC_MP[tid];
          if (mpCost > u.mp) continue;
          const mpLowBonus = isFarmMenu && bAdj && (u.mp <= mpCost * 3 || casterNeedsMp) ? 160 : isFarmMenu && bAdj ? 55 : 0;
          if (tid >= 30) {
            // Area heal / support (#30..#35): works even at 100% HP/morale as long as >=1 ally is in range (+8 EXP/turn!)
            const sub = (tid - 30) % 3;
            const alliesHit = unitsInRange(ai, u, sub | 0x80, tx, ty, true);
            if (alliesHit.length === 0) continue;
            const hkArea = healKind(tid);
            const isSuppArea = hkArea > 0 || tid <= 35;
            const act: DirectAction = { slot, destX: tx, destY: ty, kind: DirectKind.Tactic, id: tid, target: NONE, text: tacticLabel(tid) };
            let sc: number;
            if (!isFarmMenu) {
              let urgentHurtC = 0;
              for (const as of alliesHit) {
                const au = ai.units[as];
                const ao = ai.officers[au.officer];
                if (((hkArea & 1) && ao.hp < maxHp(ao) * 0.62) || ((hkArea & 2) && (au.flags & UnitFlag.Confused))) {
                  urgentHurtC++;
                }
              }
              sc = 300 + (isRec ? 120 : 0) - mpCost * (urgentHurtC > 0 ? 1.5 : 10) - th.totalThreat * 2;
            } else {
              let urgentHurt = 0;
              for (const as of alliesHit) {
                const au = ai.units[as];
                const ao = ai.officers[au.officer];
                if (((hkArea & 1) && ao.hp < maxHp(ao) * 0.6) || ((hkArea & 2) && (au.flags & UnitFlag.Confused))) {
                  urgentHurt++;
                }
              }
              sc =
                360 +
                (urgentHurt > 0 ? urgentHurt * 140 + alliesHit.length * 14 : alliesHit.length * 2) -
                mpCost * (urgentHurt > 0 ? 3 : 22) +
                (isRec ? 70 : 0) +
                mpLowBonus -
                th.totalThreat * 2;
            }
            const k = isFarmMenu ? `t:${tid}:all:${tx},${ty}` : `t:${tid}:all`;
            const prev = bestTactic.get(k);
            if (!prev || sc > prev.sc) {
              const tTags = isSuppArea ? ['HEAL', 'SUPPORT', 'AREA-SUPPORT', 'TACTIC'] : ['TACTIC'];
              if (bAdj) tTags.push('BAND-ADJ');
              bestTactic.set(k, {
                act,
                desc: `TACTIC ${tacticLabel(tid)}(mp${mpCost}) from (${tx},${ty}) -> ALL(${alliesHit.length}), exp=+8, thr=${th.totalThreat}`,
                tags: tTags,
                sc,
              });
            }
            continue;
          }
          const isAllyT = tid >= 21;
          const targets = unitsInRange(ai, u, TACTIC_POWER[tid] | 0x80, tx, ty, isAllyT);
          for (const ts of targets) {
            if (isAllyT) {
              const tu = ai.units[ts];
              const to = ai.officers[tu.officer];
              const hk = healKind(tid);
              if (hk === 1 && to.hp >= maxHp(to)) continue;
              if (hk === 2 && tu.morale >= 100 && !(tu.flags & UnitFlag.Confused)) continue;
              if (hk === 3 && to.hp >= maxHp(to) && tu.morale >= 100 && !(tu.flags & UnitFlag.Confused)) continue;
              const tMax = maxHp(to);
              const missing = Math.max(0, tMax - to.hp);
              const estHealHp = hk & 1 ? Math.min(missing, (TACTIC_POWER[tid] + 1) * 600 + Math.trunc((o.level * o.intel) / 20)) : 0;
              const supExp = o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY ? 12 : 8;
              const tName = names.get(ts) ?? `s${ts}`;
              const isUrgent = to.hp < tMax * 0.58 || (tu.flags & UnitFlag.Confused) !== 0;
              const sc = !isFarmMenu
                ? missing * 1.2 + (isRec ? 100 : 0) - mpCost * (isUrgent ? 1.5 : 8) - th.totalThreat * 2
                : (isUrgent ? estHealHp * 1.15 : Math.min(250, missing) * 0.2) +
                  supExp * 26 -
                  mpCost * (isUrgent ? 3 : 22) +
                  (isRec ? 70 : 0) +
                  mpLowBonus -
                  th.totalThreat * 2;
              const k = isFarmMenu ? `t:${tid}:${ts}:${tx},${ty}` : `t:${tid}:${ts}`;
              const prev = bestTactic.get(k);
              if (!prev || sc > prev.sc) {
                const tTags = ['HEAL', 'SUPPORT'];
                if (supExp >= 12) tTags.push('SUPPORT-12');
                if (bAdj) tTags.push('BAND-ADJ');
                bestTactic.set(k, {
                  act: { slot, destX: tx, destY: ty, kind: DirectKind.Tactic, id: tid, target: ts, text: `${tacticLabel(tid)} → ${tName}` },
                  desc: `TACTIC ${tacticLabel(tid)}(mp${mpCost}) -> s${ts}(${tName},hp${to.hp}/${tMax}) from (${tx},${ty}) heal~${estHealHp}, exp=+${supExp}, thr=${th.totalThreat}`,
                  tags: tTags,
                  sc,
                });
              }
            } else {
              const eu = ai.units[ts];
              const eo = ai.officers[eu.officer];
              const elem = Math.floor(tid / 5);
              if (tid <= 4 && WEATHER_TYPE[ai.weather] === RAIN) continue;
              if (tid <= 14 && !tacticTerrainOk(elem, terrainAt(ai, eu.x, eu.y))) continue;
              const eName = names.get(ts) ?? `e${ts}`;
              const isZeroDmgDebuff = tid >= 15 && tid <= 17;
              const isMoraleDebuff = tid >= 18 && tid <= 20;
              const exp = tid >= 15 ? 8 : combatExp(true, o.level, eo.level, false, ts);
              const sc = !isFarmMenu
                ? combatExp(true, o.level, eo.level, false, ts) * 18 + (isRec ? 100 : 0) - th.totalThreat * 2.5
                : exp * 20 - (tid >= 15 ? mpCost * 22 : mpCost * 3) + (isRec ? 70 : 0) + mpLowBonus - th.totalThreat * 2.5;
              const k = isFarmMenu && tid >= 15 ? `t:${tid}:${ts}:${tx},${ty}` : `t:${tid}:${ts}`;
              const prev = bestTactic.get(k);
              if (!prev || sc > prev.sc) {
                const tTags = ['TACTIC'];
                if (isZeroDmgDebuff) tTags.push('ZERO-DMG-EXP');
                else if (isMoraleDebuff) tTags.push('MORALE-DROP');
                if (bAdj) tTags.push('BAND-ADJ');
                bestTactic.set(k, {
                  act: { slot, destX: tx, destY: ty, kind: DirectKind.Tactic, id: tid, target: ts, text: `${tacticLabel(tid)} → ${eName}` },
                  desc: `TACTIC ${tacticLabel(tid)}(mp${mpCost}) -> s${ts}(${eName},hp${eo.hp}/${maxHp(eo)}) from (${tx},${ty})[${terrainShortName(tTerr)}] exp=+${exp}${tid <= 14 ? '+' : ''}, thr=${th.totalThreat}`,
                  tags: tTags,
                  sc,
                });
              }
            }
          }
        }
      }
      const allT = [...bestTactic.values()].sort((a, b) => b.sc - a.sc);
      if (!isFarmMenu) {
        const sortedT = allT.slice(0, 6);
        for (const item of sortedT) pushEntry(item.act, item.desc, item.tags, item.sc);
      } else {
        const pickedT: typeof allT = [];
        const seenT = new Set<typeof allT[number]>();
        const pushUniqueT = (item: typeof allT[number] | undefined) => {
          if (!item || seenT.has(item)) return;
          seenT.add(item);
          pickedT.push(item);
        };
        const pushDistinctTiles = (pred: (t: typeof allT[number]) => boolean, maxN: number) => {
          const tiles = new Set<number>();
          let cnt = 0;
          for (const item of allT) {
            if (cnt >= maxN) break;
            if (!pred(item)) continue;
            const tk = item.act.destY * ai.width + item.act.destX;
            if (tiles.has(tk)) continue;
            tiles.add(tk);
            pushUniqueT(item);
            cnt++;
          }
        };
        const pushDistinctTargets = (pred: (t: typeof allT[number]) => boolean, maxN: number) => {
          const targets = new Set<number>();
          let cnt = 0;
          for (const item of allT) {
            if (cnt >= maxN) break;
            if (!pred(item)) continue;
            const tgt = item.act.target;
            if (targets.has(tgt)) continue;
            targets.add(tgt);
            pushUniqueT(item);
            cnt++;
          }
        };
        // Always preserve multiple non-colliding tiles for single heals, Band-adj casts, AoE, 0-dmg, and morale-drop during farm!
        pushDistinctTargets((t) => t.tags.includes('SUPPORT-12'), 3);
        pushDistinctTiles((t) => t.tags.includes('SUPPORT-12'), 4);
        pushDistinctTargets((t) => t.tags.includes('HEAL') && !t.tags.includes('AREA-SUPPORT'), 3);
        pushDistinctTiles((t) => t.tags.includes('HEAL') && !t.tags.includes('AREA-SUPPORT'), 4);
        pushDistinctTiles((t) => t.tags.includes('BAND-ADJ'), 4);
        pushDistinctTiles((t) => t.tags.includes('AREA-SUPPORT'), 4);
        pushDistinctTiles((t) => t.tags.includes('ZERO-DMG-EXP'), 4);
        pushDistinctTiles((t) => t.tags.includes('MORALE-DROP'), 4);
        for (const item of allT) {
          if (pickedT.length >= 24) break;
          pushUniqueT(item);
        }
        for (const item of pickedT) pushEntry(item.act, item.desc, item.tags, item.sc);
      }
    }

    // 3) Healing Items & Tactic Books
    const vipExitMpForHeal =
      slot === vipSlot && exitCoords.length > 0
        ? computeExitMpCost(ai, CLASS_MOVE_TYPE[o.cls] ?? 0, exitCoords)
        : null;
    const seenItemId = new Set<number>();
    const bestItemActs = new Map<string, { act: DirectAction; desc: string; tags: string[]; sc: number }>();
    for (let idx = 0; idx < o.items.length; idx++) {
      const iid = o.items[idx];
      if (iid === NONE || seenItemId.has(iid)) continue;
      const hSpec = healingItemSpec(iid);
      const isBook = iid >= 0x22 && iid <= 0x2a;
      if (!hSpec && !isBook) continue;
      seenItemId.add(iid);

      for (const [tx, ty] of reachable) {
        const th = threatAt(tx, ty);
        const isRec = onRecoveryTerrain(ai, tx, ty);
        if (hSpec) {
          for (const aslot of aliveOurs) {
            if (!controllableSlots.has(aslot)) continue;
            const au = ai.units[aslot];
            const dist = aslot === slot ? 0 : manhattan(tx, ty, au.x, au.y);
            if (dist > 1) continue;
            const ao = ai.officers[au.officer];
            const missing = maxHp(ao) - ao.hp;
            if (hSpec.baseHp > 0 && missing < 1) continue;
            const aName = names.get(aslot) ?? `s${aslot}`;
            const iLbl = bs.itemTable?.[iid]?.name || hSpec.defaultName || itemLabel(iid, bs.itemTable);
            const sc = (missing < 60 ? 20 : missing * 1.5) + (aslot === vipSlot ? 200 : 0) + (isRec ? 80 : 0) - th.totalThreat * 2;
            const k = `i:${iid}:${aslot}`;
            const prev = bestItemActs.get(k);
            if (!prev || sc > prev.sc) {
              bestItemActs.set(k, {
                act: { slot, destX: tx, destY: ty, kind: DirectKind.Item, id: idx, target: aslot, text: `${iLbl} → ${aName}` },
                desc: `ITEM ${iLbl} -> s${aslot}(${aName},hp${ao.hp}/${maxHp(ao)}) from (${tx},${ty}) heal=+${Math.min(missing, hSpec.baseHp)}, exp=+0, thr=${th.totalThreat}`,
                tags: ['ITEM-HEAL'],
                sc,
              });
            }
            if (vipExitMpForHeal && aslot === vipSlot && hSpec.baseHp > 0 && missing >= 100) {
              const rawD = vipExitMpForHeal[ty * ai.width + tx];
              const dEx = rawD >= 1e8 ? 9999 : rawD;
              const postHp = Math.min(maxHp(ao), ao.hp + hSpec.baseHp);
              if (dEx < 9999 && th.totalThreat < postHp * 0.85) {
                const exSc = 3500 - dEx * 80 - th.totalThreat * 0.5 + (isRec ? 80 : 0);
                const ek = `i-exit:${iid}:${aslot}`;
                const prevEx = bestItemActs.get(ek);
                if (!prevEx || exSc > prevEx.sc) {
                  bestItemActs.set(ek, {
                    act: { slot, destX: tx, destY: ty, kind: DirectKind.Item, id: idx, target: aslot, text: `${iLbl} → ${aName}` },
                    desc: `ITEM ${iLbl} -> s${aslot}(${aName},hp${ao.hp}/${maxHp(ao)}) from (${tx},${ty}) [EXIT-ADV] heal=+${Math.min(missing, hSpec.baseHp)}, exp=+0, thr=${th.totalThreat}`,
                    tags: ['ITEM-HEAL'],
                    sc: exSc,
                  });
                }
              }
            }
          }
        } else if (isBook) {
          const elem = 2 - Math.floor((iid - 0x22) / 3);
          if (elem === 0 && WEATHER_TYPE[ai.weather] === RAIN) continue;
          const pwr = (iid - 0x22) % 3;
          const targets = unitsInRange(ai, u, pwr | 0x80, tx, ty, false);
          for (const es of targets) {
            const eu = ai.units[es];
            const eo = ai.officers[eu.officer];
            if (!tacticTerrainOk(elem, terrainAt(ai, eu.x, eu.y))) continue;
            const estDmg = Math.max(60, (pwr * 4 + elem + 2) * 100 - Math.trunc((eo.level * eo.intel) / 50) - eo.intel);
            const kills = estDmg >= eo.hp;
            const exp = combatExp(true, o.level, eo.level, kills, es);
            const eName = names.get(es) ?? `e${es}`;
            const sc = exp * 18 + (isRec ? 80 : 0) - th.totalThreat * 2.5;
            const k = `b:${iid}:${es}`;
            const prev = bestItemActs.get(k);
            if (!prev || sc > prev.sc) {
              const iLbl = itemLabel(iid, bs.itemTable);
              bestItemActs.set(k, {
                act: { slot, destX: tx, destY: ty, kind: DirectKind.Item, id: idx, target: es, text: `${iLbl} → ${eName}` },
                desc: `BOOK ${iLbl} -> s${es}(${eName},hp${eo.hp}/${maxHp(eo)}) from (${tx},${ty}) estDmg~${estDmg}, exp=+${exp}, thr=${th.totalThreat}${kills ? ' [KILLS]' : ''}`,
                tags: ['BOOK'],
                sc,
              });
            }
          }
        }
      }
    }
    const sortedI = [...bestItemActs.values()].sort((a, b) => b.sc - a.sc).slice(0, 8);
    for (const item of sortedI) pushEntry(item.act, item.desc, item.tags, item.sc);

    // 4) Curated Strategic Wait/Move tiles
    const addWait = (tx: number, ty: number, label: string, extraTags: string[] = [], sc = 0) => {
      const duelAdj = activeDuels.find(
        (d) => (d.anyActor || d.aSlot === slot) && d.eSlot !== NONE && manhattan(tx, ty, ai.units[d.eSlot].x, ai.units[d.eSlot].y) === 1,
      );
      const th = threatAt(
        tx,
        ty,
        duelAdj && duelAdj.defeatsEnemy ? duelAdj.eSlot : NONE,
        duelAdj && duelAdj.routsSlots.length > 0 ? duelAdj.routsSlots : undefined,
      );
      const tTerr = terrainAt(ai, tx, ty);
      const tags = [...extraTags];
      if (onRecoveryTerrain(ai, tx, ty)) tags.push('REC+200HP');
      if (isBandAdj(tx, ty)) tags.push('BAND-ADJ');
      if (exitSet.has(ty * ai.width + tx)) tags.push('TRIGGERS-EXIT!');
      if (inUntriggeredAmbush(tx, ty)) tags.push('AMBUSH!');
      if (duelAdj) tags.push(duelAdj.endsBattle ? 'TRIGGERS-ENDING-DUEL!' : 'TRIGGERS-DUEL!');
      pushEntry(
        { slot, destX: tx, destY: ty, kind: DirectKind.Wait, id: 0, target: NONE, text: tx === u.x && ty === u.y ? '현위치 대기' : `이동 (${tx},${ty})` },
        `MOVE (${tx},${ty})[${terrainShortName(tTerr)}] (${label}) thr=${th.totalThreat}${tags.length ? ' [' + tags.join(',') + ']' : ''}`,
        tags,
        sc,
      );
    };

    // 4a) Stay put
    addWait(u.x, u.y, '제자리 대기', [], 50);

    // 4b) Top 2 safest low-threat tiles (preferring recovery/forest) so fleeing allies never collide
    const safeScored: { x: number; y: number; sc: number }[] = [];
    for (const [tx, ty] of reachable) {
      if (exitSet.has(ty * ai.width + tx)) continue;
      const th = threatAt(tx, ty);
      const sc =
        (th.totalThreat === 0 ? 1000 : -th.totalThreat * 4) +
        (onRecoveryTerrain(ai, tx, ty) ? 450 : 0) +
        terrainDefence(terrainAt(ai, tx, ty)) * 8 -
        (inUntriggeredAmbush(tx, ty) ? 800 : 0);
      safeScored.push({ x: tx, y: ty, sc });
    }
    safeScored.sort((a, b) => b.sc - a.sc);
    for (const sf of safeScored.slice(0, 2)) {
      addWait(sf.x, sf.y, '안전 후퇴/거점', [], 60);
    }

    // 4b2) Band-adjacent MP-recharge tiles AND Band-convergence approach tiles (strictly during FARM_CLOCK / HERD_SANDBAG)
    const inFarmDir = directive?.phase === 'FARM_CLOCK' || directive?.phase === 'HERD_SANDBAG';
    const wantBandWaitTiles = aliveBandCoords.length > 0 && maxMp(o) > 0 && inFarmDir;
    if (wantBandWaitTiles) {
      const bandTiles: { x: number; y: number; sc: number }[] = [];
      const approachTiles: { x: number; y: number; sc: number }[] = [];
      const minDistToBand = (x: number, y: number): number =>
        Math.min(...aliveBandCoords.map(([bx, by]) => manhattan(x, y, bx, by)));
      const curBandDist = minDistToBand(u.x, u.y);
      for (const [tx, ty] of reachable) {
        if (exitSet.has(ty * ai.width + tx) || inUntriggeredAmbush(tx, ty)) continue;
        const th = threatAt(tx, ty);
        if (th.totalThreat >= o.hp * 0.55) continue;
        const dB = minDistToBand(tx, ty);
        if (dB === 1) {
          bandTiles.push({
            x: tx,
            y: ty,
            sc: (th.totalThreat === 0 ? 500 : -th.totalThreat * 3) + (onRecoveryTerrain(ai, tx, ty) ? 120 : 0),
          });
        } else if (dB < curBandDist && dB >= 1 && (o.cls === CLASS_BAND || o.cls === CLASS_SUPPLY || o.cls === 15 || u.mp < maxMp(o) * 0.85)) {
          approachTiles.push({
            x: tx,
            y: ty,
            sc: (curBandDist - dB) * 140 + (th.totalThreat === 0 ? 220 : -th.totalThreat * 3) + (onRecoveryTerrain(ai, tx, ty) ? 80 : 0),
          });
        }
      }
      bandTiles.sort((a, b) => b.sc - a.sc);
      for (const bt of bandTiles.slice(0, 2)) {
        addWait(bt.x, bt.y, '군악대 MP보급', ['BAND-MP'], 65);
      }
      if (bandTiles.length < 2 && approachTiles.length > 0) {
        approachTiles.sort((a, b) => b.sc - a.sc);
        for (const at of approachTiles.slice(0, 2)) {
          addWait(at.x, at.y, '군악대 합류', ['BAND-APPROACH'], 62);
        }
      }
    }

    // 4b3) Farm-Hub diagonal / cast-range tiles AND safe Controlled Damage/Morale Sink bait tile during FARM_CLOCK / HERD_SANDBAG
    if (directive && (directive.phase === 'FARM_CLOCK' || directive.phase === 'HERD_SANDBAG')) {
      const fSlot =
        directive.sandbagSlot !== null && ai.units[directive.sandbagSlot]?.status === Status.Field
          ? directive.sandbagSlot
          : bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field
            ? bossSlot
            : NONE;
      if (fSlot !== NONE) {
        const fu = ai.units[fSlot];
        if (maxMp(o) > 0) {
          const hubTiles: { x: number; y: number; sc: number }[] = [];
          for (const [tx, ty] of reachable) {
            if (exitSet.has(ty * ai.width + tx) || inUntriggeredAmbush(tx, ty)) continue;
            const dx = Math.abs(tx - fu.x);
            const dy = Math.abs(ty - fu.y);
            const d = dx + dy;
            if (d < 2 || d > 4) continue;
            const th = threatAt(tx, ty);
            if (th.totalThreat >= o.hp * 0.4) continue;
            const isDiag = dx === 1 && dy === 1;
            const sc =
              (isDiag ? 420 : d === 2 ? 260 : d === 3 ? 210 : 120) +
              (isBandAdj(tx, ty) ? 260 : 0) +
              (th.totalThreat === 0 ? 180 : -th.totalThreat * 3);
            hubTiles.push({ x: tx, y: ty, sc });
          }
          hubTiles.sort((a, b) => b.sc - a.sc);
          for (const ht of hubTiles.slice(0, 4)) {
            addWait(ht.x, ht.y, '파밍 거점', ['FARM-HUB'], 63);
          }
        }
        // Controlled Damage/Morale Sink bait tile: ONLY when a live HP healer (Supply / #24) is on the field,
        // lets 1 healthy non-VIP tank absorb 1 harmless non-lethal hit (<32% HP) on Enemy Phase for #21/#24 EXP!
        const hasHpHealerAlive = aliveOurs.some((as) => {
          const au = ai.units[as];
          const ao = ai.officers[au.officer];
          return ao && au.mp >= 6 && (ao.cls === CLASS_SUPPLY || castableTactics(ao, au.mp, ai.learn).includes(24));
        });
        if (
          directive.phase === 'FARM_CLOCK' &&
          hasHpHealerAlive &&
          slot !== vipSlot &&
          o.cls !== CLASS_BAND &&
          o.cls !== CLASS_SUPPLY &&
          o.hp >= maxHp(o) * 0.75 &&
          bs.enemies.length <= 2
        ) {
          const sinkTiles: { x: number; y: number; sc: number }[] = [];
          for (const [tx, ty] of reachable) {
            if (exitSet.has(ty * ai.width + tx) || inUntriggeredAmbush(tx, ty)) continue;
            const th = threatAt(tx, ty);
            if (th.totalThreat <= 0 || th.totalThreat >= o.hp * 0.32 || th.attackers > 2) continue;
            const sc =
              (onRecoveryTerrain(ai, tx, ty) ? 180 : 0) +
              terrainDefence(terrainAt(ai, tx, ty)) * 4 +
              (isBandAdj(tx, ty) ? 90 : 0) -
              th.totalThreat;
            sinkTiles.push({ x: tx, y: ty, sc });
          }
          sinkTiles.sort((a, b) => b.sc - a.sc);
          if (sinkTiles.length > 0) {
            addWait(sinkTiles[0].x, sinkTiles[0].y, '안전 탱킹 유인', ['SINK-BAIT'], 61);
          }
        }
      }
    }

    const moveType = CLASS_MOVE_TYPE[o.cls] ?? 0;

    // 4c) Best recovery tiles (top 2 collision-free steps along exact terrain-MP toward nearest open recovery tile!)
    if (recCoords.length > 0) {
      const sbRec = directive?.phase !== 'CLOSEOUT' ? directive?.sandbagRecTile ?? null : null;
      const validRecGoals: [number, number][] = [];
      for (const [rx, ry] of recCoords) {
        if (sbRec && rx === sbRec[0] && ry === sbRec[1]) continue;
        const rocc = unitAt(ai, rx, ry);
        if (rocc >= PLAYER_SLOTS && rocc !== NONE) continue;
        validRecGoals.push([rx, ry]);
      }
      if (validRecGoals.length > 0) {
        const recMpMap = computeExitMpCost(ai, moveType, validRecGoals);
        const recScored: { x: number; y: number; key: number }[] = [];
        for (const [tx, ty] of reachable) {
          if (exitSet.has(ty * ai.width + tx)) continue;
          if (sbRec && tx === sbRec[0] && ty === sbRec[1]) continue;
          const d = recMpMap[ty * ai.width + tx];
          const minD = d >= 1e8 ? 999 : d;
          const th = threatAt(tx, ty);
          const key = minD * 100 + th.totalThreat * 0.25 + (inUntriggeredAmbush(tx, ty) ? 400 : 0);
          recScored.push({ x: tx, y: ty, key });
        }
        recScored.sort((a, b) => a.key - b.key);
        for (const r of recScored.slice(0, 2)) {
          addWait(r.x, r.y, '회복거점 접근', [], 55);
        }
      }
    }

    // 4d) Exact terrain-MP shortest step toward Exit (river/bridge/mountain-proof! Plus enemy-aware safe flanking exit detour, 0-threat exit detour, safe exit step, & pre-exit staging!)
    if (exitCoords.length > 0) {
      const exitMpMap = computeExitMpCost(ai, moveType, exitCoords);
      const safeExitMap = slot === vipSlot ? computeSafeExitDistMap(ai, slot, exitCoords) : null;
      let bestEx: [number, number] | null = null;
      let bestExKey = 1e12;
      let bestZeroEx: [number, number] | null = null;
      let bestZeroExKey = 1e12;
      let bestSafeEx: [number, number] | null = null;
      let bestSafeExKey = 1e12;
      let bestPreEx: [number, number] | null = null;
      let bestPreKey = 1e12;
      let bestSafeNavEx: [number, number] | null = null;
      let bestSafeNavKey = 1e12;
      let bestZeroSafeNavEx: [number, number] | null = null;
      let bestZeroSafeNavKey = 1e12;
      for (const [tx, ty] of reachable) {
        const idx = ty * ai.width + tx;
        const rawD = exitMpMap[idx];
        const dEx = rawD >= 1e8 ? 9999 : rawD;
        const th = threatAt(tx, ty);
        const ambPen = inUntriggeredAmbush(tx, ty) ? 350 : 0;
        // Strict terrain-MP priority so VIP never walks into river/mountain dead-ends!
        const key = dEx * 1000 + th.totalThreat * 0.35 + ambPen;
        if (key < bestExKey) {
          bestExKey = key;
          bestEx = [tx, ty];
        }
        if (th.totalThreat === 0 && key < bestZeroExKey) {
          bestZeroExKey = key;
          bestZeroEx = [tx, ty];
        }
        if (th.totalThreat < o.hp * 0.55 && key < bestSafeExKey) {
          bestSafeExKey = key;
          bestSafeEx = [tx, ty];
        }
        if (dEx > 0 && !exitSet.has(idx) && key < bestPreKey) {
          bestPreKey = key;
          bestPreEx = [tx, ty];
        }
        if (safeExitMap) {
          const sRaw = safeExitMap[idx];
          const sD = sRaw >= 0x3fffffff ? 9999 : sRaw;
          const sKey = sD * 1000 + th.totalThreat * 0.35 + ambPen;
          if (sKey < bestSafeNavKey) {
            bestSafeNavKey = sKey;
            bestSafeNavEx = [tx, ty];
          }
          if (th.totalThreat === 0 && sKey < bestZeroSafeNavKey) {
            bestZeroSafeNavKey = sKey;
            bestZeroSafeNavEx = [tx, ty];
          }
        }
      }
      if (bestEx) addWait(bestEx[0], bestEx[1], '탈출구 방향', [], 58);
      if (bestZeroEx) addWait(bestZeroEx[0], bestZeroEx[1], '탈출구 무위협 우회', [], 58);
      if (bestSafeEx) addWait(bestSafeEx[0], bestSafeEx[1], '탈출구 안전 접근', [], 57);
      if (bestPreEx) addWait(bestPreEx[0], bestPreEx[1], '탈출구 직전 대기', [], 54);
      if (bestSafeNavEx) addWait(bestSafeNavEx[0], bestSafeNavEx[1], '탈출구 적회피 우회', [], 58);
      if (bestZeroSafeNavEx) addWait(bestZeroSafeNavEx[0], bestZeroSafeNavEx[1], '탈출구 무위협 적회피', [], 58);
    }

    // 4e) Step toward duel / persuasion / defection target (safest adjacent trigger + exact terrain-MP staging!)
    for (const d of activeDuels) {
      if ((!d.anyActor && d.aSlot !== slot) || d.eSlot === NONE) continue;
      const eu = ai.units[d.eSlot];
      const duelAdjCoords = passableAdjTiles(ai, eu.x, eu.y, o.cls);
      const duelMpMap = computeExitMpCost(ai, moveType, duelAdjCoords);
      let bestAdj: [number, number] | null = null;
      let bestAdjKey = 1e12;
      let bestStg: [number, number] | null = null;
      let bestStgKey = 1e12;
      let bestSafeStg: [number, number] | null = null;
      let bestSafeStgKey = 1e12;
      let bestZeroStg: [number, number] | null = null;
      let bestZeroStgKey = 1e12;
      for (const [tx, ty] of reachable) {
        const isAdj = manhattan(tx, ty, eu.x, eu.y) === 1;
        const th = threatAt(tx, ty, isAdj && d.defeatsEnemy ? d.eSlot : NONE, isAdj && d.routsSlots.length > 0 ? d.routsSlots : undefined);
        const ambPen = inUntriggeredAmbush(tx, ty) ? 350 : 0;
        if (isAdj) {
          const adjKey = th.totalThreat * 10 + ambPen - terrainDefence(terrainAt(ai, tx, ty));
          if (adjKey < bestAdjKey) {
            bestAdjKey = adjKey;
            bestAdj = [tx, ty];
          }
          continue;
        }
        const rawD = duelMpMap[ty * ai.width + tx];
        const dMp = rawD >= 1e8 ? 9999 : rawD;
        const stgKey = dMp * 1000 + th.totalThreat * 0.35 + ambPen;
        if (stgKey < bestStgKey) {
          bestStgKey = stgKey;
          bestStg = [tx, ty];
        }
        if (th.totalThreat < o.hp * 0.55 && stgKey < bestSafeStgKey) {
          bestSafeStgKey = stgKey;
          bestSafeStg = [tx, ty];
        }
        if (th.totalThreat === 0 && stgKey < bestZeroStgKey) {
          bestZeroStgKey = stgKey;
          bestZeroStg = [tx, ty];
        }
      }
      const eName = names.get(d.eSlot) ?? `e${d.eSlot}`;
      if (bestAdj) addWait(bestAdj[0], bestAdj[1], `일기토 발동(${eName})`, [], 75);
      if (bestStg) addWait(bestStg[0], bestStg[1], `일기토 최단 접근(${eName})`, [], 56);
      if (bestSafeStg) addWait(bestSafeStg[0], bestSafeStg[1], `일기토 안전 접근(${eName})`, [], 54);
      if (bestZeroStg) addWait(bestZeroStg[0], bestZeroStg[1], `일기토 무위협 접근(${eName})`, [], 54);
    }

    // 4f) Step toward treasure
    for (const tr of intel?.treasures ?? []) {
      if (tr.officer !== 0x400 && tr.officer !== our.officer) continue;
      let bestTr: [number, number] | null = null;
      let bestTrD = 1e9;
      for (const [tx, ty] of reachable) {
        const d = manhattan(tx, ty, tr.x1, tr.y1);
        if (d < bestTrD) {
          bestTrD = d;
          bestTr = [tx, ty];
        }
      }
      if (bestTr && bestTrD <= 6) addWait(bestTr[0], bestTr[1], `보물(${tr.x1},${tr.y1})`, ['TREASURE'], 65);
    }

    // 4f2) Step toward / onto active MAP_CHIP gate-unlock or multi-checkpoint victory switches
    for (const sw of intel?.mapSwitches ?? []) {
      if (sw.officer !== 0x400 && sw.officer !== our.officer) continue;
      const area = (sw.x2 - sw.x1 + 1) * (sw.y2 - sw.y1 + 1);
      const swGoals: [number, number][] = [];
      if (area <= 25) {
        for (let sy = sw.y1; sy <= sw.y2; sy++) {
          for (let sx = sw.x1; sx <= sw.x2; sx++) {
            if (sx >= 0 && sy >= 0 && sx < ai.width && sy < ai.height) swGoals.push([sx, sy]);
          }
        }
      } else {
        swGoals.push([Math.trunc((sw.x1 + sw.x2) / 2), Math.trunc((sw.y1 + sw.y2) / 2)]);
      }
      if (swGoals.length === 0) continue;
      const swMpMap = computeExitMpCost(ai, moveType, swGoals);
      let bestSw: [number, number] | null = null;
      let bestSwKey = Infinity;
      let landsOnSw = false;
      for (const [tx, ty] of reachable) {
        if (exitSet.has(ty * ai.width + tx)) continue;
        const rawD = swMpMap[ty * ai.width + tx];
        if (rawD >= 1e8) continue;
        const onSw = tx >= sw.x1 && tx <= sw.x2 && ty >= sw.y1 && ty <= sw.y2;
        const th = threatAt(tx, ty);
        const key = (onSw ? -1_000_000 : 0) + rawD * 100 + th.totalThreat * 0.25;
        if (key < bestSwKey) {
          bestSwKey = key;
          bestSw = [tx, ty];
          landsOnSw = onSw;
        }
      }
      if (bestSw) {
        const cx = Math.trunc((sw.x1 + sw.x2) / 2);
        const cy = Math.trunc((sw.y1 + sw.y2) / 2);
        addWait(
          bestSw[0],
          bestSw[1],
          landsOnSw ? `지형스위치 발동(${cx},${cy})` : `지형스위치 접근(${cx},${cy})`,
          landsOnSw ? ['MAP-SWITCH!'] : ['MAP-SWITCH'],
          landsOnSw ? 88 : 66,
        );
      }
    }

    // 4g) Step toward directive focus targets (top 2 collision-free along exact terrain-MP!) or nearest enemy
    if (aliveEnemies.length > 0) {
      const focusSlots =
        directive?.focusTargets?.filter((s) => ai.units[s]?.status === Status.Field) ?? [];
      const goalCoords: [number, number][] =
        focusSlots.length > 0
          ? focusSlots.map((s) => [ai.units[s].x, ai.units[s].y])
          : directive?.advanceAnchor
            ? [directive.advanceAnchor]
            : aliveEnemies.map((es) => [ai.units[es].x, ai.units[es].y]);
      const hasActiveVicSwitches = Boolean(intel?.mapSwitches?.some((sw) => sw.endsBattle));
      const allowCrossAmbush = Boolean((directive?.allowAmbush || directive?.phase === 'CLOSEOUT') && !hasActiveVicSwitches);
      const goalMpMap = computeExitMpCost(ai, moveType, goalCoords);
      const advScored: { x: number; y: number; key: number }[] = [];
      for (const [tx, ty] of reachable) {
        if (exitSet.has(ty * ai.width + tx)) continue;
        const rawD = goalMpMap[ty * ai.width + tx];
        const dFoe = rawD >= 1e8 ? 999 : rawD;
        const th = threatAt(tx, ty);
        const ambPen = !allowCrossAmbush && inUntriggeredAmbush(tx, ty) ? 350 : 0;
        const key = dFoe * 80 + th.totalThreat * 0.35 - terrainDefence(terrainAt(ai, tx, ty)) * 2 + ambPen;
        advScored.push({ x: tx, y: ty, key });
      }
      advScored.sort((a, b) => a.key - b.key);
      for (const a of advScored.slice(0, 2)) {
        addWait(a.x, a.y, '적 방향 전진', [], 52);
      }
    }

    // 4h) Directly reachable recovery tiles + best high-def terrain tile (forest/fort)
    for (const [rx, ry] of recCoords) {
      if (exitSet.has(ry * ai.width + rx)) continue;
      if (reachable.some(([tx, ty]) => tx === rx && ty === ry)) {
        addWait(rx, ry, '회복거점 점령', [], 62);
      }
    }
    let bestDefTile: [number, number] | null = null;
    let bestDefSc = -1e9;
    for (const [tx, ty] of reachable) {
      if (exitSet.has(ty * ai.width + tx)) continue;
      const td = terrainDefence(terrainAt(ai, tx, ty));
      if (td < 20) continue;
      const th = threatAt(tx, ty);
      const sc = td * 12 + (onRecoveryTerrain(ai, tx, ty) ? 150 : 0) - th.totalThreat * 2.5 - (inUntriggeredAmbush(tx, ty) ? 800 : 0);
      if (sc > bestDefSc) {
        bestDefSc = sc;
        bestDefTile = [tx, ty];
      }
    }
    if (bestDefTile) addWait(bestDefTile[0], bestDefTile[1], '고방어 지형(숲/성채)', [], 56);

    // 5) Promote/tag Rust WASM's recommended action as s<slot>_0 WITHOUT discarding real safety/damage/exp metadata!
    // Also never inject a Rust action whose destination is currently occupied by an unkilled enemy (chain-kill step-in is handled whole-turn!).
    const rustAct = rustActions.find((a) => a.slot === slot);
    if (rustAct) {
      const rKey = `${rustAct.destX},${rustAct.destY},${rustAct.kind},${rustAct.id},${rustAct.target}`;
      const existingIdx = entries.findIndex(
        (e) => `${e.action.destX},${e.action.destY},${e.action.kind},${e.action.id},${e.action.target}` === rKey,
      );
      if (existingIdx >= 0) {
        const [matched] = entries.splice(existingIdx, 1);
        if (!matched.tags.includes('RUST')) matched.tags.unshift('RUST');
        if (!matched.desc.startsWith('[RUST추천]')) matched.desc = `[RUST추천] ${matched.desc}`;
        entries.unshift(matched);
      } else {
        const occ = unitAt(ai, rustAct.destX, rustAct.destY);
        const legallyEmptyNow =
          (rustAct.destX === u.x && rustAct.destY === u.y) ||
          ((occ === NONE || occ === slot) && grid[rustAct.destY * ai.width + rustAct.destX] !== NONE);
        if (legallyEmptyNow) {
          const th = threatAt(rustAct.destX, rustAct.destY);
          const tags: string[] = ['RUST'];
          if (onRecoveryTerrain(ai, rustAct.destX, rustAct.destY)) tags.push('REC+200HP');
          if (exitSet.has(rustAct.destY * ai.width + rustAct.destX)) tags.push('TRIGGERS-EXIT!');
          if (inUntriggeredAmbush(rustAct.destX, rustAct.destY)) tags.push('AMBUSH!');
          if (o.hp - th.totalThreat <= 0) tags.push('LETHAL-RISK!');
          const duelAdj = activeDuels.find(
            (d) =>
              (d.anyActor || d.aSlot === slot) &&
              d.eSlot !== NONE &&
              manhattan(rustAct.destX, rustAct.destY, ai.units[d.eSlot].x, ai.units[d.eSlot].y) === 1,
          );
          if (duelAdj) tags.push(duelAdj.endsBattle ? 'TRIGGERS-ENDING-DUEL!' : 'TRIGGERS-DUEL!');
          if (rustAct.kind === DirectKind.Item) {
            const iid = o.items[rustAct.id];
            if (iid !== undefined && healingItemSpec(iid)) tags.push('ITEM-HEAL');
            else tags.push('BOOK');
          } else if (rustAct.kind === DirectKind.Tactic) {
            if (rustAct.id >= 21 && (rustAct.id < 30 || healKind(rustAct.id) > 0 || rustAct.id <= 35)) {
              tags.push('HEAL', 'SUPPORT');
            } else {
              tags.push('TACTIC');
            }
          }
          entries.unshift({
            id: '',
            action: rustAct,
            desc: `[RUST추천] ${rustAct.text} @(${rustAct.destX},${rustAct.destY})[${terrainShortName(terrainAt(ai, rustAct.destX, rustAct.destY))}] thr=${th.totalThreat}${tags.length > 1 ? ' [' + tags.slice(1).join(',') + ']' : ''}`,
            tags,
            scoreHint: 1_000_000,
          });
        }
      }
    }

    // Number IDs cleanly per slot: s<slot>_0 (Rust), s<slot>_1, ...
    entries.forEach((e, i) => {
      e.id = `s${slot}_${i}`;
    });
    menus.set(slot, entries);
  }
  return menus;
}

/** Topologically reorders actions so a unit vacating tile (x,y) acts before a unit moving into (x,y). */
function autoOrderActions(ai: AiState, actions: readonly DirectAction[]): DirectAction[] {
  const remaining = [...actions];
  const ordered: DirectAction[] = [];
  const curPos = new Map<number, [number, number]>();
  for (let s = 0; s < UNIT_SLOTS; s++) {
    const u = ai.units[s];
    if (u && u.status === Status.Field) curPos.set(s, [u.x, u.y]);
  }
  while (remaining.length > 0) {
    let pickedIdx = -1;
    for (let i = 0; i < remaining.length; i++) {
      const a = remaining[i];
      const u = ai.units[a.slot];
      if (!u || (a.destX === u.x && a.destY === u.y)) {
        pickedIdx = i;
        break;
      }
      let blocked = false;
      for (const [os, [ox, oy]] of curPos) {
        if (os !== a.slot && ox === a.destX && oy === a.destY) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        pickedIdx = i;
        break;
      }
    }
    if (pickedIdx < 0) pickedIdx = 0;
    const [act] = remaining.splice(pickedIdx, 1);
    ordered.push(act);
    curPos.set(act.slot, [act.destX, act.destY]);
  }
  return ordered;
}

function verifyTurnWithWasm(
  bs: BattleState,
  ai: AiState,
  mapTerrain: Uint8Array | null,
  actions: readonly DirectAction[],
  intel: StageIntel | null,
  exitCoords: [number, number][],
  exitBonus: number,
  combatBonus: number,
  anyAllyExit: boolean,
  triggeredAmbushes: Set<number>,
  bossSlot: number,
  vipSlot: number,
  planOpts: DirectPlanOptions,
  fastBailOnDeath = false,
): VerifySummary {
  const errors: string[] = [];
  const warnings: string[] = [];
  const names = unitNameMap(bs);
  const controllableSlots = new Set(bs.ours.map((u) => u.slot));
  const exitSet = new Set(exitCoords.map(([x, y]) => y * ai.width + x));
  const exitActorSlotSet = new Set<number>();
  if (intel?.exits) {
    for (const z of intel.exits) {
      if (z.officer === 0x400) continue;
      const match = bs.ours.find((u) => u.officer === z.officer);
      if (match) exitActorSlotSet.add(match.slot);
    }
  }
  if (exitActorSlotSet.size === 0) exitActorSlotSet.add(vipSlot);
  const activeDuels = collectActiveAdjacencyDuels(bs, intel, vipSlot, bossSlot);

  // Compute exact compacted officer index mapping matching encodePlannerInput / parityStepWasm!
  const work = buildWorkingState(
    bs,
    mapTerrain ?? new Uint8Array(bs.width * bs.height),
    planOpts.items ?? DEFAULT_ITEM_LOOKUP,
    1,
  );

  // 1) Sequential legality & event trigger checks (using live sequential board so ally-vacated & chain-kill-vacated tiles pass!)
  const simCheck = cloneSimState(ai, VERIFY_SEEDS[0]);
  const seenSlots = new Set<number>();
  let triggeredEndingDuel = false;
  let triggeredExit = false;
  let triggeredAmbush = false;
  let itemsUsed = 0;
  let battleEndedActionIdx = -1;

  for (let actIdx = 0; actIdx < actions.length; actIdx++) {
    const act = actions[actIdx];
    if (seenSlots.has(act.slot)) {
      errors.push(`Duplicate action for slot s${act.slot}`);
      continue;
    }
    seenSlots.add(act.slot);
    const u = simCheck.units[act.slot];
    if (!u || u.status !== Status.Field) {
      errors.push(`s${act.slot} is not on the field`);
      continue;
    }
    if (act.destX < 0 || act.destY < 0 || act.destX >= simCheck.width || act.destY >= simCheck.height) {
      errors.push(`s${act.slot} dest (${act.destX},${act.destY}) out of bounds`);
      continue;
    }
    const moving = act.destX !== u.x || act.destY !== u.y;
    let stepOk = true;
    if (moving) {
      const occ = unitAt(simCheck, act.destX, act.destY);
      if (occ !== NONE && occ !== act.slot) {
        errors.push(`s${act.slot} destination (${act.destX},${act.destY}) is occupied by s${occ} (${names.get(occ) ?? '?'}) — pick a different tile`);
        stepOk = false;
      } else {
        const grid = computeReachGrid(simCheck, act.slot);
        if (grid[act.destY * simCheck.width + act.destX] === NONE) {
          errors.push(`s${act.slot} (${names.get(act.slot)}) cannot legally reach (${act.destX},${act.destY}) (blocked by terrain/ZOC/MP)`);
          stepOk = false;
        }
      }
    }
    if (stepOk) {
      executeDirectUnit(simCheck, simCheck, act, (ls) => {
        if (simCheck.units[ls]) simCheck.units[ls].status = Status.Empty;
        rebuildUnitMap(simCheck);
      });
      u.flags |= UnitFlag.Acted;
    }

    if (act.kind === DirectKind.Item) itemsUsed++;
    const hitExitHere = (anyAllyExit || exitActorSlotSet.has(act.slot)) && exitSet.has(act.destY * ai.width + act.destX);
    if (hitExitHere) {
      triggeredExit = true;
    }
    const ambs = intel?.ambushes ?? [];
    const ourOffId = bs.ours.find((x) => x.slot === act.slot)?.officer;
    for (let i = 0; i < ambs.length; i++) {
      const a = ambs[i];
      if (a.kind !== 'area' || a.spawnCount <= 0 || triggeredAmbushes.has(i)) continue;
      if (ourOffId !== undefined && a.officer !== 0x400 && a.officer !== ourOffId) continue;
      if (act.destX >= a.x1 && act.destX <= a.x2 && act.destY >= a.y1 && act.destY <= a.y2) {
        triggeredAmbush = true;
      }
    }
    let hitEndingDuelHere = false;
    for (const d of activeDuels) {
      if (d.endsBattle && (d.anyActor || d.aSlot === act.slot) && d.eSlot !== NONE) {
        const eu = simCheck.units[d.eSlot];
        if (eu && eu.status === Status.Field && manhattan(act.destX, act.destY, eu.x, eu.y) === 1) {
          triggeredEndingDuel = true;
          hitEndingDuelHere = true;
        }
      }
    }
    if (
      battleEndedActionIdx === -1 &&
      stepOk &&
      u.status === Status.Field &&
      (hitEndingDuelHere || (hitExitHere && !intel?.routVictoryOnly))
    ) {
      battleEndedActionIdx = actIdx;
    }
  }

  if (errors.length > 0) {
    return {
      valid: false,
      errors,
      warnings,
      vipDeaths: VERIFY_SEEDS.length,
      vipWorstHp: 0,
      vipWorstHpPct: 0,
      allyDeaths: [],
      totalAllyDeaths: 0,
      expAvg: 0,
      killsAvg: 0,
      itemsUsed,
      bossKilledInSim: false,
      triggeredEndingDuel,
      triggeredExit,
      triggeredAmbush,
      npcBossStealRisk: false,
      killedEnemySlots: [],
      allyWorstHpBySlot: {},
      postAllySummary: '',
      postBossSummary: '',
    };
  }

  // 2) Run 5-seed exact Rust WASM player+enemy phase simulation!
  const initExpBySlot = new Map<number, number>();
  for (const u of bs.ours) initExpBySlot.set(u.slot, u.level * 100 + u.exp);
  const initAliveEnemySlots = bs.enemies.map((e) => e.slot);
  const initFoesAlive = initAliveEnemySlots.length;
  const killedEnemySet = new Set<number>();

  let vipDeaths = 0;
  let vipWorstHp = 99999;
  let vipWorstHpPct = 100;
  const allyDeathMap = new Map<number, number>();
  const allyWorstHp = new Map<number, number>();
  let expSum = 0;
  let killsSum = 0;
  let bossKilledInSim = false;
  let bossWorstHp = 99999;
  let bossMaxHp = 1;
  if (bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field) {
    bossMaxHp = maxHp(ai.officers[ai.units[bossSlot].officer]);
  }

  let seedsRun = 0;
  for (const sd of VERIFY_SEEDS) {
    // Exact parity with scene.ts:201-233 (1cb6:8ad2): when an action survives and triggers an instant-victory
    // exit or ending duel/adjacency event during player phase, the battle ends immediately with NO enemy phase!
    let instantSim: AiState | null = null;
    if (battleEndedActionIdx >= 0) {
      const sInst = cloneSimState(ai, sd);
      for (let k = 0; k <= battleEndedActionIdx; k++) {
        const a = actions[k];
        const au = sInst.units[a.slot];
        if (!au || au.status !== Status.Field) continue;
        executeDirectUnit(sInst, sInst, a, (ls) => {
          if (sInst.units[ls]) sInst.units[ls].status = Status.Empty;
          rebuildUnitMap(sInst);
        });
        au.flags |= UnitFlag.Acted;
      }
      const endAct = actions[battleEndedActionIdx];
      const endU = sInst.units[endAct.slot];
      const endO = endU ? sInst.officers[endU.officer] : null;
      if (endU && endU.status === Status.Field && endO && endO.hp > 0) {
        const exitWon =
          !intel?.routVictoryOnly &&
          (anyAllyExit || exitActorSlotSet.has(endAct.slot)) &&
          exitSet.has(endAct.destY * ai.width + endAct.destX);
        let duelWon = false;
        if (!exitWon) {
          for (const d of activeDuels) {
            if (d.endsBattle && (d.anyActor || d.aSlot === endAct.slot) && d.eSlot !== NONE) {
              const eu = sInst.units[d.eSlot];
              if (eu && eu.status === Status.Field && manhattan(endAct.destX, endAct.destY, eu.x, eu.y) === 1) {
                duelWon = true;
                break;
              }
            }
          }
        }
        if (exitWon || duelWon) instantSim = sInst;
      }
    }

    const res = instantSim ? null : parityStepWasm(bs, mapTerrain, actions, sd, planOpts);
    if (!instantSim && !res) continue;
    seedsRun++;

    // Check VIP & controllable allies (directly from instantSim if player-phase instant win, else compacted WASM)!
    for (const our of bs.ours) {
      const pu = instantSim ? instantSim.units[our.slot] : res!.units[our.slot];
      const po = instantSim
        ? instantSim.officers[ai.units[our.slot].officer]
        : res!.officers[work.ai.units[our.slot]?.officer ?? 0];
      const alive = Boolean(pu && pu.status === Status.Field && po && po.hp > 0);
      const hp = alive && po ? po.hp : 0;
      const prevW = allyWorstHp.get(our.slot) ?? 99999;
      if (hp < prevW) allyWorstHp.set(our.slot, hp);
      if (!alive) {
        if (our.slot === vipSlot) {
          vipDeaths++;
          vipWorstHp = 0;
          vipWorstHpPct = 0;
        } else {
          allyDeathMap.set(our.slot, (allyDeathMap.get(our.slot) ?? 0) + 1);
        }
      } else if (our.slot === vipSlot) {
        const mhp = maxHp(ai.officers[ai.units[our.slot].officer]);
        if (hp < vipWorstHp) {
          vipWorstHp = hp;
          vipWorstHpPct = Math.round((hp * 100) / Math.max(1, mhp));
        }
      }
      if (po) {
        const gained = po.level * 100 + po.exp - (initExpBySlot.get(our.slot) ?? 0);
        if (gained > 0) expSum += gained;
      }
    }

    // Check enemies & boss!
    let foesAfter = 0;
    for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
      const pu = instantSim ? instantSim.units[s] : res!.units[s];
      if (pu && pu.status === Status.Field) foesAfter++;
    }
    for (const es of initAliveEnemySlots) {
      const pu = instantSim ? instantSim.units[es] : res!.units[es];
      const po = instantSim
        ? instantSim.officers[ai.units[es].officer]
        : res!.officers[work.ai.units[es]?.officer ?? 0];
      if (!pu || pu.status !== Status.Field || !po || po.hp <= 0) {
        killedEnemySet.add(es);
      }
    }
    killsSum += Math.max(0, initFoesAlive - foesAfter);

    if (bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field) {
      const bu = instantSim ? instantSim.units[bossSlot] : res!.units[bossSlot];
      const bo = instantSim
        ? instantSim.officers[ai.units[bossSlot].officer]
        : res!.officers[work.ai.units[bossSlot]?.officer ?? 0];
      if (!bu || bu.status !== Status.Field || !bo || bo.hp <= 0) {
        bossKilledInSim = true;
        bossWorstHp = 0;
      } else if (bo.hp < bossWorstHp) {
        bossWorstHp = bo.hp;
      }
    }

    // 1-Seed Fast Pre-Cut: immediately bail if Seed 0 already killed VIP or any ally (survivors still verify all 5 seeds!)
    if (fastBailOnDeath && (vipDeaths > 0 || allyDeathMap.size > 0)) {
      break;
    }
  }
  const seedDiv = Math.max(1, seedsRun);

  // 3) Check allied NPC boss-steal risk on exit-bonus maps (e.g. strong allied NPC finishing weakened boss!)
  let npcBossStealRisk = false;
  if (
    exitBonus > combatBonus &&
    !intel?.routVictoryOnly &&
    bossSlot !== NONE &&
    ai.units[bossSlot]?.status === Status.Field &&
    bossWorstHp > 0 &&
    bossWorstHp < bossMaxHp
  ) {
    const bu = ai.units[bossSlot];
    const bo = ai.officers[bu.officer];
    const bdef = defencePower(bo, bu.morale, ai.items);
    const bterr = terrainAt(ai, bu.x, bu.y);
    let npcDmg = 0;
    for (let ns = 0; ns < PLAYER_SLOTS; ns++) {
      if (controllableSlots.has(ns)) continue;
      const nu = ai.units[ns];
      if (!nu || nu.status !== Status.Field || (nu.flags & UnitFlag.Confused)) continue;
      const no = ai.officers[nu.officer];
      const nmp = movePoints(no, ai.items);
      const nrng = CLASS_ATTACK_TYPE[no.cls] === 1 ? 2 : 1;
      if (manhattan(nu.x, nu.y, bu.x, bu.y) <= nmp + nrng + 1) {
        npcDmg += physicalDamage({
          attack: attackPower(no, nu.morale, ai.items),
          defence: bdef,
          attackerClass: no.cls,
          defenderClass: bo.cls,
          defenderTerrain: bterr,
          defenderHp: bossWorstHp,
          counter: false,
        });
      }
    }
    if (npcDmg >= bossWorstHp) {
      npcBossStealRisk = true;
      warnings.push(`Allied NPC near boss can deal ~${npcDmg} dmg to boss (worst HP ${bossWorstHp}) and steal the kill, destroying +${exitBonus}xN exit bonus!`);
    }
  }

  const allyDeaths = [...allyDeathMap.entries()].map(([slot, deaths]) => ({
    slot,
    name: names.get(slot) ?? `s${slot}`,
    deaths,
  }));
  const totalAllyDeaths = allyDeaths.reduce((a, b) => a + b.deaths, 0);

  const allyWorstHpBySlot: Record<number, number> = {};
  for (const u of bs.ours) {
    allyWorstHpBySlot[u.slot] = allyWorstHp.get(u.slot) ?? u.troops;
  }

  const postAllySummary = bs.ours
    .map((u) => {
      const wHp = allyWorstHpBySlot[u.slot] ?? u.troops;
      return `s${u.slot}(${u.name}):${wHp}/${u.maxTroops}`;
    })
    .join(', ');
  const postBossSummary =
    bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field
      ? `Boss s${bossSlot}(${names.get(bossSlot)}):${bossWorstHp}/${bossMaxHp}`
      : 'no boss';

  return {
    valid: true,
    errors,
    warnings,
    vipDeaths,
    vipWorstHp: vipWorstHp === 99999 ? 0 : vipWorstHp,
    vipWorstHpPct,
    allyDeaths,
    totalAllyDeaths,
    expAvg: Math.round(expSum / seedDiv),
    killsAvg: Math.round((killsSum / seedDiv) * 10) / 10,
    itemsUsed,
    bossKilledInSim,
    triggeredEndingDuel,
    triggeredExit,
    triggeredAmbush,
    npcBossStealRisk,
    killedEnemySlots: [...killedEnemySet],
    allyWorstHpBySlot,
    postAllySummary,
    postBossSummary,
  };
}

/** Lightweight isolated clone of AiState & CombatState for deterministic multi-turn forward lookahead (~0.05ms). */
function cloneSimState(ai: AiState, seed = 424242): AiState & CombatState {
  const units = ai.units.map((u) => ({ ...u }));
  const officers = ai.officers.map((o) => ({ ...o, items: [...o.items] }));
  const field = {
    width: ai.width,
    height: ai.height,
    terrain: ai.terrain,
    unitAt: new Uint8Array(ai.unitAt),
    units,
    officers,
  };
  const s = createAiState(field, new Rng(seed), ai.items, ai.learn, ai.weather) as AiState & CombatState;
  s.closeup = false;
  rebuildUnitMap(s);
  return s;
}

/** Simulates 1 exact MAIN.EXE enemy phase (start-of-turn recovery + confusion cure + actionOrder + aiTakeTurn). */
function simulateEnemyPhase(
  sim: AiState & CombatState,
  names: Map<number, string>,
): { events: string[]; movedSlots: number[]; wokeSlots: number[]; recLandings: string[] } {
  const events: string[] = [];
  const movedSlots: number[] = [];
  const wokeSlots: number[] = [];
  const recLandings: string[] = [];

  // 1) Start-of-enemy-turn recovery (+150..250 HP on V/F/B) & confusion cure
  for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
    const u = sim.units[es];
    if (!u || u.status !== Status.Field) continue;
    u.flags &= ~(UnitFlag.Acted | UnitFlag.Moved);
    const o = sim.officers[u.officer];
    if (!o) continue;
    const reg = regenerate(sim.rng, o, u.morale, true, terrainAt(sim, u.x, u.y));
    o.hp = reg.hp;
    if (reg.morale !== null) setMorale(sim.rng, u, o.lead, reg.morale);
    tryCure(sim.rng, u, o.lead);
  }

  // 2) Enemy actions in exact MAIN.EXE actionOrder
  const order = actionOrder(sim, false);
  for (const es of order) {
    const u = sim.units[es];
    if (!u || u.status !== Status.Field || (u.flags & UnitFlag.Confused)) continue;
    const sx = u.x;
    const sy = u.y;
    const prevMode = u.mode;
    const res = aiTakeTurn(sim, u);
    if (!res) continue;
    const moved = u.x !== sx || u.y !== sy;
    const eName = names.get(es) ?? `e${es}`;
    if (moved) {
      movedSlots.push(es);
      if (prevMode === AiMode.Wait) wokeSlots.push(es);
      if (onRecoveryTerrain(sim, u.x, u.y) && !onRecoveryTerrain(sim, sx, sy)) {
        recLandings.push(`s${es}(${eName})->(${u.x},${u.y})REC!`);
      }
    }
    const parts: string[] = [];
    if (moved) parts.push(`(${sx},${sy})->(${u.x},${u.y})`);
    if (res.hit) {
      const tName = names.get(res.hit.defender) ?? `s${res.hit.defender}`;
      const to = sim.officers[sim.units[res.hit.defender]?.officer ?? 0];
      parts.push(`ATK s${res.hit.defender}(${tName}) -${res.hit.damage}${to && to.hp <= 0 ? '[KILLS!]' : ''}`);
      if (to && to.hp <= 0) {
        sim.units[res.hit.defender].status = Status.Empty;
        rebuildUnitMap(sim);
      }
      const eo = sim.officers[u.officer];
      if (eo && eo.hp <= 0) {
        u.status = Status.Empty;
        rebuildUnitMap(sim);
      }
    } else if (res.cast?.ok) {
      parts.push(`CAST#${res.plan.tactic}`);
    }
    if (parts.length > 0) events.push(`s${es}(${eName}):${parts.join(' ')}`);
  }
  return { events, movedSlots, wokeSlots, recLandings };
}

/**
 * Deterministic 3-turn forward lookahead using exact MAIN.EXE AI rules (~1-2ms).
 * Gives Master Planner and Multi-Turn MPC Commander exact T+1..T+3 enemy trajectories,
 * WAIT wakeups, recovery-tile landings, and post-Rust-T1 battlefield preview!
 */
function buildForwardLookahead(
  ai: AiState,
  bs: BattleState,
  rustActions?: readonly DirectAction[],
  horizon = 3,
): string {
  const names = unitNameMap(bs);
  const out: string[] = [];

  // A) Enemy 3-turn movement/attack forecast if allies hold current positions
  const simHold = cloneSimState(ai, 424242);
  const holdLines: string[] = [];
  for (let step = 1; step <= horizon; step++) {
    const r = simulateEnemyPhase(simHold, names);
    const activeTxt = r.events.slice(0, 6).join('; ');
    const extra = r.events.length > 6 ? ` (+${r.events.length - 6} more)` : '';
    const recNote = r.recLandings.length ? ` | REC-LAND: ${r.recLandings.join(', ')}` : '';
    holdLines.push(`  T+${step}: ${activeTxt || '(all enemies stationary)'}${extra}${recNote}`);
  }
  out.push(`DETERMINISTIC ${horizon}-TURN ENEMY FORECAST (if allies hold current positions):`);
  out.push(...holdLines);

  // B) Exact post-T+1 enemy positions if we execute Rust's baseline this turn (helps plan T+2 / T+3!)
  if (rustActions && rustActions.length > 0) {
    const simPost = cloneSimState(ai, 424242);
    for (const act of rustActions) {
      const u = simPost.units[act.slot];
      if (!u || u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
      executeDirectUnit(simPost, simPost, act, (ls) => {
        if (simPost.units[ls]) simPost.units[ls].status = Status.Empty;
        rebuildUnitMap(simPost);
      });
      u.flags |= UnitFlag.Acted;
    }
    const r1 = simulateEnemyPhase(simPost, names);
    const foeSnaps: string[] = [];
    for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
      const eu = simPost.units[es];
      if (!eu || eu.status !== Status.Field) continue;
      const eo = simPost.officers[eu.officer];
      const rec = onRecoveryTerrain(simPost, eu.x, eu.y) ? 'REC' : '';
      foeSnaps.push(`s${es}(${names.get(es) ?? `e${es}`})@(${eu.x},${eu.y})${rec}hp${eo.hp}/${maxHp(eo)}`);
    }
    out.push(
      `AFTER-THIS-TURN ENEMY PREVIEW (if Rust baseline plays): ${r1.events.slice(0, 5).join('; ') || 'no enemy moves'} | Post-T1 Foes: ${foeSnaps.slice(0, 7).join(', ')}`,
    );
  }
  return out.join('\n');
}

const VALID_MPC_INTENTS = new Set<MpcOrder['intent']>([
  'attack',
  'poke',
  'kill',
  'heal',
  'recover',
  'move',
  'exit',
  'duel',
  'hold',
  'rust',
]);

function parseFutureTurns(raw: unknown, activeSlots: Set<number>): MpcTurnPlan[] {
  if (!Array.isArray(raw)) return [];
  const plans: MpcTurnPlan[] = [];
  for (const item of raw.slice(0, 2)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawOrders = Array.isArray(rec.orders) ? rec.orders : [];
    const orders: MpcOrder[] = [];
    const seen = new Set<number>();
    for (const o of rawOrders) {
      if (!o || typeof o !== 'object') continue;
      const oRec = o as Record<string, unknown>;
      const slot = Number(oRec.slot);
      const intent = String(oRec.intent ?? '') as MpcOrder['intent'];
      if (!Number.isInteger(slot) || !activeSlots.has(slot) || seen.has(slot)) continue;
      if (!VALID_MPC_INTENTS.has(intent)) continue;
      seen.add(slot);
      const ord: MpcOrder = { slot, intent };
      if (oRec.target !== undefined && Number.isInteger(Number(oRec.target))) ord.target = Number(oRec.target);
      if (oRec.x !== undefined && Number.isInteger(Number(oRec.x))) ord.x = Number(oRec.x);
      if (oRec.y !== undefined && Number.isInteger(Number(oRec.y))) ord.y = Number(oRec.y);
      orders.push(ord);
    }
    if (orders.length > 0) {
      plans.push({
        goal: typeof rec.goal === 'string' ? rec.goal.slice(0, 140) : 'MPC follow-up',
        orders,
        allowEarlyEnd: Boolean(rec.allow_early_end),
        allowAmbush: Boolean(rec.allow_ambush),
      });
    }
  }
  return plans;
}

/**
 * Resolves an intent-based MPC future turn into exact legal DirectAction[] from live menus.
 * Returns { ok: false, reason } immediately on ANY divergence (dead/unreachable target, blocked path)
 * so the commander immediately replans with the LLM!
 */
function resolveMpcTurn(
  step: MpcTurnPlan,
  bs: BattleState,
  ai: AiState,
  menus: Map<number, MenuEntry[]>,
  activeSlots: number[],
  rustActions: readonly DirectAction[],
  _bossSlot: number,
  _vipSlot: number,
  exitCoords: [number, number][],
  exitBonus: number,
  combatBonus: number,
  exitDeadlineUrgent: boolean,
  intel: StageIntel | null,
): { ok: true; actions: DirectAction[]; hasCombatIntent: boolean } | { ok: false; reason: string } {
  const usedDest = new Set<number>();
  const chosen: DirectAction[] = [];
  const usedSlots = new Set<number>();
  let hasCombatIntent = false;
  const remTurns = Math.max(1, bs.turnLimit - bs.turn);

  // Track cumulative damage per target so multi-unit "poke" never accidentally kills a sandbag!
  const simFoeHp = new Map<number, number>();
  for (const e of bs.enemies) simFoeHp.set(e.slot, e.troops);

  const isMenuSafe = (m: MenuEntry, allowDuel = false, allowExit = false) => {
    const dk = m.action.destY * ai.width + m.action.destX;
    if (usedDest.has(dk)) return false;
    if (!step.allowAmbush && m.tags.includes('AMBUSH!')) return false;
    if (m.tags.includes('LETHAL-RISK!')) return false;
    if (!allowExit && !step.allowEarlyEnd && !exitDeadlineUrgent && m.tags.includes('TRIGGERS-EXIT!')) return false;
    const forbidEnd = !intel?.routVictoryOnly && !step.allowEarlyEnd && (exitBonus > combatBonus || remTurns >= 5);
    if (!allowDuel && forbidEnd) {
      if (m.tags.includes('TRIGGERS-ENDING-DUEL!') || m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!')) return false;
      if (m.tags.includes('BOSS-KILL-LOSES-EXIT-BONUS!') || m.tags.includes('ENDS-BATTLE-BOSS-WIN')) return false;
    }
    return true;
  };

  for (const ord of step.orders) {
    if (!menus.has(ord.slot) || usedSlots.has(ord.slot)) continue;
    const list = menus.get(ord.slot)!;
    const u = ai.units[ord.slot];
    const o = ai.officers[u.officer];
    let picked: DirectAction | null = null;

    if (ord.intent === 'rust') {
      const ra = rustActions.find((a) => a.slot === ord.slot);
      if (ra && !usedDest.has(ra.destY * ai.width + ra.destX)) picked = ra;
    } else if (ord.intent === 'attack' || ord.intent === 'kill' || ord.intent === 'poke') {
      hasCombatIntent = true;
      const tSlot = ord.target;
      if (tSlot === undefined || !simFoeHp.has(tSlot) || (simFoeHp.get(tSlot) ?? 0) <= 0) {
        return { ok: false, reason: `target s${tSlot} no longer alive` };
      }
      const curHp = simFoeHp.get(tSlot)!;
      const cands = list.filter((m) => {
        if (!isMenuSafe(m)) return false;
        if (m.action.target !== tSlot) return false;
        if (m.action.kind !== DirectKind.Attack && m.action.kind !== DirectKind.Tactic && m.action.kind !== DirectKind.Item) return false;
        if (ord.intent === 'poke' && (m.tags.includes('KILLS') || m.tags.includes('KILLS-SANDBAG!'))) return false;
        return true;
      });
      if (cands.length === 0) {
        return { ok: false, reason: `s${ord.slot} cannot safely ${ord.intent} s${tSlot}` };
      }
      if (ord.intent === 'kill') {
        const killer = cands.find((m) => m.tags.includes('KILLS') || m.tags.includes('KILLS-SANDBAG!'));
        picked = (killer ?? cands[0]).action;
      } else if (ord.intent === 'poke') {
        const eu = ai.units[tSlot];
        const eo = ai.officers[eu.officer];
        const safePoke = cands.find((m) => {
          if (m.action.kind !== DirectKind.Attack) return false;
          const dmg = physicalDamage({
            attack: attackPower(o, u.morale, ai.items),
            defence: defencePower(eo, eu.morale, ai.items),
            attackerClass: o.cls,
            defenderClass: eo.cls,
            defenderTerrain: terrainAt(ai, eu.x, eu.y),
            defenderHp: curHp,
            counter: false,
          });
          return dmg < curHp - 18;
        });
        if (!safePoke) return { ok: false, reason: `s${ord.slot} has no non-lethal poke on s${tSlot}` };
        picked = safePoke.action;
      } else {
        picked = cands[0].action;
      }
      // Update simulated target HP for subsequent orders in this turn
      if (picked.kind === DirectKind.Attack) {
        const eu = ai.units[tSlot];
        const eo = ai.officers[eu.officer];
        const dmg = physicalDamage({
          attack: attackPower(o, u.morale, ai.items),
          defence: defencePower(eo, eu.morale, ai.items),
          attackerClass: o.cls,
          defenderClass: eo.cls,
          defenderTerrain: terrainAt(ai, eu.x, eu.y),
          defenderHp: curHp,
          counter: false,
        });
        simFoeHp.set(tSlot, Math.max(0, curHp - dmg));
      }
    } else if (ord.intent === 'heal') {
      const hCand =
        list.find((m) => isMenuSafe(m) && (m.tags.includes('HEAL') || m.tags.includes('ITEM-HEAL')) && (ord.target === undefined || m.action.target === ord.target)) ??
        list.find((m) => isMenuSafe(m) && (m.tags.includes('HEAL') || m.tags.includes('ITEM-HEAL')));
      if (!hCand) return { ok: false, reason: `s${ord.slot} has no valid heal action` };
      picked = hCand.action;
    } else if (ord.intent === 'recover') {
      const recCands = list.filter((m) => isMenuSafe(m) && m.action.kind === DirectKind.Wait && (m.tags.includes('REC+200HP') || onRecoveryTerrain(ai, m.action.destX, m.action.destY)));
      if (ord.x !== undefined && ord.y !== undefined) {
        recCands.sort((a, b) => manhattan(a.action.destX, a.action.destY, ord.x!, ord.y!) - manhattan(b.action.destX, b.action.destY, ord.x!, ord.y!));
      }
      if (recCands.length === 0) return { ok: false, reason: `s${ord.slot} cannot reach recovery tile` };
      picked = recCands[0].action;
    } else if (ord.intent === 'move' && ord.x !== undefined && ord.y !== undefined) {
      const waits = list.filter((m) => isMenuSafe(m) && m.action.kind === DirectKind.Wait);
      if (waits.length === 0) return { ok: false, reason: `s${ord.slot} has no safe move toward (${ord.x},${ord.y})` };
      waits.sort((a, b) => manhattan(a.action.destX, a.action.destY, ord.x!, ord.y!) - manhattan(b.action.destX, b.action.destY, ord.x!, ord.y!));
      picked = waits[0].action;
    } else if (ord.intent === 'exit' && exitCoords.length > 0) {
      const allowStepExit = Boolean(step.allowEarlyEnd || exitDeadlineUrgent || remTurns <= 4);
      const waits = list.filter((m) => isMenuSafe(m, false, allowStepExit) && m.action.kind === DirectKind.Wait);
      if (waits.length === 0) return { ok: false, reason: `s${ord.slot} has no safe exit step` };
      const distEx = (x: number, y: number) => Math.min(...exitCoords.map(([ex, ey]) => manhattan(x, y, ex, ey)));
      waits.sort((a, b) => distEx(a.action.destX, a.action.destY) - distEx(b.action.destX, b.action.destY));
      picked = waits[0].action;
    } else if (ord.intent === 'duel') {
      const dCand = list.find((m) => isMenuSafe(m, true, false) && (m.tags.includes('TRIGGERS-ENDING-DUEL!') || m.tags.includes('TRIGGERS-DUEL!') || m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') || m.tags.includes('DUEL!')));
      if (!dCand) return { ok: false, reason: `s${ord.slot} cannot trigger duel` };
      picked = dCand.action;
    } else if (ord.intent === 'hold') {
      const stay = list.find((m) => isMenuSafe(m) && m.action.kind === DirectKind.Wait && m.action.destX === u.x && m.action.destY === u.y);
      const safeW = stay ?? list.find((m) => isMenuSafe(m) && m.action.kind === DirectKind.Wait);
      if (!safeW) return { ok: false, reason: `s${ord.slot} has no safe hold tile` };
      picked = safeW.action;
    }

    if (!picked) return { ok: false, reason: `s${ord.slot} intent ${ord.intent} unresolved` };
    usedDest.add(picked.destY * ai.width + picked.destX);
    usedSlots.add(ord.slot);
    chosen.push(picked);
  }

  // Fill any omitted active slot safely
  for (const slot of activeSlots) {
    if (usedSlots.has(slot)) continue;
    const list = menus.get(slot) ?? [];
    const u = ai.units[slot];
    const stay = list.find((m) => isMenuSafe(m) && m.action.kind === DirectKind.Wait && m.action.destX === u.x && m.action.destY === u.y);
    const ra = rustActions.find((a) => a.slot === slot);
    const act =
      (ra && !usedDest.has(ra.destY * ai.width + ra.destX) ? ra : null) ??
      stay?.action ??
      list.find((m) => isMenuSafe(m) && m.action.kind === DirectKind.Wait)?.action;
    if (!act) return { ok: false, reason: `s${slot} omitted and no safe tile available` };
    usedDest.add(act.destY * ai.width + act.destX);
    chosen.push(act);
  }

  return { ok: true, actions: autoOrderActions(ai, chosen), hasCombatIntent };
}

const SYSTEM_PROMPT = `You are a Grandmaster tactical commander playing 삼국지 영걸전 (Romance of the Three Kingdoms: Legend of Liu Bei, DOS MAIN.EXE exact rules).

CAMPAIGN META-GOAL (48-BATTLE LV.99 CHALLENGE):
- Our overarching campaign goal is to beat EVERY battle cleanly while raising as many officers as possible to **Lv.99** (especially Core Trio & officers tagged [LV99-PRIO]!).
- Level-disparity EXP law: a LOWER-level ally hitting/killing a higher-level foe earns 2x-4x MORE total team EXP than an over-leveled ally! Always funnel +32/+48 kill bonuses and high-delta hits to lower-level [LV99-PRIO] officers when safe, and use Lv X.92..X.98 threshold discipline (delay crossing a level boundary for 1 action/turn to capture one more high-delta hit/kill before leveling up!).

CORE STRATEGIC OBJECTIVES (in strict priority order):
1. ZERO VIP DEATHS: The VIP unit (slot marked VIP, usually s0 유비) must NEVER die or timeout.
2. ZERO RETREATS (KEEP ALL ALLIES ALIVE): Every ally death costs huge EXP — and on exit-bonus maps, EVERY surviving ally adds +50 FREE team EXP! Never let an ally stand in fatal multi-enemy range when healing/terrain/repositioning saves them.
3. TWO-PHASE BATTLE DISCIPLINE (CRITICAL — NEVER VIOLATE!):
   - PHASE 1 (CLEAR ALL MOBILE & WAITING THREATS FIRST): Enemies with mode CHARGE, MOVE, or WAIT (WAIT enemies wake up and charge whenever allies enter their range!) are dangerous in groups. ALWAYS focus-fire and ELIMINATE non-boss mobile/WAIT threats one by one cleanly BEFORE attempting any recovery-tile sandbag farming! Never dance around trying to farm 1 enemy while 2-3 other mobile/WAIT enemies are still alive and marching on you!
   - PHASE 2 (FULL-CLOCK RECOVERY-TILE FARMING — ONLY AFTER THREATS ARE CLEARED!): Once ONLY 1 manageable sandbag enemy (plus an optional HOLD boss) remains, herd it onto a recovery tile (V=village, F=fort, B=barracks; heals +150..+250 HP/turn, avg +200!). NEVER step onto the sandbag's recovery tile (evicting it wastes 3+ turns!) and NEVER kill the sandbag until remTurns <= 4! Heal our units on OTHER recovery tiles for free instead of burning 콩/보리 beans when safe — save beans for heavy combat waves and the next battle!
   - PHASE 3 (CLEAN CLOSEOUT):
     * EXIT/CASTLE EXP MAXIMIZATION LAW (CRITICAL!): On ANY battle with an exit/castle tile (even when exitBonusExp > combatBonusExp or reinforcements arrive!), NEVER rush VIP straight into the castle/exit early while enemies can still be safely killed! ALWAYS start in phase="CLEAR_THREATS" with forbid_early_end=true and a late closeout_turn (leaving ONLY enough turns for VIP to reach the exit safely) so our army kills as many enemies as safely possible for maximum EXP BEFORE VIP exits! On exit-bonus maps (exitBonusExp > combatBonusExp), DO NOT kill the enemy boss (or the final enemy on rout-all exit maps) and DO NOT trigger an ending duel — clear/farm until ~2-4 turns + VIP travel time remain, then exit cleanly with ALL allies alive! Only exit early if VIP survival or severe squad depletion genuinely demands it.
     * DUELS (일기토): Non-ending duels (and ending duels on non-exit-bonus maps!) grant HUGE EXP (often instant level-up) and 0-damage kill — save the duel target for the duelist at the end of farming!
4. EXACT MAIN.EXE COMBAT, RETREAT & EXP FORMULAS:
   - Physical Damage (100% deterministic, ZERO RNG): Class triangle Foot > Archer > Cavalry > Foot shifts defender DEF by -25% (advantage) or +25% (disadvantage). dmg = max(1, floor((ATK - floor(effDEF / 2)) * (100 - terrainDef%) / 100)). Counterattack = floor(dmg / 2) (0 if defender dies, is confused, or is ranged/band/supply). CRITICAL: ATK & DEF scale with MORALE, NOT HP — even a 1-HP high-morale foe still hits at full ATK!
   - Recovery-Tile Regen & Enemy Retreat Threshold (isWeak): Recovery tiles (V/F/B) heal +150..+250 HP (avg +200) at the START of that side's turn! An enemy switches to retreating toward a recovery tile when HP <= floor(MaxHP / 5) * 2 (<= 40% MaxHP) OR morale < 40. Warning: if a weak enemy on V/F/B heals +150..+250 HP above 40%, it WILL exit retreat mode and attack immediately — keep low-HP allies outside its attack range!
   - Morale Drop: Physical hit drops defender morale by max(1, floor(dmg / (defLv + 5) / 3)); tactic/book drops max(1, floor(dmg / 100)). Lowering a sandbag's morale weakens its counterattacks.
   - Tactic Books (초열서 etc.): 100% hit rate (never miss, 0 counter!), dmg ≈ (power*4 + elem + 2)*100 - floor(targetLv*targetIntel/50) - targetIntel (+25% fire in forest, +25% water in rain; halved vs tactic-resistant classes). Note: Fire tactics/books CANNOT be used during RAIN!
   - EXP Formula: Attack hit EXP = clamp((defenderLv - attackerLv + 3) * 2, 4..16). Kill bonus = +48 (boss s15), +32 (defenderLv > attackerLv), else floor(64 / (attackerLv - defenderLv + 2)). Healing item (콩/보리) or Support tactic = +8 EXP. Execution order matters: actions[] runs strictly in output order — put unit A first to soften, unit B (lower-level [LV99-PRIO]) second to claim the +32/+48 kill!
5. CHOKEPOINTS & AMBUSHES: Hold forests (+20% def), forts (+30% def), and villages (+150..+250 HP/t). Never step on untriggered ambush zones ('z') unprepared.

RULES FOR YOUR JSON OUTPUT:
- Return ONLY valid JSON matching the requested schema.
- STRICTLY choose ONLY valid "action_id" values listed in each unit's Legal Action Menu for this turn's "actions".
- MULTI-TURN MPC SPEEDUP: Use the DETERMINISTIC 3-TURN ENEMY FORECAST to also output 1-2 predictable follow-up turns in "future_turns" (using intent orders: attack/poke/kill/heal/recover/move/exit/duel/hold/rust). Our Rust WASM verifier executes them automatically in 1ms if reality matches, and immediately wakes you to replan on ANY surprise!
- Every proposed turn is verified by our exact 5-seed Rust WASM simulator BEFORE execution; if the verifier rejects a plan, fix EVERY reported threat immediately (or set "use_rust_plan": true if Rust's baseline is safer).`;

export function createLlmHybridCommander(opts: LlmHybridOptions = {}) {
  const solverOnly = Boolean(opts.solverOnly);
  const envKey = !solverOnly && typeof process !== 'undefined' ? process.env?.GEMINI_API_KEY : undefined;
  const apiKey = solverOnly ? '' : (opts.apiKey ?? envKey ?? '');
  const plannerModel = solverOnly ? 'local-solver' : (opts.plannerModel ?? 'gemini-2.5-flash');
  const turnModel = solverOnly ? 'local-solver' : (opts.turnModel ?? plannerModel);
  const fastModel = solverOnly ? 'local-solver' : (opts.fastModel ?? plannerModel);
  const adaptive = solverOnly ? true : Boolean(opts.adaptive);
  const plannerThinkingLevel = opts.plannerThinkingLevel ?? (adaptive ? 'LOW' : 'HIGH');
  const turnThinkingLevel = opts.turnThinkingLevel ?? 'HIGH';
  const maxRetries = solverOnly ? 0 : (opts.maxRetries ?? (adaptive ? 1 : 2));
  const verbose = Boolean(opts.verbose);
  const cache = opts.cache;
  const onEvent = opts.onEvent;

  let masterPlanText = '';
  let masterPlanObj: Record<string, unknown> | null = null;
  let activeDirective: StrategicDirective | null = null;
  let directiveQueue: StrategicDirective[] = [];
  let lastEnemyCount = 0;
  let lastAllyCount = 0;
  let recentPosHashes: string[] = [];
  let journal: JournalEntry[] = [];
  let triggeredAmbushes = new Set<number>();
  let visitedTreasures = new Set<string>();
  let mpcQueue: MpcTurnPlan[] = [];
  let mpcEnemyCount = 0;
  let mpcAllyCount = 0;
  let battleExpStart = 0;
  let lastBattleName = '';
  let llmCalls = 0;
  let llmRetries = 0;
  let fallbacks = 0;
  let cacheHits = 0;
  let totalLlmMs = 0;
  let rateLimitedUntil = 0;
  const tierCounts: Record<string, number> = {};

  function buildBattleBriefing(
    bs: BattleState,
    ai: AiState,
    intel: StageIntel | null,
    battleName: string,
    priorityOfficers?: readonly number[],
  ): {
    text: string;
    compactText: string;
    exitCoords: [number, number][];
    exitBonus: number;
    combatBonus: number;
    anyAllyExit: boolean;
    bossSlot: number;
    vipSlot: number;
  } {
    const controllableOids = new Set(bs.ours.map((u) => u.officer));
    const { coords: exitCoords, exitBonus, anyAllyExit } = findExitCoords(intel, ai, controllableOids);
    const combatBonus = intel?.combatVictoryBonusExp ?? 0;
    const vipSlot = bs.ours.find((u) => u.officer === (intel?.defeatOfficer ?? 0))?.slot ?? bs.ours[0]?.slot ?? 0;
    const bossSlot =
      bs.enemies.find((e) => intel?.victoryOfficer !== null && intel?.victoryOfficer !== undefined && e.officer === intel.victoryOfficer)?.slot ??
      bs.enemies.find((e) => e.slot === PLAYER_SLOTS)?.slot ??
      NONE;

    // Update triggered area ambushes if an eligible ally entered the zone or its spawned officers appeared
    const ambs = intel?.ambushes ?? [];
    const liveEnemyOids = new Set(bs.enemies.map((e) => e.officer));
    for (let i = 0; i < ambs.length; i++) {
      const a = ambs[i];
      if (a.kind !== 'area' || triggeredAmbushes.has(i)) continue;
      if (a.spawnOfficers?.some((oid) => liveEnemyOids.has(oid))) {
        triggeredAmbushes.add(i);
        continue;
      }
      if (
        bs.ours.some(
          (u) =>
            (a.officer === 0x400 || a.officer === u.officer) &&
            u.x >= a.x1 &&
            u.x <= a.x2 &&
            u.y >= a.y1 &&
            u.y <= a.y2,
        )
      ) {
        triggeredAmbushes.add(i);
      }
    }

    const ascii = buildAsciiMap(ai, bs, intel, exitCoords, triggeredAmbushes, bossSlot, vipSlot);
    const recs = findRecoveryCoords(ai);
    const remTurns = Math.max(1, bs.turnLimit - bs.turn);

    const lines: string[] = [];
    lines.push(`=== BATTLE: ${battleName} | Turn ${bs.turn + 1}/${bs.turnLimit} (remTurns=${remTurns}) ===`);
    lines.push(
      `Victory: ${intel?.routVictoryOnly ? 'ROUT-ALL' : `Boss s${bossSlot} (combatBonus=+${combatBonus}/ally)`}` +
        (exitCoords.length > 0
          ? ` | EXIT at ${exitCoords.map(([x, y]) => `(${x},${y})`).join(',')} (exitBonus=+${exitBonus}/surviving ally, ${anyAllyExit ? 'ANY ally' : 'VIP only'})`
          : ''),
    );
    if (exitBonus > combatBonus && exitCoords.length > 0) {
      lines.push(
        `*** EXIT BONUS ACTIVE: Exiting with all ${bs.ours.length} allies gives +${exitBonus * bs.ours.length} FREE team EXP vs +${combatBonus * bs.ours.length} for boss kill! DO NOT KILL BOSS OR TRIGGER ENDING DUEL! ***`,
      );
    }
    if (intel?.duels?.length) {
      const ds = intel.duels
        .map((d) => {
          const a = d.actorOfficer === 0x400 ? bs.ours[0] : bs.ours.find((u) => u.officer === d.actorOfficer);
          const e = bs.enemies.find((u) => u.officer === d.enemyOfficer);
          if (!a || !e) return null;
          const ends = Boolean(d.endsBattle || (d.defeatsEnemy && e.slot === bossSlot && !intel?.routVictoryOnly));
          return `s${a.slot}(${a.name}) <-> s${e.slot}(${e.name}) [${ends ? 'ENDS-BATTLE-ON-ADJACENCY!' : 'non-ending'}${d.defeatsEnemy ? ', INSTANT-KILL+HUGE-DUEL-EXP' : ''}]`;
        })
        .filter(Boolean);
      if (ds.length) lines.push(`Active Duels (triggers automatically if duelist ends adjacent to rival!): ${ds.join(' ; ')}`);
    }
    if (intel?.adjEvents?.length) {
      const evs = intel.adjEvents
        .map((ev) => {
          const a = ev.actorOfficer === 0x400 ? bs.ours[0] : bs.ours.find((u) => u.officer === ev.actorOfficer);
          const e = bs.enemies.find((u) => u.officer === ev.enemyOfficer);
          if (!a || !e) return null;
          return `s${a.slot}(${a.name}) -> s${e.slot}(${e.name}) [${ev.kind.toUpperCase()}${ev.unlocksMap ? '+UNLOCKS-MAP' : ''}${ev.endsBattle ? ', ENDS-BATTLE!' : ''}]`;
        })
        .filter(Boolean);
      if (evs.length) lines.push(`Active Persuasion/Defection Events (end adjacent to trigger!): ${evs.join(' ; ')}`);
    }
    const areaAmbs = ambs.map((a, i) => ({ a, i })).filter((x) => x.a.kind === 'area');
    if (areaAmbs.length) {
      const as = areaAmbs.map(
        ({ a, i }) =>
          `amb#${i}: rect(${a.x1},${a.y1})-(${a.x2},${a.y2}) ~${a.spawnCount} foes [${triggeredAmbushes.has(i) ? 'TRIGGERED' : 'UNTRIGGERED'}]`,
      );
      lines.push(`Area Ambushes: ${as.join(' ; ')}`);
    }
    const turnReins = ambs.filter((a) => a.kind === 'turn' && a.turn >= bs.turn + 1 && a.spawnCount > 0);
    if (turnReins.length) {
      lines.push(`Upcoming Reinforcements: ${turnReins.map((r) => `T${r.turn} ~${r.spawnCount} foes`).join(' ; ')}`);
    }
    if (intel?.treasures?.length) {
      for (const tr of intel.treasures) {
        const tk = `${tr.x1},${tr.y1}`;
        if (bs.ours.some((u) => (tr.officer === 0x400 || tr.officer === u.officer) && u.x >= tr.x1 && u.x <= tr.x2 && u.y >= tr.y1 && u.y <= tr.y2)) {
          visitedTreasures.add(tk);
        }
      }
      lines.push(
        `Treasures: ${intel.treasures
          .map((t) => `(${t.x1},${t.y1})[${visitedTreasures.has(`${t.x1},${t.y1}`) ? 'COLLECTED' : 'UNCOLLECTED'}]`)
          .join(', ')}`,
      );
    }
    lines.push(`Recovery Tiles (+150..250 HP/turn): ${recs.map(([x, y, t]) => `(${x},${y})${terrainChar(t)}`).join(', ') || 'none'}`);

    const prioSet = new Set(priorityOfficers ?? []);
    lines.push(`\nALLIES (${bs.ours.length} controllable):`);
    for (const u of bs.ours) {
      const au = ai.units[u.slot];
      const ao = ai.officers[au.officer];
      const its = ao.items.filter((id) => id !== NONE).map((id) => itemLabel(id, bs.itemTable));
      const mpMax = maxMp(ao);
      const onRec = onRecoveryTerrain(ai, u.x, u.y) ? ' [ON-REC]' : '';
      const vipTag = u.slot === vipSlot ? ' [VIP!]' : '';
      const prioTag = prioSet.has(u.officer) ? ' [LV99-PRIO]' : '';
      lines.push(
        `  s${u.slot} ${u.name}${vipTag}${prioTag} (${CLASS_NAMES[ao.cls] ?? ao.cls}) Lv${u.level}.${String(u.exp).padStart(2, '0')} HP:${u.troops}/${u.maxTroops} MP:${au.mp}/${mpMax} pos:(${u.x},${u.y})${onRec} mov:${movePoints(ao, ai.items)} atk:${attackPower(ao, au.morale, ai.items)} def:${defencePower(ao, au.morale, ai.items)} items:[${its.join(',')}]`,
      );
    }
    const controllableSlotsSet = new Set(bs.ours.map((u) => u.slot));
    const alliedNpcs = [...bs.bySlot.values()].filter((u) => u.slot < PLAYER_SLOTS && !controllableSlotsSet.has(u.slot));
    if (alliedNpcs.length > 0) {
      lines.push(`ALLIED NPCs (${alliedNpcs.length}, AI-controlled):`);
      for (const u of alliedNpcs) {
        const au = ai.units[u.slot];
        const ao = ai.officers[au.officer];
        lines.push(
          `  s${u.slot} ${u.name} (${CLASS_NAMES[ao.cls] ?? ao.cls}) Lv${u.level} HP:${u.troops}/${u.maxTroops} pos:(${u.x},${u.y}) atk:${attackPower(ao, au.morale, ai.items)}`,
        );
      }
    }
    lines.push(`ENEMIES (${bs.enemies.length}):`);
    for (const e of bs.enemies) {
      const eu = ai.units[e.slot];
      const eo = ai.officers[eu.officer];
      const onRec = onRecoveryTerrain(ai, e.x, e.y) ? ' [ON-REC+150..250]' : '';
      const bTag = e.slot === bossSlot ? ' [BOSS]' : '';
      const mTag = MODE_NAMES[eu.mode] ?? String(eu.mode);
      const cTag = eu.flags & UnitFlag.Confused ? ' [CONFUSED]' : '';
      const retreatHp = Math.trunc(e.maxTroops / 5) * 2;
      lines.push(
        `  s${e.slot} ${e.name}${bTag} (${CLASS_NAMES[eo.cls] ?? eo.cls}) Lv${e.level} HP:${e.troops}/${e.maxTroops}(ret<=${retreatHp}) mor:${eu.morale} pos:(${e.x},${e.y})${onRec} mode:${mTag}${cTag} mov:${movePoints(eo, ai.items)} atk:${attackPower(eo, eu.morale, ai.items)} def:${defencePower(eo, eu.morale, ai.items)}`,
      );
    }
    const compactText = lines.join('\n');
    lines.push(`\nMAP (V0=VIP, A#=ally, N#=NPC, B*=boss, e#=enemy, EX=exit, TR=treasure, V/F/B=rec, f=forest, #=wall, z.=ambush):`);
    lines.push(ascii);

    return { text: lines.join('\n'), compactText, exitCoords, exitBonus, combatBonus, anyAllyExit, bossSlot, vipSlot };
  }

  async function initBattleMasterPlan(
    bs: BattleState,
    ai: AiState,
    intel: StageIntel | null,
    battleName: string,
    priorityOfficers?: readonly number[],
  ): Promise<void> {
    masterPlanText = '';
    masterPlanObj = null;
    activeDirective = null;
    directiveQueue = [];
    lastEnemyCount = bs.enemies.length;
    lastAllyCount = bs.ours.length;
    recentPosHashes = [];
    journal = [];
    triggeredAmbushes = new Set<number>();
    visitedTreasures = new Set<string>();
    mpcQueue = [];
    mpcEnemyCount = bs.enemies.length;
    mpcAllyCount = bs.ours.length;
    lastBattleName = battleName;
    battleExpStart = bs.ours.reduce((sum, u) => sum + u.level * 100 + u.exp, 0);

    const brief = buildBattleBriefing(bs, ai, intel, battleName, priorityOfficers);
    const { exitBonus, combatBonus, bossSlot, vipSlot } = brief;
    const installPlanDirectives = (obj: Record<string, unknown> | null) => {
      const parsedDirs: StrategicDirective[] = [];
      const rawArr = obj && Array.isArray(obj.phase_directives) ? obj.phase_directives : [];
      for (const item of rawArr) {
        const d = parseStrategicDirective(item, bs, ai, intel, bossSlot, vipSlot, exitBonus, combatBonus, priorityOfficers);
        if (d) parsedDirs.push(d);
      }
      if (parsedDirs.length === 0 && obj && obj.directive) {
        const d = parseStrategicDirective(obj.directive, bs, ai, intel, bossSlot, vipSlot, exitBonus, combatBonus, priorityOfficers);
        if (d) parsedDirs.push(d);
      }
      if (parsedDirs.length > 0) {
        activeDirective = parsedDirs[0];
        directiveQueue = parsedDirs.slice(1);
      } else {
        activeDirective = buildDefaultDirective(bs, ai, intel, bossSlot, vipSlot, exitBonus, combatBonus, priorityOfficers);
        directiveQueue = [];
      }
      if (verbose && activeDirective) {
        console.log(
          `  [DIRECTIVE INIT] ${activeDirective.phase}: focus=[${activeDirective.focusTargets.join(',')}] keep=[${activeDirective.keepAliveSlots.join(',')}] sb=${activeDirective.sandbagSlot ?? '-'} prio=[${activeDirective.killPrioritySlots.join(',')}] win=${activeDirective.winMethod}@T${activeDirective.closeoutTurn} (+${directiveQueue.length} queued phases)`,
        );
      }
    };

    const lookahead4 = buildForwardLookahead(ai, bs, undefined, 4);
    const planTier = `NEON-${plannerThinkingLevel === 'MEDIUM' ? 'MED' : plannerThinkingLevel}`;
    const planKey = `plan3|${battleName}|${plannerModel}|${plannerThinkingLevel}|${stateFingerprint(bs, ai, triggeredAmbushes)}`;
    const cachedPlan = cache?.get(planKey);
    if (typeof cachedPlan === 'string' && cachedPlan.length > 0) {
      masterPlanText = cachedPlan;
      try {
        masterPlanObj = JSON.parse(cachedPlan) as Record<string, unknown>;
      } catch {
        masterPlanObj = null;
      }
      installPlanDirectives(masterPlanObj);
      cacheHits++;
      onEvent?.({
        type: 'master_plan',
        battleName,
        model: plannerModel,
        thinkingLevel: plannerThinkingLevel,
        tier: 'CACHED',
        ms: 0,
        masterPlan: masterPlanObj,
      });
      if (verbose) {
        console.log(`  [LLM-PLANNER CACHED] ${masterPlanText.slice(0, 320)}`);
      }
      return;
    }

    if (!apiKey || Date.now() < rateLimitedUntil) {
      installPlanDirectives(null);
      return;
    }
    onEvent?.({
      type: 'planning_start',
      battleName,
      turn: 1,
      turnLimit: bs.turnLimit,
      model: plannerModel,
      thinkingLevel: plannerThinkingLevel,
      tier: planTier,
    });
    const prompt = `${brief.text}

${lookahead4}

TASK: Create a complete 30-40 turn BATTLE MASTER PLAN AND executable PHASE DIRECTIVES for our 50ms Exact Deterministic Tactical Solver using the 4-turn enemy forecast above!
Analyze:
1. Exact victory route that yields the MAXIMUM total EXP (check exitBonus vs combatBonus and duels!). On ANY battle with an exit/castle tile, NEVER rush VIP straight to the exit on early turns — ALWAYS plan Phase 1 "CLEAR_THREATS" (forbid_early_end: true) with a late closeout_turn to kill as many enemies as safely possible for EXP BEFORE VIP enters the castle/exit!
2. PHASE 1 MUST CLEAR ALL MOBILE / WAIT NON-BOSS ENEMIES FIRST with 0 deaths! Use the 4-turn enemy forecast to split Wave 1 vs Wave 2 into ordered CLEAR_THREATS directives. Only put a passive HOLD/WAIT boss (or an exit-bonus boss) in keep_alive_slots — NEVER lock an actively CHARGING boss in keep_alive_slots during a heavy enemy rush! Only after all other mobile/WAIT foes are dead, identify ONE remaining enemy as the Phase 2 sandbag and herd it below 40% HP onto a recovery tile (heals +150..+250 HP/turn)!
3. Chokepoint terrain, ambush zones to avoid or safely bait, and allied NPC boss-steal risks.
4. How to funnel kills (+32/+48) to our lower-level [LV99-PRIO] officers (maximizing Lv.99 count across the 48-battle campaign!) while keeping VIP safe and 0 retreats.

Return strict JSON:
{
  "win_method": "exit | duel | boss | rout",
  "target_end_turn": <integer near turnLimit leaving safe closeout margin>,
  "sandbag_plan": "which SINGLE enemy/recovery tile to farm ONLY AFTER other mobile/WAIT foes are dead",
  "exp_priority": "which officers to prioritize for hits/kills to maximize Lv.99 progress",
  "phases": [
    { "turns": "T1-T5", "goal": "Phase 1A: clear Wave 1 with 0 deaths", "positions": "..." }
  ],
  "phase_directives": [
    {
      "phase": "CLEAR_THREATS | HERD_SANDBAG | FARM_CLOCK | CLOSEOUT",
      "summary": "short tactical objective for this phase",
      "focus_targets": [<ordered enemy slot numbers to eliminate in this phase>],
      "keep_alive_slots": [<enemy slot numbers NEVER to kill in this phase, e.g. boss & future sandbag>],
      "sandbag_slot": <enemy slot number or null>,
      "sandbag_rec_tile": [<x>, <y>] or null,
      "kill_priority_slots": [<ordered ally slot numbers, highest Lv.99 priority first>],
      "forbid_early_end": true,
      "allow_ambush": false,
      "collect_treasures": true,
      "save_consumables": true,
      "win_method": "exit | duel | boss | rout",
      "closeout_turn": <integer 1-indexed turn to enter CLOSEOUT>,
      "duel_actor_slot": <ally slot number or null>,
      "duel_target_slot": <enemy slot number or null>,
      "advance_anchor": [<x>, <y>] or null
    }
  ],
  "critical_pitfalls": ["..."]
}`;

    const res = await callGeminiJson(apiKey, plannerModel, SYSTEM_PROMPT, [{ role: 'user', text: prompt }], plannerThinkingLevel);
    llmCalls++;
    totalLlmMs += res.ms;
    tierCounts[`PLAN-${planTier}`] = (tierCounts[`PLAN-${planTier}`] ?? 0) + 1;
    if (res.json) {
      masterPlanObj = res.json;
      masterPlanText = JSON.stringify(res.json);
      cache?.set(planKey, masterPlanText);
      installPlanDirectives(masterPlanObj);
      onEvent?.({
        type: 'master_plan',
        battleName,
        model: plannerModel,
        thinkingLevel: plannerThinkingLevel,
        tier: planTier,
        ms: res.ms,
        masterPlan: masterPlanObj,
      });
      if (verbose) {
        console.log(`  [LLM-PLANNER ${plannerModel}(${plannerThinkingLevel}) ${res.ms}ms] ${masterPlanText.slice(0, 320)}`);
      }
    } else {
      if (res.hardRateLimited) {
        rateLimitedUntil = Date.now() + 30_000;
      }
      installPlanDirectives(null);
      onEvent?.({
        type: 'api_error',
        battleName,
        model: plannerModel,
        tier: `PLAN-${planTier}`,
        ms: res.ms,
        error: res.error ?? 'JSON 응답 파싱 실패',
      });
      if (verbose) {
        console.log(`  [LLM-PLANNER ERR ${res.ms}ms] ${res.error ?? 'parse fail'}`);
      }
    }
  }

  async function planTurn(
    bs: BattleState,
    ai: AiState,
    _cs: CombatState,
    mapTerrain: Uint8Array | null,
    intel: StageIntel | null,
    rustPlanOrFn: DirectPlanResult | (() => DirectPlanResult),
    planOpts: DirectPlanOptions,
    battleName: string,
  ): Promise<{ actions: DirectAction[]; source: 'LLM' | 'LLM-RUST' | 'FALLBACK'; reasoning: string; ms: number; fromCache?: boolean; tier?: string }> {
    if (bs.turn === 0 || lastBattleName !== battleName) {
      await initBattleMasterPlan(bs, ai, intel, battleName, planOpts.priorityOfficers);
    }
    const t0 = Date.now();

    const brief = buildBattleBriefing(bs, ai, intel, battleName, planOpts.priorityOfficers);
    const { exitCoords, exitBonus, combatBonus, anyAllyExit, bossSlot, vipSlot } = brief;
    const remTurns = Math.max(1, effectiveTurnLimit(bs, intel) - bs.turn);

    // Check deterministic state-fingerprinted replay cache BEFORE hitting Gemini API or running Rust search!
    const modeTag = adaptive ? `dirA:${plannerModel}:${fastModel}` : `${turnModel}:${turnThinkingLevel}`;
    const turnKey = `turn|${battleName}|${modeTag}|${stateFingerprint(bs, ai, triggeredAmbushes)}`;
    const cachedTurn = cache?.get(turnKey) as
      | { actions: DirectAction[]; source: 'LLM' | 'LLM-RUST' | 'FALLBACK'; reasoning: string; outcome?: string; tier?: string }
      | undefined;
    if (cachedTurn && Array.isArray(cachedTurn.actions) && cachedTurn.actions.length > 0) {
      cacheHits++;
      const actsStr = cachedTurn.actions.map((a) => `s${a.slot}@(${a.destX},${a.destY}):${a.text}`);
      journal.push({
        turn: bs.turn + 1,
        source: cachedTurn.source,
        reasoning: cachedTurn.reasoning,
        actions: actsStr.join('; '),
        outcome: cachedTurn.outcome ?? '',
      });
      if (journal.length > 10) journal.shift();
      onEvent?.({
        type: 'turn_done',
        battleName,
        turn: bs.turn + 1,
        turnLimit: bs.turnLimit,
        tier: cachedTurn.tier ? `${cachedTurn.tier}(CACHED)` : 'CACHED',
        source: cachedTurn.source,
        reasoning: cachedTurn.reasoning,
        actions: actsStr,
        outcome: cachedTurn.outcome ?? '',
        ms: 0,
      });
      return {
        actions: cachedTurn.actions,
        source: cachedTurn.source,
        reasoning: cachedTurn.reasoning,
        ms: 0,
        fromCache: true,
        tier: cachedTurn.tier ?? 'CACHED',
      };
    }

    const rustPlan = typeof rustPlanOrFn === 'function' ? rustPlanOrFn() : rustPlanOrFn;

    if (!apiKey && !adaptive) {
      fallbacks++;
      return { actions: rustPlan.actions, source: 'FALLBACK', reasoning: 'No GEMINI_API_KEY', ms: Date.now() - t0 };
    }

    // Build exact per-unit legal action menus (directive-aware open recovery & focus targets)
    const menus = buildUnitActionMenus(
      ai,
      bs,
      intel,
      exitCoords,
      exitBonus,
      combatBonus,
      triggeredAmbushes,
      bossSlot,
      vipSlot,
      rustPlan.actions,
      activeDirective,
    );
    const activeSlots = [...menus.keys()];
    if (activeSlots.length === 0) {
      return { actions: rustPlan.actions, source: 'FALLBACK', reasoning: 'No controllable actors', ms: Date.now() - t0 };
    }

    // Pre-verify Rust baseline on the exact same 5 seeds so LLM has an apples-to-apples benchmark!
    const rustVer = verifyTurnWithWasm(
      bs,
      ai,
      mapTerrain,
      rustPlan.actions,
      intel,
      exitCoords,
      exitBonus,
      combatBonus,
      anyAllyExit,
      triggeredAmbushes,
      bossSlot,
      vipSlot,
      planOpts,
    );

    const curExpSum = bs.ours.reduce((sum, u) => sum + u.level * 100 + u.exp, 0);
    const expSoFar = curExpSum - battleExpStart;

    const journalText =
      journal.length > 0
        ? journal
            .slice(-4)
            .map((j) => `  T${j.turn}[${j.source}]: ${j.actions} -> ${j.outcome} | ${j.reasoning}`)
            .join('\n')
        : '  (Turn 1 — battle start)';

    // Exact terrain-weighted Dijkstra exit cost for clock urgency & anti-timeout guard
    let exitClockNote = '';
    let vipExitMpMap: Int32Array | null = null;
    let vipCurExitMp = 1e9;
    let pureTurnsToExit = 99;
    let minTurnsToExit = 99;
    let exitDeadlineUrgent = false;
    let exitUnreachable = false;
    if (exitCoords.length > 0) {
      const exitPrimary = exitBonus > combatBonus || activeDirective?.winMethod === 'exit';
      const specificExitSlot = !anyAllyExit
        ? (intel?.exits
            ?.map((z) => (z.officer !== 0x400 ? bs.ours.find((u) => u.officer === z.officer)?.slot : undefined))
            .find((s): s is number => s !== undefined) ?? vipSlot)
        : vipSlot;
      const vu = ai.units[specificExitSlot];
      if (vu && vu.status === Status.Field) {
        const vo = ai.officers[vu.officer];
        const vmp = Math.max(2, movePoints(vo, ai.items));
        vipExitMpMap = computeExitMpCost(ai, CLASS_MOVE_TYPE[vo.cls], exitCoords);
        vipCurExitMp = vipExitMpMap[vu.y * ai.width + vu.x];
        pureTurnsToExit = vipCurExitMp < 1e8 ? Math.ceil(vipCurExitMp / vmp) : 99;
        const contestedExitFoes =
          vipCurExitMp < 1e8
            ? bs.enemies.filter((e) => {
                const ed = vipExitMpMap![e.y * ai.width + e.x];
                return ed <= vipCurExitMp + 3 && manhattan(e.x, e.y, vu.x, vu.y) <= 10;
              }).length
            : 0;
        minTurnsToExit =
          pureTurnsToExit < 99
            ? pureTurnsToExit + 1 + Math.min(2, Math.floor(vipCurExitMp / 18)) + Math.min(3, contestedExitFoes)
            : 99;
        const bossBlockingExitLate = Boolean(
          activeDirective?.phase === 'CLOSEOUT' &&
            activeDirective.winMethod === 'exit' &&
            !intel?.routVictoryOnly &&
            bossSlot !== NONE &&
            ai.units[bossSlot]?.status === Status.Field &&
            remTurns <= 7 &&
            pureTurnsToExit + 2 >= remTurns &&
            contestedExitFoes >= 2 &&
            vipExitMpMap &&
            (vipExitMpMap[ai.units[bossSlot].y * ai.width + ai.units[bossSlot].x] ?? 1e9) <= vipCurExitMp + 2 &&
            manhattan(ai.units[bossSlot].x, ai.units[bossSlot].y, vu.x, vu.y) <= 5,
        );
        const bossU = bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field ? ai.units[bossSlot] : null;
        const bossExitMp = bossU && vipExitMpMap ? (vipExitMpMap[bossU.y * ai.width + bossU.x] ?? 1e9) : 1e9;
        const totalExitBlockers =
          vipCurExitMp < 1e8 && vipExitMpMap
            ? bs.enemies.filter((e) => (vipExitMpMap![e.y * ai.width + e.x] ?? 1e9) <= vipCurExitMp + 3).length
            : 0;
        const bossGuardCorridorOverwhelmed = Boolean(
          !intel?.routVictoryOnly &&
            bossU &&
            bossU.mode <= 1 &&
            bs.enemies.length >= 16 &&
            ((bs.enemies.length >= bs.ours.length * 2 && totalExitBlockers >= 8) ||
              (bs.enemies.length >= bs.ours.length * 1.8 && totalExitBlockers >= 10)) &&
            bossExitMp < vipCurExitMp,
        );
        const bossEmergencyKillPivot = Boolean(
          bossGuardCorridorOverwhelmed ||
            (!intel?.routVictoryOnly &&
              bossU &&
              bossU.mode <= 1 &&
              bs.ours.length <= 6 &&
              bs.enemies.length >= bs.ours.length * 2.5 &&
              contestedExitFoes >= 6 &&
              bs.ours.some((u) => manhattan(u.x, u.y, bossU.x, bossU.y) <= 10)),
        );
        if (pureTurnsToExit > remTurns || bossBlockingExitLate || bossEmergencyKillPivot) {
          exitUnreachable = true;
          exitDeadlineUrgent = false;
          if (exitPrimary || bossEmergencyKillPivot) {
            exitClockNote = bossEmergencyKillPivot
              ? `EXIT CORRIDOR BLOCKED (${Math.max(contestedExitFoes, totalExitBlockers)} foes + charging boss) -> PIVOT TO BOSS KILL!`
              : bossBlockingExitLate
                ? `EXIT CORRIDOR BLOCKED BY BOSS WITH <=${remTurns}T LEFT -> PIVOT IMMEDIATELY TO BOSS KILL!`
                : `EXIT MATHEMATICALLY UNREACHABLE (VIP needs >=${pureTurnsToExit} turns, only ${remTurns} left) -> PIVOT IMMEDIATELY TO BOSS KILL / COMBAT VICTORY!`;
            if (activeDirective && activeDirective.winMethod === 'exit') {
              if (!intel?.routVictoryOnly && bossSlot !== NONE) {
                activeDirective = {
                  ...activeDirective,
                  phase: 'CLOSEOUT',
                  winMethod: 'boss',
                  focusTargets: [bossSlot, ...bs.enemies.map((e) => e.slot).filter((s) => s !== bossSlot)],
                  keepAliveSlots: [],
                  forbidEarlyEnd: false,
                  allowAmbush: true,
                  summary: bossEmergencyKillPivot
                    ? `Auto-Pivot: Exit blocked (${Math.max(contestedExitFoes, totalExitBlockers)} foes, ${bs.ours.length}v${bs.enemies.length}) -> kill charging boss s${bossSlot} to WIN!`
                    : bossBlockingExitLate
                      ? `Auto-Pivot: Boss blocking exit (${remTurns}t left) -> kill boss s${bossSlot} to WIN!`
                      : `Auto-Pivot: Exit unreachable (${pureTurnsToExit}t > ${remTurns}t left) -> kill boss s${bossSlot} to WIN!`,
                };
                directiveQueue = [];
              } else if (intel?.routVictoryOnly) {
                activeDirective = {
                  ...activeDirective,
                  phase: 'CLOSEOUT',
                  winMethod: 'rout',
                  focusTargets: bs.enemies.map((e) => e.slot),
                  keepAliveSlots: [],
                  forbidEarlyEnd: false,
                  allowAmbush: true,
                  summary: `Auto-Pivot: Exit unreachable (${pureTurnsToExit}t > ${remTurns}t left) -> rout remaining ${bs.enemies.length} foe(s) to WIN!`,
                };
                directiveQueue = [];
              }
            }
          }
        } else {
          const outnumberedExitFallback =
            !exitPrimary &&
            bs.enemies.length >= 4 &&
            (bs.enemies.length >= bs.ours.length + 4 || bs.ours.length <= 3) &&
            remTurns <= minTurnsToExit + 3;
          if (exitPrimary || outnumberedExitFallback) {
            exitClockNote = `VIP terrain-adjusted MP to exit = ${vipCurExitMp < 1e8 ? vipCurExitMp : '?'} MP (mov=${vmp}/t -> ~${pureTurnsToExit} pure / ${minTurnsToExit} safe turns needed, remTurns=${remTurns}).`;
            if ((exitPrimary && remTurns <= minTurnsToExit + 1) || outnumberedExitFallback) {
              exitDeadlineUrgent = true;
              exitClockNote += ' *** CRITICAL EXIT CLOCK: VIP MUST ADVANCE TOWARD EXIT EVERY TURN NOW OR YOU WILL TIMEOUT! ***';
            }
          }
        }
      }
    } else if (remTurns <= 4) {
      exitClockNote = `*** CRITICAL CLOCK: ONLY ${remTurns} TURNS LEFT — FINISH THE BATTLE NOW! ***`;
    }

    const duelClockNow = activeDirective ? computeDuelClock(ai, activeDirective, remTurns) : null;
    const duelClockUrgentNow = Boolean(duelClockNow && (duelClockNow.shouldEnterCloseout || duelClockNow.urgent));
    if (duelClockNow && duelClockNow.curMp < 0x3fffffff) {
      const dNote = `Duelist s${duelClockNow.actorSlot} terrain-MP to s${duelClockNow.targetSlot} = ${duelClockNow.curMp} MP (mov=${duelClockNow.mov}/t -> ~${duelClockNow.pureTurns} pure / ${duelClockNow.safeTurns} safe turns needed, remTurns=${remTurns}).`;
      exitClockNote = exitClockNote ? `${exitClockNote} ${dNote}` : dNote;
      if (duelClockUrgentNow) {
        exitClockNote += ' *** CRITICAL DUEL CLOCK: DUELIST MUST ADVANCE TOWARD DUEL TARGET EVERY TURN NOW OR YOU WILL TIMEOUT! ***';
      }
    }

    // Option B Turn Classification & Phase-2 Engine AUTO-FARM Fast-Path:
    const activeNonHoldFoes = bs.enemies.filter((e) => {
      const eu = ai.units[e.slot];
      return eu && eu.mode !== AiMode.Hold;
    });
    const ambsAll = intel?.ambushes ?? [];
    const upcomingRein = ambsAll.some(
      (a) => a.kind === 'turn' && a.spawnCount > 0 && a.turn >= bs.turn + 1 && a.turn <= bs.turn + 2,
    );
    const nearUntriggeredAmbush = ambsAll.some((a, idx) => {
      if (a.kind !== 'area' || triggeredAmbushes.has(idx)) return false;
      return bs.ours.some((u) => {
        const dx = u.x < a.x1 ? a.x1 - u.x : u.x > a.x2 ? u.x - a.x2 : 0;
        const dy = u.y < a.y1 ? a.y1 - u.y : u.y > a.y2 ? u.y - a.y2 : 0;
        return dx + dy <= 3;
      });
    });
    const hasUncollectedTreasure = (intel?.treasures ?? []).some((tr) => !visitedTreasures.has(`${tr.x1},${tr.y1}`));
    const isCrisisTurn =
      rustVer.vipDeaths > 0 ||
      rustVer.totalAllyDeaths > 0 ||
      rustVer.vipWorstHpPct < 55 ||
      exitDeadlineUrgent ||
      duelClockUrgentNow ||
      remTurns <= 3 ||
      upcomingRein ||
      nearUntriggeredAmbush;
    const isSimpleFarmTurn =
      !isCrisisTurn &&
      activeNonHoldFoes.length <= 1 &&
      bs.enemies.length <= 2 &&
      rustVer.vipWorstHpPct >= 65 &&
      !rustVer.npcBossStealRisk;

    // Tier 0 (Option B): 1ms 5-Seed-Verified Phase-2 Recovery-Tile Sandbag AUTO-FARM Fast-Path!
    // Only use Tier 0 for pure-melee squads; when Band/Supply/casters are present, delegate to solveDirectiveTurn (FARM-BATTERY + 5T rollout)!
    const hasFarmBatteryUnits = activeSlots.some((s) => {
      const au = ai.units[s];
      const ao = ai.officers[au.officer];
      if (!ao || ao.level >= 99 || (ao.intel === 94 && ao.level >= 98)) return false;
      return ao.cls === CLASS_BAND || ao.cls === CLASS_SUPPLY || (maxMp(ao) > 0 && au.mp >= 4);
    });
    if (
      adaptive &&
      isSimpleFarmTurn &&
      !hasFarmBatteryUnits &&
      remTurns >= 5 &&
      !hasUncollectedTreasure &&
      !exitDeadlineUrgent &&
      !duelClockUrgentNow &&
      activeDirective?.phase !== 'CLOSEOUT'
    ) {
      const sb =
        activeNonHoldFoes.length === 1
          ? activeNonHoldFoes[0]
          : exitBonus > combatBonus && bs.enemies.length === 1
            ? bs.enemies[0]
            : null;
      if (sb && onRecoveryTerrain(ai, sb.x, sb.y)) {
        const sbUnit = ai.units[sb.slot];
        const sbOff = ai.officers[sbUnit.officer];
        const sbMax = maxHp(sbOff);
        const sbRetreatHp = Math.trunc(sbMax / 5) * 2;
        const sbDef = defencePower(sbOff, sbUnit.morale, ai.items);
        const sbTerr = terrainAt(ai, sbUnit.x, sbUnit.y);
        const sbZeroCnt = CLASS_ATTACK_TYPE[sbOff.cls] !== 0 || sbOff.cls === CLASS_BAND || sbOff.cls === CLASS_SUPPLY || sbOff.cls === 17;
        const prioOrder = new Map<number, number>();
        (planOpts.priorityOfficers ?? []).forEach((oid, idx) => {
          if (!prioOrder.has(oid)) prioOrder.set(oid, idx);
        });
        const sortedSlots = [...activeSlots].sort((sa, sbS) => {
          const ua = bs.ours.find((x) => x.slot === sa);
          const ub = bs.ours.find((x) => x.slot === sbS);
          const aMax = !ua || ua.level >= 99 || (ua.intel === 94 && ua.level >= 98) ? 1 : 0;
          const bMax = !ub || ub.level >= 99 || (ub.intel === 94 && ub.level >= 98) ? 1 : 0;
          if (aMax !== bMax) return aMax - bMax;
          const ra = ua ? (prioOrder.get(ua.officer) ?? 999) : 999;
          const rb = ub ? (prioOrder.get(ub.officer) ?? 999) : 999;
          if (ra !== rb) return ra - rb;
          const la = (ua?.level ?? 0) * 100 + (ua?.exp ?? 0);
          const lb = (ub?.level ?? 0) * 100 + (ub?.exp ?? 0);
          return lb - la || sa - sbS;
        });

        let sbHpLeft = sbOff.hp;
        const usedDest = new Set<number>();
        const farmChosen: DirectAction[] = [];
        const pokeNotes: string[] = [];

        for (const slot of sortedSlots) {
          const u = ai.units[slot];
          const o = ai.officers[u.officer];
          const uMax = maxHp(o);
          const list = menus.get(slot) ?? [];
          const safeEntry = (m: MenuEntry) => {
            const dk = m.action.destY * ai.width + m.action.destX;
            if (usedDest.has(dk)) return false;
            if (m.action.destX === sbUnit.x && m.action.destY === sbUnit.y) return false;
            if (
              m.tags.includes('TRIGGERS-ENDING-DUEL!') ||
              m.tags.includes('ENDS-BATTLE-INSTANTLY-DUEL!') ||
              m.tags.includes('BOSS-KILL-LOSES-EXIT-BONUS!') ||
              m.tags.includes('TRIGGERS-EXIT!') ||
              m.tags.includes('AMBUSH!') ||
              m.tags.includes('LETHAL-RISK!')
            ) {
              return false;
            }
            return true;
          };

          let picked: DirectAction | null = null;
          // 1) Injured ally -> heal for free on ANOTHER recovery tile if available (and still within duel closeout clock!)
          if (o.hp < uMax * 0.72) {
            const recHeal = list.find((m) => {
              if (!safeEntry(m) || m.action.kind !== DirectKind.Wait) return false;
              if (!m.tags.includes('REC+200HP') && !onRecoveryTerrain(ai, m.action.destX, m.action.destY)) return false;
              if (duelClockNow && slot === duelClockNow.actorSlot && duelClockNow.curMp < 0x3fffffff) {
                const d = duelClockNow.distMap[m.action.destY * ai.width + m.action.destX];
                if (d >= 0x3fffffff) return false;
                const pure = d === 0 ? 1 : Math.ceil(d / duelClockNow.mov);
                const safe = d === 0 ? 1 : pure + Math.min(2, Math.floor(d / Math.max(6, duelClockNow.mov * 2)));
                if (safe + 1 > remTurns - 1) return false;
              }
              return true;
            });
            if (recHeal) picked = recHeal.action;
          }

          // 2) Safe non-lethal SANDBAG-POKE (never kills sandbag, prioritizes lowest-level ally!)
          if (!picked && sbHpLeft > Math.max(40, Math.trunc(sbMax * 0.12))) {
            let bestPoke: { act: DirectAction; dmg: number; exp: number; sc: number } | null = null;
            for (const m of list) {
              if (!safeEntry(m) || m.action.kind !== DirectKind.Attack || m.action.target !== sb.slot) continue;
              if (m.tags.includes('KILLS-SANDBAG!') || m.tags.includes('KILLS')) continue;
              const dmg = physicalDamage({
                attack: attackPower(o, u.morale, ai.items),
                defence: sbDef,
                attackerClass: o.cls,
                defenderClass: sbOff.cls,
                defenderTerrain: sbTerr,
                defenderHp: sbHpLeft,
                counter: false,
              });
              if (dmg >= sbHpLeft - 18) continue;
              const atkType = CLASS_ATTACK_TYPE[o.cls];
              const canCnt = !sbZeroCnt && !(sbUnit.flags & UnitFlag.Confused) && (atkType === 0 || atkType === 2 || atkType === 5);
              const cnt = canCnt
                ? physicalDamage({
                    attack: attackPower(sbOff, sbUnit.morale, ai.items),
                    defence: defencePower(o, u.morale, ai.items),
                    attackerClass: sbOff.cls,
                    defenderClass: o.cls,
                    defenderTerrain: terrainAt(ai, m.action.destX, m.action.destY),
                    defenderHp: o.hp,
                    counter: true,
                  })
                : 0;
              if (o.hp - cnt < uMax * 0.55) continue;
              const exp = combatExp(true, o.level, sbOff.level, false, sb.slot);
              if (exp < 6 && sbHpLeft <= sbRetreatHp) continue;
              const sc = exp * 30 - cnt * 2 + (onRecoveryTerrain(ai, m.action.destX, m.action.destY) ? 80 : 0);
              if (!bestPoke || sc > bestPoke.sc) bestPoke = { act: m.action, dmg, exp, sc };
            }
            if (bestPoke) {
              picked = bestPoke.act;
              sbHpLeft -= bestPoke.dmg;
              pokeNotes.push(`s${slot} poke -${bestPoke.dmg}(+${bestPoke.exp}EXP)`);
            }
          }

          // 3) Free MP support/heal tactic (+8..+12 EXP, never spends gold/beans!)
          if (!picked) {
            const freeSup = list.find(
              (m) => safeEntry(m) && m.action.kind === DirectKind.Tactic && m.action.id >= 21,
            );
            if (freeSup) {
              picked = freeSup.action;
              pokeNotes.push(`s${slot} ${freeSup.action.text}`);
            }
          }

          // 4) Safe staging/waiting near sandbag (or stay put) without evicting sandbag
          if (!picked) {
            const stay = list.find((m) => safeEntry(m) && m.action.kind === DirectKind.Wait && m.action.destX === u.x && m.action.destY === u.y);
            const fallbackWait =
              stay ??
              list.find((m) => safeEntry(m) && m.action.kind === DirectKind.Wait);
            picked = fallbackWait?.action ?? {
              slot,
              destX: u.x,
              destY: u.y,
              kind: DirectKind.Wait,
              id: 0,
              target: NONE,
              text: '현위치 대기',
            };
          }
          usedDest.add(picked.destY * ai.width + picked.destX);
          farmChosen.push(picked);
        }

        const orderedFarm = autoOrderActions(ai, farmChosen);
        const afVer = verifyTurnWithWasm(
          bs,
          ai,
          mapTerrain,
          orderedFarm,
          intel,
          exitCoords,
          exitBonus,
          combatBonus,
          anyAllyExit,
          triggeredAmbushes,
          bossSlot,
          vipSlot,
          planOpts,
        );
        // Hard +250 HP recovery-tile wakeup check: if sandbag can heal >40% MaxHP on enemy phase, NO wounded ally may sit in lethal range!
        const sbCanWake = sbHpLeft + 250 > sbRetreatHp;
        let sbWakeDanger = false;
        if (sbCanWake) {
          const sbMov = movePoints(sbOff, ai.items);
          const sbRng = CLASS_ATTACK_TYPE[sbOff.cls] === 1 ? 2 : 1;
          const sbAtk = attackPower(sbOff, Math.min(100, sbUnit.morale + 15), ai.items);
          for (const act of orderedFarm) {
            const au = ai.units[act.slot];
            const ao = ai.officers[au.officer];
            if (manhattan(act.destX, act.destY, sbUnit.x, sbUnit.y) <= sbMov + sbRng) {
              const incDmg = physicalDamage({
                attack: sbAtk,
                defence: defencePower(ao, au.morale, ai.items),
                attackerClass: sbOff.cls,
                defenderClass: ao.cls,
                defenderTerrain: terrainAt(ai, act.destX, act.destY),
                defenderHp: ao.hp,
                counter: false,
              });
              if (ao.hp <= incDmg + 45) {
                sbWakeDanger = true;
                break;
              }
            }
          }
        }
        if (
          !sbWakeDanger &&
          afVer.valid &&
          afVer.vipDeaths === 0 &&
          afVer.totalAllyDeaths === 0 &&
          afVer.vipWorstHpPct >= 55 &&
          !afVer.bossKilledInSim &&
          !afVer.triggeredEndingDuel &&
          !afVer.triggeredExit &&
          !afVer.triggeredAmbush &&
          !afVer.npcBossStealRisk &&
          afVer.killsAvg === 0 &&
          (afVer.expAvg >= 4 || sbOff.hp < sbMax * 0.48)
        ) {
          mpcQueue = [];
          const reason = `Auto-Farm Phase 2 on ${sb.name}@(${sbUnit.x},${sbUnit.y}) [HP ${sbOff.hp}/${sbMax} -> ~${sbHpLeft}]: ${pokeNotes.join(', ') || 'letting sandbag regenerate +150..250 HP on recovery tile'}`;
          const outcomeStr = `expAvg=+${afVer.expAvg}, kills=0, vipMin=${afVer.vipWorstHpPct}%, dead=0/5`;
          const actsStr = orderedFarm.map((a) => `s${a.slot}@(${a.destX},${a.destY}):${a.text}`);
          tierCounts['AUTO-FARM'] = (tierCounts['AUTO-FARM'] ?? 0) + 1;
          journal.push({ turn: bs.turn + 1, source: 'LLM', reasoning: reason, actions: actsStr.join('; '), outcome: outcomeStr });
          if (journal.length > 10) journal.shift();
          cache?.set(turnKey, { actions: orderedFarm, source: 'LLM', reasoning: reason, outcome: outcomeStr, tier: 'AUTO-FARM' });
          const elapsedMs = Date.now() - t0;
          onEvent?.({
            type: 'turn_done',
            battleName,
            turn: bs.turn + 1,
            turnLimit: bs.turnLimit,
            tier: 'AUTO-FARM',
            source: 'LLM',
            reasoning: reason,
            actions: actsStr,
            outcome: outcomeStr,
            ms: elapsedMs,
          });
          return { actions: orderedFarm, source: 'LLM', reasoning: reason, ms: elapsedMs, fromCache: false, tier: 'AUTO-FARM' };
        }
      }
    }

    // Tier 0B (Option A — Hierarchical Strategic Directive + 50ms Exact Deterministic Tactical Solver!):
    // Executes the LLM General's structured StrategicDirective via exact multi-unit kill-funneling,
    // terrain-BFS navigation, recovery-tile shuttles, and 5-seed Rust WASM tournament in ~20-50ms (0 API calls!).
    // Wakes up the LLM ONLY on genuine strategic events: phase exhaustion, surprise reinforcement/ambush,
    // ally lost, oscillation stall, or tactical solver stuck with no 0-death directive-compliant plan!
    let directiveWakeupReason = '';
    let solverFallback: {
      actions: DirectAction[];
      ver: VerifySummary;
      candidateName: string;
      rollout?: FiveTurnRolloutMetrics;
      beatsRustRollout?: boolean;
      worseThanRustRollout?: boolean;
    } | null = null;
    const curPosHash = bs.ours.map((u) => `${u.slot}:${u.x},${u.y}`).join('|') + '#' + bs.enemies.map((e) => `${e.slot}:${e.x},${e.y}`).join('|');
    if (adaptive && activeDirective) {
      const surpriseSpawn = bs.enemies.length > lastEnemyCount;
      const allyLost = bs.ours.length < lastAllyCount;
      const sbActiveOnRec =
        activeDirective.phase === 'FARM_CLOCK' &&
        activeDirective.sandbagSlot !== null &&
        ai.units[activeDirective.sandbagSlot]?.status === Status.Field &&
        onRecoveryTerrain(ai, ai.units[activeDirective.sandbagSlot].x, ai.units[activeDirective.sandbagSlot].y);
      // Detect stall even during FARM_CLOCK if sandbag is NOT actively healing on a recovery tile (e.g. blocked or stuck!),
      // OR 4+ consecutive 0-EXP turns during CLEAR_THREATS with no injured ally healing on a recovery tile!
      const allyHealingOnRec = bs.ours.some((u) => u.troops < u.maxTroops * 0.85 && onRecoveryTerrain(ai, u.x, u.y));
      const isOscillating =
        !sbActiveOnRec &&
        recentPosHashes.length >= 2 &&
        recentPosHashes.slice(-3).includes(curPosHash);
      const isZeroExpStall =
        !sbActiveOnRec &&
        !allyHealingOnRec &&
        activeDirective.phase === 'CLEAR_THREATS' &&
        recentPosHashes.length >= 4;

      const trans = evaluateDirectiveTransition(
        activeDirective,
        directiveQueue,
        bs,
        ai,
        intel,
        bossSlot,
        exitBonus,
        combatBonus,
        exitDeadlineUrgent,
        exitUnreachable,
      );
      activeDirective = trans.directive;
      directiveQueue = trans.remainingQueue;
      if (trans.autoAdvancedNote && verbose) {
        console.log(`    [DIRECTIVE AUTO T${bs.turn + 1}] ${trans.autoAdvancedNote}`);
      }

      const canCallLlmNow = Boolean(apiKey) && Date.now() >= rateLimitedUntil;
      if (canCallLlmNow && surpriseSpawn) {
        directiveWakeupReason = `new enemy wave/ambush spawned (${lastEnemyCount} -> ${bs.enemies.length} foes)`;
      } else if (canCallLlmNow && allyLost) {
        directiveWakeupReason = `ally count dropped (${lastAllyCount} -> ${bs.ours.length})`;
      } else if (canCallLlmNow && upcomingRein) {
        directiveWakeupReason = `enemy reinforcement arriving next turn`;
      } else if (canCallLlmNow && (isOscillating || isZeroExpStall)) {
        directiveWakeupReason = isOscillating ? `position oscillation stall detected` : `4 consecutive 0-EXP stall turns in CLEAR_THREATS`;
        recentPosHashes = [];
      } else if (canCallLlmNow && trans.needsLlmRefresh) {
        directiveWakeupReason = trans.needsLlmRefresh;
      } else {
        // When LLM API is unavailable (solver-only or rate-limited), NEVER skip the 50ms tactical solver + 5-turn rollout;
        // instead, reconcile stale/new-wave directive fields locally so RUST-DIR-SEARCH / PHALANX / EVADE-HEAL stay 100% active!
        let directiveLocallyRepaired = false;
        if (!canCallLlmNow) {
          if (isOscillating || isZeroExpStall) recentPosHashes = [];
          const keepSetLoc = new Set<number>(activeDirective.keepAliveSlots);
          const aliveNonKeep = bs.enemies.map((e) => e.slot).filter((s) => !keepSetLoc.has(s));
          if (
            trans.needsLlmRefresh &&
            activeDirective.phase !== 'CLOSEOUT' &&
            activeDirective.phase !== 'FARM_CLOCK' &&
            aliveNonKeep.length > 0 &&
            activeDirective.focusTargets.length === 0
          ) {
            activeDirective = {
              ...activeDirective,
              phase: 'CLEAR_THREATS',
              sandbagSlot:
                activeDirective.sandbagSlot !== null && ai.units[activeDirective.sandbagSlot]?.status === Status.Field
                  ? activeDirective.sandbagSlot
                  : null,
              focusTargets: aliveNonKeep,
            };
            directiveLocallyRepaired = true;
          } else if (
            (surpriseSpawn || allyLost) &&
            activeDirective.phase === 'CLEAR_THREATS' &&
            aliveNonKeep.length > 0
          ) {
            const curFocus = new Set<number>(activeDirective.focusTargets);
            const missingFoes = aliveNonKeep.filter((s) => !curFocus.has(s));
            if (missingFoes.length > 0) {
              activeDirective = {
                ...activeDirective,
                focusTargets: [...activeDirective.focusTargets, ...missingFoes],
              };
              directiveLocallyRepaired = true;
            }
          }
        }
        // Re-build unvisited treasure coordinates for the solver
        const unvisitedTreasures: [number, number][] = [];
        for (const tr of intel?.treasures ?? []) {
          if (!visitedTreasures.has(`${tr.x1},${tr.y1}`)) {
            unvisitedTreasures.push([tr.x1, tr.y1]);
          }
        }
        // Refresh menus if auto-transition or local repair changed focusTargets or reserved sandbag tile
        const solverMenus = trans.autoAdvancedNote || directiveLocallyRepaired
          ? buildUnitActionMenus(
              ai,
              bs,
              intel,
              exitCoords,
              exitBonus,
              combatBonus,
              triggeredAmbushes,
              bossSlot,
              vipSlot,
              rustPlan.actions,
              activeDirective,
            )
          : menus;

        // Precompute sandbag recovery distance map once for 2-Ply lookahead (~0.15ms!)
        const dirRef = activeDirective;
        const sbSlot2 = dirRef.sandbagSlot;
        const sbUnitBefore = sbSlot2 !== null && ai.units[sbSlot2]?.status === Status.Field ? ai.units[sbSlot2] : null;
        const sbRecGoals2: [number, number][] =
          dirRef.sandbagRecTile ? [dirRef.sandbagRecTile] : findOpenRecoveryTiles(ai, null, false);
        const sbDistMap2 =
          sbUnitBefore && sbRecGoals2.length > 0
            ? computeTerrainBfsDist(ai, sbRecGoals2, ai.officers[sbUnitBefore.officer].cls)
            : null;
        const sbDistBefore =
          sbUnitBefore && sbDistMap2
            ? Math.min(999, sbDistMap2[sbUnitBefore.y * ai.width + sbUnitBefore.x])
            : 999;

        const bossBefore = bossSlot !== NONE && ai.units[bossSlot]?.status === Status.Field ? ai.units[bossSlot] : null;
        const bossAtWaypoint = Boolean(
          bossBefore &&
            bossBefore.mode === AiMode.MoveTo &&
            bossBefore.target === NONE &&
            bossBefore.x === bossBefore.tx &&
            bossBefore.y === bossBefore.ty,
        );
        const bossWasPassive = Boolean(
          bossBefore && (bossBefore.mode === AiMode.Hold || bossBefore.mode === AiMode.Wait || bossAtWaypoint),
        );
        const topPrioAlly = dirRef.killPrioritySlots[0];
        const protectedBefore = new Set<number>(dirRef.keepAliveSlots);
        if (sbSlot2 !== null) protectedBefore.add(sbSlot2);
        if (bossSlot !== NONE && !intel?.routVictoryOnly && (dirRef.winMethod === 'exit' || dirRef.forbidEarlyEnd)) {
          protectedBefore.add(bossSlot);
        }

        const names2 = unitNameMap(bs);
        const eval2PlyFn = (acts: readonly DirectAction[]): TwoPlyMetrics | null => {
          const sim = cloneSimState(ai, 424242);
          for (const a of acts) {
            const u = sim.units[a.slot];
            if (!u || u.status !== Status.Field || (u.flags & UnitFlag.Acted)) continue;
            executeDirectUnit(sim, sim, a, (ls) => {
              if (sim.units[ls]) sim.units[ls].status = Status.Empty;
              rebuildUnitMap(sim);
            });
            u.flags |= UnitFlag.Acted;
          }
          const simRes = simulateEnemyPhase(sim, names2);

          let sandbagDistAfter = sbDistBefore;
          let sandbagOnRecAfter = false;
          let sandbagMoved = false;
          if (sbSlot2 !== null && sbUnitBefore && sim.units[sbSlot2]?.status === Status.Field) {
            const su = sim.units[sbSlot2];
            sandbagOnRecAfter = onRecoveryTerrain(sim, su.x, su.y);
            sandbagMoved = su.x !== sbUnitBefore.x || su.y !== sbUnitBefore.y;
            if (sbDistMap2) sandbagDistAfter = Math.min(999, sbDistMap2[su.y * sim.width + su.x]);
          }

          let wokeProtectedBoss = false;
          if (bossBefore && bossWasPassive && protectedBefore.has(bossSlot) && sim.units[bossSlot]?.status === Status.Field) {
            const buAfter = sim.units[bossSlot];
            if (
              simRes.wokeSlots.includes(bossSlot) ||
              buAfter.x !== bossBefore.x ||
              buAfter.y !== bossBefore.y ||
              buAfter.mode === AiMode.AttackNearest ||
              (!bossAtWaypoint && buAfter.mode === AiMode.MoveTo)
            ) {
              wokeProtectedBoss = true;
            }
          }

          let nextTurnSetupKills = 0;
          if (topPrioAlly !== undefined && sim.units[topPrioAlly]?.status === Status.Field) {
            const pu = sim.units[topPrioAlly];
            const po = sim.officers[pu.officer];
            const pReach = movePoints(po, sim.items) + (CLASS_ATTACK_TYPE[po.cls] === 1 ? 2 : 1);
            for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
              if (protectedBefore.has(s)) continue;
              const eu = sim.units[s];
              if (!eu || eu.status !== Status.Field) continue;
              const eo = sim.officers[eu.officer];
              if (eo.hp > 0 && eo.hp <= 220 && manhattan(pu.x, pu.y, eu.x, eu.y) <= pReach) {
                nextTurnSetupKills++;
              }
            }
          }

          let nextTurnAllyTrapped = 0;
          let nextTurnVipTrapped = false;
          for (const our of bs.ours) {
            const au = sim.units[our.slot];
            if (!au || au.status !== Status.Field) continue;
            const ao = sim.officers[au.officer];
            if (ao.hp <= 0) continue;
            let inc = 0;
            for (let es = PLAYER_SLOTS; es < UNIT_SLOTS; es++) {
              const eu = sim.units[es];
              if (!eu || eu.status !== Status.Field || (eu.flags & UnitFlag.Confused)) continue;
              const eo = sim.officers[eu.officer];
              const er = eu.mode === AiMode.Hold ? (CLASS_ATTACK_TYPE[eo.cls] === 1 ? 2 : 1) : movePoints(eo, sim.items) + (CLASS_ATTACK_TYPE[eo.cls] === 1 ? 2 : 1);
              if (manhattan(au.x, au.y, eu.x, eu.y) <= er) {
                inc += physicalDamage({
                  attack: attackPower(eo, eu.morale, sim.items),
                  defence: defencePower(ao, au.morale, sim.items),
                  attackerClass: eo.cls,
                  defenderClass: ao.cls,
                  defenderTerrain: terrainAt(sim, au.x, au.y),
                  defenderHp: ao.hp,
                  counter: false,
                });
              }
            }
            if (inc >= ao.hp && !onRecoveryTerrain(sim, au.x, au.y)) {
              if (our.slot === vipSlot) nextTurnVipTrapped = true;
              else nextTurnAllyTrapped++;
            }
          }

          return {
            sandbagDistBefore: sbDistBefore,
            sandbagDistAfter,
            sandbagOnRecAfter,
            sandbagMoved,
            wokeProtectedBoss,
            nextTurnSetupKills,
            nextTurnAllyTrapped,
            nextTurnVipTrapped,
          };
        };

        // Architecture B: Inject LLM StrategicDirective directly into Rust WASM Coordinate Ascent + 50-turn playouts (magic 0x564C)!
        const dirPlanOpts: DirectPlanOptions = { ...planOpts, directive: activeDirective };
        const dirRustPlan = planDirectTurnWasm(bs, mapTerrain, dirPlanOpts);

        const solveRes = solveDirectiveTurn({
          bs,
          ai,
          menus: solverMenus,
          activeSlots,
          directive: activeDirective,
          intel,
          rustActions: rustPlan.actions,
          rustWinPct: rustPlan.winPct,
          rustDirectiveActions: dirRustPlan?.actions,
          rustDirectiveWinPct: dirRustPlan?.winPct,
          bossSlot,
          vipSlot,
          exitCoords,
          exitBonus,
          combatBonus,
          exitDeadlineUrgent,
          unvisitedTreasures,
          priorityOfficers: planOpts.priorityOfficers,
          officerExpWeights: planOpts.officerExpWeights,
          probeRotationOutcome: (acts) => {
            const st = parityStepWasm(bs, mapTerrain, acts, VERIFY_SEEDS[0], planOpts, false);
            if (!st) return null;
            let cleanZombies = 0;
            for (let s = PLAYER_SLOTS; s < UNIT_SLOTS; s++) {
              const u = st.units[s];
              if (u && u.status === Status.Field && u.morale === 0 && (u.flags & UnitFlag.Confused) === 0) {
                cleanZombies++;
              }
            }
            return { cleanZombies, weatherIsRain: false };
          },
          autoOrder: autoOrderActions,
          computeExitMp: (aiState, fromX, fromY, cls, exits) => {
            const mpMap = computeExitMpCost(aiState, CLASS_MOVE_TYPE[cls] ?? 0, exits);
            const d = mpMap[fromY * aiState.width + fromX];
            return d >= 1e8 ? 999 : d;
          },
          eval2PlyFn,
          evalRolloutBatchFn: (cands, modeHint) =>
            evalCandidatesRolloutWasm(bs, mapTerrain, cands, dirPlanOpts, 5, 2, modeHint),
          verifyFn: (acts) =>
            verifyTurnWithWasm(
              bs,
              ai,
              mapTerrain,
              acts,
              intel,
              exitCoords,
              exitBonus,
              combatBonus,
              anyAllyExit,
              triggeredAmbushes,
              bossSlot,
              vipSlot,
              planOpts,
              true, // 1-seed fast pre-cut on deaths, full 5-seed verify on survivors!
            ),
        });

        if (solveRes.solved && solveRes.ver) {
          lastEnemyCount = bs.enemies.length;
          lastAllyCount = bs.ours.length;
          if (solveRes.ver.expAvg === 0) {
            recentPosHashes.push(curPosHash);
            if (recentPosHashes.length > 5) recentPosHashes.shift();
          } else {
            recentPosHashes = [];
          }
          const outcomeStr = `expAvg=+${solveRes.ver.expAvg}, kills=${solveRes.ver.killsAvg}, vipMin=${solveRes.ver.vipWorstHpPct}%, dead=0/5 (${solveRes.evalCount}c/${solveRes.ms}ms)`;
          const actsStr = solveRes.actions.map((a) => `s${a.slot}@(${a.destX},${a.destY}):${a.text}`);
          tierCounts['TACTICAL-50MS'] = (tierCounts['TACTICAL-50MS'] ?? 0) + 1;
          journal.push({
            turn: bs.turn + 1,
            source: 'LLM',
            reasoning: solveRes.reasoning,
            actions: actsStr.join('; '),
            outcome: outcomeStr,
          });
          if (journal.length > 10) journal.shift();
          cache?.set(turnKey, {
            actions: solveRes.actions,
            source: 'LLM',
            reasoning: solveRes.reasoning,
            outcome: outcomeStr,
            tier: 'TACTICAL-50MS',
          });
          const elapsedMs = Date.now() - t0;
          onEvent?.({
            type: 'turn_done',
            battleName,
            turn: bs.turn + 1,
            turnLimit: bs.turnLimit,
            tier: 'TACTICAL-50MS',
            source: 'LLM',
            reasoning: solveRes.reasoning,
            actions: actsStr,
            outcome: outcomeStr,
            ms: elapsedMs,
          });
          return {
            actions: solveRes.actions,
            source: 'LLM',
            reasoning: solveRes.reasoning,
            ms: elapsedMs,
            fromCache: false,
            tier: 'TACTICAL-50MS',
          };
        } else {
          directiveWakeupReason = solveRes.stuckReason ?? 'local 50ms tactical solver found no 0-death directive move';
          if (solveRes.bestSurvivalFallback) {
            solverFallback = {
              actions: solveRes.bestSurvivalFallback.actions,
              ver: solveRes.bestSurvivalFallback.ver,
              candidateName: solveRes.bestSurvivalFallback.candidateName,
              rollout: solveRes.bestSurvivalFallback.rollout,
              beatsRustRollout: solveRes.bestSurvivalFallback.beatsRustRollout,
              worseThanRustRollout: solveRes.bestSurvivalFallback.worseThanRustRollout,
            };
          }
        }
      }

      if (directiveWakeupReason && verbose) {
        console.log(`    [DIRECTIVE WAKEUP T${bs.turn + 1}] ${directiveWakeupReason}`);
      }
    }

    // Compute exact deterministic 3-turn enemy forecast + post-Rust-T1 preview (~1-2ms!)
    const lookahead3 = buildForwardLookahead(ai, bs, rustPlan.actions, 3);

    // Build prompt (compact on simple turns: omit 20-line ASCII map and trim long menus for ~2-5s latency!)
    const useCompact = adaptive && isSimpleFarmTurn;
    const promptMenuLines: string[] = [];
    for (const slot of activeSlots) {
      const u = bs.ours.find((x) => x.slot === slot);
      const rawList = menus.get(slot) ?? [];
      const list = useCompact ? rawList.slice(0, 8) : rawList;
      promptMenuLines.push(`--- Unit s${slot} (${u?.name ?? '?'}, HP:${u?.troops}/${u?.maxTroops}, pos:(${u?.x},${u?.y})) ---`);
      for (const item of list) {
        promptMenuLines.push(`  ${item.id}: ${item.desc}`);
      }
    }

    const activeDirText = activeDirective
      ? `ACTIVE STRATEGIC DIRECTIVE: ${JSON.stringify(activeDirective)}`
      : 'ACTIVE STRATEGIC DIRECTIVE: (None)';

    const turnPrompt = `BATTLE MASTER PLAN:
${masterPlanText || '(None)'}

${activeDirText}
${directiveWakeupReason ? `[EVENT-DRIVEN LLM WAKEUP REASON: ${directiveWakeupReason}]` : ''}

RECENT JOURNAL (EXP gained so far in battle: +${expSoFar}):
${journalText}

${useCompact ? brief.compactText : brief.text}
${exitClockNote ? '\n' + exitClockNote : ''}

${lookahead3}

RUST ENGINE BASELINE RECOMMENDATION (50-turn lookahead: ${rustPlan.summary}):
  Actions: ${rustPlan.actions.map((a) => `s${a.slot}@(${a.destX},${a.destY}):${a.text}`).join(' ; ')}
  5-Seed 1-Turn Sim: vipDeaths=${rustVer.vipDeaths}/5 (worstHp=${rustVer.vipWorstHpPct}%), allyDeaths=${rustVer.totalAllyDeaths}/5, expAvg=+${rustVer.expAvg}, killsAvg=${rustVer.killsAvg}, endEarly=${rustVer.bossKilledInSim || rustVer.triggeredEndingDuel || rustVer.triggeredExit}

LEGAL ACTION MENUS (STRICT: pick ONLY valid "action_id" strings listed below — NEVER invent custom coordinates!):
${promptMenuLines.join('\n')}

Choose the BEST turn execution order and valid "action_id" for EVERY active slot [${activeSlots.join(', ')}] AND issue an updated "directive" (and optional "phase_directives") so our 50ms Tactical Solver can autonomously execute the next turns cleanly with 0 deaths and maximum Lv.99 EXP!
CRITICAL: Every unit MUST end on a DISTINCT (x,y) coordinate — check the (x,y) of each chosen action_id so no two units collide!
Return strict JSON:
{
  "reasoning": "1-2 concise tactical sentences explaining this turn's play and updated directive",
  "use_rust_plan": false,
  "allow_early_end": false,
  "allow_ambush": false,
  "actions": [
    { "slot": <number>, "action_id": "<menu id e.g. s1_2>" }
  ],
  "directive": {
    "phase": "CLEAR_THREATS | HERD_SANDBAG | FARM_CLOCK | CLOSEOUT",
    "summary": "short tactical objective for the 50ms solver",
    "focus_targets": [<ordered enemy slots to kill now>],
    "keep_alive_slots": [<enemy slots NEVER to kill now>],
    "sandbag_slot": <enemy slot or null>,
    "sandbag_rec_tile": [<x>, <y>] or null,
    "kill_priority_slots": [<ordered ally slots for Lv.99 kill funneling>],
    "forbid_early_end": true,
    "allow_ambush": false,
    "collect_treasures": true,
    "save_consumables": true,
    "win_method": "exit | duel | boss | rout",
    "closeout_turn": <integer>,
    "duel_actor_slot": <ally slot or null>,
    "duel_target_slot": <enemy slot or null>,
    "advance_anchor": [<x>, <y>] or null
  }
}`;

    const messages: { role: 'user' | 'model'; text: string }[] = [{ role: 'user', text: turnPrompt }];

    const resolveLlmActions = (
      obj: Record<string, unknown>,
    ): {
      actions: DirectAction[];
      useRust: boolean;
      reasoning: string;
      allowEarlyEnd: boolean;
      allowAmbush: boolean;
      directive: StrategicDirective | null;
      phaseDirectives: StrategicDirective[];
    } => {
      const reasoning = typeof obj.reasoning === 'string' ? obj.reasoning.slice(0, 220) : '';
      const useRust = Boolean(obj.use_rust_plan);
      const allowEarlyEnd = Boolean(obj.allow_early_end);
      const allowAmbush = Boolean(obj.allow_ambush);
      const directive = obj.directive
        ? parseStrategicDirective(obj.directive, bs, ai, intel, bossSlot, vipSlot, exitBonus, combatBonus, planOpts.priorityOfficers)
        : null;
      const phaseDirectives: StrategicDirective[] = [];
      if (Array.isArray(obj.phase_directives)) {
        for (const item of obj.phase_directives) {
          const pd = parseStrategicDirective(item, bs, ai, intel, bossSlot, vipSlot, exitBonus, combatBonus, planOpts.priorityOfficers);
          if (pd) phaseDirectives.push(pd);
        }
      }
      if (useRust) {
        return { actions: rustPlan.actions, useRust: true, reasoning, allowEarlyEnd, allowAmbush, directive, phaseDirectives };
      }
      const rawList = Array.isArray(obj.actions) ? obj.actions : [];
      const chosen: DirectAction[] = [];
      const usedSlots = new Set<number>();
      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const slot = Number(rec.slot);
        if (!Number.isInteger(slot) || !menus.has(slot) || usedSlots.has(slot)) continue;
        const menu = menus.get(slot)!;
        if (typeof rec.action_id === 'string') {
          const found = menu.find((m) => m.id === rec.action_id);
          if (found) {
            chosen.push(found.action);
            usedSlots.add(slot);
            continue;
          }
        }
      }
      // Fill any omitted or invalid-id active slot with its safe Rust action or stay put (never hallucinated coords!)
      for (const slot of activeSlots) {
        if (usedSlots.has(slot)) continue;
        const ra = rustPlan.actions.find((a) => a.slot === slot);
        if (ra) {
          chosen.push(ra);
        } else {
          const u = ai.units[slot];
          chosen.push({ slot, destX: u.x, destY: u.y, kind: DirectKind.Wait, id: 0, target: NONE, text: '현위치 대기' });
        }
      }
      return { actions: autoOrderActions(ai, chosen), useRust: false, reasoning, allowEarlyEnd, allowAmbush, directive, phaseDirectives };
    };

    let bestActions: DirectAction[] | null = null;
    let bestReasoning = '';
    let bestSource: 'LLM' | 'LLM-RUST' | 'FALLBACK' = 'FALLBACK';
    let bestVer: VerifySummary | null = null;
    let bestDirective: StrategicDirective | null = null;
    let bestPhaseDirectives: StrategicDirective[] = [];
    let usedTier = adaptive ? 'WAKEUP-NEON-LOW' : `${turnModel}:${turnThinkingLevel}`;

    const skipApiLoop = !apiKey || Date.now() < rateLimitedUntil;
    for (let attempt = 0; !skipApiLoop && attempt <= maxRetries; attempt++) {
      let curModel = turnModel;
      let curThinking: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' = turnThinkingLevel;
      let curTier = `${turnModel}:${turnThinkingLevel}`;
      if (adaptive) {
        // Use strong plannerModel (gemini-4-neon LOW) directly on rare crisis/phase wakeups —
        // avoids wasting 12s on a weak helium call only to fail and retry with neon!
        if (attempt === 0) {
          if (isSimpleFarmTurn && !directiveWakeupReason && fastModel !== plannerModel) {
            curModel = fastModel;
            curThinking = 'MINIMAL';
            curTier = 'FAST-MIN';
          } else {
            curModel = plannerModel;
            curThinking = plannerThinkingLevel === 'HIGH' ? 'LOW' : plannerThinkingLevel;
            curTier = `WAKEUP-NEON-${curThinking}`;
          }
        } else {
          curModel = plannerModel;
          curThinking = 'LOW';
          curTier = 'RETRY→NEON-LOW';
        }
      }
      usedTier = curTier;
      onEvent?.({
        type: 'thinking_start',
        battleName,
        turn: bs.turn + 1,
        turnLimit: bs.turnLimit,
        model: curModel,
        thinkingLevel: curThinking,
        tier: curTier,
        attempt,
      });

      const res = await callGeminiJson(apiKey, curModel, SYSTEM_PROMPT, messages, curThinking);
      llmCalls++;
      totalLlmMs += res.ms;
      tierCounts[curTier] = (tierCounts[curTier] ?? 0) + 1;
      if (attempt > 0) llmRetries++;
      if (!res.json) {
        if (res.hardRateLimited) {
          rateLimitedUntil = Date.now() + 30_000;
        }
        onEvent?.({
          type: 'api_error',
          battleName,
          turn: bs.turn + 1,
          model: curModel,
          tier: curTier,
          ms: res.ms,
          error: res.error ?? 'JSON 응답 파싱 실패',
        });
        if (verbose) console.log(`    [LLM T${bs.turn + 1} att=${attempt} ${curTier} PARSE ERR ${res.ms}ms] ${res.error ?? res.raw.slice(0, 120)}`);
        break;
      }

      const parsed = resolveLlmActions(res.json);
      const ver = parsed.useRust
        ? rustVer
        : verifyTurnWithWasm(
            bs,
            ai,
            mapTerrain,
            parsed.actions,
            intel,
            exitCoords,
            exitBonus,
            combatBonus,
            anyAllyExit,
            triggeredAmbushes,
            bossSlot,
            vipSlot,
            planOpts,
          );

      const rejectReasons: string[] = [];
      if (!ver.valid) {
        rejectReasons.push(...ver.errors.map((e) => `ILLEGAL: ${e}`));
      } else {
        if (ver.vipDeaths > 0) {
          rejectReasons.push(`VIP DIES in ${ver.vipDeaths}/5 enemy-phase seeds! Post-HP: ${ver.postAllySummary}`);
        }
        if (ver.vipWorstHpPct < 30 && rustVer.vipWorstHpPct >= 45 && ver.vipDeaths === 0) {
          rejectReasons.push(
            `VIP CRITICAL HP (${ver.vipWorstHpPct}% vs Rust ${rustVer.vipWorstHpPct}%)! Heal VIP or retreat VIP to safety. Post-HP: ${ver.postAllySummary}`,
          );
        }
        if (exitBonus > combatBonus && !exitUnreachable && !intel?.routVictoryOnly && (ver.bossKilledInSim || ver.triggeredEndingDuel) && !parsed.allowEarlyEnd) {
          rejectReasons.push(
            `PREMATURE BOSS/DUEL END on exit-bonus map! Killing boss or triggering ending duel destroys +${exitBonus * bs.ours.length} FREE team exit EXP! Keep boss alive and exit instead.`,
          );
        } else if (!intel?.routVictoryOnly && (ver.bossKilledInSim || ver.triggeredEndingDuel) && remTurns >= 5 && !parsed.allowEarlyEnd && !exitUnreachable) {
          rejectReasons.push(
            `PREMATURE BATTLE END (${ver.triggeredEndingDuel ? 'ending duel triggered by moving duelist adjacent to boss!' : 'boss killed'}) with ${remTurns} turns remaining! Keep the ending duelist >= 2 tiles from boss and farm EXP with other units or recovery-tile sandbag until remTurns <= 4 (or set "allow_early_end": true ONLY if no further safe farming is possible).`,
          );
        }
        if (ver.npcBossStealRisk && !parsed.allowEarlyEnd) {
          rejectReasons.push(...ver.warnings);
        }
        if (ver.triggeredExit && remTurns >= 8 && bs.enemies.length >= 2 && !parsed.allowEarlyEnd && !exitDeadlineUrgent) {
          rejectReasons.push(
            `EARLY EXIT with ${remTurns} turns left and ${bs.enemies.length} enemies alive! Hold near exit to farm more EXP (or set "allow_early_end": true ONLY if survival demands exiting now).`,
          );
        }
        if (exitDeadlineUrgent && !ver.triggeredExit && (!parsed.useRust || remTurns <= pureTurnsToExit) && vipExitMpMap) {
          const vipAct = parsed.actions.find((a) => a.slot === vipSlot);
          if (vipAct) {
            const newMp = vipExitMpMap[vipAct.destY * ai.width + vipAct.destX];
            if (newMp >= vipCurExitMp && vipCurExitMp > 0) {
              rejectReasons.push(
                `EXIT DEADLINE URGENT (remTurns=${remTurns}, VIP MP-to-exit=${vipCurExitMp}): VIP MUST pick the [탈출구 방향] / [탈출구 안전 접근] menu tile to reduce terrain MP distance NOW or you will TIMEOUT!`,
              );
            }
          }
        }
        if (ver.triggeredAmbush && !parsed.allowAmbush && !exitDeadlineUrgent) {
          rejectReasons.push(
            `TRIGGERED UNTRIGGERED AMBUSH ZONE! Avoid 'z' cells unless ready (or set "allow_ambush": true).`,
          );
        }
        // Strict avoidable ally-death guard on EVERY attempt when Rust keeps more allies alive!
        if (ver.totalAllyDeaths >= 2 && ver.totalAllyDeaths > rustVer.totalAllyDeaths) {
          const deadList = ver.allyDeaths.map((d) => `s${d.slot}(${d.name}):${d.deaths}/5`).join(', ');
          rejectReasons.push(
            `AVOIDABLE ALLY DEATHS: ${deadList} (Rust baseline had ${rustVer.totalAllyDeaths}/5 deaths). Heal, reposition to terrain, or protect that ally! Post-HP: ${ver.postAllySummary}`,
          );
        }
      }

      if (rejectReasons.length === 0) {
        bestActions = parsed.actions;
        bestReasoning = parsed.reasoning;
        bestSource = parsed.useRust ? 'LLM-RUST' : 'LLM';
        bestVer = ver;
        bestDirective = parsed.directive;
        bestPhaseDirectives = parsed.phaseDirectives;
        break;
      }

      // Keep track of best valid zero-extra-death fallback among retries (never keep premature end or unintended ambush!)
      const prematureExit =
        ver.triggeredExit && remTurns >= 8 && bs.enemies.length >= 2 && !parsed.allowEarlyEnd && !exitDeadlineUrgent;
      const prematureEnd =
        prematureExit ||
        (!intel?.routVictoryOnly &&
          (ver.bossKilledInSim || ver.triggeredEndingDuel) &&
          !parsed.allowEarlyEnd &&
          (exitBonus > combatBonus || remTurns >= 5));
      const unintendedAmbush = ver.triggeredAmbush && !parsed.allowAmbush;
      if (
        ver.valid &&
        ver.vipDeaths === 0 &&
        !prematureEnd &&
        !unintendedAmbush &&
        ver.totalAllyDeaths <= rustVer.totalAllyDeaths &&
        (!bestVer || ver.totalAllyDeaths < bestVer.totalAllyDeaths)
      ) {
        bestActions = parsed.actions;
        bestReasoning = parsed.reasoning;
        bestSource = parsed.useRust ? 'LLM-RUST' : 'LLM';
        bestVer = ver;
        bestDirective = parsed.directive;
        bestPhaseDirectives = parsed.phaseDirectives;
      }

      onEvent?.({
        type: 'verify_reject',
        battleName,
        turn: bs.turn + 1,
        turnLimit: bs.turnLimit,
        model: curModel,
        thinkingLevel: curThinking,
        tier: curTier,
        attempt,
        rejectReasons,
      });

      if (verbose) {
        console.log(`    [VERIFY REJECT T${bs.turn + 1} att=${attempt} ${curTier}] ${rejectReasons.join(' | ')}`);
      }

      if (attempt < maxRetries) {
        messages.push({ role: 'model', text: res.raw });
        messages.push({
          role: 'user',
          text: `5-SEED RUST SIMULATOR AUTOPSY (REJECTED):
${rejectReasons.map((r) => `- ${r}`).join('\n')}
Predicted Post-Turn State: ${ver.postAllySummary} | ${ver.postBossSummary}
Revise your JSON using ONLY valid "action_id" entries from the Legal Action Menus (or set "use_rust_plan": true if Rust's baseline is safer).`,
        });
      }
    }

    // Hard final safety gate: if no valid VIP-safe & ally-safe plan was approved, fall back to best 5-turn survival plan / Rust!
    if (
      !bestActions ||
      !bestVer ||
      !bestVer.valid ||
      bestVer.vipDeaths > 0 ||
      bestVer.totalAllyDeaths > rustVer.totalAllyDeaths
    ) {
      fallbacks++;
      bestDirective = activeDirective?.phase === 'CLOSEOUT' ? activeDirective : null;
      bestPhaseDirectives = [];
      const solverFbFinalTurnWin =
        remTurns <= 1 &&
        solverFallback !== null &&
        solverFallback.ver.vipDeaths === 0 &&
        (solverFallback.ver.triggeredExit ||
          solverFallback.ver.triggeredEndingDuel ||
          solverFallback.ver.bossKilledInSim) &&
        !(rustVer.triggeredExit || rustVer.triggeredEndingDuel || rustVer.bossKilledInSim);
      const solverFbInstantCloseoutWin =
        activeDirective?.phase === 'CLOSEOUT' &&
        (activeDirective.winMethod === 'duel' || activeDirective.winMethod === 'boss') &&
        solverFallback !== null &&
        solverFallback.ver.vipDeaths === 0 &&
        (solverFallback.ver.triggeredEndingDuel || solverFallback.ver.bossKilledInSim) &&
        !(rustVer.triggeredExit || rustVer.triggeredEndingDuel || rustVer.bossKilledInSim);
      const solverFbPreservesExitBoss =
        !intel?.routVictoryOnly &&
        exitBonus > combatBonus &&
        remTurns >= 3 &&
        (rustVer.bossKilledInSim || rustVer.triggeredEndingDuel) &&
        solverFallback !== null &&
        solverFallback.ver.vipDeaths === 0 &&
        solverFallback.ver.totalAllyDeaths === 0 &&
        !solverFallback.ver.bossKilledInSim &&
        !solverFallback.ver.triggeredEndingDuel &&
        (!solverFallback.rollout || solverFallback.rollout.vipDeadPct === 0);
      let solverFbEscapeProgress = false;
      const inDepletedEscape =
        bs.ours.length <= 2 ||
        (activeDirective?.phase === 'CLOSEOUT' &&
          activeDirective.winMethod === 'exit' &&
          (bs.ours.length <= 5 || bs.enemies.length >= 18));
      if (
        exitCoords.length > 0 &&
        (exitBonus > combatBonus || Boolean(intel?.routVictoryOnly)) &&
        inDepletedEscape &&
        solverFallback !== null &&
        solverFallback.ver.vipDeaths === 0
      ) {
        const vipU = ai.units[vipSlot];
        const vipCls = vipU ? ai.officers[vipU.officer]?.cls ?? 0 : 0;
        const fbVipAct = solverFallback.actions.find((a) => a.slot === vipSlot);
        const rustVipAct = rustPlan.actions.find((a) => a.slot === vipSlot);
        if (fbVipAct && rustVipAct) {
          const mpMap = computeExitMpCost(ai, CLASS_MOVE_TYPE[vipCls] ?? 0, exitCoords);
          const fbMp = mpMap[fbVipAct.destY * ai.width + fbVipAct.destX] ?? 999;
          const rustMp = mpMap[rustVipAct.destY * ai.width + rustVipAct.destX] ?? 999;
          const maxEscVipDead = bs.ours.length <= 2 ? 50 : 0;
          const vipHpSafeVsRust =
            solverFallback.ver.triggeredExit ||
            (!solverFallback.worseThanRustRollout &&
              solverFallback.ver.vipWorstHpPct >= Math.min(55, rustVer.vipWorstHpPct - 10));
          if (
            (solverFallback.ver.triggeredExit || fbMp + 2 <= rustMp) &&
            vipHpSafeVsRust &&
            (!solverFallback.rollout || solverFallback.rollout.vipDeadPct <= maxEscVipDead)
          ) {
            solverFbEscapeProgress = true;
          }
        }
      }
      const solverFbBeatsRust = Boolean(solverFallback?.beatsRustRollout);
      const solverFbSafe5t = !solverFallback?.rollout || solverFallback.rollout.vipDeadPct === 0;
      const solverSavesTurn0Vip =
        solverFallback !== null && solverFallback.ver.vipDeaths === 0 && rustVer.vipDeaths > 0;
      const useSolverFb =
        solverFallback !== null &&
        solverFallback.ver.vipDeaths === 0 &&
        (solverSavesTurn0Vip ||
          solverFbInstantCloseoutWin ||
          ((solverFbBeatsRust || solverFbSafe5t || solverFbEscapeProgress) &&
            (solverFbFinalTurnWin ||
              solverFbPreservesExitBoss ||
              solverFbEscapeProgress ||
              (solverFbBeatsRust && solverFallback.ver.totalAllyDeaths <= rustVer.totalAllyDeaths) ||
              ((!solverFallback.rollout || solverFallback.rollout.allyDeathsAvg < 3.0) &&
                !solverFallback.worseThanRustRollout &&
                ((rustVer.vipWorstHpPct < 35 &&
                  solverFallback.ver.vipWorstHpPct >= Math.max(45, rustVer.vipWorstHpPct + 15)) ||
                  solverFallback.ver.totalAllyDeaths < rustVer.totalAllyDeaths ||
                  (solverFallback.ver.totalAllyDeaths === rustVer.totalAllyDeaths &&
                    solverFallback.ver.vipWorstHpPct > rustVer.vipWorstHpPct + 10))))));
      let fbActions = useSolverFb ? solverFallback!.actions : rustPlan.actions;
      let fbVer = useSolverFb ? solverFallback!.ver : rustVer;
      // Never allow fallback to accidentally kill boss or trigger an ending duel on exit-bonus maps,
      // OR during healthy early/mid-clock boss battles when forbidEarlyEnd is active and boss is not charging dangerously!
      const fbDirCloseoutPre = Boolean(
        !activeDirective ||
          activeDirective.phase === 'CLOSEOUT' ||
          bs.turn + 1 >= activeDirective.closeoutTurn,
      );
      const fbBossNotCharging =
        bossSlot !== NONE &&
        !isChargingBossDangerous(bs, ai, intel, bossSlot, activeDirective?.winMethod ?? 'boss');
      const protectBossInFallback =
        !intel?.routVictoryOnly &&
        (fbVer.triggeredEndingDuel || fbVer.bossKilledInSim) &&
        ((exitBonus > combatBonus && !exitUnreachable) ||
          (!fbDirCloseoutPre &&
            Boolean(activeDirective?.forbidEarlyEnd) &&
            fbBossNotCharging &&
            bs.enemies.length <= 2 &&
            remTurns >= 8 &&
            bs.ours.length >= 4 &&
            !exitDeadlineUrgent));
      if (protectBossInFallback) {
        const endingDuelSlots = new Set<number>();
        for (const d of intel?.duels ?? []) {
          const aSlot = d.actorOfficer === 0x400 ? vipSlot : (bs.ours.find((u) => u.officer === d.actorOfficer)?.slot ?? NONE);
          const eSlot = bs.enemies.find((u) => u.officer === d.enemyOfficer)?.slot ?? NONE;
          const ends = Boolean(d.endsBattle || (d.defeatsEnemy && eSlot === bossSlot));
          if (ends && aSlot !== NONE && eSlot !== NONE) endingDuelSlots.add(aSlot);
        }
        const safeFb = autoOrderActions(
          ai,
          fbActions.map((a) => {
            const hitsBoss = a.target === bossSlot && (a.kind === DirectKind.Attack || a.kind === DirectKind.Tactic || a.kind === DirectKind.Item);
            if (!hitsBoss && !endingDuelSlots.has(a.slot)) return a;
            const u = ai.units[a.slot];
            const safeMenu = (menus.get(a.slot) ?? []).find(
              (m) =>
                m.action.kind === DirectKind.Wait &&
                !m.tags.includes('TRIGGERS-ENDING-DUEL!') &&
                !m.tags.includes('TRIGGERS-EXIT!') &&
                !m.tags.includes('AMBUSH!'),
            );
            return (
              safeMenu?.action ?? {
                slot: a.slot,
                destX: u.x,
                destY: u.y,
                kind: DirectKind.Wait,
                id: 0,
                target: NONE,
                text: '현위치 대기',
              }
            );
          }),
        );
        const checkFb = verifyTurnWithWasm(
          bs,
          ai,
          mapTerrain,
          safeFb,
          intel,
          exitCoords,
          exitBonus,
          combatBonus,
          anyAllyExit,
          triggeredAmbushes,
          bossSlot,
          vipSlot,
          planOpts,
        );
        if (
          checkFb.valid &&
          checkFb.vipDeaths === 0 &&
          checkFb.totalAllyDeaths <= fbVer.totalAllyDeaths &&
          !checkFb.triggeredEndingDuel &&
          !checkFb.bossKilledInSim
        ) {
          const r5Safe = evalCandidatesRolloutWasm(bs, mapTerrain, [safeFb], planOpts, 5, 2, 0)?.[0];
          if (r5Safe && r5Safe.vipDeadPct === 0 && r5Safe.vipMinHpPct >= 35 && r5Safe.allyDeathsAvg <= 0.5) {
            fbActions = safeFb;
            fbVer = checkFb;
          }
        }
      }
      // Guard fallback against premature early castle exit while squad is healthy, >=3 killable foes remain,
      // AND a 5-turn WASM rollout proves the non-exit alternative keeps VIP & squad completely safe!
      const fbDirCloseout = Boolean(
        !activeDirective ||
          activeDirective.phase === 'CLOSEOUT' ||
          bs.turn + 1 >= activeDirective.closeoutTurn,
      );
      const fbProtected = new Set<number>(activeDirective?.keepAliveSlots ?? []);
      if (bossSlot !== NONE && !intel?.routVictoryOnly && (exitBonus > combatBonus || activeDirective?.winMethod === 'exit')) {
        fbProtected.add(bossSlot);
      }
      const fbKillableFoes = bs.enemies.filter((e) => !fbProtected.has(e.slot)).length;
      if (
        fbVer.triggeredExit &&
        exitCoords.length > 0 &&
        !fbDirCloseout &&
        !exitDeadlineUrgent &&
        remTurns >= 6 &&
        fbKillableFoes >= 3 &&
        bs.ours.length >= 3
      ) {
        const occupied = new Set(fbActions.filter((a) => a.slot !== vipSlot).map((a) => a.destY * ai.width + a.destX));
        const vipMenus = (menus.get(vipSlot) ?? []).filter(
          (m) =>
            !m.tags.includes('TRIGGERS-EXIT!') &&
            !m.tags.includes('AMBUSH!') &&
            !m.tags.includes('LETHAL-RISK!') &&
            !occupied.has(m.action.destY * ai.width + m.action.destX),
        );
        const altMove =
          vipMenus.find((m) => m.action.kind === DirectKind.Attack || m.action.kind === DirectKind.Tactic) ??
          vipMenus.find((m) => m.action.kind === DirectKind.Wait);
        if (altMove) {
          const deferredFb = autoOrderActions(
            ai,
            fbActions.map((a) => (a.slot === vipSlot ? altMove.action : a)),
          );
          const checkDef = verifyTurnWithWasm(
            bs,
            ai,
            mapTerrain,
            deferredFb,
            intel,
            exitCoords,
            exitBonus,
            combatBonus,
            anyAllyExit,
            triggeredAmbushes,
            bossSlot,
            vipSlot,
            planOpts,
          );
          if (
            checkDef.valid &&
            checkDef.vipDeaths === 0 &&
            checkDef.vipWorstHpPct >= 45 &&
            checkDef.totalAllyDeaths <= fbVer.totalAllyDeaths &&
            !checkDef.triggeredExit
          ) {
            const r5List = evalCandidatesRolloutWasm(bs, mapTerrain, [deferredFb], planOpts, 5, 2, 0);
            const r5Def = r5List?.[0];
            if (r5Def && r5Def.vipDeadPct === 0 && r5Def.vipMinHpPct >= 45 && r5Def.allyDeathsAvg <= 0.5) {
              fbActions = deferredFb;
              fbVer = checkDef;
            }
          }
        }
      }
      // Strictly verified in-place Wait-to-Cast free EXP upgrade (zero position/order change, zero regression!)
      // Always verified on 5 seeds via verifyTurnWithWasm so it never increases VIP/ally risk.
      const fbProtSlots = new Set<number>(activeDirective?.keepAliveSlots ?? []);
      if (activeDirective?.sandbagSlot !== null && activeDirective?.sandbagSlot !== undefined) {
        fbProtSlots.add(activeDirective.sandbagSlot);
      }
      const fbUp =
        bs.ours.length <= 2
          ? { actions: fbActions, upgradedCount: 0, bandSnaps: 0, mpSaved: 0 }
          : upgradePlanFreeCasts(ai, fbActions, {
              protectedSlots: fbProtSlots,
              allowBandSnap: false,
              allowReorder: false,
              remTurns: Math.max(1, effectiveTurnLimit(bs, intel) - bs.turn),
              preserveHealMp: true,
              skipPassiveEnemies: !activeDirective?.allowAmbush,
            });
      if (fbUp.upgradedCount > 0 || fbUp.mpSaved > 0) {
        const upVer = verifyTurnWithWasm(
          bs,
          ai,
          mapTerrain,
          fbUp.actions,
          intel,
          exitCoords,
          exitBonus,
          combatBonus,
          anyAllyExit,
          triggeredAmbushes,
          bossSlot,
          vipSlot,
          planOpts,
        );
        if (
          upVer.valid &&
          upVer.vipDeaths <= fbVer.vipDeaths &&
          upVer.totalAllyDeaths <= fbVer.totalAllyDeaths &&
          upVer.vipWorstHpPct + 3 >= fbVer.vipWorstHpPct &&
          (!upVer.triggeredAmbush || fbVer.triggeredAmbush) &&
          (upVer.expAvg > fbVer.expAvg || (fbUp.mpSaved > 0 && upVer.expAvg >= fbVer.expAvg))
        ) {
          fbActions = fbUp.actions;
          fbVer = upVer;
        }
      }
      bestActions = fbActions;
      bestSource = 'FALLBACK';
      bestReasoning = useSolverFb
        ? `Safety fallback to solver ${solverFallback!.candidateName}`
        : 'Safety fallback to Rust WASM 50-turn plan';
      bestVer = fbVer;
      usedTier = 'RUST-FALLBACK';
    }

    // Install updated StrategicDirective from LLM wakeup so 50ms Tactical Solver takes over cleanly on T+1!
    lastEnemyCount = bs.enemies.length;
    lastAllyCount = bs.ours.length;
    recentPosHashes = [];
    let dirNote = '';
    if (adaptive && bestSource !== 'FALLBACK') {
      if (bestDirective) {
        activeDirective = bestDirective;
        dirNote = `, dir=${bestDirective.phase}`;
        if (verbose) {
          console.log(
            `    [DIRECTIVE UPDATED T${bs.turn + 1}] ${bestDirective.phase}: focus=[${bestDirective.focusTargets.join(',')}] keep=[${bestDirective.keepAliveSlots.join(',')}] sb=${bestDirective.sandbagSlot ?? '-'} prio=[${bestDirective.killPrioritySlots.join(',')}]`,
          );
        }
      }
      if (bestPhaseDirectives.length > 0) {
        directiveQueue = bestPhaseDirectives;
      }
    }

    // Record turn in Rolling Journal & persist to deterministic replay cache
    const outcomeStr = bestVer
      ? `expAvg=+${bestVer.expAvg}, kills=${bestVer.killsAvg}, vipMin=${bestVer.vipWorstHpPct}%, dead=${bestVer.totalAllyDeaths}/5${dirNote}`
      : '';
    const actsStr = bestActions.map((a) => `s${a.slot}@(${a.destX},${a.destY}):${a.text}`);
    journal.push({
      turn: bs.turn + 1,
      source: bestSource,
      reasoning: bestReasoning,
      actions: actsStr.join('; '),
      outcome: outcomeStr,
    });
    if (journal.length > 10) journal.shift();

    cache?.set(turnKey, {
      actions: bestActions,
      source: bestSource,
      reasoning: bestReasoning,
      outcome: outcomeStr,
      tier: usedTier,
    });

    const elapsedMs = Date.now() - t0;
    onEvent?.({
      type: 'turn_done',
      battleName,
      turn: bs.turn + 1,
      turnLimit: bs.turnLimit,
      tier: usedTier,
      source: bestSource,
      reasoning: bestReasoning,
      actions: actsStr,
      outcome: outcomeStr,
      ms: elapsedMs,
    });

    return {
      actions: bestActions,
      source: bestSource,
      reasoning: bestReasoning,
      ms: elapsedMs,
      fromCache: false,
      tier: usedTier,
    };
  }

  function getStats() {
    return { llmCalls, llmRetries, fallbacks, cacheHits, totalLlmMs, tierCounts: { ...tierCounts } };
  }

  return { planTurn, getStats };
}
