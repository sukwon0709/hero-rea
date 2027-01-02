// Classic mode: the page side of the custom AI (커스텀 AI).
// Answers AISTATE.BIN with Format v3 direct-action packets (AIORDER.BIN) planned via
// Rust WASM 50-turn beam/macro search, or optionally via Option A v2.5 Hierarchical
// LLM Strategic Commander + 50ms 2-Ply Deterministic Tactical Solver (BYOK Gemini API).

import { AI_BLOB } from './autobattle';
import {
  hasMpOverflowRisk,
  ORDER_FILE,
  ORDERS_OFF,
  parseState,
  STATE_FILE,
  STATE_SIZE_WITH_TERRAIN,
  type BattleState,
} from './commander';
import { directOrderFile } from './direct';
import { planDirectTurn, type DirectPlanResult } from './directplanner';
import { initWasmPlanner } from './wasmplanner';
void initWasmPlanner();
import { loadBattleMaps, type BattleMap } from './engine/battle/map';
import type { Stage } from './formats/scenario';
import { parseBakData } from './formats/tables';
import type { GameFiles } from './gamefiles';
import { createLlmHybridCommander, testGeminiApiKey, type LlmLiveEvent } from './llm/hybrid-commander';
import { buildWorkingState } from './planner/context';
import { DEFAULT_ITEM_LOOKUP, type DirectPlanOptions } from './planner/types';
import type { PlannerWorkerRequest, PlannerWorkerResponse } from './planner.worker';
import { analyzeStageIntel, describeStageIntel, parseChapterStages, type StageIntel } from './stageintel';

export interface BridgeCI {
  fsReadFile(file: string): Promise<Uint8Array>;
  fsWriteFile(file: string, contents: Uint8Array): Promise<void>;
}

export type LlmPresetId = 'local' | 'neon' | 'flash25' | 'pro25' | 'custom';
export type LlmThinking = 'LOW' | 'MEDIUM' | 'HIGH';

export interface LlmBridgeConfig {
  enabled: boolean;
  solverOnly: boolean;
  apiKey: string;
  preset: LlmPresetId;
  plannerModel: string;
  turnModel: string;
  fastModel: string;
  thinkingLevel: LlmThinking;
}

export const LLM_PRESETS: Record<
  Exclude<LlmPresetId, 'custom'>,
  { plannerModel: string; fastModel: string; thinkingLevel: LlmThinking; label: string }
> = {
  local: {
    plannerModel: 'local-solver',
    fastModel: 'local-solver',
    thinkingLevel: 'LOW',
    label: '순수 로컬 1599 솔버 (API 호출 없음 · Rust WASM + 5턴 롤아웃)',
  },
  neon: {
    plannerModel: 'gemini-4-neon',
    fastModel: 'gemini-4-neon',
    thinkingLevel: 'LOW',
    label: '선택: gemini-4-neon LOW + Rust 지시탐색·5턴 WASM',
  },
  flash25: {
    plannerModel: 'gemini-2.5-flash',
    fastModel: 'gemini-2.5-flash',
    thinkingLevel: 'LOW',
    label: '선택: gemini-2.5-flash (공개키 호환)',
  },
  pro25: {
    plannerModel: 'gemini-2.5-pro',
    fastModel: 'gemini-2.5-flash',
    thinkingLevel: 'LOW',
    label: '선택: gemini-2.5-pro + gemini-2.5-flash',
  },
};

export function resolveLlmBridgeConfig(raw: {
  enabled?: boolean;
  apiKey?: string | null;
  preset?: string | null;
  customPlanner?: string | null;
  customFast?: string | null;
  customThinking?: string | null;
}): LlmBridgeConfig {
  const presetRaw = raw.preset ?? 'local';
  const preset: LlmPresetId =
    presetRaw === 'local' ||
    presetRaw === 'neon' ||
    presetRaw === 'flash25' ||
    presetRaw === 'pro25' ||
    presetRaw === 'custom'
      ? presetRaw
      : 'local';
  const apiKey = (raw.apiKey ?? '').trim();
  const solverOnly = preset === 'local' || apiKey.length === 0;
  const thinkingRaw = (raw.customThinking ?? 'LOW').toUpperCase();
  const thinkingLevel: LlmThinking =
    thinkingRaw === 'MEDIUM' || thinkingRaw === 'HIGH' ? thinkingRaw : 'LOW';

  if (preset === 'custom') {
    const plannerModel = (raw.customPlanner ?? '').trim() || 'gemini-2.5-flash';
    const fastModel = (raw.customFast ?? '').trim() || plannerModel;
    return {
      enabled: Boolean(raw.enabled),
      solverOnly,
      apiKey: solverOnly ? '' : apiKey,
      preset,
      plannerModel,
      turnModel: plannerModel,
      fastModel,
      thinkingLevel,
    };
  }
  const p = LLM_PRESETS[preset];
  return {
    enabled: Boolean(raw.enabled),
    solverOnly,
    apiKey: solverOnly ? '' : apiKey,
    preset,
    plannerModel: p.plannerModel,
    turnModel: p.plannerModel,
    fastModel: p.fastModel,
    thinkingLevel: p.thinkingLevel,
  };
}

