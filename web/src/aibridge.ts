// Classic mode: the page side of the custom AI (커스텀 AI).
// Answers AISTATE.BIN with Format v3 direct-action packets (AIORDER.BIN) planned via
// reinforcement-aware macro playout + 3-4 turn real-engine beam search + learned V(s).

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
import type { PlannerWorkerRequest, PlannerWorkerResponse } from './planner.worker';
import { analyzeStageIntel, describeStageIntel, parseChapterStages, type StageIntel } from './stageintel';

export interface BridgeCI {
  fsReadFile(file: string): Promise<Uint8Array>;
  fsWriteFile(file: string, contents: Uint8Array): Promise<void>;
}

const STORE_KEY = 'hero-custom-ai';
const SPEED_KEY = 'hero-custom-ai-speed';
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

/** Wires the 커스텀 AI toggle, speed selector, and command log, answering AISTATE.BIN while on. */
export function startBridge(panel: HTMLElement, files: GameFiles, getCi: () => BridgeCI | null) {
  const box = panel.querySelector<HTMLInputElement>('.aimain') ?? panel.querySelector<HTMLInputElement>('input[type=checkbox]')!;
  const speedSelect = panel.querySelector<HTMLSelectElement>('.aispeed');
  const log = panel.querySelector<HTMLElement>('.ailog')!;
  const logCountEl = panel.querySelector<HTMLElement>('.ailog-count');
  const logCopyBtn = panel.querySelector<HTMLButtonElement>('.ailog-copy');
  const logClearBtn = panel.querySelector<HTMLButtonElement>('.ailog-clear');
  const liveEl = panel.querySelector<HTMLElement>('.ailive');

  let on = loadOn();
  let speedMul = loadSpeed();
  let maps: BattleMap[] | null = null;
  let fallbackItems: { value: number; type: number; name?: string }[] | null | undefined;
  const chapterCache = new Map<number, Stage[] | null>();
  let workerPool: Worker[] = [];
  let workerReqId = 0;
  let sessionToken = 0;
  let lastSeq = -1;
  let busy = false;

  const targetPoolSize = (): number => {
    const hc = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 2;
    return Math.min(3, Math.max(1, hc - 1));
  };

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

  box.checked = on;
  syncAiState();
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
    const want = targetPoolSize();
    while (workerPool.length < want) {
      try {
        workerPool.push(new Worker(new URL('./planner.worker.ts', import.meta.url), { type: 'module' }));
      } catch {
        break;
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

    // Small battles or single-core hosts: run directly on Worker 0 without multi-message round-trips
    if (pool.length === 1 || s.ours.length + s.enemies.length <= 8) {
      const resp = await callWorker(
        pool[0],
        { kind: 'plan', id: ++workerReqId, state: s, terrain: mapTerrain, itemTable: items, stageIntel },
        15000,
      );
      return { plan: resp?.directResult ?? null, workersUsed: 1 };
    }

    // Multi-core path: Stage 1 on Worker 0 -> parallel Stage 2 MC finalists across pool -> Stage 3 finalize on Worker 0
    const token = ++sessionToken;
    const st1 = await callWorker(
      pool[0],
      { kind: 'stage1', id: ++workerReqId, token, state: s, terrain: mapTerrain, itemTable: items, stageIntel },
      15000,
    );
    if (!st1 || st1.error) return { plan: null, workersUsed: 0 };
    if (st1.stage1Done) return { plan: st1.directResult ?? null, workersUsed: 1 };

    const tasks = st1.tasks ?? [];
    if (tasks.length === 0) return { plan: null, workersUsed: 0 };

    // Fan out finalists concurrently across workers (Worker 0 reuses its cached Stage 1 session!)
    const verifyPromises = tasks.map((task, idx) => {
      if (idx === 0) {
        return callWorker(
          pool[0],
          { kind: 'verify-cached', id: ++workerReqId, token, task },
          15000,
        );
      }
      const w = pool[idx % pool.length];
      return callWorker(
        w,
        { kind: 'verify', id: ++workerReqId, state: s, terrain: mapTerrain, itemTable: items, stageIntel, task },
        15000,
      );
    });
    const verifyResps = await Promise.all(verifyPromises);
    const results = [];
    for (const r of verifyResps) {
      if (!r || r.error || !r.verifyResult) return { plan: null, workersUsed: 0 };
      results.push(r.verifyResult);
    }

    const fin = await callWorker(
      pool[0],
      { kind: 'finalize', id: ++workerReqId, token, results },
      15000,
    );
    return { plan: fin?.directResult ?? null, workersUsed: Math.min(pool.length, tasks.length) };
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
      if (!data || data.length !== STATE_SIZE_WITH_TERRAIN || data[0] === lastSeq || !on) {
        return;
      }
      const s = parseState(data);
      if (!s) return;

      const mapTerrain = s.liveTerrain ?? terrain(s.map);
      const stageIntel = getStageIntel(s);
      const items = s.itemTable ?? getFallbackItems();
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (liveEl) {
        liveEl.textContent = `${s.turn + 1}턴 수읽기 중…`;
        liveEl.classList.add('is-busy');
      }

      const { plan: workerPlan, workersUsed } = await planWithWorkerPool(s, mapTerrain, items, stageIntel);
      let directPlan = workerPlan;
      if (!directPlan) {
        const lookup = items ? (id: number) => items[id] : undefined;
        directPlan = planDirectTurn(s, mapTerrain, {
          items: lookup,
          stageIntel,
          allowFarm: true,
          verifySafety: true,
        });
      }

      if (liveEl) liveEl.classList.remove('is-busy');
      if (!on) {
        if (liveEl) liveEl.textContent = '';
        return;
      }

      const elapsedMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
      await ci.fsWriteFile(ORDER_FILE, directOrderFile(s.seq, directPlan.actions));
      lastSeq = s.seq;

      const mpWarnings = s.ours
        .filter(hasMpOverflowRisk)
        .map((u) => `  [주의] ${u.name}: 지력94·Lv.${u.level} (Lv.99 시 maxMp=0 버그 방지)`);
      const intelLines = describeStageIntel(stageIntel, s).map((l) => `  [전장] ${l}`);
      const turnInfo = s.turnLimit > 0 ? `${s.turn + 1}/${s.turnLimit}턴` : `${s.turn + 1}턴`;
      const workerTag = workersUsed >= 2 ? ` · ${workersUsed}워커병렬` : '';
      const summaryLine = `${directPlan.summary}${workerTag} · ${elapsedMs}ms`;
      if (liveEl) liveEl.textContent = `${s.turn + 1}턴 완료 · ${elapsedMs}ms`;
      const nameBySlot = new Map(s.ours.map((u) => [u.slot, u.name || `부대#${u.slot}`]));
      write(
        turnInfo,
        `  ${summaryLine}`,
        ...intelLines,
        ...mpWarnings,
        ...directPlan.actions.map((a) => `  ${nameBySlot.get(a.slot) ?? `부대#${a.slot}`}: ${a.text} (${a.destX},${a.destY})`),
      );
    } finally {
      busy = false;
    }
  }, POLL_MS);
}
