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
import { planTurn, type PlanResult } from './planner';
import type { PlannerWorkerRequest, PlannerWorkerResponse } from './planner.worker';
import { analyzeStageIntel, describeStageIntel, parseChapterStages, type StageIntel } from './stageintel';

export interface BridgeCI {
  fsReadFile(file: string): Promise<Uint8Array>;
  fsWriteFile(file: string, contents: Uint8Array): Promise<void>;
}

const STORE_KEY = 'hero-custom-ai';
const LOOKAHEAD_KEY = 'hero-custom-ai-lookahead';
const BUDGET_KEY = 'hero-custom-ai-budget';
const STRATEGY_KEY = 'hero-custom-ai-strategy';
const MEMORY_KEY = 'hero-custom-ai-memory';
const PROMPT_KEY = 'hero-custom-ai-prompt';
const API_KEY = 'hero-anthropic-api-key';
const POLL_MS = 200;
const LOG_LINES = 40;
const DEFAULT_BUDGET_MS = 29000;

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

/** Extra files for the emulator's drive C: the AI routine, the order file and an empty state file. */
export function bridgeFiles(): { path: string; contents: Uint8Array }[] {
  return [
    { path: 'AI', contents: AI_BLOB.slice() },
    { path: ORDER_FILE, contents: Uint8Array.of(loadOn() ? 0 : ORDERS_OFF) },
    // fsReadFile never settles for a missing file, so the file the page polls exists from the start.
    { path: STATE_FILE, contents: new Uint8Array(1) },
  ];
}