const STORE_KEY = 'hero-custom-ai';
const SPEED_KEY = 'hero-custom-ai-speed';
const LLM_ON_KEY = 'hero-custom-ai-llm-on';
const LLM_API_KEY = 'hero-custom-ai-llm-key';
const LLM_PRESET_KEY = 'hero-custom-ai-llm-preset';
const LLM_PLANNER_KEY = 'hero-custom-ai-llm-planner';
const LLM_FAST_KEY = 'hero-custom-ai-llm-fast';
const LLM_THINKING_KEY = 'hero-custom-ai-llm-thinking';
const SPEED_FILE = 'AISPEED';
const POLL_MS = 15;
const LOG_LINES = 40;
const DEFAULT_SPEED_MUL = 3;

function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // storage unavailable
  }
}

const loadOn = () => load(STORE_KEY) === '1';
const saveOn = (on: boolean) => save(STORE_KEY, on ? '1' : '0');
const loadSpeed = () => {
  const v = Number(load(SPEED_KEY));
  return Number.isInteger(v) && v >= 1 && v <= 10 ? v : DEFAULT_SPEED_MUL;
};
const saveSpeed = (mul: number) => save(SPEED_KEY, String(mul));

const loadLlmConfig = (): LlmBridgeConfig => {
  const savedOn = load(LLM_ON_KEY);
  const savedPreset = load(LLM_PRESET_KEY);
  // Default to pure local 1599 tactical solver ON with 0 external LLM API calls!
  return resolveLlmBridgeConfig({
    enabled: savedOn === null ? true : savedOn === '1',
    apiKey: load(LLM_API_KEY),
    preset: savedPreset ?? 'local',
    customPlanner: load(LLM_PLANNER_KEY),
    customFast: load(LLM_FAST_KEY),
    customThinking: load(LLM_THINKING_KEY),
  });
};

/** Extra files for the emulator's drive C: the AI routine, the order file, speed setting, and an empty state file. */
export function bridgeFiles(): { path: string; contents: Uint8Array }[] {
  return [
    { path: 'AI', contents: AI_BLOB.slice() },
    { path: ORDER_FILE, contents: Uint8Array.of(loadOn() ? 0 : ORDERS_OFF) },
    { path: SPEED_FILE, contents: Uint8Array.of(loadSpeed()) },
    // fsReadFile never settles for a missing file, so the file the page polls exists from the start.
    { path: STATE_FILE, contents: new Uint8Array(1) },
  ];
}

/**
 * Computes a collision-free fingerprint of an AISTATE.BIN dump using (seq, map, turn, DS:0x0CC8 RNG seed).
 * Prevents reload seq=1 deadlocks and stale-order injection across battle restarts / key aborts.
 */
export function stateFingerprint(data: Uint8Array): string {
  if (data.length < STATE_SIZE_WITH_TERRAIN) return '';
  const seq = data[0];
  const ds = data.subarray(1);
  const map = ds[0xe196];
  const turn = ds[0xe196 + 2];
  const seed = (ds[0x0cc8] | (ds[0x0cc8 + 1] << 8) | (ds[0x0cc8 + 2] << 16) | (ds[0x0cc8 + 3] << 24)) >>> 0;
  return `${seq}:${map}:${turn}:${seed.toString(16)}`;
}

