// Classic mode: the page side of the custom AI (커스텀 AI). See commander.ts for the file format
// and the strategy, autobattle.ts and asm/aiblob.asm for the game side.

import { AI_BLOB } from './autobattle';
import {
  decide,
  decideActions,
  decideItemActions,
  DEFAULT_STRATEGY,
  describeChanges,
  describeStrategy,
  EVOLVED_STRATEGY,
  FARMING_STRATEGY,
  hasMpOverflowRisk,
  orderFile,
  ORDER_FILE,
  ORDERS_OFF,
  parseState,
  resolveStrategy,
  sanitizeStrategy,
  STATE_FILE,
  STATE_SIZE,
  type BattleState,
  type ItemAction,
  type Order,
  type PreMove,
  type Strategy,
  type TacticAction,
} from './commander';
import {
  adaptFromTurn,
  createLearningMemory,
  DEFAULT_BENCHMARKS,
  DEFAULT_SEEDS,
  evolveStrategyAsync,
  type LearningMemory,
} from './evolver';
import { loadBattleMaps, type BattleMap } from './engine/battle/map';
import type { Stage } from './formats/scenario';
import { parseBakData } from './formats/tables';
import type { GameFiles } from './gamefiles';
import {
  BATTLE_PHASE_LABEL,
  compareRollout,
  DEFAULT_VERIFY_SEEDS,
  planKey,
  planTurn,
  type CandidatePlan,
  type PlanResult,
  type RolloutSummary,
} from './planner';
import { directOrderFile } from './direct';
import { planDirectTurn, type DirectPlanResult } from './directplanner';
import type { PlannerWorkerRequest, PlannerWorkerResponse } from './planner.worker';
import { analyzeCampaignCoach, CAMPAIGN_2099_BRANCHES, tacticBookSpec } from './level99';
import { analyzeStageIntel, describeStageIntel, parseChapterStages, type StageIntel } from './stageintel';

export interface BridgeCI {
  fsReadFile(file: string): Promise<Uint8Array>;
  fsWriteFile(file: string, contents: Uint8Array): Promise<void>;
}

const STORE_KEY = 'hero-custom-ai';
const LOOKAHEAD_KEY = 'hero-custom-ai-lookahead';
const BUDGET_KEY = 'hero-custom-ai-budget';
const SPEED_KEY = 'hero-custom-ai-speed';
const SPEED_FILE = 'AISPEED';
const STRATEGY_KEY = 'hero-custom-ai-strategy';
const MEMORY_KEY = 'hero-custom-ai-memory';
const PRIORITY_KEY = 'hero-rea-priority-officers';
const PROMPT_KEY = 'hero-custom-ai-prompt';
const API_KEY = 'hero-anthropic-api-key';
const POLL_MS = 50;
const LOG_LINES = 40;
const DEFAULT_BUDGET_MS = 29000;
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
    // only a convenience
  }
}

const loadOn = () => load(STORE_KEY) === '1';
const saveOn = (on: boolean) => save(STORE_KEY, on ? '1' : '0');
const loadLookahead = () => load(LOOKAHEAD_KEY) !== '0';
const saveLookahead = (on: boolean) => save(LOOKAHEAD_KEY, on ? '1' : '0');
const loadBudget = () => {
  const v = Number(load(BUDGET_KEY));
  return Number.isFinite(v) && v >= 200 && v <= 30000 ? v : DEFAULT_BUDGET_MS;
};
const saveBudget = (ms: number) => save(BUDGET_KEY, String(ms));
const loadSpeed = () => {
  const v = Number(load(SPEED_KEY));
  return Number.isInteger(v) && v >= 1 && v <= 10 ? v : DEFAULT_SPEED_MUL;
};
const saveSpeed = (mul: number) => save(SPEED_KEY, String(mul));

function loadPriorityOfficers(): Set<number> {
  const raw = load(PRIORITY_KEY);
  if (!raw) return new Set();
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0));
  } catch {
    return new Set();
  }
}

function savePriorityOfficers(set: ReadonlySet<number>) {
  save(PRIORITY_KEY, set.size ? JSON.stringify([...set]) : null);
}

function loadStrategy(): Strategy {
  const raw = load(STRATEGY_KEY);
  if (!raw) return DEFAULT_STRATEGY;
  try {
    return sanitizeStrategy(JSON.parse(raw));
  } catch {
    return DEFAULT_STRATEGY;
  }
}

function loadMemory(): LearningMemory {
  const raw = load(MEMORY_KEY);
  if (!raw) return createLearningMemory();
  try {
    return { ...createLearningMemory(), ...(JSON.parse(raw) as Partial<LearningMemory>) };
  } catch {
    return createLearningMemory();
  }
}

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