/** Wires the 커스텀 AI checkbox and log, and answers the game's AISTATE.BIN while it is on. */
export function startBridge(panel: HTMLElement, files: GameFiles, getCi: () => BridgeCI | null) {
  const box = panel.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const lookaheadBox = panel.querySelector<HTMLInputElement>('.ailookahead');
  const budgetSelect = panel.querySelector<HTMLSelectElement>('.aibudget');
  const log = panel.querySelector<HTMLElement>('.ailog')!;
  const statusEl = panel.querySelector<HTMLElement>('.aistatus');
  let on = loadOn();
  let lookaheadOn = loadLookahead();
  let budgetMs = loadBudget();
  let maps: BattleMap[] | null = null;
  let fallbackItems: { value: number; type: number; name?: string }[] | null | undefined;
  const chapterCache = new Map<number, Stage[] | null>();
  let worker: Worker | null = null;
  let workerReqId = 0;
  let lastSeq = -1;
  let busy = false;
  let strategy = loadStrategy();
  let memory = loadMemory();
  let lastUnits: string[] = [];
  box.checked = on;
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
  panel.hidden = false;
  setupPrompt();

  // Newest entry first; an entry is one turn's orders.
  const write = (...lines: string[]) => {
    const div = document.createElement('div');
    div.textContent = lines.join('\n');
    log.prepend(div);
    while (log.childElementCount > LOG_LINES) log.lastElementChild!.remove();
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

  const getStageIntel = (s: BattleState): StageIntel | null => {
    const ctx = s.scriptContext;
    if (!ctx) return null;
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
    return analyzeStageIntel(s, stage);
  };

  const ensureWorker = (): Worker | null => {
    if (worker) return worker;
    if (typeof Worker === 'undefined') return null;
    try {
      worker = new Worker(new URL('./planner.worker.ts', import.meta.url), { type: 'module' });
      return worker;
    } catch {
      return null;
    }
  };

  const runLookahead = (
    s: BattleState,
    mapTerrain: Uint8Array | null,
    st: Strategy,
    stageIntel: StageIntel | null,
  ): Promise<PlanResult | null> => {
    const safeBudget = Math.min(budgetMs, 29000);
    const maxDepth = safeBudget >= 8000 ? 4 : 3;
    const items = s.itemTable ?? getFallbackItems();
    const w = ensureWorker();
    if (!w) {
      const lookup = items ? (id: number) => items[id] : undefined;
      return Promise.resolve(planTurn(s, mapTerrain, st, { budgetMs: safeBudget, maxDepth, items: lookup, stageIntel }));
    }
    const id = ++workerReqId;
    return new Promise<PlanResult | null>((resolve) => {
      let settled = false;
      const done = (res: PlanResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
        resolve(res);
      };
      const onMsg = (ev: MessageEvent<PlannerWorkerResponse>) => {
        if (ev.data?.id !== id) return;
        done(ev.data.result ?? null);
      };
      const onErr = () => {
        worker?.terminate();
        worker = null;
        done(null);
      };
      const timer = setTimeout(() => {
        worker?.terminate();
        worker = null;
        done(null);
      }, safeBudget + 4000);
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      const req: PlannerWorkerRequest = {
        id,
        state: s,
        terrain: mapTerrain,
        strategy: st,
        budgetMs: safeBudget,
        maxDepth,
        itemTable: items,
        stageIntel,
      };
      w.postMessage(req);
    });
  };

  box.onchange = async () => {
    on = box.checked;
    saveOn(on);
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
    const settings = panel.querySelector<HTMLElement>('.aisettings')!;
    const json = panel.querySelector<HTMLElement>('.aijson')!;
    let evolveAbort: AbortController | null = null;
    const show = () => {
      shown.textContent = strategy.summary;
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
      lastUnits = s.ours.map((u) => u.name);
      const adapted = adaptFromTurn(s, strategy, memory);
      strategy = adapted.strategy;
      memory = adapted.memory;
      save(MEMORY_KEY, JSON.stringify(memory));
      if (adapted.notes.length) save(STRATEGY_KEY, JSON.stringify(strategy));
      const mapTerrain = terrain(s.map);
      const stageIntel = getStageIntel(s);
      let orders: Order[];
      let actions: TacticAction[];
      let itemActions: ItemAction[];
      let planNote: string | null = null;
      if (lookaheadOn) {
        if (statusEl) statusEl.textContent = `${s.turn + 1}턴 정밀 수읽기 중... (최대 ${(Math.min(budgetMs, 29000) / 1000).toFixed(1)}초)`;
        const planned = await runLookahead(s, mapTerrain, strategy, stageIntel);
        if (!on) return;
        if (planned) {
          orders = planned.orders;
          actions = planned.actions;
          itemActions = planned.itemActions;
          planNote = planned.reason;
          if (statusEl) statusEl.textContent = planned.reason;
        } else {
          orders = decide(s, mapTerrain, strategy);
          actions = decideActions(s, strategy, orders);
          itemActions = decideItemActions(s, orders, actions);
          if (statusEl) statusEl.textContent = '수읽기 시간 초과 → 즉시 휴리스틱 전략 적용';
        }
      } else {
        orders = decide(s, mapTerrain, strategy);
        actions = decideActions(s, strategy, orders);
        itemActions = decideItemActions(s, orders, actions);
      }
      await ci.fsWriteFile(ORDER_FILE, orderFile(s, orders, actions, itemActions));
      lastSeq = s.seq;
      const { active } = resolveStrategy(s, strategy);
      const expSum = actions.reduce((acc, a) => acc + a.exp, 0);
      const mpWarnings = s.ours.filter(hasMpOverflowRisk).map((u) => `  [주의] ${u.name}: 지력94·Lv.${u.level} (Lv.99 시 maxMp=0 버그 방지)`);
      const intelLines = describeStageIntel(stageIntel, s).map((l) => `  [전장] ${l}`);
      const turnInfo = s.turnLimit > 0 ? `${s.turn + 1}/${s.turnLimit}턴` : `${s.turn + 1}턴`;
      const badges: string[] = [];
      if (actions.length) badges.push(`책략 ${actions.length}건, 예상 +${expSum} EXP`);
      if (itemActions.length) badges.push(`회복도구 ${itemActions.length}건`);
      write(
        badges.length ? `${turnInfo} (${badges.join(' · ')})` : turnInfo,
        ...(planNote ? [`  [수읽기] ${planNote}`] : []),
        ...intelLines,
        ...adapted.notes.map((n) => `  [학습] ${n}`),
        ...mpWarnings,
        ...active.map((r) => `  [규칙] ${r.note || describeChanges(r)}`),
        ...actions.map((a) => `  ${a.text}`),
        ...itemActions.map((ia) => `  ${ia.text}`),
        ...orders.map((o) => `  ${o.text}`),
      );
    } finally {
      busy = false;
    }
  }, POLL_MS);
}
