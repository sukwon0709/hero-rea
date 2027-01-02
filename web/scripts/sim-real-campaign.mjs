// Real-game full-campaign Lv.99 simulator & Classic DOS AI benchmark.
// Drives the actual headless 삼국지 영걸전 engine (`Playthrough` + `BattleScene`) using the
// real game files from `HERO_GAME_DIR` (never committed) and executes EVERY player turn through
// our exact Classic DOS AI pipeline (`analyzeStageIntel` + `planTurn` + direct items/tactics
// with Classic DOS morale>=1 clamp + unit orders).
//
// Usage:
//   HERO_GAME_DIR=/path/to/GAME node scripts/sim-real-campaign.mjs [options]
//     --max-evals=55      Deterministic planner evaluations per turn (default 55)
//     --depth=3           Lookahead depth in full turns (1..4, default 3)
//     --seed=12345        Campaign RNG seed (default 12345)
//     --max-battles=48    Stop after N battles (default 60 = full campaign)
//     --route=default|lv99 Story branch policy (default lv99)
//     --prep=none|zeroitem|smart   Formation & promotion/item prep (default none = 0 items; zeroitem = 0 items + formation/promotion)
//     --continue-on-fail  Record AI failures and force-advance to profile all remaining battles
//     --verbose           Log turn-by-turn diagnostics on failures

import { build } from 'esbuild';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLiveViewer } from './live-viewer.mjs';

const GAME_DIR = process.env.HERO_GAME_DIR ?? '';
if (!GAME_DIR || !existsSync(join(GAME_DIR, 'MAIN.EXE'))) {
  console.error('Set HERO_GAME_DIR to the folder containing MAIN.EXE, BAKDATA.R3, HEXZMAP.R3, SNR*D.R3.');
  process.exit(1);
}

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  }),
);