/** Wires the 커스텀 AI toggle, speed selector, LLM Commander settings, and command log, answering AISTATE.BIN while on. */
export function startBridge(panel: HTMLElement, files: GameFiles, getCi: () => BridgeCI | null) {
  const box = panel.querySelector<HTMLInputElement>('.aimain') ?? panel.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const speedSelect = panel.querySelector<HTMLSelectElement>('.aispeed');
  const llmCheck = panel.querySelector<HTMLInputElement>('.aillm');
  const llmBadge = panel.querySelector<HTMLElement>('.aillm-badge');
  const llmKeyInput = panel.querySelector<HTMLInputElement>('.aillm-key');
  const llmRevealBtn = panel.querySelector<HTMLButtonElement>('.aillm-reveal');
  const llmPresetSelect = panel.querySelector<HTMLSelectElement>('.aillm-preset');
  const llmCustomRow = panel.querySelector<HTMLElement>('.llm-custom-row');
  const llmPlannerInput = panel.querySelector<HTMLInputElement>('.aillm-planner');
  const llmFastInput = panel.querySelector<HTMLInputElement>('.aillm-fast');
  const llmThinkingSelect = panel.querySelector<HTMLSelectElement>('.aillm-thinking');
  const llmTestBtn = panel.querySelector<HTMLButtonElement>('.aillm-test');
  const llmClearBtn = panel.querySelector<HTMLButtonElement>('.aillm-clear');
  const llmStatusEl = panel.querySelector<HTMLElement>('.aillm-status');
  const log = panel.querySelector<HTMLElement>('.ailog')!;
  const logCountEl = panel.querySelector<HTMLElement>('.ailog-count');
  const logCopyBtn = panel.querySelector<HTMLButtonElement>('.ailog-copy');
  const logClearBtn = panel.querySelector<HTMLButtonElement>('.ailog-clear');
  const liveEl = panel.querySelector<HTMLElement>('.ailive');

  let on = loadOn();
  let speedMul = loadSpeed();
  let llmCfg = loadLlmConfig();
  let llmCommander: ReturnType<typeof createLlmHybridCommander> | null = null;
  let lastLlmBattleKey = '';
  let lastLlmTurn = -1;
  let maps: BattleMap[] | null = null;
  let fallbackItems: { value: number; type: number; name?: string }[] | null | undefined;
  const chapterCache = new Map<number, Stage[] | null>();
  let workerPool: Worker[] = [];
  let workerReqId = 0;
  let lastStateKey = '';
  let busy = false;

  const syncAiState = () => {
    panel.dataset.aiOff = on ? '0' : '1';
  };
  const syncLogCount = () => {
    if (!logCountEl) return;
    const n = log.childElementCount;
    logCountEl.textContent = String(n);
    logCountEl.hidden = n === 0;
  };

  // Single-open collapsible drawers (명령 기록, ?)
  const drawerTabs = [...panel.querySelectorAll<HTMLButtonElement>('[data-drawer]')];
  const drawerPanels = [...panel.querySelectorAll<HTMLElement>('[data-panel]')];
  const setDrawer = (name: string | null) => {
    for (const tab of drawerTabs) {
      const active = tab.dataset.drawer === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-expanded', String(active));
    }
    for (const dp of drawerPanels) {
      dp.hidden = dp.dataset.panel !== name;
    }
  };
  for (const tab of drawerTabs) {
    tab.onclick = () => {
      const target = tab.dataset.drawer ?? null;
      setDrawer(tab.classList.contains('is-active') ? null : target);
    };
  }
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setDrawer(null);
  });
  for (const type of ['keydown', 'keyup', 'keypress']) panel.addEventListener(type, (e) => e.stopPropagation());

  if (logCopyBtn) {
    logCopyBtn.onclick = async () => {
      const text = [...log.children].map((el) => el.textContent ?? '').join('\n');
      if (!text.trim()) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = logCopyBtn.textContent;
        logCopyBtn.textContent = '복사됨 ✓';
        setTimeout(() => {
          logCopyBtn.textContent = orig;
        }, 1400);
      } catch {
        // clipboard unavailable
      }
    };
  }
  if (logClearBtn) {
    logClearBtn.onclick = () => {
      log.replaceChildren();
      syncLogCount();
    };
  }

  const write = (...lines: string[]) => {
    const div = document.createElement('div');
    div.textContent = lines.join('\n');
    log.prepend(div);
    while (log.childElementCount > LOG_LINES) log.lastElementChild!.remove();
    syncLogCount();
  };

  const setLlmStatus = (text: string, tone: 'neutral' | 'ok' | 'err' = 'neutral') => {
    if (!llmStatusEl) return;
    llmStatusEl.textContent = text;
    if (tone === 'neutral') delete llmStatusEl.dataset.tone;
    else llmStatusEl.dataset.tone = tone;
  };

  const resetLlmCommander = () => {
    llmCommander = null;
    lastLlmBattleKey = '';
    lastLlmTurn = -1;
  };

  const syncLlmUi = () => {
    if (llmCheck) llmCheck.checked = llmCfg.enabled;
    if (llmPresetSelect) llmPresetSelect.value = llmCfg.preset;
    if (llmCustomRow) llmCustomRow.hidden = llmCfg.preset !== 'custom';
    if (llmPlannerInput && document.activeElement !== llmPlannerInput) {
      llmPlannerInput.value = load(LLM_PLANNER_KEY) ?? llmCfg.plannerModel;
    }
    if (llmFastInput && document.activeElement !== llmFastInput) {
      llmFastInput.value = load(LLM_FAST_KEY) ?? llmCfg.fastModel;
    }
    if (llmThinkingSelect) llmThinkingSelect.value = llmCfg.thinkingLevel;
    if (llmBadge) {
      if (!llmCfg.enabled) {
        llmBadge.hidden = true;
        llmBadge.textContent = '';
        delete llmBadge.dataset.state;
      } else if (llmCfg.solverOnly) {
        llmBadge.hidden = false;
        llmBadge.textContent = '로컬';
        delete llmBadge.dataset.state;
      } else {
        llmBadge.hidden = false;
        llmBadge.textContent = 'API';
        delete llmBadge.dataset.state;
      }
    }
  };

  const refreshLlmCfgFromUi = () => {
    const enabled = llmCheck ? llmCheck.checked : llmCfg.enabled;
    const apiKey = llmKeyInput ? llmKeyInput.value.trim() : llmCfg.apiKey;
    const preset = llmPresetSelect ? llmPresetSelect.value : llmCfg.preset;
    const customPlanner = llmPlannerInput ? llmPlannerInput.value.trim() : load(LLM_PLANNER_KEY);
    const customFast = llmFastInput ? llmFastInput.value.trim() : load(LLM_FAST_KEY);
    const customThinking = llmThinkingSelect ? llmThinkingSelect.value : load(LLM_THINKING_KEY);

    save(LLM_ON_KEY, enabled ? '1' : '0');
    save(LLM_API_KEY, apiKey || null);
    save(LLM_PRESET_KEY, preset);
    if (preset === 'custom') {
      save(LLM_PLANNER_KEY, customPlanner || null);
      save(LLM_FAST_KEY, customFast || null);
      save(LLM_THINKING_KEY, customThinking || 'LOW');
    }

    llmCfg = resolveLlmBridgeConfig({
      enabled,
      apiKey,
      preset,
      customPlanner,
      customFast,
      customThinking,
    });
    resetLlmCommander();
    syncLlmUi();
  };

  const handleLlmEvent = (evt: LlmLiveEvent) => {
    if (evt.type === 'planning_start') {
      if (liveEl) {
        liveEl.textContent = `1턴 마스터 플랜 수립 중 (${evt.model ?? llmCfg.plannerModel})…`;
        liveEl.classList.add('is-busy');
      }
      setLlmStatus(`[${evt.battleName}] 1턴 마스터 플랜 수립 중 (${evt.model ?? llmCfg.plannerModel})…`);
    } else if (evt.type === 'master_plan') {
      const sec = evt.ms ? `${(evt.ms / 1000).toFixed(1)}s` : '';
      const winMethod = typeof evt.masterPlan?.win_method === 'string' ? evt.masterPlan.win_method : '';
      const sandbag = typeof evt.masterPlan?.sandbag_plan === 'string' ? evt.masterPlan.sandbag_plan.slice(0, 140) : '';
      setLlmStatus(
        `[${evt.battleName}] 마스터 플랜 완료 (${evt.model}, ${sec}${winMethod ? `, 목표=${winMethod}` : ''})${sandbag ? `\n${sandbag}` : ''}`,
        'ok',
      );
    } else if (evt.type === 'thinking_start') {
      if (liveEl) {
        liveEl.textContent = `${evt.turn ?? ''}턴 LLM 재판단 중 (${evt.tier ?? evt.model ?? ''})…`;
        liveEl.classList.add('is-busy');
      }
    } else if (evt.type === 'api_error') {
      const msg = `[LLM API 오류 · ${evt.model ?? ''}] ${evt.error ?? '알 수 없는 오류'}`;
      setLlmStatus(msg, 'err');
      write(`  ⚠️ ${msg} (로컬 1599 솔버/Rust WASM으로 안전 대체)`);
    }
  };

  const getOrCreateLlmCommander = (battleKey: string, turn: number) => {
    const battleChanged = battleKey !== lastLlmBattleKey || turn < lastLlmTurn || (turn === 0 && lastLlmTurn > 0);
    if (!llmCommander || battleChanged) {
      llmCommander = createLlmHybridCommander({
        solverOnly: llmCfg.solverOnly,
        apiKey: llmCfg.solverOnly ? '' : llmCfg.apiKey,
        plannerModel: llmCfg.plannerModel,
        turnModel: llmCfg.turnModel,
        fastModel: llmCfg.fastModel,
        adaptive: true,
        plannerThinkingLevel: llmCfg.thinkingLevel,
        turnThinkingLevel: llmCfg.thinkingLevel,
        maxRetries: llmCfg.solverOnly ? 0 : 2,
        onEvent: handleLlmEvent,
      });
      lastLlmBattleKey = battleKey;
    }
    lastLlmTurn = turn;
    return llmCommander;
  };

  if (llmKeyInput) {
    llmKeyInput.value = llmCfg.apiKey;
    llmKeyInput.oninput = () => refreshLlmCfgFromUi();
  }
  if (llmRevealBtn && llmKeyInput) {
    llmRevealBtn.onclick = () => {
      const showing = llmKeyInput.type === 'text';
      llmKeyInput.type = showing ? 'password' : 'text';
      llmRevealBtn.setAttribute('aria-pressed', String(!showing));
      llmRevealBtn.textContent = showing ? '표시' : '숨김';
    };
  }
  if (llmPresetSelect) {
    llmPresetSelect.onchange = () => {
      refreshLlmCfgFromUi();
      if (llmCfg.solverOnly) {
        setLlmStatus('순수 로컬 1599 솔버 모드 (외부 LLM API 호출 없음 · Rust WASM + 5턴 롤아웃)', 'ok');
      } else {
        setLlmStatus(`외부 LLM 모델 선택됨: 전략=${llmCfg.plannerModel} (${llmCfg.thinkingLevel}) · 전술보조=${llmCfg.fastModel}`);
      }
    };
  }
  if (llmPlannerInput) llmPlannerInput.oninput = () => refreshLlmCfgFromUi();
  if (llmFastInput) llmFastInput.oninput = () => refreshLlmCfgFromUi();
  if (llmThinkingSelect) llmThinkingSelect.onchange = () => refreshLlmCfgFromUi();

  if (llmCheck) {
    llmCheck.onchange = () => {
      refreshLlmCfgFromUi();
      if (llmCfg.enabled && llmCfg.solverOnly) {
        write('1599 전술 솔버 켜짐 (순수 로컬 Rust WASM + 5턴 롤아웃 · API 호출 없음)');
      } else if (llmCfg.enabled) {
        write(`LLM 지휘관 켜짐 (${llmCfg.plannerModel} ${llmCfg.thinkingLevel} + Rust 지시탐색·5턴 WASM)`);
      } else {
        write('1599 전술 솔버 꺼짐 (기본 Rust WASM AI로 동작)');
      }
    };
  }

  if (llmTestBtn) {
    llmTestBtn.onclick = async () => {
      refreshLlmCfgFromUi();
      if (!llmCfg.apiKey) {
        setLlmStatus('먼저 Gemini API 키를 입력해 주세요.', 'err');
        llmKeyInput?.focus();
        return;
      }
      llmTestBtn.disabled = true;
      setLlmStatus(`연결 확인 중 (${llmCfg.plannerModel})…`);
      try {
        const res1 = await testGeminiApiKey(llmCfg.apiKey, llmCfg.plannerModel);
        if (!res1.ok) {
          setLlmStatus(res1.message, 'err');
          return;
        }
        if (llmCfg.fastModel !== llmCfg.plannerModel) {
          const res2 = await testGeminiApiKey(llmCfg.apiKey, llmCfg.fastModel);
          if (!res2.ok) {
            setLlmStatus(`전략 모델 OK (${llmCfg.plannerModel}), 하지만 전술 보조 모델 실패: ${res2.message}`, 'err');
            return;
          }
          setLlmStatus(`연결 성공 ✓ 전략=${llmCfg.plannerModel} (${llmCfg.thinkingLevel}) · 전술보조=${llmCfg.fastModel}`, 'ok');
        } else {
          setLlmStatus(`연결 성공 ✓ ${res1.displayName ?? llmCfg.plannerModel}`, 'ok');
        }
      } finally {
        llmTestBtn.disabled = false;
      }
    };
  }

  if (llmClearBtn) {
    llmClearBtn.onclick = () => {
      if (llmKeyInput) llmKeyInput.value = '';
      save(LLM_API_KEY, null);
      refreshLlmCfgFromUi();
      setLlmStatus('저장된 API 키를 브라우저에서 삭제했습니다.');
    };
  }

  box.checked = on;
  syncAiState();
  syncLlmUi();
  if (speedSelect) {
    speedSelect.value = String(speedMul);
    speedSelect.onchange = async () => {
      const v = Number(speedSelect.value);
      speedMul = Number.isInteger(v) && v >= 1 && v <= 10 ? v : DEFAULT_SPEED_MUL;
      saveSpeed(speedMul);
      const ci = getCi();
      if (ci) await ci.fsWriteFile(SPEED_FILE, Uint8Array.of(speedMul));
      const detail =
        speedMul >= 5
          ? '5속·전투화면/적이동 생략·수직귀선 가속'
          : speedMul >= 3
            ? '5속·전투화면 생략·수직귀선 가속'
            : speedMul >= 2
              ? '5속·수직귀선 가속'
              : '';
      write(
        speedMul > 1
          ? `AI 전투 전용 속도: ${speedMul}배속 (${detail} · 수동/스토리 1배속 자동 복원)`
          : 'AI 전투 속도: 보통 (1배속 · 원래 게임 설정 복원)',
      );
    };
  }
  panel.hidden = false;

  const terrain = (map: number): Uint8Array | null => {
    try {
      maps ??= loadBattleMaps(files.get('HEXZMAP.R3')!);
      return maps[map]?.terrain ?? null;
    } catch {
      return null;
    }
  };

  const getFallbackItems = (): { value: number; type: number; name?: string }[] | null => {
    if (fallbackItems !== undefined) return fallbackItems;
    try {
      const bak = files.get('BAKDATA.R3');
      fallbackItems = bak ? parseBakData(bak).items.map((it) => ({ value: it.power, type: it.type, name: it.name })) : null;
    } catch {
      fallbackItems = null;
    }
    return fallbackItems;
  };

  let activeBattleKey = '';
  const visitedTreasures = new Set<string>();
  const visitedAmbushes = new Set<string>();

  const getStageIntel = (s: BattleState): StageIntel | null => {
    const ctx = s.scriptContext;
    if (!ctx) return null;
    const bKey = `${ctx.chapter}:${ctx.stage}:${ctx.block}:${s.map}`;
    if (bKey !== activeBattleKey || s.turn === 0) {
      activeBattleKey = bKey;
      visitedTreasures.clear();
      visitedAmbushes.clear();
    }
    let stages = chapterCache.get(ctx.chapter);
    if (stages === undefined) {
      try {
        const dFile = files.get(`SNR${ctx.chapter}D.R3`);
        stages = dFile ? parseChapterStages(ctx.chapter, dFile) : null;
      } catch {
        stages = null;
      }
      chapterCache.set(ctx.chapter, stages);
    }
    const stage = stages?.[ctx.stage] ?? null;
    const intel = analyzeStageIntel(s, stage);
    if (!intel) return null;

    let treasuresChanged = false;
    let remainingTreasures = intel.treasures;
    if (intel.treasures?.length) {
      for (const tr of intel.treasures) {
        const k = `${tr.officer}:${tr.x1},${tr.y1},${tr.x2},${tr.y2}`;
        if (visitedTreasures.has(k)) continue;
        const stepped = s.ours.some(
          (u) =>
            (tr.officer === 0x400 || u.officer === tr.officer) &&
            u.x >= tr.x1 &&
            u.x <= tr.x2 &&
            u.y >= tr.y1 &&
            u.y <= tr.y2,
        );
        if (stepped) visitedTreasures.add(k);
      }
      remainingTreasures = intel.treasures.filter(
        (tr) => !visitedTreasures.has(`${tr.officer}:${tr.x1},${tr.y1},${tr.x2},${tr.y2}`),
      );
      treasuresChanged = remainingTreasures.length !== intel.treasures.length;
    }

    let ambushesChanged = false;
    let remainingAmbushes = intel.ambushes;
    if (intel.ambushes?.length) {
      for (const am of intel.ambushes) {
        if (am.kind !== 'area') continue;
        const k = `area:${am.officer}:${am.x1},${am.y1},${am.x2},${am.y2}`;
        if (visitedAmbushes.has(k)) continue;
        const stepped = s.ours.some(
          (u) =>
            (am.officer === 0x400 || u.officer === am.officer) &&
            u.x >= am.x1 &&
            u.x <= am.x2 &&
            u.y >= am.y1 &&
            u.y <= am.y2,
        );
        if (stepped) visitedAmbushes.add(k);
      }
      remainingAmbushes = intel.ambushes.filter(
        (am) => am.kind !== 'area' || !visitedAmbushes.has(`area:${am.officer}:${am.x1},${am.y1},${am.x2},${am.y2}`),
      );
      ambushesChanged = remainingAmbushes.length !== intel.ambushes.length;
    }

    if (!treasuresChanged && !ambushesChanged) return intel;
    return {
      ...intel,
      ...(treasuresChanged ? { treasures: remainingTreasures } : {}),
      ...(ambushesChanged ? { ambushes: remainingAmbushes } : {}),
    };
  };

  const ensurePool = (): Worker[] => {
    if (typeof Worker === 'undefined') return [];
    if (workerPool.length === 0) {
      try {
        workerPool.push(new Worker(new URL('./planner.worker.ts', import.meta.url), { type: 'module' }));
      } catch {
        // Worker unavailable
      }
    }
    return workerPool;
  };

  const resetPool = () => {
    for (const w of workerPool) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    workerPool = [];
  };

  const callWorker = (w: Worker, req: PlannerWorkerRequest, timeoutMs: number): Promise<PlannerWorkerResponse | null> =>
    new Promise<PlannerWorkerResponse | null>((resolve) => {
      let settled = false;
      const done = (res: PlannerWorkerResponse | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
        resolve(res);
      };
      const onMsg = (ev: MessageEvent<PlannerWorkerResponse>) => {
        if (ev.data?.id !== req.id) return;
        done(ev.data);
      };
      const onErr = () => {
        resetPool();
        done(null);
      };
      const timer = setTimeout(() => {
        resetPool();
        done(null);
      }, timeoutMs);
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      w.postMessage(req);
    });

  const planWithWorkerPool = async (
    s: BattleState,
    mapTerrain: Uint8Array | null,
    items: { value: number; type: number; name?: string }[] | null,
    stageIntel: StageIntel | null,
  ): Promise<{ plan: DirectPlanResult | null; workersUsed: number }> => {
    const pool = ensurePool();
    if (pool.length === 0) return { plan: null, workersUsed: 0 };
    const resp = await callWorker(
      pool[0],
      { kind: 'plan', id: ++workerReqId, state: s, terrain: mapTerrain, itemTable: items, stageIntel },
      15000,
    );
    return { plan: resp?.directResult ?? null, workersUsed: 1 };
  };

  box.onchange = async () => {
    on = box.checked;
    saveOn(on);
    syncAiState();
    const ci = getCi();
    if (ci) await ci.fsWriteFile(ORDER_FILE, Uint8Array.of(on ? 0 : ORDERS_OFF));
    write(on ? '커스텀 AI 켜짐 (자동전투 중인 턴부터 적용)' : '커스텀 AI 꺼짐 (자동전투는 게임 AI로 진행)');
  };

  const read = (ci: BridgeCI) =>
    Promise.race([
      ci.fsReadFile(STATE_FILE).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);

  setInterval(async () => {
    const ci = getCi();
    if (!on || busy || !ci) return;
    busy = true;
    try {
      const data = await read(ci);
      if (!data || data.length !== STATE_SIZE_WITH_TERRAIN || data[0] === 0 || !on) {
        return;
      }
      const fp = stateFingerprint(data);
      if (fp === lastStateKey) {
        return;
      }
      const s = parseState(data);
      if (!s) return;

      const mapTerrain = s.liveTerrain ?? terrain(s.map);
      const stageIntel = getStageIntel(s);
      const items = s.itemTable ?? getFallbackItems();
      const lookup = items ? (id: number) => items[id] : undefined;
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const useTacticalSolver = llmCfg.enabled;
      if (liveEl) {
        liveEl.textContent = useTacticalSolver
          ? llmCfg.solverOnly
            ? `${s.turn + 1}턴 1599 로컬 솔버 수읽기 중…`
            : `${s.turn + 1}턴 LLM+50ms 수읽기 중…`
          : `${s.turn + 1}턴 수읽기 중…`;
        liveEl.classList.add('is-busy');
      }

      const planOpts: DirectPlanOptions = {
        items: lookup,
        stageIntel,
        allowFarm: true,
        verifySafety: true,
      };
      const { plan: workerPlan, workersUsed } = await planWithWorkerPool(s, mapTerrain, items, stageIntel);
      let directPlan = workerPlan;
      if (!directPlan) {
        directPlan = planDirectTurn(s, mapTerrain, planOpts);
      }

      let chosenActions = directPlan.actions;
      let llmTag = '';
      let llmReasonLine = '';
      if (useTacticalSolver) {
        try {
          await initWasmPlanner();
          const ctx = s.scriptContext;
          const battleKey = ctx ? `${ctx.chapter}:${ctx.stage}:${ctx.block}:${s.map}` : `map:${s.map}`;
          const battleLabel = ctx ? `ch${ctx.chapter} st${ctx.stage} map${s.map}` : `map${s.map}`;
          const cmd = getOrCreateLlmCommander(battleKey, s.turn);
          const work = buildWorkingState(
            s,
            mapTerrain ?? new Uint8Array(s.width * s.height),
            lookup ?? DEFAULT_ITEM_LOOKUP,
            1,
          );
          const llmRes = await cmd.planTurn(s, work.ai, work.cs, mapTerrain, stageIntel, directPlan, planOpts, battleLabel);
          if (llmRes.actions.length > 0) {
            chosenActions = llmRes.actions;
            const tierLbl = llmRes.tier ?? llmRes.source;
            llmTag = llmCfg.solverOnly ? `SOLVER·${tierLbl}` : `LLM·${tierLbl}`;
            if (llmRes.reasoning) {
              llmReasonLine = `  [전략] ${llmRes.reasoning.slice(0, 220)}`;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setLlmStatus(`[전술 솔버 예외] ${msg} — Rust WASM으로 자동 대체됨`, 'err');
          llmReasonLine = `  ⚠️ 전술 솔버 예외(${msg}) — Rust WASM AI로 안전 대체`;
        }
      }

      if (liveEl) liveEl.classList.remove('is-busy');
      if (!on) {
        if (liveEl) liveEl.textContent = '';
        return;
      }

      // Guard against battle/save reload or mid-plan abort: re-read AISTATE.BIN before writing
      // AIORDER.BIN so a stale plan can never leak into a new turn or battle.
      const fresh = await read(ci);
      if (!fresh || fresh.length !== STATE_SIZE_WITH_TERRAIN || stateFingerprint(fresh) !== fp) {
        return;
      }

      const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
      await ci.fsWriteFile(ORDER_FILE, directOrderFile(s.seq, chosenActions));
      lastStateKey = fp;

      const mpWarnings = s.ours
        .filter(hasMpOverflowRisk)
        .map((u) => `  [주의] ${u.name}: 지력94·Lv.${u.level} (Lv.99 시 maxMp=0 버그 방지)`);
      const intelLines = describeStageIntel(stageIntel, s).map((l) => `  [전장] ${l}`);
      const turnInfo = s.turnLimit > 0 ? `${s.turn + 1}/${s.turnLimit}턴` : `${s.turn + 1}턴`;
      const workerTag = workersUsed >= 2 ? ` · ${workersUsed}워커병렬` : '';
      const summaryLine = llmTag
        ? `[${llmTag}] ${chosenActions.length}부대 · ${elapsedMs}ms`
        : `${directPlan.summary}${workerTag} · ${elapsedMs}ms`;
      if (liveEl) {
        liveEl.textContent = llmTag
          ? `${s.turn + 1}턴 완료 · ${llmTag} (${elapsedMs}ms)`
          : `${s.turn + 1}턴 완료 · ${elapsedMs}ms`;
      }
      const nameBySlot = new Map(s.ours.map((u) => [u.slot, u.name || `부대#${u.slot}`]));
      write(
        turnInfo,
        `  ${summaryLine}`,
        ...(llmReasonLine ? [llmReasonLine] : []),
        ...intelLines,
        ...mpWarnings,
        ...chosenActions.map((a) => `  ${nameBySlot.get(a.slot) ?? `부대#${a.slot}`}: ${a.text} (${a.destX},${a.destY})`),
      );
    } finally {
      busy = false;
    }
  }, POLL_MS);
}