/** Wires the 커스텀 AI checkbox and log, and answers the game's AISTATE.BIN while it is on. */
export function startBridge(panel: HTMLElement, files: GameFiles, getCi: () => BridgeCI | null) {
  const box = panel.querySelector<HTMLInputElement>('.aimain') ?? panel.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const lookaheadBox = panel.querySelector<HTMLInputElement>('.ailookahead');
  const budgetSelect = panel.querySelector<HTMLSelectElement>('.aibudget');
  const speedSelect = panel.querySelector<HTMLSelectElement>('.aispeed');
  const log = panel.querySelector<HTMLElement>('.ailog')!;
  const logCountEl = panel.querySelector<HTMLElement>('.ailog-count');
  const logCopyBtn = panel.querySelector<HTMLButtonElement>('.ailog-copy');
  const logClearBtn = panel.querySelector<HTMLButtonElement>('.ailog-clear');
  const statusEl = panel.querySelector<HTMLElement>('.aistatus');
  const liveEl = panel.querySelector<HTMLElement>('.ailive');
  const coachPillEl = panel.querySelector<HTMLElement>('.aicoach-pill');
  const coachMetaEl = panel.querySelector<HTMLElement>('.coach-meta');
  const coachMetricsEl = panel.querySelector<HTMLElement>('.coach-metrics');
  const coachRosterEl = panel.querySelector<HTMLElement>('.coach-roster');
  const coachTipsEl = panel.querySelector<HTMLElement>('.coach-tips');
  const coachBranchesEl = panel.querySelector<HTMLElement>('.coach-branches');
  const coachClearPinsBtn = panel.querySelector<HTMLButtonElement>('.coach-clear-pins');
  let on = loadOn();
  let lookaheadOn = loadLookahead();
  let budgetMs = loadBudget();
  let speedMul = loadSpeed();
  let maps: BattleMap[] | null = null;
  let fallbackItems: { value: number; type: number; name?: string }[] | null | undefined;
  const chapterCache = new Map<number, Stage[] | null>();
  const workers: Worker[] = [];
  let workerReqId = 0;
  let lastSeq = -1;
  let busy = false;
  let strategy = loadStrategy();
  let memory = loadMemory();
  const priorityOfficers = loadPriorityOfficers();
  let lastState: BattleState | null = null;
  let lastUnits: string[] = [];

  const syncAiState = () => {
    panel.dataset.aiOff = on ? '0' : '1';
  };
  const syncLogCount = () => {
    if (!logCountEl) return;
    const n = log.childElementCount;
    logCountEl.textContent = String(n);
    logCountEl.hidden = n === 0;
  };

  const renderBranches = (branches: typeof CAMPAIGN_2099_BRANCHES) => {
    if (!coachBranchesEl) return;
    coachBranchesEl.replaceChildren();
    for (const b of branches) {
      const card = document.createElement('div');
      card.className = 'coach-branch';
      const head = document.createElement('b');
      head.textContent = `[${b.chapter}장] ${b.title} → ${b.choice}`;
      const body = document.createElement('div');
      body.textContent = b.reason;
      card.append(head, body);
      coachBranchesEl.append(card);
    }
  };

  const renderCoach = (s: BattleState | null) => {
    if (coachClearPinsBtn) coachClearPinsBtn.hidden = priorityOfficers.size === 0;
    if (!s) {
      if (coachPillEl) {
        coachPillEl.hidden = priorityOfficers.size === 0;
        if (priorityOfficers.size > 0) coachPillEl.textContent = `★${priorityOfficers.size}`;
      }
      if (coachMetaEl) coachMetaEl.textContent = '전투 시작 대기 중';
      if (coachMetricsEl) coachMetricsEl.replaceChildren();
      if (coachRosterEl) {
        coachRosterEl.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'coach-empty';
        empty.textContent = '전투 중 자동전투를 켜면 출진 장수별 Lv.99 진행도와 ★ 최우선 육성 핀이 여기에 표시됩니다.';
        coachRosterEl.append(empty);
      }
      if (coachTipsEl) coachTipsEl.replaceChildren();
      renderBranches(CAMPAIGN_2099_BRANCHES.slice(0, 6));
      return;
    }

    const report = analyzeCampaignCoach(s, priorityOfficers);
    if (coachPillEl) {
      coachPillEl.hidden = false;
      coachPillEl.textContent =
        priorityOfficers.size > 0
          ? `${report.lv99Count}/${report.totalDeployed} · ★${priorityOfficers.size}`
          : `${report.lv99Count}/${report.totalDeployed}`;
    }
    if (coachMetaEl) {
      const turnText = report.turnLimit > 0 ? `${report.turn}/${report.turnLimit}턴 (잔여 ${report.remainingTurns}턴)` : `${report.turn}턴`;
      coachMetaEl.textContent = `${report.chapter}장 · ${turnText}`;
    }
    if (coachMetricsEl) {
      coachMetricsEl.replaceChildren();
      const addMetric = (label: string, value: string) => {
        const span = document.createElement('span');
        span.className = 'coach-metric';
        const b = document.createElement('b');
        b.textContent = value;
        span.append(`${label} `, b);
        coachMetricsEl.append(span);
      };
      addMetric('Lv.99', `${report.lv99Count}/${report.totalDeployed}명`);
      addMetric('군악대', `${report.bandCount}기`);
      if (report.estimatedDrainExp > 0) addMetric('잔여 착즙 예상', `+${report.estimatedDrainExp.toLocaleString()} EXP`);
      if (report.recommendedBossFinisher) addMetric('보스 막타 추천', report.recommendedBossFinisher.name);
      if (report.yieldNames.length) addMetric('막타 양보', report.yieldNames.join('·'));
    }
    if (coachRosterEl) {
      coachRosterEl.replaceChildren();
      for (const u of report.units) {
        const row = document.createElement('div');
        row.className = 'coach-row';
        if (u.isPinned) row.classList.add('is-pinned');
        if (u.isYielding) row.classList.add('is-yielding');

        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = u.isPinned ? 'coach-pin is-pinned' : 'coach-pin';
        pinBtn.textContent = u.isPinned ? '★' : '☆';
        pinBtn.title = u.isPinned ? `${u.name} 최우선 육성 해제` : `${u.name} 최우선 육성 지정 (막타·경험치 집중)`;
        pinBtn.onclick = () => {
          if (priorityOfficers.has(u.officer)) priorityOfficers.delete(u.officer);
          else priorityOfficers.add(u.officer);
          savePriorityOfficers(priorityOfficers);
          renderCoach(lastState);
        };

        const main = document.createElement('div');
        main.className = 'coach-row-main';
        const top = document.createElement('div');
        top.className = 'coach-row-top';
        const nameEl = document.createElement('span');
        nameEl.className = 'coach-name';
        nameEl.textContent = u.bookCount > 0 ? `${u.name} (병법서 ${u.bookCount})` : u.name;
        const lvEl = document.createElement('span');
        lvEl.className = 'coach-lv';
        lvEl.textContent = `Lv.${u.level}.${String(u.exp).padStart(2, '0')}`;
        top.append(nameEl, lvEl);

        const sub = document.createElement('div');
        sub.className = 'coach-row-sub';
        const tagEl = document.createElement('span');
        tagEl.className = 'coach-tag';
        tagEl.textContent = u.tag;
        const remEl = document.createElement('span');
        remEl.textContent = u.remainingExp > 0 ? `잔여 ${u.remainingExp.toLocaleString()}` : '완료';
        sub.append(tagEl, remEl);

        main.append(top, sub);
        row.append(pinBtn, main);
        coachRosterEl.append(row);
      }
    }
    if (coachTipsEl) {
      coachTipsEl.replaceChildren();
      for (const tip of report.actionTips) {
        const div = document.createElement('div');
        div.className = 'coach-tip';
        div.textContent = tip;
        coachTipsEl.append(div);
      }
    }
    renderBranches(report.branchTips.length ? report.branchTips : CAMPAIGN_2099_BRANCHES);
  };

  if (coachClearPinsBtn) {
    coachClearPinsBtn.onclick = () => {
      priorityOfficers.clear();
      savePriorityOfficers(priorityOfficers);
      renderCoach(lastState);
    };
  }

  // Wire single-open collapsible drawers in the AI toolbar.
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
      const isAlreadyOpen = tab.classList.contains('is-active');
      setDrawer(isAlreadyOpen ? null : target);
    };
  }
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setDrawer(null);
  });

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
        // Clipboard permission unavailable; ignore silently.
      }
    };
  }
  if (logClearBtn) {
    logClearBtn.onclick = () => {
      log.replaceChildren();
      syncLogCount();
    };
  }

  box.checked = on;
  syncAiState();
  renderCoach(null);
  if (lookaheadBox) {
    lookaheadBox.checked = lookaheadOn;
    lookaheadBox.onchange = () => {
      lookaheadOn = lookaheadBox.checked;
      saveLookahead(lookaheadOn);
      write(lookaheadOn ? `선견 수읽기 켜짐 (최대 ${(budgetMs / 1000).toFixed(1)}초/턴)` : '선견 수읽기 꺼짐 (즉시 휴리스틱 명령)');
    };
  }
  if (budgetSelect) {
    budgetSelect.value = String(budgetMs);
    budgetSelect.onchange = () => {
      const v = Number(budgetSelect.value);
      budgetMs = Number.isFinite(v) && v >= 200 && v <= 30000 ? v : DEFAULT_BUDGET_MS;
      saveBudget(budgetMs);
    };
  }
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
  setupPrompt();

  // Newest entry first; an entry is one turn's orders.
  const write = (...lines: string[]) => {
    const div = document.createElement('div');
    div.textContent = lines.join('\n');
    log.prepend(div);
    while (log.childElementCount > LOG_LINES) log.lastElementChild!.remove();
    syncLogCount();
  };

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

    // Mark any treasure zone already occupied by an eligible ally as collected so one-shot events
    // without IF-flag guards never magnetize units back to an empty square for the rest of the battle!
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

    // Mark any area ambush zone already stepped into by an eligible ally as sprung so one-shot
    // trigger-11 events without IF-flag guards never apply phantom -45k ambush penalties for all 30 turns!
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

  const desiredWorkers = () => {
    if (typeof Worker === 'undefined') return 0;
    const hw = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
    return Math.max(1, Math.min(6, hw - 1));
  };

  const ensureWorkerPool = (count: number): Worker[] => {
    if (typeof Worker === 'undefined' || count <= 0) return [];
    while (workers.length < count) {
      try {
        workers.push(new Worker(new URL('./planner.worker.ts', import.meta.url), { type: 'module' }));
      } catch {
        break;
      }
    }
    return workers.slice(0, count);
  };

  const resetWorker = (w: Worker) => {
    const idx = workers.indexOf(w);
    if (idx >= 0) workers.splice(idx, 1);
    try {
      w.terminate();
    } catch {
      // ignore
    }
  };

  const callWorker = (
    w: Worker,
    req: PlannerWorkerRequest,
    timeoutMs: number,
  ): Promise<PlannerWorkerResponse | null> =>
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
        resetWorker(w);
        done(null);
      };
      const timer = setTimeout(() => {
        resetWorker(w);
        done(null);
      }, timeoutMs);
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      w.postMessage(req);
    });

  const candidateKey = planKey;

  const runLookahead = async (
    s: BattleState,
    mapTerrain: Uint8Array | null,
    st: Strategy,
    stageIntel: StageIntel | null,
  ): Promise<PlanResult | null> => {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let minPairDist = Infinity;
    for (const u of s.ours) {
      for (const e of s.enemies) {
        const d = Math.abs(u.x - e.x) + Math.abs(u.y - e.y);
        if (d < minPairDist) minPairDist = d;
      }
    }
    const remTurns = s.turnLimit > 0 ? s.turnLimit - (s.turn + 1) : Infinity;
    const quietNonContact = (s.enemies.length === 0 || minPairDist >= 10) && remTurns > 8;
    const safeBudget = quietNonContact ? Math.min(budgetMs, 3500) : Math.min(budgetMs, 29000);
    const maxDepth = safeBudget >= 8000 ? 4 : 3;
    const items = s.itemTable ?? getFallbackItems();
    const wantWorkers = safeBudget >= 3000 ? desiredWorkers() : Math.min(1, desiredWorkers());
    const pool = ensureWorkerPool(wantWorkers);

    const priorityList = priorityOfficers.size ? [...priorityOfficers] : undefined;

    if (pool.length === 0) {
      const lookup = items ? (id: number) => items[id] : undefined;
      return planTurn(s, mapTerrain, st, {
        budgetMs: safeBudget,
        maxDepth,
        items: lookup,
        stageIntel,
        priorityOfficers: priorityList,
      });
    }

    // Single worker path (fast budgets < 3s or 1-core hosts)
    if (pool.length === 1) {
      const id = ++workerReqId;
      const resp = await callWorker(
        pool[0],
        {
          kind: 'plan',
          id,
          state: s,
          terrain: mapTerrain,
          strategy: st,
          budgetMs: safeBudget,
          maxDepth,
          itemTable: items,
          stageIntel,
          priorityOfficers: priorityList,
        },
        safeBudget + 4000,
      );
      return resp?.result ?? null;
    }

    // Multi-core Portfolio Parallel Search: run K diversified workers simultaneously (skipping redundant per-worker
    // 17-seed shootouts so every core devotes 100% of searchBudget to deeper LNS/pair search), then run ONE unified
    // parallel 17-seed shootout across every core's best candidates!
    const searchBudget = Math.max(1200, Math.floor(safeBudget * 0.84));
    const responses = await Promise.all(
      pool.map((w, idx) =>
        callWorker(
          w,
          {
            kind: 'plan',
            id: ++workerReqId,
            state: s,
            terrain: mapTerrain,
            strategy: st,
            budgetMs: searchBudget,
            maxDepth,
            itemTable: items,
            stageIntel,
            portfolioVariant: idx,
            skipFinalShootout: true,
            priorityOfficers: priorityList,
          },
          searchBudget + 3500,
        ),
      ),
    );
    const valid = responses.map((r) => r?.result).filter((r): r is PlanResult => Boolean(r));
    if (!valid.length) return null;

    const totalEvaluated = valid.reduce((acc, r) => acc + r.evaluated, 0);
    const maxDepthReached = Math.max(...valid.map((r) => r.depthReached));

    // Deduplicate top candidates in rank-first order (every worker's #1 best first, sorted lexicographically, then #2, then #3)
    // so later cores (Workers 3..5) never get silently truncated before the 17-seed shootout!
    const sortedWorkers = valid.slice().sort((a, b) => compareRollout(b.best, a.best));
    const workerLists = sortedWorkers.map((r) =>
      r.topCandidates?.length
        ? r.topCandidates
        : [{ label: 'worker', orders: r.orders, actions: r.actions, itemActions: r.itemActions, preMoves: r.preMoves }],
    );
    const maxRank = Math.max(...workerLists.map((l) => l.length));
    const uniqCandidates: CandidatePlan[] = [];
    const seen = new Set<string>();
    for (let rank = 0; rank < maxRank; rank++) {
      for (const list of workerLists) {
        const c = list[rank];
        if (!c) continue;
        const k = candidateKey(c);
        if (!seen.has(k)) {
          seen.add(k);
          uniqCandidates.push(c);
        }
      }
    }

    // Pick initial best across workers; if >= 2 unique candidates and time remains, run parallel 17-seed shootout!
    const winner = sortedWorkers[0];
    let bestOrders = winner.orders;
    let bestActions = winner.actions;
    let bestItems = winner.itemActions;
    let bestPreMoves = winner.preMoves;
    let bestEval: RolloutSummary = winner.best;
    let verifiedTag = '';

    const elapsedSoFar = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const remMs = safeBudget - elapsedSoFar;
    const livePool = ensureWorkerPool(pool.length);
    if (uniqCandidates.length >= 2 && remMs >= 250 && livePool.length >= 1) {
      const topShoot = uniqCandidates.slice(0, Math.min(12, uniqCandidates.length));
      const chunks: CandidatePlan[][] = Array.from({ length: Math.min(livePool.length, topShoot.length) }, () => []);
      topShoot.forEach((c, i) => chunks[i % chunks.length].push(c));
      const evalResps = await Promise.all(
        chunks.map((chunk, i) =>
          callWorker(
            livePool[i],
            {
              kind: 'eval',
              id: ++workerReqId,
              state: s,
              terrain: mapTerrain,
              strategy: st,
              candidates: chunk,
              depth: maxDepthReached,
              seeds: DEFAULT_VERIFY_SEEDS,
              itemTable: items,
              stageIntel,
              priorityOfficers: priorityList,
            },
            Math.max(800, remMs + 1500),
          ),
        ),
      );
      const scoredShoot: { cand: CandidatePlan; ev: RolloutSummary }[] = [];
      evalResps.forEach((resp, i) => {
        if (!resp?.summaries) return;
        resp.summaries.forEach((ev, j) => {
          if (chunks[i][j]) scoredShoot.push({ cand: chunks[i][j], ev });
        });
      });
      if (scoredShoot.length >= 2) {
        scoredShoot.sort((a, b) => compareRollout(b.ev, a.ev));
        bestOrders = scoredShoot[0].cand.orders;
        bestActions = scoredShoot[0].cand.actions;
        bestItems = scoredShoot[0].cand.itemActions;
        bestPreMoves = scoredShoot[0].cand.preMoves;
        bestEval = scoredShoot[0].ev;
        verifiedTag = ' · 17시드 교차검증';
      }
    }

    const totalMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
    const tagMatch = /^((?:\[[^\]]+\])+)\s/.exec(winner.reason);
    const modeTag = tagMatch ? `${tagMatch[1]} ` : '';
    const coreReason = `${modeTag}${pool.length}코어 병렬 · 수읽기 ${maxDepthReached}턴(${maxDepthReached * 2}수) · ${totalMs}ms · ${totalEvaluated}개안${verifiedTag} · 유비 최소HP ${Math.round(bestEval.worstLeaderMinHpRatio * 100)}% · 피해 -${bestEval.avgAllyDmg}/적 -${bestEval.avgEnemyDmg} · +${bestEval.avgExp} EXP`;
    return {
      orders: bestOrders,
      actions: bestActions,
      itemActions: bestItems,
      preMoves: bestPreMoves,
      depthReached: maxDepthReached,
      evaluated: totalEvaluated,
      elapsedMs: totalMs,
      best: bestEval,
      baseline: winner.baseline,
      reason: coreReason,
      phase: winner.phase,
    };
  };

  box.onchange = async () => {
    on = box.checked;
    saveOn(on);
    syncAiState();
    const ci = getCi();
    // The game reads the first byte before each of its passes: 0xff means "do not wait".
    if (ci) await ci.fsWriteFile(ORDER_FILE, Uint8Array.of(on ? 0 : ORDERS_OFF));
    write(on ? '커스텀 AI 켜짐 (자동전투 중인 턴부터 적용)' : '커스텀 AI 꺼짐 (자동전투는 게임 AI로 진행)');
  };

  // The strategy prompt: Claude turns it into a Strategy once; the turns use it without waiting.
  function setupPrompt() {
    const text = panel.querySelector<HTMLTextAreaElement>('.aiprompt')!;
    const key = panel.querySelector<HTMLInputElement>('.aikey')!;
    const apply = panel.querySelector<HTMLButtonElement>('.aiapply')!;
    const farm = panel.querySelector<HTMLButtonElement>('.aifarm');
    const champ = panel.querySelector<HTMLButtonElement>('.aichamp');
    const evolve = panel.querySelector<HTMLButtonElement>('.aievolve');
    const gensSelect = panel.querySelector<HTMLSelectElement>('.aigens');
    const stopBtn = panel.querySelector<HTMLButtonElement>('.aistop');
    const reset = panel.querySelector<HTMLButtonElement>('.aireset')!;
    const status = panel.querySelector<HTMLElement>('.aistatus')!;
    const shown = panel.querySelector<HTMLElement>('.aistrategy')!;
    const pill = panel.querySelector<HTMLElement>('.aistrategy-pill');
    const settings = panel.querySelector<HTMLElement>('.aisettings')!;
    const json = panel.querySelector<HTMLElement>('.aijson')!;
    let evolveAbort: AbortController | null = null;
    const shortLabel = (s: Strategy): string => {
      if (s.summary === EVOLVED_STRATEGY.summary || s.summary.startsWith('진화 전략')) return '진화 챔피언';
      if (s.summary === FARMING_STRATEGY.summary || s.summary.includes('Lv.99')) return 'Lv.99 파밍';
      if (s.summary === DEFAULT_STRATEGY.summary) return '기본 전략';
      return '커스텀';
    };
    const show = () => {
      shown.textContent = strategy.summary;
      const label = shortLabel(strategy);
      if (pill) {
        pill.textContent = label;
        pill.title = strategy.summary;
      }
      champ?.classList.toggle('is-active', label === '진화 챔피언');
      farm?.classList.toggle('is-active', label === 'Lv.99 파밍');
      reset.classList.toggle('is-active', label === '기본 전략');
      settings.textContent = describeStrategy(strategy).join('\n');
      json.textContent = JSON.stringify(strategy, null, 2);
    };
    // js-dos listens for keys on window and cancels them (only type="text" inputs are spared), so
    // typing in the textarea or the password field would go to the game. Keep keys in the panel.
    for (const type of ['keydown', 'keyup', 'keypress']) panel.addEventListener(type, (e) => e.stopPropagation());
    text.value = load(PROMPT_KEY) ?? '';
    key.value = load(API_KEY) ?? '';
    show();
    key.onchange = () => save(API_KEY, key.value.trim() || null);
    if (farm) {
      farm.onclick = () => {
        strategy = FARMING_STRATEGY;
        save(STRATEGY_KEY, JSON.stringify(strategy));
        status.textContent = 'Lv.99 파밍 전략을 적용했습니다. 다음 자동전투 턴부터 동작합니다.';
        write(`전략 변경: ${strategy.summary}`);
        show();
      };
    }
    if (champ) {
      champ.onclick = () => {
        strategy = EVOLVED_STRATEGY;
        save(STRATEGY_KEY, JSON.stringify(strategy));
        status.textContent = '지형·사정거리·유비보호 챔피언(승률 97.2%, 유비사망 2/72, 최소HP 76%, +411 EXP/+1.99 Lv)을 적용했습니다.';
        write(`전략 변경: ${strategy.summary}`);
        show();
      };
    }
    if (stopBtn) {
      stopBtn.onclick = () => {
        evolveAbort?.abort();
        stopBtn.disabled = true;
      };
    }
    if (evolve) {
      evolve.onclick = async () => {
        const maxGen = Number(gensSelect?.value ?? 512) || 512;
        evolveAbort = new AbortController();
        evolve.disabled = true;
        if (gensSelect) gensSelect.disabled = true;
        if (stopBtn) {
          stopBtn.hidden = false;
          stopBtn.disabled = false;
        }
        status.textContent = `G0/${maxGen} · 시나리오 ${DEFAULT_BENCHMARKS.length}개 × 시드 ${DEFAULT_SEEDS.length}개 초기화 중...`;
        try {
          const res = await evolveStrategyAsync(strategy.farming ? strategy : FARMING_STRATEGY, {
            generations: maxGen,
            population: 12,
            elites: 3,
            patience: Math.min(350, Math.max(40, Math.floor(maxGen / 4))),
            restartEvery: 35,
            seeds: DEFAULT_SEEDS,
            rngSeed: Date.now() & 0xffff,
            chunkSize: maxGen >= 2048 ? 2 : 1,
            signal: evolveAbort.signal,
            onProgress(h) {
              status.textContent =
                `G${h.gen}/${maxGen} · 고유 ${h.uniqueEvaluated} (캐시 ${h.cacheHits}) · fit ${h.bestFitness} · 승률 ${Math.round(h.winRate * 100)}% · +${h.avgExp} EXP (+${h.avgLevels} Lv)`;
            },
          });
          strategy = res.bestStrategy;
          save(STRATEGY_KEY, JSON.stringify(strategy));
          const stopLabel =
            res.stoppedReason === 'aborted' ? '중단됨' : res.stoppedReason === 'converged' ? '조기 수렴' : '최대 세대 완료';
          status.textContent =
            `진화 ${stopLabel} (G${res.generationsRun}/${maxGen}, ${res.baseline.avgFitness} → ${res.best.avgFitness}). 승률 ${Math.round(res.best.winRate * 100)}%, 유비사망 ${res.best.leaderDeaths}건, 평균 +${res.best.avgExp} EXP (+${res.best.avgLevels} Lv)`;
          const topNiches = res.hallOfFame.slice(0, 5).map(
            (n) => `  [니치] ${n.key}: fit ${n.eval.avgFitness} / 승률 ${Math.round(n.eval.winRate * 100)}% / 유비사망 ${n.eval.leaderDeaths} / +${n.eval.avgExp} EXP (+${n.eval.avgLevels} Lv)`,
          );
          write(
            `자동 진화 ${stopLabel} (${res.improved ? '성능 향상' : '최적 유지'}, G${res.generationsRun}/${maxGen}, 고유 ${res.uniqueEvaluated}·캐시 ${res.cacheHits})`,
            `  기준: fit ${res.baseline.avgFitness} / 승률 ${Math.round(res.baseline.winRate * 100)}% / 유비사망 ${res.baseline.leaderDeaths} / +${res.baseline.avgExp} EXP (+${res.baseline.avgLevels} Lv)`,
            `  결과: fit ${res.best.avgFitness} / 승률 ${Math.round(res.best.winRate * 100)}% / 유비사망 ${res.best.leaderDeaths} / +${res.best.avgExp} EXP (+${res.best.avgLevels} Lv)`,
            ...topNiches,
          );
          show();
        } finally {
          evolveAbort = null;
          evolve.disabled = false;
          if (gensSelect) gensSelect.disabled = false;
          if (stopBtn) {
            stopBtn.hidden = true;
            stopBtn.disabled = false;
          }
        }
      };
    }
    reset.onclick = () => {
      strategy = DEFAULT_STRATEGY;
      memory = createLearningMemory();
      save(STRATEGY_KEY, null);
      save(MEMORY_KEY, null);
      status.textContent = '기본 전략으로 돌아왔습니다.';
      show();
    };
    apply.onclick = async () => {
      const prompt = text.value.trim();
      const apiKey = key.value.trim();
      if (!prompt) return void (status.textContent = '전략을 적어 주세요.');
      if (!apiKey) return void (status.textContent = 'Anthropic API 키를 넣어 주세요.');
      save(PROMPT_KEY, prompt);
      save(API_KEY, apiKey);
      apply.disabled = true;
      status.textContent = 'Claude가 전략을 설정으로 바꾸는 중...';
      try {
        // Loaded on first use, so the page does not carry the SDK until a prompt is applied.
        const { promptToStrategy } = await import('./strategyprompt');
        strategy = await promptToStrategy(apiKey, prompt, lastUnits);
        save(STRATEGY_KEY, JSON.stringify(strategy));
        const rules = strategy.rules.length ? ` 상황별 규칙 ${strategy.rules.length}개.` : '';
        const ignored = strategy.ignored.length ? ` 반영하지 못한 부분 ${strategy.ignored.length}개는 설정 보기에 있습니다.` : '';
        status.textContent = `적용했습니다. 다음 자동전투 턴부터 이 전략을 씁니다.${rules}${ignored}`;
        write(`전략 변경: ${strategy.summary}`);
        show();
      } catch (e) {
        const err = e as { status?: number; message?: string };
        status.textContent =
          err.status === 401 ? 'API 키가 맞지 않습니다.' : `전략을 만들지 못했습니다: ${err.message ?? String(e)}`;
      } finally {
        apply.disabled = false;
      }
    };
  }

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
      if (!data || data.length !== STATE_SIZE || data[0] === lastSeq || !on) return;
      const s = parseState(data);
      if (!s) return;
      lastState = s;
      lastUnits = s.ours.map((u) => u.name);
      renderCoach(s);
      const adapted = adaptFromTurn(s, strategy, memory);
      strategy = adapted.strategy;
      memory = adapted.memory;
      save(MEMORY_KEY, JSON.stringify(memory));
      if (adapted.notes.length) save(STRATEGY_KEY, JSON.stringify(strategy));
      const mapTerrain = terrain(s.map);
      const stageIntel = getStageIntel(s);
      const useDirectV3 = lookaheadOn && strategy.rules.length === 0;
      if (useDirectV3) {
        const tDirect0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (statusEl) statusEl.textContent = `${s.turn + 1}턴 직접지휘 수읽기 중...`;
        if (liveEl) {
          liveEl.textContent = `${s.turn + 1}턴 직접지휘 계산 중…`;
          liveEl.classList.add('is-busy');
        }
        const items = s.itemTable ?? getFallbackItems();
        const priorityList = priorityOfficers.size ? [...priorityOfficers] : undefined;
        const pool = ensureWorkerPool(Math.min(1, desiredWorkers()));
        let directPlan: DirectPlanResult | null = null;
        if (pool.length > 0) {
          const resp = await callWorker(
            pool[0],
            {
              kind: 'direct',
              id: ++workerReqId,
              state: s,
              terrain: mapTerrain,
              itemTable: items,
              stageIntel,
              priorityOfficers: priorityList,
              allowFarm: true,
            },
            Math.max(4000, Math.min(budgetMs, 15000)),
          );
          directPlan = resp?.directResult ?? null;
        }
        if (!directPlan) {
          const lookup = items ? (id: number) => items[id] : undefined;
          directPlan = planDirectTurn(s, mapTerrain, {
            items: lookup,
            stageIntel,
            priorityOfficers: priorityList,
            allowFarm: true,
            verifySafety: true,
          });
        }
        if (liveEl) liveEl.classList.remove('is-busy');
        if (!on) {
          if (liveEl) liveEl.textContent = '';
          return;
        }
        const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tDirect0);
        await ci.fsWriteFile(ORDER_FILE, directOrderFile(s.seq, directPlan.actions));
        lastSeq = s.seq;
        const mpWarnings = s.ours.filter(hasMpOverflowRisk).map((u) => `  [주의] ${u.name}: 지력94·Lv.${u.level} (Lv.99 시 maxMp=0 버그 방지)`);
        const intelLines = describeStageIntel(stageIntel, s).map((l) => `  [전장] ${l}`);
        const turnInfo = s.turnLimit > 0 ? `${s.turn + 1}/${s.turnLimit}턴` : `${s.turn + 1}턴`;
        const summaryLine = `${directPlan.summary} · ${elapsedMs}ms`;
        if (statusEl) statusEl.textContent = summaryLine;
        if (liveEl) liveEl.textContent = `${s.turn + 1}턴 완료 · ${elapsedMs}ms`;
        const nameBySlot = new Map(s.ours.map((u) => [u.slot, u.name || `부대#${u.slot}`]));
        write(
          turnInfo,
          `  ${summaryLine}`,
          ...intelLines,
          ...mpWarnings,
          ...directPlan.actions.map((a) => `  ${nameBySlot.get(a.slot) ?? `부대#${a.slot}`}: ${a.text} (${a.destX},${a.destY})`),
        );
        return;
      }

      const vipSlot =
        stageIntel?.defeatOfficer !== null && stageIntel?.defeatOfficer !== undefined
          ? ([...s.bySlot.values()].find((u) => u.slot < 15 && u.slot !== s.leader && u.officer === stageIntel.defeatOfficer)?.slot ??
            0xff)
          : 0xff;
      let orders: Order[];
      let actions: TacticAction[];
      let itemActions: ItemAction[];
      let preMoves: PreMove[] = [];
      let planNote: string | null = null;
      if (lookaheadOn) {
        if (statusEl) statusEl.textContent = `${s.turn + 1}턴 정밀 수읽기 중... (최대 ${(Math.min(budgetMs, 29000) / 1000).toFixed(1)}초)`;
        if (liveEl) {
          liveEl.textContent = `${s.turn + 1}턴 수읽기 중…`;
          liveEl.classList.add('is-busy');
        }
        const planned = await runLookahead(s, mapTerrain, strategy, stageIntel);
        if (liveEl) liveEl.classList.remove('is-busy');
        if (!on) {
          if (liveEl) liveEl.textContent = '';
          return;
        }
        if (planned) {
          orders = planned.orders;
          actions = planned.actions;
          itemActions = planned.itemActions;
          preMoves = planned.preMoves;
          planNote = planned.reason;
          if (statusEl) statusEl.textContent = planned.reason;
          const phaseText = planned.phase ? ` · ${BATTLE_PHASE_LABEL[planned.phase]}` : '';
          if (liveEl) liveEl.textContent = `${s.turn + 1}턴 완료${phaseText} · ${(planned.elapsedMs / 1000).toFixed(1)}초`;
        } else {
          orders = decide(s, mapTerrain, strategy);
          actions = decideActions(s, strategy, orders, vipSlot);
          itemActions = decideItemActions(s, orders, actions, vipSlot);
          if (statusEl) statusEl.textContent = '수읽기 시간 초과 → 즉시 휴리스틱 전략 적용';
          if (liveEl) liveEl.textContent = `${s.turn + 1}턴 즉시 적용`;
        }
      } else {
        orders = decide(s, mapTerrain, strategy);
        actions = decideActions(s, strategy, orders, vipSlot);
        itemActions = decideItemActions(s, orders, actions, vipSlot);
      }
      await ci.fsWriteFile(ORDER_FILE, orderFile(s, orders, actions, itemActions, preMoves, mapTerrain));
      lastSeq = s.seq;
      const { active } = resolveStrategy(s, strategy);
      const expSum = actions.reduce((acc, a) => acc + a.exp, 0);
      const mpWarnings = s.ours.filter(hasMpOverflowRisk).map((u) => `  [주의] ${u.name}: 지력94·Lv.${u.level} (Lv.99 시 maxMp=0 버그 방지)`);
      const intelLines = describeStageIntel(stageIntel, s).map((l) => `  [전장] ${l}`);
      const turnInfo = s.turnLimit > 0 ? `${s.turn + 1}/${s.turnLimit}턴` : `${s.turn + 1}턴`;
      const badges: string[] = [];
      if (preMoves.length) badges.push(`이동행동 ${preMoves.length}건`);
      if (actions.length) badges.push(`책략 ${actions.length}건, 예상 +${expSum} EXP`);
      const bookCount = itemActions.filter((ia) => tacticBookSpec(ia.itemId) !== null).length;
      const healCount = itemActions.length - bookCount;
      if (healCount) badges.push(`회복도구 ${healCount}건`);
      if (bookCount) badges.push(`병법서 ${bookCount}건`);
      write(
        badges.length ? `${turnInfo} (${badges.join(' · ')})` : turnInfo,
        ...(planNote ? [`  [수읽기] ${planNote}`] : []),
        ...intelLines,
        ...adapted.notes.map((n) => `  [학습] ${n}`),
        ...mpWarnings,
        ...active.map((r) => `  [규칙] ${r.note || describeChanges(r)}`),
        ...preMoves.map((m) => `  ${m.text}`),
        ...actions.map((a) => `  ${a.text}`),
        ...itemActions.map((ia) => `  ${ia.text}`),
        ...orders.map((o) => `  ${o.text}`),
      );
    } finally {
      busy = false;
    }
  }, POLL_MS);
}