const maxEvals = Number(args['max-evals'] ?? 55);
const maxDepth = Number(args.depth ?? 3);
const seed = Number(args.seed ?? 12345);
const maxBattles = Number(args['max-battles'] ?? 60);
const routeMode = args.route ?? 'lv99';
const prepMode = args.prep ?? 'none';
const aiMode = args.mode ?? 'direct';
const continueOnFail = args['continue-on-fail'] !== undefined;
const dumpSelfplayPath = args['dump-selfplay'] ? String(args['dump-selfplay']) : '';
const dumpNnue = args['dump-nnue'] !== undefined;
const dumpRlStartsPath = args['dump-rl-starts'] ? String(args['dump-rl-starts']) : '';
const dumpSnapshotsPath = args['dump-snapshots'] ? String(args['dump-snapshots']) : '';
const dumpCampaignMetaPath = args['dump-campaign-meta'] ? String(args['dump-campaign-meta']) : '';
const verbose = args.verbose !== undefined;
const trace = args.trace !== undefined;
const useLlm = args.llm !== undefined;
const useRl = args.rl !== undefined;
const useAz = args.az !== undefined;
const useMcts = args.mcts !== undefined;
const llmFromBattle = Number(args['llm-from'] ?? 1);
const llmPlannerModel = args['llm-planner'] ? String(args['llm-planner']) : 'gemini-4-neon';
const llmTurnModel = args['llm-turn'] ? String(args['llm-turn']) : llmPlannerModel;
const llmFastModel = args['llm-fast-model'] ? String(args['llm-fast-model']) : llmPlannerModel;
const llmAdaptive = args['llm-adaptive'] !== undefined || args.llm !== undefined;
const llmSolverOnly = args['llm-api'] === undefined;
const llmThinking = args['llm-thinking'] ? String(args['llm-thinking']) : 'LOW';
const llmCachePath = args['llm-cache'] ? String(args['llm-cache']) : '';
const timeBudgetSec = Number(args['time-budget-sec'] ?? 0);
const livePort = Number(args['live-port'] ?? 0);
const traceBattles = new Set(
  String(args['trace-battle'] ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
);

const dir = mkdtempSync(join(tmpdir(), 'hero-real-campaign-'));
const outfile = join(dir, 'bundle.mjs');

try {
  await build({
    stdin: {
      contents: `
        export { Playthrough } from './src/native/dev/playthrough.ts';
        export { planDirectTurn } from './src/directplanner.ts';
        export { createLlmHybridCommander } from './src/llm/hybrid-commander.ts';
        export {
          buildBattleExpWeights,
          CORE_1599_COHORT_SET,
          DOOMED_OFFICER_IDS,
          pickConversionRecipient,
          selectLedgerFormation,
          selectWave1Cohort,
        } from './src/llm/campaign-ledger.ts';
        export { encodePlannerInput, extractNnueFeaturesWasm, planRlTurnWasm, planAlphaZeroTurnWasm, planMctsTurnWasm } from './src/wasmplanner.ts';
        export { executeDirectUnit, DirectKind } from './src/direct.ts';
        export { analyzeStageIntel } from './src/stageintel.ts';
        export { maxHp, maxMp, tryCure } from './src/engine/battle/rules.ts';
        export { AiMode, CLASS_BAND, CLASS_SUPPLY, NONE, PLAYER_SLOTS, Status, UNIT_SLOTS, UnitFlag } from './src/engine/battle/types.ts';
        export { rosterOfficers } from './src/engine/state.ts';
        export { factionOf } from './src/native/battle/model.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'silent',
  });

  const m = await import(pathToFileURL(outfile).href);
  const files = new Map();
  for (const name of readdirSync(GAME_DIR)) {
    const p = join(GAME_DIR, name);
    try {
      files.set(name.toUpperCase(), new Uint8Array(readFileSync(p)));
    } catch {
      // skip subdirectories
    }
  }

  // Silence IndexedDB save warnings in Node headless mode
  const origWarn = console.warn;
  console.warn = (...a) => {
    if (typeof a[0] === 'string' && a[0].includes('IndexedDB')) return;
    origWarn(...a);
  };

  /** Builds the exact BattleState equivalent to Classic DOS AISTATE.BIN from a live native BattleScene. */
  function sceneToBattleState(sc, game, seq) {
    const b = sc.b;
    const ours = [];
    const enemies = [];
    const reserves = [];
    const bySlot = new Map();
    let leader = m.NONE;
    const deployByOfficer = new Map();
    for (const d of game.script.units ?? []) {
      if (d && d.officer !== 0xffff && !deployByOfficer.has(d.officer)) deployByOfficer.set(d.officer, d);
    }
    for (let slot = 0; slot < m.UNIT_SLOTS; slot++) {
      const u = sc.units[slot];
      if ((u.status !== m.Status.Field && u.status !== m.Status.Reserve) || u.officer === 0xffff) continue;
      const o = b.officerOf(u);
      const so = b.stateOfficer(u);
      const rec = u.status === m.Status.Reserve ? deployByOfficer.get(u.officer) : undefined;
      const bu = {
        slot,
        officer: u.officer,
        name: so?.name ?? `#${u.officer}`,
        x: rec ? rec.x : u.x,
        y: rec ? rec.y : u.y,
        target: u.target,
        tx: u.tx,
        ty: u.ty,
        mode: u.mode,
        morale: u.morale,
        troops: o.hp,
        maxTroops: m.maxHp(o),
        cls: o.cls,
        level: o.level,
        exp: o.exp,
        lead: o.lead,
        force: o.force,
        intel: o.intel,
        mp: u.mp,
        flags: u.flags,
        items: Array.from(o.items),
      };
      if (u.status === m.Status.Reserve) {
        reserves.push(bu);
        continue;
      }
      bySlot.set(slot, bu);
      if (slot < m.PLAYER_SLOTS) {
        // Exact Classic DOS MASK parity: only player-faction units (faction 0), NEVER green NPC allies!
        if (so && m.factionOf(so) === 0) {
          ours.push(bu);
          if (u.officer === 0 || (leader === m.NONE && game.script.defeat.enabled && u.officer === game.script.defeat.officer)) {
            leader = slot;
          }
        }
      } else {
        enemies.push(bu);
      }
    }
    const scState = game.script;
    const itemTable = game.state.items.map((it) => ({
      value: it?.power ?? 0,
      type: it?.type ?? 0,
      name: it?.name ?? '',
    }));
    return {
      seq,
      map: b.info.map,
      turn: b.info.turn,
      turnLimit: b.info.turnLimit,
      width: b.width,
      height: b.height,
      ours,
      enemies,
      ...(reserves.length ? { reserves } : {}),
      bySlot,
      playerRecords: new Uint8Array(m.PLAYER_SLOTS * 14),
      leader,
      learnTable: b.learn,
      weather: b.info.weather,
      closeup: b.closeupOn,
      itemTable,
      scriptContext: {
        chapter: scState.chapter,
        stage: scState.stage,
        block: scState.block,
        group: scState.group,
        flags: new Uint8Array(scState.flags),
        victoryEnabled: scState.victory.enabled,
        victoryOfficer: scState.victory.officer,
        defeatEnabled: scState.defeat.enabled,
        defeatOfficer: scState.defeat.officer,
      },
    };
  }

  /** Total cumulative EXP across all officers currently in the player's roster. */
  function snapshotRosterExp(state) {
    const map = new Map();
    for (const o of m.rosterOfficers(state)) {
      map.set(o.index, o.dyn.level * 100 + o.dyn.exp);
    }
    return map;
  }

  /** Smart Lv.99 story branch selection matching 1599 51-battle route (zero battle hardcoding). */
  function pickLv99Choice(labels, unsafe, key, count) {
    const ok = (i) => i >= 0 && i < labels.length && !unsafe.has(i);
    const find = (pat) => labels.findIndex((l, i) => ok(i) && pat.test(l));
    // Known high-EXP / extra-battle story branches (51-battle 1599 route)
    const prefs = [
      /신도성을 지난다/, // 신도 (초반 EXP + 번궁)
      /거록을 통과한다/, // 거록 (관순 합류)
      /여남에서 조조와 싸운다/, // 여남 (고취구 군악대 + 조운↔허저 일기토 + 전원 +50)
      /박망파/, // 박망파 40턴
      /강하로 간다/, // 박망파 루트 진입 체크
      /영릉을 공격한다|계양을 공격한다/, // 영릉(관평 일기토 +50)/계양
      /마초에게 맡기지 않는다/, // 성도 전투 출진 (+4500 EXP)
      /정군산에 간다/, // 정군산 우선 진입 -> 청랑서(수송대) 조기 확보 + 천탕산
      /동맹을 맺지 않는다/, // 비동맹 루트 -> 서릉 + 이릉 (+2전투, +80턴!)
      /신야로 가게한다/, // 신야2 (10턴 제한 없는 풀파밍)
      /별동대를 파견한다/, // 진창 -> 장안
      /실은 이것은 조조의 책모입니다/, // 서주/하비 안전 선택
      /아니오\. 그건 관우가 아닙니다/, // 원소 오해 회피
    ];
    for (const pat of prefs) {
      const idx = find(pat);
      if (idx >= 0) return idx;
    }
    // 소패 hub: visit 태산 -> 하구 -> 팽성 -> 소패성으로 돌아간다
    if (labels.some((l) => l.includes('태산으로 간다'))) {
      const order = [1, 2, 3, 0];
      const idx = order[count % order.length];
      if (ok(idx)) return idx;
    }
    return -1;
  }

  // Known bad story choices learned by playToEnd (from audit) so we don't waste a restart
  const avoidChoices = new Set([
    '1/4/8/4/준다|주지 않는다#0=0',
    '2/0/2/7/예. 그건 관우입니다.|아니오. 그건 관우가 아닙니다.#0=0',
    '2/0/4/7/위험하다, 얼른 도망가자|실은 이것은 조조의 책모입니다|아니오, 관우가 아닙니다#0=0',
    '2/0/4/7/위험하다, 얼른 도망가자|실은 이것은 조조의 책모입니다|아니오, 관우가 아닙니다#0=2',
  ]);

  const battleReports = [];
  let finalBattleRoster = null;
  const capturedSnapshots = [];
  const tStart = Date.now();

  const p = new m.Playthrough(files, {
    start: 'new',
    seed,
    botAttempts: 1,
    forceAll: false,
    saveSlot: 4,
    hangFrames: 800_000,
    avoidChoices,
    stopWhen: (pt) => pt.battles.length > maxBattles,
    log: verbose ? (l) => console.log('[pt]', l) : undefined,
  });

  // Optional Lv.99 story-branch override
  if (routeMode === 'lv99') {
    const g = p.game;
    const host = g.vm.host;
    const origChoose = host.choose.bind(host);
    const seenCounts = new Map();
    host.choose = async (opts) => {
      const labels = opts.map((x) => x.text.trim());
      const key = `${g.script.chapter}/${g.script.stage}/${g.script.block}/${g.script.group}/${labels.join('|')}`;
      const c = seenCounts.get(key) ?? 0;
      seenCounts.set(key, c + 1);
      const want = pickLv99Choice(labels, new Set(), key, c);
      if (want >= 0) {
        // Temporarily hook pickButton for this single choose call
        const origPick = g.ui.pickButton.bind(g.ui);
        g.ui.pickButton = async (buttons, cancel) => {
          g.ui.pickButton = origPick;
          return want;
        };
      }
      return origChoose(opts);
    };
  }

  /** Legal human-player pre-battle prep using ONLY real game gold, real MAIN.EXE shop prices (price*10), and legally visited town shops (DS:0x56a2 + town*8). */
  const visitedShopStock = new Set();
  const recordTownShop = (g) => {
    const pr = g.state.progress;
    const sec = g.assets.tables.chapterSection[pr.chapter] ?? 0;
    const base = g.assets.tables.sectionTownBase[sec] ?? 0;
    const town = pr.territory + base;
    const raw = Array.from(g.assets.ds(0x56a2 + town * 8, 8)).filter((v) => v !== 0xff);
    for (const id of raw) visitedShopStock.add(id);
  };
  let totalGoldSpent = 0;
  let totalItemsBought = 0;
  let finalGoldSnap = null;

  function runSmartPrep(state, buyItems = true, allowShop = false) {
    if (battleReports.length >= maxBattles) return;
    const roster = m.rosterOfficers(state);
    const buyPrice = (id) => (state.items[id]?.price ?? 0) * 10; // Exact MAIN.EXE 3cb4:2e34
    const sellPrice = (id) => (((state.items[id]?.price ?? 0) * 3) >> 2) * 10; // Exact MAIN.EXE 3cb4:3441
    const consumeOwnedItem = (itemId) => {
      for (const o of roster) {
        const idx = o.dyn.items.indexOf(itemId);
        if (idx >= 0) {
          o.dyn.items[idx] = 0xff;
          return true;
        }
      }
      return false;
    };
    // 1) Legal class promotions at Lv.15 (tier 1->2) and Lv.30 (tier 2->3) using owned promo items OR exact BAKDATA shop prices (price*10)
    const promoTable = {
      0: { minLv: 15, next: 1, itemId: 0x13 }, // 보병 -> 장창 (장창 300g)
      1: { minLv: 30, next: 2, itemId: 0x14 }, // 장창 -> 근위 (보병차 600g)
      3: { minLv: 15, next: 4, itemId: 0x15 }, // 궁병 -> 연노 (연노 350g)
      4: { minLv: 30, next: 5, itemId: 0x16 }, // 연노 -> 발석 (투석기 700g)
      6: { minLv: 15, next: 7, itemId: 0x17 }, // 기병 -> 중기병 (마개 400g)
      7: { minLv: 30, next: 8, itemId: 0x18 }, // 중기병 -> 친위대 (근위개 800g)
      9: { minLv: 15, next: 10, itemId: 0x19 }, // 산적 -> 흉적 (무술교본 200g)
      10: { minLv: 30, next: 11, itemId: 0x1a }, // 흉적 -> 의적 (의협교본 400g)
    };
    const promoOrder = [...roster].sort((a, b) => {
      const ra = a.index === 1 ? 0 : a.index === 2 ? 1 : a.index === 0 ? 2 : 10;
      const rb = b.index === 1 ? 0 : b.index === 2 ? 1 : b.index === 0 ? 2 : 10;
      return ra - rb || b.dyn.level - a.dyn.level || a.index - b.index;
    });
    for (const o of promoOrder) {
      while (true) {
        const pr = promoTable[o.dyn.cls];
        if (!pr || o.dyn.level < pr.minLv) break;
        if (consumeOwnedItem(pr.itemId)) {
          o.dyn.cls = pr.next;
        } else {
          const cost = buyPrice(pr.itemId);
          // In zeroitem mode, promotions remain legal once gold suffices; in smart mode, require real town shop stock (or promo town visited)
          const canBuyPromo = !buyItems || (allowShop && visitedShopStock.has(pr.itemId));
          if (canBuyPromo && cost > 0 && state.progress.money >= cost) {
            state.progress.money -= cost;
            totalGoldSpent += cost;
            totalItemsBought++;
            o.dyn.cls = pr.next;
          } else {
            break;
          }
        }
      }
    }
    // 1b) If visiting a Tier-3 promo town (e.g. selling 근위개 0x18), reserve 1 spare 0x18 for absent/sub-30 Core Trio cavalry (e.g. 관우 while defending Jingzhou)!
    if (allowShop && visitedShopStock.has(0x18)) {
      const coreNeedCav3 = [1, 2].filter((idx) => {
        const co = state.officers[idx];
        return co && (co.dyn.cls === 6 || co.dyn.cls === 7);
      }).length;
      const ownedCav3 = roster.reduce((s, o) => s + o.dyn.items.filter((id) => id === 0x18).length, 0);
      if (coreNeedCav3 > ownedCav3 && state.progress.money >= buyPrice(0x18)) {
        const carrier = roster.find((o) => o.dyn.items.includes(0xff));
        if (carrier) {
          const free = carrier.dyn.items.indexOf(0xff);
          carrier.dyn.items[free] = 0x18;
          state.progress.money -= buyPrice(0x18);
          totalGoldSpent += buyPrice(0x18);
          totalItemsBought++;
        }
      }
    }
    const toLedgerSnap = (o) => ({
      index: o.index,
      cls: o.dyn.cls,
      level: o.dyn.level,
      exp: o.dyn.exp ?? 0,
      strength: o.strength,
      leadership: o.leadership,
      intelligence: o.intelligence,
    });
    // 2) Convert up to 4 군악대 via Axis 1 1599 priority (관평 -> 법정 -> 황권 -> 간옹) using owned 고취구 (0x02)
    while (roster.filter((o) => o.dyn.cls === m.CLASS_BAND).length < 4) {
      const pick = m.pickConversionRecipient(roster.map(toLedgerSnap), 0x02);
      const candidate = pick ? roster.find((o) => o.index === pick.index) : null;
      if (!candidate || !consumeOwnedItem(0x02)) break;
      candidate.dyn.cls = m.CLASS_BAND;
    }
    // 2b) Convert up to 3 수송대 via Axis 1 1599 priority (법정 -> 마대 -> 황권) using owned 청랑서 (0x01)
    while (roster.filter((o) => o.dyn.cls === m.CLASS_SUPPLY).length < 3) {
      const pick = m.pickConversionRecipient(roster.map(toLedgerSnap), 0x01);
      const candidate = pick ? roster.find((o) => o.index === pick.index) : null;
      if (!candidate || !consumeOwnedItem(0x01)) break;
      candidate.dyn.cls = m.CLASS_SUPPLY;
    }
    // 2c) Convert extra 요술사 (cls 15) once 제갈량 reaches Lv.80+ via Axis 1 priority
    const topSorcLvNow = Math.max(0, ...roster.filter((o) => o.dyn.cls === 15).map((o) => o.dyn.level));
    const maxSorcsConv = topSorcLvNow >= 80 ? 3 : 2;
    while (roster.filter((o) => o.dyn.cls === 15).length < maxSorcsConv) {
      const pick = m.pickConversionRecipient(roster.map(toLedgerSnap), 0x00);
      const candidate = pick ? roster.find((o) => o.index === pick.index) : null;
      if (!candidate || !consumeOwnedItem(0x00)) break;
      candidate.dyn.cls = 15;
    }
    // 2d) Convert 0-tactic classes (cls 16/17; NEVER cls 13 전차 which has #15/#18 at Lv.1!) into +8 tactic classes!
    const manualConv = [
      [0x10, 3], // 궁술지침서 -> 궁병
      [0x12, 0], // 검술지침서 -> 보병
      [0x11, 6], // 마술지침서 -> 기병
    ];
    for (const [itemId, nextCls] of manualConv) {
      const cand = roster
        .filter((o) => o.index !== 0 && o.index !== 1 && o.index !== 2 && (o.dyn.cls === 16 || o.dyn.cls === 17) && o.dyn.level < 90)
        .sort((a, b) => b.dyn.level - a.dyn.level)[0];
      if (cand && consumeOwnedItem(itemId)) {
        cand.dyn.cls = nextCls;
      }
    }
    if (!buyItems) {
      // Strictly 0-item mode: clear all consumable battle items (0x1b..0x33, books 0x22..0x2a) so 0 items are used in battle!
      for (const o of roster) {
        for (let i = 0; i < o.dyn.items.length; i++) {
          const id = o.dyn.items[i];
          if (id >= 0x1b && id <= 0x33) o.dyn.items[i] = 0xff;
        }
      }
      return;
    }
    // 3) Legal MAIN.EXE 도구상 shopping: ONLY when a real town shop was visited since last battle, ONLY items in visitedShopStock, at exact price*10!
    if (!allowShop || visitedShopStock.size === 0) return;

    // Optional legal trade-in: sell excess 술 (0x1b, 30g) in Ch0-Ch1 where no enemy casts confusion,
    // and sell unused class manuals (0x10/0x11/0x12/0x05) once no 0-tactic cls=16/17 officer needs them (unclogs VIP bag!).
    const hasZeroTacticOfficer = roster.some((o) => (o.dyn.cls === 16 || o.dyn.cls === 17) && o.dyn.level < 90);
    for (const o of roster) {
      for (let k = 0; k < o.dyn.items.length; k++) {
        const iid = o.dyn.items[k];
        if (state.progress.chapter <= 1 && iid === 0x1b) {
          o.dyn.items[k] = 0xff;
          state.progress.money = Math.min(10000, state.progress.money + sellPrice(0x1b));
        } else if (!hasZeroTacticOfficer && (iid === 0x10 || iid === 0x11 || iid === 0x12 || iid === 0x05)) {
          o.dyn.items[k] = 0xff;
          state.progress.money = Math.min(10000, state.progress.money + sellPrice(iid));
        }
      }
    }

    const canBuy = (id) => visitedShopStock.has(id) && buyPrice(id) > 0 && state.progress.money >= buyPrice(id);
    const giveBuy = (o, id) => {
      if (!canBuy(id)) return false;
      const free = o.dyn.items.indexOf(0xff);
      if (free < 0) return false;
      o.dyn.items[free] = id;
      state.progress.money -= buyPrice(id);
      totalGoldSpent += buyPrice(id);
      totalItemsBought++;
      return true;
    };
    const countHeals = (o) => o.dyn.items.filter((id) => id === 0x1e || id === 0x1f || id === 0x20).length;
    const countBooks = (o) => o.dyn.items.filter((id) => id >= 0x22 && id <= 0x2a).length;

    // Sort priority for 콩/보리: Core Trio (관우 -> 장비 -> 유비) then low-level roster allies (e.g. 간옹/신규 합류) for 0-retreat survival!
    const prioOrder = [...roster].sort((a, b) => {
      const rankOf = (o) => (o.index === 1 ? 0 : o.index === 2 ? 1 : o.index === 0 ? 2 : o.dyn.level <= 5 ? 3 : 10);
      return rankOf(a) - rankOf(b) || a.dyn.level - b.dyn.level || a.index - b.index;
    });

    // Reserve gold for imminent Lv.15/Lv.30 Core Trio / roster promo so 마개(400g)/근위개(800g) are never missed!
    const coreNeedsPromo = roster.some(
      (o) =>
        (o.index === 0 || o.index === 1 || o.index === 2) &&
        promoTable[o.dyn.cls] &&
        o.dyn.level >= promoTable[o.dyn.cls].minLv - 2,
    );
    const needPromoReserve = coreNeedsPromo
      ? 800
      : roster.some((o) => o.dyn.level >= 14 && promoTable[o.dyn.cls] && visitedShopStock.has(promoTable[o.dyn.cls].itemId))
        ? 400
        : 0;

    // Round A: Keep frontliners/VIP stocked with emergency heals; in Ch2+, skip 0-EXP beans on Band/Supply/Sorcerer so they cast +12/+8 EXP tactics!
    for (const targetMin of [1, 2, 3]) {
      for (const o of prioOrder) {
        if (state.progress.chapter >= 2 && (o.dyn.cls === m.CLASS_BAND || o.dyn.cls === m.CLASS_SUPPLY || o.dyn.cls === 15)) {
          continue;
        }
        if (targetMin >= 2 && o.index !== 0 && o.index !== 1 && o.index !== 2 && o.index !== 13 && state.progress.chapter <= 1 && state.progress.money < 250) {
          continue;
        }
        if (targetMin >= 3 && o.index !== 1 && o.index !== 2 && o.index !== 0) continue;
        // In Ch0 (500g total for #1 + #2), save 100g for 2x 초열서 after giving 관우 2 콩, 장비 1 콩, 유비 1 콩!
        const ch0BookReserve = state.progress.chapter === 0 && (targetMin >= 3 || (targetMin >= 2 && o.index !== 1)) ? 100 : 0;
        const healId =
          o.dyn.level >= 32 && visitedShopStock.has(0x20)
            ? 0x20
            : o.dyn.level >= 16 && visitedShopStock.has(0x1f)
              ? 0x1f
              : 0x1e;
        const cost = buyPrice(healId);
        const resA = targetMin === 1 ? 0 : needPromoReserve;
        while (countHeals(o) < targetMin && state.progress.money >= cost + resA + ch0BookReserve) {
          if (!giveBuy(o, healId)) break;
        }
      }
    }

    // Round B: Spend surplus gold on legally stocked tactic books (초열서/낙석서/탁류서/화계서) for unmaxed Core Trio,
    // pre-Lv.24 Band/Supply (so 미축/손건 race to Lv.24 unconditional #30/#33!), and top Lv.99 cohort climbers!
    const bookIds = [0x28, 0x22, 0x25, 0x29].filter((id) => visitedShopStock.has(id));
    if (bookIds.length > 0) {
      const cohortSet = selectLv99Cohort(state);
      const bookOrder = [...roster]
        .filter(
          (o) =>
            o.dyn.level < 99 &&
            (((o.dyn.cls === m.CLASS_BAND || o.dyn.cls === m.CLASS_SUPPLY) && o.dyn.level < 24) ||
              (o.dyn.cls !== m.CLASS_BAND &&
                o.dyn.cls !== m.CLASS_SUPPLY &&
                (o.index === 0 || o.index === 1 || o.index === 2 || o.dyn.level < 18 || cohortSet.has(o.index)))),
        )
        .sort((a, b) => {
          const r = (o) =>
            o.index === 1
              ? 0
              : (o.dyn.cls === m.CLASS_BAND || o.dyn.cls === m.CLASS_SUPPLY) && o.dyn.level < 24
                ? 1
                : o.index === 2
                  ? 2
                  : o.index === 0
                    ? 3
                    : cohortSet.has(o.index)
                      ? 4
                      : 5;
          return r(a) - r(b) || b.dyn.level - a.dyn.level || a.index - b.index;
        });
      // Always keep a healing/promo gold reserve so VIP & frontliners never enter Ch2-Ch4 with 0 beans!
      const keepGold =
        needPromoReserve + (state.progress.chapter >= 2 ? 700 : state.progress.chapter >= 1 ? 350 : 0);
      const bookCapOther = state.progress.chapter >= 1 ? 2 : 3;
      for (const maxB of [1, 2, 3, 4]) {
        for (const o of bookOrder) {
          if (maxB >= 4 && o.index !== 0 && o.index !== 1 && o.index !== 2) continue;
          if (maxB > bookCapOther && o.index !== 0 && o.index !== 1 && o.index !== 2) continue;
          if (countBooks(o) >= maxB) continue;
          const bid = bookIds.find((id) => buyPrice(id) > 0 && state.progress.money >= buyPrice(id) + keepGold);
          if (bid === undefined) break;
          giveBuy(o, bid);
        }
      }
    }
    visitedShopStock.clear();
  }

  const doomedOfficers = m.DOOMED_OFFICER_IDS;

  function toLedgerList(state) {
    return m.rosterOfficers(state).map((o) => ({
      index: o.index,
      cls: o.dyn.cls,
      level: o.dyn.level,
      exp: o.dyn.exp ?? 0,
      strength: o.strength,
      leadership: o.leadership,
      intelligence: o.intelligence,
    }));
  }

  /** Axis 1 focused Wave-1 Lv.99 cohort selector (<=8 unmaxed climbers, auto-promoting Wave-2 as Wave-1 hits Lv.99). */
  function selectLv99Cohort(state) {
    return m.selectWave1Cohort(toLedgerList(state), 8);
  }

  // Optional smart Lv.99 pre-battle formation & promotion prep (zeroitem = 0 items; smart = +beans/books)
  const capturedCampaignMeta = [];
  let pendingFormationMeta = null;
  const useSmartFormation = prepMode === 'smart' || prepMode === 'zeroitem';
  const buyPrepItems = prepMode === 'smart';
  if (useSmartFormation) {
    const g = p.game;
    const origUiMenu = g.ui.menu.bind(g.ui);
    g.ui.menu = async (items, opts) => {
      recordTownShop(g);
      return origUiMenu(items, opts);
    };
    const host = g.vm.host;
    const origFormation = host.formation.bind(host);
    host.formation = async () => {
      recordTownShop(g);
      runSmartPrep(g.state, buyPrepItems, true);
      const units = g.script.units;
      const fixedOfficers = [];
      let totalSlots = 0;
      for (let i = 0; i < m.PLAYER_SLOTS; i++) {
        const u = units[i];
        if (!u || u.officer === 0xffff) continue;
        totalSlots++;
        if (u.officer < 0x400) fixedOfficers.push(u.officer);
      }
      if (dumpCampaignMetaPath) {
        pendingFormationMeta = {
          totalSlots,
          fixedOfficers: [...fixedOfficers],
          availableRoster: m.rosterOfficers(g.state).map((o) => ({
            id: o.index,
            name: o.name,
            cls: o.dyn.cls,
            level: o.dyn.level,
            strength: o.strength,
            intelligence: o.intelligence,
          })),
        };
      }
      const needPicks = totalSlots - fixedOfficers.length;
      if (needPicks > 0) {
        const picked = m.selectLedgerFormation(
          toLedgerList(g.state),
          fixedOfficers,
          totalSlots,
          g.state.progress.chapter ?? 0,
          battleReports.length + 1,
        );
        const chosen = [...fixedOfficers, ...picked];
        if (g.script.hexFlag & 1) {
          g.formation = chosen;
          return;
        }
        const picks = chosen.slice(fixedOfficers.length);
        for (const u of units.slice(0, 0x2d)) {
          if (u.officer !== 0xffff && u.officer >= 0x400) u.officer = picks.shift() ?? 0xffff;
        }
        return;
      }
      return origFormation();
    };
  }

  // Hook EVERY real battle to execute our EXACT Classic DOS AI pipeline!
  let llmCacheData = {};
  if (llmCachePath && existsSync(llmCachePath)) {
    try {
      llmCacheData = JSON.parse(readFileSync(llmCachePath, 'utf8'));
    } catch {
      llmCacheData = {};
    }
  }
  const llmCacheStore = llmCachePath
    ? {
        get: (k) => llmCacheData[k],
        set: (k, v) => {
          llmCacheData[k] = v;
          writeFileSync(llmCachePath, JSON.stringify(llmCacheData), 'utf8');
        },
      }
    : undefined;
  const live = livePort > 0 ? createLiveViewer(livePort) : null;
  if (live) {
    console.log(`[LIVE-VIEWER] Real 640x480 game UI streaming at http://localhost:${livePort}`);
  }
  let hitTimeBudget = false;
  const llmCmd = useLlm
    ? m.createLlmHybridCommander({
        solverOnly: llmSolverOnly,
        apiKey: llmSolverOnly ? '' : undefined,
        plannerModel: llmSolverOnly ? 'local-solver' : llmPlannerModel,
        turnModel: llmSolverOnly ? 'local-solver' : llmTurnModel,
        fastModel: llmSolverOnly ? 'local-solver' : llmFastModel,
        adaptive: llmAdaptive,
        plannerThinkingLevel: llmThinking,
        turnThinkingLevel: llmThinking,
        verbose: verbose || trace,
        cache: llmCacheStore,
        onEvent: live ? (evt) => live.onLlmEvent(evt) : undefined,
      })
    : null;
  const g = p.game;
  if (live && g.video) {
    const origPresent = g.video.present.bind(g.video);
    g.video.present = (force = false) => {
      origPresent(force);
      live.captureScreen(g.screen, false);
    };
  }
  if (dumpRlStartsPath) {
    writeFileSync(dumpRlStartsPath, Buffer.alloc(0));
  }
  const dumpedRlBattles = new Set();
  const gx = g;
  gx.afterSetup = (sc) => {
    if (battleReports.length >= maxBattles) {
      throw new Error('__STOP_MAX_BATTLES__');
    }
    const rec = p.battles[p.battles.length - 1];
    if (!rec) return;
    rec.attempts++;
    if (useSmartFormation) {
      recordTownShop(g);
      runSmartPrep(g.state, buyPrepItems, true);
      for (let i = 0; i < m.PLAYER_SLOTS; i++) {
        const u = sc.units[i];
        if (u.status === m.Status.Field && u.officer !== 0xffff) {
          const o = sc.b.officerOf(u);
          o.hp = m.maxHp(o);
          u.mp = m.maxMp(o) & 0xff;
          if (!buyPrepItems) {
            for (let k = 0; k < o.items.length; k++) {
              if (o.items[k] >= 0x1b && o.items[k] <= 0x33) o.items[k] = 0xff;
            }
          }
        }
      }
    }
    if (dumpSnapshotsPath && rec.attempts === 1) {
      const rawSnap = sc.snapshot;
      if (rawSnap) {
        const dynArr = JSON.parse(rawSnap.dyn);
        for (let i = 0; i < dynArr.length && i < g.state.officers.length; i++) {
          dynArr[i].items = Array.from(g.state.officers[i].dyn.items);
        }
        const bs0 = sceneToBattleState(sc, g, 0);
        const intel0 = m.analyzeStageIntel(bs0, g.vm.stage);
        capturedSnapshots.push({
          id: `${prepMode}-b${p.battles.length}-m${rec.map}`,
          prep: prepMode,
          seed,
          battleIdx: p.battles.length,
          chapter: rec.chapter,
          stage: rec.stage,
          block: rec.block,
          map: rec.map,
          name: rec.name,
          turnLimit: sc.b.info.turnLimit,
          ourCount: bs0.ours.length,
          enemyCount: bs0.enemies.length,
          vipLevel: g.state.officers[0]?.dyn.level ?? 1,
          hasExit: Boolean(intel0?.exits?.length),
          hasAmbush: Boolean(intel0?.ambushes?.length),
          routVictoryOnly: Boolean(intel0?.routVictoryOnly),
          victoryOfficer: intel0?.victoryOfficer ?? null,
          formation: g.formation ? Array.from(g.formation) : null,
          progressChapter: g.state.progress.chapter,
          money: g.state.progress.money,
          dyn: JSON.stringify(dynArr),
          script: rawSnap.script,
        });
      }
    }
    if (verbose || trace || traceBattles.has(battleReports.length + 1)) {
      const invSummary = sc.units
        .slice(0, m.PLAYER_SLOTS)
        .filter((u) => u.status === m.Status.Field && u.officer !== 0xffff)
        .map((u) => {
          const o = sc.b.stateOfficer(u);
          const its = o.dyn.items
            .filter((id) => id !== 0xff)
            .map((id) => g.state.items[id]?.name ?? `0x${id.toString(16)}`);
          return `${o.name}(Lv${o.dyn.level}.${String(o.dyn.exp).padStart(2, '0')}):[${its.join(',')}]`;
        })
        .join(' ');
      console.log(`[START] battle #${battleReports.length + 1}: ${rec.name} (map ${rec.map}, limit=${sc.b.info.turnLimit}, gold=${g.state.progress.money}g, spent=${totalGoldSpent}g) | ${invSummary}`);
    }

    // Rendering: keep real-time BattleView rendering when --live-port is active; throttle in headless batch mode
    const v = sc.v;
    if (!v.throttled) {
      const render = v.render.bind(v);
      v.throttled = true;
      if (live) {
        v.render = () => {
          render();
          live.captureScreen(g.screen, false);
        };
      } else {
        v.render = () => {
          if ((v.tick & 63) === 0) render();
        };
      }
    }

    // Auto-join reinforcement units (same as Playthrough)
    if (!sc.autoJoin) {
      sc.autoJoin = true;
      const loop = sc.eventLoop.bind(sc);
      sc.eventLoop = async (first, autoFallback) => {
        const r = await loop(first, autoFallback);
        for (let i = 0; i < m.PLAYER_SLOTS; i++) {
          if (sc.units[i].mode === m.AiMode.Player) sc.units[i].mode = m.AiMode.AttackNearest;
        }
        return r;
      };
    }

    const startExp = snapshotRosterExp(g.state);
    const startUnits = sc.units.slice(0, m.PLAYER_SLOTS).filter((u) => u.status === m.Status.Field).length;
    const battleStartMs = Date.now();
    let seq = 0;
    let lastPlannedTurn = -1;
    let aiFailedReason = null;
    let forcedAdvance = false;
    let phaseCounts = {};
    let directTactics = 0;
    let directItems = 0;
    let turnLogs = [];
    const selfplaySamples = [];

    const origAiUnit = sc.aiUnit.bind(sc);
    const origLeave = sc.leave.bind(sc);

    // Track ally retreats & leader/VIP death
    let allyRetreats = 0;
    const guarded = new Set([0]);
    if (g.script.defeat.enabled) guarded.add(g.script.defeat.officer);

    let failDiagLines = [];
    const captureFailDiag = () => {
      if (failDiagLines.length) return;
      const bsEnd = sceneToBattleState(sc, g, seq);
      const intelEnd = m.analyzeStageIntel(bsEnd, g.vm.stage);
      const foesStr = bsEnd.enemies.slice(0, 6).map((e) => `${e.name}(s${e.slot})@(${e.x},${e.y})hp${Math.round((e.troops / Math.max(1, e.maxTroops)) * 100)}%m${e.mode}`).join(', ');
      const oursStr = bsEnd.ours.slice(0, 6).map((u) => `${u.name}(s${u.slot})@(${u.x},${u.y})hp${Math.round((u.troops / Math.max(1, u.maxTroops)) * 100)}%`).join(', ');
      failDiagLines.push(`     [FAIL-DIAG] ours(${bsEnd.ours.length}): ${oursStr}`);
      failDiagLines.push(`     [FAIL-DIAG] foes(${bsEnd.enemies.length}): ${foesStr}`);
      if (intelEnd) {
        failDiagLines.push(`     [FAIL-DIAG] intel: vic=${intelEnd.victoryOfficer} routOnly=${Boolean(intelEnd.routVictoryOnly)} exits=${intelEnd.exits.length} duels=${intelEnd.duels.length} amb=${intelEnd.ambushes?.length ?? 0}`);
      }
    };

    sc.leave = async (slot) => {
      const u = sc.units[slot];
      if (slot < m.PLAYER_SLOTS && u.status === m.Status.Field && !sc.b.info.result && !forcedAdvance) {
        if (guarded.has(u.officer)) {
          aiFailedReason = `VIP/유비 퇴각(${sc.b.stateOfficer(u)?.name ?? u.officer} @ T${sc.b.info.turn + 1})`;
          captureFailDiag();
          if (continueOnFail) {
            const o = sc.b.officerOf(u);
            if (o.hp === 0) o.hp = 1;
            forcedAdvance = true;
            await p.forceWin(sc, rec);
            return;
          }
        } else {
          allyRetreats++;
        }
      }
      await origLeave(slot);
    };

    sc.aiUnit = async (slot) => {
      rec.turns = sc.b.info.turn + 1;
      if (sc.b.info.result) return;
      if (aiMode === 'meta-probe' && dumpCampaignMetaPath && !forcedAdvance) {
        forcedAdvance = true;
        await p.forceWin(sc, rec);
        return;
      }

      // Once per player turn: run Classic DOS AI (tryCure -> analyzeStageIntel -> planTurn -> apply items/tactics/orders)
      if (slot < m.PLAYER_SLOTS && lastPlannedTurn !== sc.b.info.turn) {
        lastPlannedTurn = sc.b.info.turn;
        seq++;

        // Match Classic DOS player-phase confusion cure check
        for (let i = 0; i < m.PLAYER_SLOTS; i++) {
          const pu = sc.units[i];
          if (pu.status === m.Status.Field && pu.officer !== 0xffff) {
            const po = sc.b.officerOf(pu);
            m.tryCure(sc.b.rng, pu, po.lead);
            // Enforce strict 0 battle item usage in --prep=zeroitem (strip any mid-battle village/treasure drops)
            if (useSmartFormation && !buyPrepItems) {
              for (let k = 0; k < po.items.length; k++) {
                if (po.items[k] >= 0x1b && po.items[k] <= 0x33) po.items[k] = 0xff;
              }
            }
          }
        }

        const bs = sceneToBattleState(sc, g, seq);
        const intel = m.analyzeStageIntel(bs, g.vm.stage);
        if ((dumpSelfplayPath || dumpNnue) && bs.ours.length > 0 && bs.enemies.length > 0) {
          const fv = m.extractNnueFeaturesWasm(bs, sc.b.map.terrain, {
            stageIntel: intel,
            items: sc.b.s.items,
          });
          if (fv) {
            selfplaySamples.push({
              turn: sc.b.info.turn + 1,
              f: Array.from(fv, (v) => Math.round(v * 10000) / 10000),
            });
          }
        }
        const curBattleIdx = battleReports.length + 1;
        const cohortOfficers = useSmartFormation ? selectLv99Cohort(g.state) : undefined;
        const deployedLedger = bs.ours.map((u) => ({
          index: u.officer,
          cls: u.cls,
          level: u.level,
          exp: u.exp ?? 0,
          strength: u.force ?? 50,
          leadership: u.lead ?? 50,
          intelligence: u.intel ?? 50,
        }));
        const { expWeights: officerExpWeights, priorityOfficers } = m.buildBattleExpWeights(
          deployedLedger,
          g.state.progress.chapter ?? 0,
          curBattleIdx,
        );
        const planOpts = {
          stageIntel: intel,
          items: sc.b.s.items,
          priorityOfficers,
          cohortOfficers,
          officerExpWeights,
          allowFarm: true,
          verifySafety: true,
        };
        if (dumpRlStartsPath && sc.b.info.turn === 0 && !dumpedRlBattles.has(curBattleIdx)) {
          dumpedRlBattles.add(curBattleIdx);
          const { bytes } = m.encodePlannerInput(bs, sc.b.map.terrain, planOpts, seed);
          const nameBuf = Buffer.from(rec.name, 'utf8');
          const hdr = Buffer.alloc(16);
          hdr.writeUInt32LE(curBattleIdx, 0);
          hdr.writeUInt32LE(rec.chapter ?? 0, 4);
          hdr.writeUInt32LE(nameBuf.length, 8);
          hdr.writeUInt32LE(bytes.length, 12);
          appendFileSync(dumpRlStartsPath, Buffer.concat([hdr, nameBuf, Buffer.from(bytes)]));
        }
        const pushLiveSnapshot = () => {
          if (!live) return;
          const nowExp = snapshotRosterExp(g.state);
          let curBattleExp = 0;
          for (const [id, v] of nowExp) {
            const prev = startExp.get(id) ?? v;
            if (v > prev) curBattleExp += v - prev;
          }
          const alliesLive = sc.units
            .slice(0, m.PLAYER_SLOTS)
            .filter((u) => u.status === m.Status.Field && u.officer !== 0xffff)
            .map((u) => {
              const o = sc.b.stateOfficer(u);
              const bo = sc.b.officerOf(u);
              const its = o.dyn.items
                .filter((id) => id !== 0xff)
                .map((id) => g.state.items[id]?.name ?? '')
                .filter(Boolean)
                .join(',');
              return {
                slot: u.slot,
                name: o.name,
                vip: guarded.has(u.officer),
                lv: o.dyn.level,
                exp: o.dyn.exp,
                hp: bo.hp,
                maxHp: m.maxHp(bo),
                x: u.x,
                y: u.y,
                items: its,
              };
            });
          const rosterLive = m
            .rosterOfficers(g.state)
            .map((o) => ({ id: o.index, name: o.name, lv: o.dyn.level, exp: o.dyn.exp }))
            .sort((a, b) => b.lv - a.lv || b.exp - a.exp || a.id - b.id);
          live.updateBattleSnapshot({
            battleIdx: curBattleIdx,
            battleName: `#${curBattleIdx} ${rec.name}`,
            turn: sc.b.info.turn + 1,
            turnLimit: sc.b.info.turnLimit,
            battleExp: curBattleExp,
            battleRetreats: allyRetreats,
            gold: g.state.progress.money,
            allies: alliesLive,
            roster: rosterLive,
            stats: llmCmd ? llmCmd.getStats() : {},
          });
        };
        if (live) {
          await live.waitIfPaused();
          const firstOur = bs.ours[0];
          if (firstOur) {
            sc.v.vx = Math.max(0, Math.min(sc.b.width - 13, firstOur.x - 6));
            sc.v.vy = Math.max(0, Math.min(sc.b.height - 11, firstOur.y - 5));
            sc.v.panelUnit = firstOur.slot;
          }
          sc.v.render();
          live.captureScreen(g.screen, true);
          pushLiveSnapshot();
        }
        let dPlan = null;
        const getDirectPlan = () => {
          if (!dPlan) dPlan = m.planDirectTurn(bs, sc.b.map.terrain, planOpts);
          return dPlan;
        };
        let chosenActions = [];
        let ph = 'DIRECT';
        let turnSummary = '';
        let shouldCheckpoint = false;
        if (useMcts) {
          const mctsP = m.planMctsTurnWasm(bs, sc.b.map.terrain, planOpts);
          if (mctsP) {
            chosenActions = mctsP.actions;
            ph = 'AZ-MCTS';
            turnSummary = mctsP.summary;
          } else {
            const directP = getDirectPlan();
            chosenActions = directP.actions;
            ph = directP.phase;
            turnSummary = directP.summary;
          }
        } else if (useAz) {
          const azP = m.planAlphaZeroTurnWasm(bs, sc.b.map.terrain, planOpts);
          if (azP) {
            chosenActions = azP.actions;
            ph = 'AZ-RL';
            turnSummary = azP.summary;
          } else {
            const directP = getDirectPlan();
            chosenActions = directP.actions;
            ph = directP.phase;
            turnSummary = directP.summary;
          }
        } else if (useRl) {
          const rlP = m.planRlTurnWasm(bs, sc.b.map.terrain, planOpts);
          if (rlP) {
            chosenActions = rlP.actions;
            ph = 'PURE-RL';
            turnSummary = rlP.summary;
          } else {
            const directP = getDirectPlan();
            chosenActions = directP.actions;
            ph = directP.phase;
            turnSummary = directP.summary;
          }
        } else if (llmCmd && curBattleIdx >= llmFromBattle) {
          try {
            const llmRes = await llmCmd.planTurn(
              bs,
              sc.b.s,
              sc.b.s,
              sc.b.map.terrain,
              intel,
              llmCachePath ? getDirectPlan : getDirectPlan(),
              planOpts,
              `#${curBattleIdx} ${rec.name}`,
            );
            chosenActions = llmRes.actions;
            ph = llmRes.source;
            const tTag = llmRes.tier ? `${llmRes.tier} ` : '';
            turnSummary = `${llmRes.source}(${tTag}${llmRes.fromCache ? 'CACHED' : `${llmRes.ms}ms`}) ${llmRes.reasoning}`;
            if (timeBudgetSec > 0 && !llmRes.fromCache && (Date.now() - tStart) / 1000 >= timeBudgetSec) {
              shouldCheckpoint = true;
            }
          } catch (err) {
            console.error('[LLM-HYBRID ERROR]', err);
            const fallbackP = getDirectPlan();
            chosenActions = fallbackP.actions;
            ph = fallbackP.phase;
            turnSummary = fallbackP.summary;
          }
        } else {
          const directP = getDirectPlan();
          chosenActions = directP.actions;
          ph = directP.phase;
          turnSummary = directP.summary;
        }
        phaseCounts[ph] = (phaseCounts[ph] ?? 0) + 1;

        const doTrace = trace || traceBattles.has(curBattleIdx);
        if (verbose || doTrace) {
          const extra = doTrace
            ? ` | acts=[${chosenActions.map((a) => `s${a.slot}@(${a.destX},${a.destY}):${a.text}`).join('; ')}] | foes=[${bs.enemies.slice(0, 5).map((e) => `${e.name}(s${e.slot},lv${e.level})@(${e.x},${e.y})hp${e.troops}/${e.maxTroops}m${e.morale}f${e.flags}`).join(' ')}]`
            : '';
          const tLine = `  T${sc.b.info.turn + 1}/${sc.b.info.turnLimit} [${ph}] ${turnSummary} | ours=${bs.ours.length} foes=${bs.enemies.length}${extra}`;
          turnLogs.push(tLine);
          console.log(tLine);
        }
        if (shouldCheckpoint) {
          hitTimeBudget = true;
          const stL = llmCmd.getStats();
          console.log(
            `[CHECKPOINT] Time budget (${timeBudgetSec}s) reached after #${curBattleIdx} ${rec.name} T${sc.b.info.turn + 1}/${sc.b.info.turnLimit}. calls=${stL.llmCalls}, cacheHits=${stL.cacheHits}, retries=${stL.llmRetries}, fallbacks=${stL.fallbacks}. Re-run with --llm-cache to resume.`,
          );
          rmSync(dir, { recursive: true, force: true });
          process.exit(0);
        }

        // Execute EVERY planned unit in EXACT AI-chosen action order (100% parity with aiblob.asm v3 + 1cb6:3f32!)
        for (const act of chosenActions) {
          if (sc.b.info.result) break;
          const u = sc.units[act.slot];
          if (!u || u.status !== m.Status.Field || (u.flags & m.UnitFlag.Acted)) continue;
          if (live) {
            await live.waitIfPaused();
            const oAct = sc.b.stateOfficer(u);
            live.setCurrentAction(`T${sc.b.info.turn + 1} · ${oAct?.name ?? `s${act.slot}`}: ${act.text} @(${act.destX},${act.destY})`);
            sc.v.vx = Math.max(0, Math.min(sc.b.width - 13, act.destX - 6));
            sc.v.vy = Math.max(0, Math.min(sc.b.height - 11, act.destY - 5));
            sc.v.panelUnit = act.slot;
            sc.v.cursor = [act.destX, act.destY];
          }
          const leftSlots = [];
          const handled = m.executeDirectUnit(sc.b.s, sc.b.s, act, (ls) => {
            leftSlots.push(ls);
          });
          if (handled) {
            if (act.kind === m.DirectKind.Tactic) directTactics++;
            if (act.kind === m.DirectKind.Item) directItems++;
            u.flags |= m.UnitFlag.Acted;
            if (live) {
              sc.v.render();
              live.captureScreen(g.screen, true);
              pushLiveSnapshot();
              await live.stepPause();
            }
            if (leftSlots.length) await sc.leaveAll(leftSlots);
            if (!sc.b.info.result && sc.units[act.slot].status === m.Status.Field) {
              await sc.unitEvents(act.slot);
            }
            await sc.victoryCheck();
            if (live) {
              sc.v.render();
              live.captureScreen(g.screen, true);
              pushLiveSnapshot();
            }
            if (doTrace && sc.b.info.result) {
              console.log(`    [END after direct act s${act.slot}: ${act.text}] result=${sc.b.info.result} left=[${leftSlots}]`);
            }
          }
        }
      }

      if (sc.b.info.result) return;
      if (slot < m.PLAYER_SLOTS && (sc.units[slot].flags & m.UnitFlag.Acted)) return;

      const curBattleIdx2 = battleReports.length + 1;
      const doTrace2 = trace || traceBattles.has(curBattleIdx2);
      const uBefore = sc.units[slot];
      const oBefore = uBefore && uBefore.officer !== 0xffff ? sc.b.stateOfficer(uBefore) : null;
      if (live && slot >= m.PLAYER_SLOTS && oBefore) {
        live.setCurrentAction(`적군 페이즈 · ${oBefore.name} 행동 중...`);
      }
      await origAiUnit(slot);
      if (live && slot >= m.PLAYER_SLOTS) {
        sc.v.render();
        live.captureScreen(g.screen, true);
      }
      if (doTrace2 && sc.b.info.result) {
        console.log(`    [END after origAiUnit s${slot} (${oBefore?.name ?? '?'}) @(${uBefore?.x},${uBefore?.y})] result=${sc.b.info.result}`);
      }

      // Check real timeout right before turnLimit (or script turn GAME_OVER)
      if (!sc.b.info.result && !forcedAdvance && slot < m.PLAYER_SLOTS && sc.b.info.turn + 1 >= sc.b.info.turnLimit) {
        // Let the rest of the final turn play out; timeout triggers naturally in scene.battle()
      }
    };

    // Hook finish to record exact battle metrics
    const origFinish = sc.finish.bind(sc);
    sc.finish = async () => {
      await origFinish();
      const endExp = snapshotRosterExp(g.state);
      let expGained = 0;
      for (const [id, v] of endExp) {
        const prev = startExp.get(id) ?? v;
        if (v > prev) expGained += v - prev;
      }
      const wonByAi = sc.b.info.result === 2 && !forcedAdvance && !aiFailedReason;
      if (sc.b.info.result === 3 && !aiFailedReason) {
        aiFailedReason = sc.b.info.turn >= sc.b.info.turnLimit ? `시간초과(${sc.b.info.turn}/${sc.b.info.turnLimit})` : `패배(T${sc.b.info.turn + 1})`;
      }
      const survivors = sc.units.slice(0, m.PLAYER_SLOTS).filter((u) => u.status !== m.Status.Empty && sc.b.officerOf(u).hp > 0).length;
      const lv99Now = m.rosterOfficers(g.state).filter((o) => o.dyn.level >= 99).length;
      const report = {
        idx: battleReports.length + 1,
        chapter: rec.chapter,
        stage: rec.stage,
        block: rec.block,
        map: rec.map,
        name: rec.name,
        wonByAi,
        reason: aiFailedReason,
        turns: sc.b.info.turn,
        turnLimit: sc.b.info.turnLimit,
        startUnits,
        survivors,
        allyRetreats,
        expGained,
        directTactics,
        directItems,
        lv99Now,
        ms: Date.now() - battleStartMs,
        phases: phaseCounts,
      };
      battleReports.push(report);
      if (live) {
        const curRoster = m
          .rosterOfficers(g.state)
          .map((o) => ({ id: o.index, name: o.name, lv: o.dyn.level, exp: o.dyn.exp }))
          .sort((a, b) => b.lv - a.lv || b.exp - a.exp || a.id - b.id);
        live.recordBattleComplete(report, llmCmd ? llmCmd.getStats() : {}, curRoster);
        live.captureScreen(g.screen, true);
      }
      if (battleReports.length === maxBattles) {
        finalGoldSnap = {
          spent: totalGoldSpent,
          bought: totalItemsBought,
          remaining: g.state.progress.money,
        };
        finalBattleRoster = m
          .rosterOfficers(g.state)
          .map((o) => ({
            id: o.index,
            name: o.name,
            cls: o.dyn.cls,
            lv: o.dyn.level,
            exp: o.dyn.exp,
          }))
          .sort((a, b) => b.lv - a.lv || b.exp - a.exp || a.id - b.id);
      }
      if (dumpCampaignMetaPath) {
        const deployedIds = sc.units
          .slice(0, m.PLAYER_SLOTS)
          .filter((u) => u.officer !== 0xffff)
          .map((u) => u.officer);
        const fmeta = pendingFormationMeta ?? {
          totalSlots: deployedIds.length,
          fixedOfficers: deployedIds,
          availableRoster: m.rosterOfficers(g.state).map((o) => ({
            id: o.index,
            name: o.name,
            cls: o.dyn.cls,
            level: o.dyn.level,
            strength: o.strength,
            intelligence: o.intelligence,
          })),
        };
        pendingFormationMeta = null;
        capturedCampaignMeta.push({
          idx: report.idx,
          name: report.name,
          chapter: report.chapter,
          stage: report.stage,
          block: report.block,
          map: report.map,
          turnLimit: report.turnLimit,
          turnsPlayed: report.turns,
          expGained: report.expGained,
          totalSlots: fmeta.totalSlots,
          fixedOfficers: fmeta.fixedOfficers,
          deployedOfficers: deployedIds,
          availableRoster: fmeta.availableRoster,
        });
      }
      const startOurCount = Math.max(1, sc.units.slice(0, m.PLAYER_SLOTS).filter((u) => u.officer !== 0xffff).length);
      const effectiveRetreats = wonByAi
        ? report.allyRetreats
        : Math.max(report.allyRetreats, aiFailedReason.startsWith('시간초과') ? 0 : 1);
      const ySurv = Math.max(0, Math.min(1, (startOurCount - effectiveRetreats) / startOurCount));
      const yExp = Math.max(0, Math.min(1, report.expGained / Math.max(1, report.turnLimit * startOurCount * 9)));
      if (dumpNnue && selfplaySamples.length > 0) {
        const y = wonByAi ? 1 : 0;
        const isTimeout = !wonByAi && aiFailedReason.startsWith('시간초과');
        const totalT = Math.max(1, report.turns);
        for (const sp of selfplaySamples) {
          const healthyTimeout = isTimeout && sp.f[3] > 0.72 && sp.f[0] >= 0.35;
          const timeW = 0.35 + 0.65 * Math.min(1, sp.turn / totalT);
          const w = Math.round((healthyTimeout ? timeW * 0.25 : timeW) * 1000) / 1000;
          console.log(
            `NNUE_ROW ${JSON.stringify({
              b: report.idx,
              y,
              y_surv: Math.round(ySurv * 1000) / 1000,
              y_exp: Math.round(yExp * 1000) / 1000,
              w,
              f: sp.f,
            })}`,
          );
        }
      }
      if (dumpSelfplayPath && selfplaySamples.length > 0) {
        const battleKey = `${prepMode}:${seed}:b${report.idx}:m${report.map}`;
        const y = wonByAi ? 1 : 0;
        const isTimeout = !wonByAi && aiFailedReason.startsWith('시간초과');
        const totalT = Math.max(1, report.turns);
        const lines = selfplaySamples.map((sp) => {
          const healthyTimeout = isTimeout && sp.f[3] > 0.72 && sp.f[0] >= 0.35;
          const timeW = 0.35 + 0.65 * Math.min(1, sp.turn / totalT);
          const w = Math.round((healthyTimeout ? timeW * 0.25 : timeW) * 1000) / 1000;
          return JSON.stringify({
            battleKey,
            seed,
            prep: prepMode,
            idx: report.idx,
            turn: sp.turn,
            y,
            y_surv: Math.round(ySurv * 1000) / 1000,
            y_exp: Math.round(yExp * 1000) / 1000,
            w,
            f: sp.f,
          });
        });
        appendFileSync(dumpSelfplayPath, lines.join('\n') + '\n', 'utf8');
      }
      const statusStr = wonByAi ? 'WIN ' : `FAIL(${aiFailedReason})`;
      const phStr = Object.entries(phaseCounts)
        .map(([k, v]) => `${k}:${v}`)
        .join(' ');
      console.log(
        `${String(report.idx).padStart(2, ' ')}. ch${report.chapter} ${report.name.padEnd(6, ' ')} | ${statusStr.padEnd(22, ' ')} | T${String(report.turns).padStart(2, ' ')}/${String(report.turnLimit).padStart(2, ' ')} | ret=${report.allyRetreats} | EXP+${String(report.expGained).padStart(4, ' ')} | tac=${String(report.directTactics).padStart(3, ' ')} itm=${String(report.directItems).padStart(2, ' ')} | Lv99=${report.lv99Now} | ${report.ms}ms | ${phStr}`,
      );
      if (!wonByAi) {
        if (!failDiagLines.length) captureFailDiag();
        for (const l of failDiagLines) console.log(l);
        if (verbose && turnLogs.length) console.log(turnLogs.slice(-8).join('\n'));
      }
      // If battle was lost naturally and continueOnFail is set, force-win BEFORE finish leaves battle?
      // Note: if result === 3 here, scene.battle() will return 'lost' -> GAME_OVER.
    };

    // If continueOnFail, intercept timeout() before result becomes 3!
    if (continueOnFail) {
      const origTimeout = sc.timeout.bind(sc);
      sc.timeout = async () => {
        if (!forcedAdvance) {
          aiFailedReason = `시간초과(${sc.b.info.turn}/${sc.b.info.turnLimit})`;
          captureFailDiag();
          forcedAdvance = true;
          await p.forceWin(sc, rec);
          return;
        }
        await origTimeout();
      };
    }
  };

  console.log(
    `=== REAL-GAME CAMPAIGN LV.99 SIM (route=${routeMode}, prep=${prepMode}, evals=${maxEvals}, depth=${maxDepth}, seed=${seed}, maxBattles=${maxBattles}) ===\n`,
  );
  let res = await p.run();
  if (hitTimeBudget) {
    res = 'checkpoint';
  } else if (res === 'error' && battleReports.length >= maxBattles) {
    res = 'stopped';
  }
  const elapsedSec = ((Date.now() - tStart) / 1000).toFixed(1);

  const postRoster = m.rosterOfficers(p.game.state);
  const roster = (() => {
    if (!finalBattleRoster) {
      return postRoster
        .map((o) => ({ id: o.index, name: o.name, cls: o.dyn.cls, lv: o.dyn.level, exp: o.dyn.exp }))
        .sort((a, b) => b.lv - a.lv || b.exp - a.exp || a.id - b.id);
    }
    const seen = new Set(finalBattleRoster.map((o) => o.id));
    const merged = [...finalBattleRoster];
    for (const o of postRoster) {
      if (!seen.has(o.index)) {
        merged.push({ id: o.index, name: o.name, cls: o.dyn.cls, lv: o.dyn.level, exp: o.dyn.exp });
      }
    }
    return merged.sort((a, b) => b.lv - a.lv || b.exp - a.exp || a.id - b.id);
  })();

  const lv99 = roster.filter((o) => o.lv >= 99);
  const wonCount = battleReports.filter((b) => b.wonByAi).length;
  const failCount = battleReports.length - wonCount;
  const totalExp = battleReports.reduce((a, b) => a + b.expGained, 0);
  const totalRetreats = battleReports.reduce((a, b) => a + b.allyRetreats, 0);

  console.log('\n============================================================');
  console.log(`Campaign Result: ${res} (${elapsedSec}s)`);
  console.log(`Battles: ${wonCount}/${battleReports.length} AI WON (${failCount} failed) | Total Retreats: ${totalRetreats} | Total EXP: +${totalExp}`);
  if (llmCmd) {
    const stL = llmCmd.getStats();
    const tierStr = Object.entries(stL.tierCounts ?? {})
      .map(([k, v]) => `${k}:${v}`)
      .join(', ');
    const modeLabel = llmSolverOnly
      ? 'Pure Local 1599 Solver (Rust WASM + 5T Tactical Solver, 0 LLM API calls)'
      : `LLM Hybrid (${llmAdaptive ? `adaptive ${llmPlannerModel}+${llmFastModel}` : `${llmPlannerModel}/${llmTurnModel}`})`;
    console.log(
      `${modeLabel}: calls=${stL.llmCalls}, cacheHits=${stL.cacheHits}, retries=${stL.llmRetries}, fallbacks=${stL.fallbacks}, totalApi=${(stL.totalLlmMs / 1000).toFixed(1)}s${tierStr ? ` | tiers=[${tierStr}]` : ''}`,
    );
  }
  const gSnap = finalGoldSnap ?? { spent: totalGoldSpent, bought: totalItemsBought, remaining: p.game.state.progress.money };
  console.log(`Gold: spent=${gSnap.spent}g (${gSnap.bought} bought) | remaining=${gSnap.remaining}g`);
  console.log(`Lv.99 Officers: ${lv99.length} / ${roster.length}`);
  console.log('\nTop 25 Officers:');
  for (let i = 0; i < Math.min(25, roster.length); i++) {
    const o = roster[i];
    console.log(`  ${String(i + 1).padStart(2, ' ')}. ${o.name.padEnd(6, ' ')} Lv.${String(o.lv).padStart(2, ' ')} (${String(o.exp).padStart(2, ' ')}/100) [cls=${o.cls}, id=${o.id}]`);
  }
  if (failCount > 0) {
    console.log('\nFailed Battles:');
    for (const b of battleReports.filter((x) => !x.wonByAi)) {
      console.log(`  #${b.idx} ch${b.chapter} st${b.stage} bl${b.block} map=${b.map} ${b.name}: ${b.reason} (T${b.turns}/${b.turnLimit}, EXP+${b.expGained})`);
    }
  }
  if (dumpSnapshotsPath && capturedSnapshots.length > 0) {
    writeFileSync(dumpSnapshotsPath, JSON.stringify({ version: 1, prep: prepMode, seed, snapshots: capturedSnapshots }));
    console.log(`\nSaved ${capturedSnapshots.length} battle snapshots to ${dumpSnapshotsPath}`);
  }
  if (dumpCampaignMetaPath && capturedCampaignMeta.length > 0) {
    writeFileSync(dumpCampaignMetaPath, JSON.stringify({ version: 1, route: routeMode, battles: capturedCampaignMeta }, null, 2));
    console.log(`\nSaved ${capturedCampaignMeta.length} battles campaign metadata to ${dumpCampaignMetaPath}`);
  }
  if (live) {
    live.finishCampaign(
      `🏁 완료! ${wonCount}/${battleReports.length}승 · 총 EXP +${totalExp} · 퇴각 ${totalRetreats} (${elapsedSec}s)`,
      llmCmd ? llmCmd.getStats() : {},
      roster.map((o) => ({ id: o.id, name: o.name, lv: o.lv, exp: o.exp })),
    );
    console.log(`[LIVE-VIEWER] Campaign finished — keeping viewer alive at http://localhost:${livePort}`);
    await new Promise(() => {});
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
