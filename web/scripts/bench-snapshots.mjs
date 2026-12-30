// Fixed-Snapshot Tactical Battle Benchmark Harness (Zero Butterfly-Effect A/B Evaluation).
//
// Replays pre-captured real-engine battle snapshots independently across N RNG seeds in parallel,
// eliminating campaign-cascade noise so every planner change is measured cleanly by archetype.
//
// Step 1 — Capture 0-item (--prep=none) snapshots once (outside git, never commit real game data!):
//   HERO_GAME_DIR=/path/to/GAME node scripts/sim-real-campaign.mjs --prep=none --seed=77777 --max-battles=48 --continue-on-fail --dump-snapshots=/tmp/snaps-none48.json
//
// Step 2 — Run independent fixed-snapshot benchmark (~30s across CPU cores):
//   HERO_GAME_DIR=/path/to/GAME node scripts/bench-snapshots.mjs \
//     --snapshots=/tmp/snaps-none48.json \
//     --seeds=12345,77777,99999 --jobs=6 \
//     --save-results=/tmp/base.json
//
// Step 3 — Compare new planner against saved baseline:
//   HERO_GAME_DIR=/path/to/GAME node scripts/bench-snapshots.mjs \
//     --snapshots=/tmp/snaps-none48.json \
//     --compare=/tmp/base.json

import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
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

// Curated 21 representative battle indices across all 4 chapters (early/mid/escape/siege/late, 0-item worst-case)
const CURATED_IDX = new Set([1, 4, 5, 7, 10, 12, 14, 15, 16, 17, 20, 28, 33, 36, 38, 39, 40, 43, 45, 46, 48]);
const ESCAPE_IDX = new Set([12, 17, 20, 40]);

function classifyArchetype(snap) {
  if (ESCAPE_IDX.has(snap.battleIdx)) return 'escape';
  if (snap.chapter >= 3) return 'late-siege';
  if (snap.turnLimit >= 45 || snap.battleIdx >= 14) return 'mid-siege';
  return 'early-combat';
}

function loadGameFiles(gameDir) {
  const files = new Map();
  for (const name of readdirSync(gameDir)) {
    const p = join(gameDir, name);
    try {
      files.set(name.toUpperCase(), new Uint8Array(readFileSync(p)));
    } catch {
      // skip subdirectories
    }
  }
  return files;
}

function reviveScriptState(raw) {
  return JSON.parse(raw, (_k, v) => (v && typeof v === 'object' && '__u8' in v ? Uint8Array.from(v.__u8) : v));
}

function sceneToBattleState(m, sc, game, seq) {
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

function snapshotRosterExp(m, state) {
  const map = new Map();
  for (const o of m.rosterOfficers(state)) {
    map.set(o.index, o.dyn.level * 100 + o.dyn.exp);
  }
  return map;
}

async function runSingleSnapshotTrial(m, files, snap, seed, trace) {
  const p = new m.Playthrough(files, {
    start: 'new',
    seed,
    botAttempts: 1,
    forceAll: false,
    saveSlot: 4,
    hangFrames: 400_000,
  });
  const g = p.game;
  const gx = g;

  // Restore exact pre-battle state
  const dynArr = JSON.parse(snap.dyn);
  for (let i = 0; i < dynArr.length && i < g.state.officers.length; i++) {
    Object.assign(g.state.officers[i].dyn, dynArr[i]);
  }
  g.state.progress.money = snap.money;
  g.state.progress.chapter = snap.progressChapter ?? snap.chapter;
  Object.assign(g.vm.state, reviveScriptState(snap.script));
  if (snap.formation) g.formation = [...snap.formation];
  gx.rng = new m.Rng(seed >>> 0);
  gx.autoPlay = true;

  const t0 = Date.now();
  let won = false;
  let reason = '';
  let failKind = 'none'; // 'none' | 'vip' | 'timeout' | 'other'
  let turns = 0;
  let turnLimit = snap.turnLimit;
  let expGained = 0;
  let allyRetreats = 0;
  let directTactics = 0;
  let directItems = 0;

  gx.afterSetup = (sc) => {
    // Restore HP/MP to full matching post-prep battle start
    for (let i = 0; i < m.PLAYER_SLOTS; i++) {
      const u = sc.units[i];
      if (u.status === m.Status.Field && u.officer !== 0xffff) {
        const o = sc.b.officerOf(u);
        o.hp = m.maxHp(o);
        u.mp = m.maxMp(o) & 0xff;
      }
    }

    const v = sc.v;
    if (!v.throttled) {
      const render = v.render.bind(v);
      v.throttled = true;
      v.render = () => {
        if ((v.tick & 63) === 0) render();
      };
    }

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

    const startExp = snapshotRosterExp(m, g.state);
    const guarded = new Set([0]);
    if (g.script.defeat.enabled) guarded.add(g.script.defeat.officer);
    let seq = 0;
    let lastPlannedTurn = -1;

    const origAiUnit = sc.aiUnit.bind(sc);
    const origLeave = sc.leave.bind(sc);
    const origTimeout = sc.timeout.bind(sc);

    sc.timeout = async () => {
      if (!reason) {
        reason = `TIMEOUT(${sc.b.info.turn}/${sc.b.info.turnLimit})`;
        failKind = 'timeout';
      }
      await origTimeout();
    };

    sc.leave = async (slot) => {
      const u = sc.units[slot];
      if (slot < m.PLAYER_SLOTS && u.status === m.Status.Field && !sc.b.info.result) {
        if (guarded.has(u.officer)) {
          if (!reason) {
            reason = `VIP(${sc.b.stateOfficer(u)?.name ?? u.officer}@T${sc.b.info.turn + 1})`;
            failKind = 'vip';
          }
        } else {
          allyRetreats++;
        }
      }
      await origLeave(slot);
    };

    sc.aiUnit = async (slot) => {
      if (sc.b.info.result) return;
      if (slot < m.PLAYER_SLOTS && lastPlannedTurn !== sc.b.info.turn) {
        lastPlannedTurn = sc.b.info.turn;
        seq++;
        for (let i = 0; i < m.PLAYER_SLOTS; i++) {
          const pu = sc.units[i];
          if (pu.status === m.Status.Field && pu.officer !== 0xffff) {
            m.tryCure(sc.b.rng, pu, sc.b.officerOf(pu).lead);
          }
        }
        const bs = sceneToBattleState(m, sc, g, seq);
        const intel = m.analyzeStageIntel(bs, g.vm.stage);
        const priorityOfficers = bs.ours
          .filter((u) => u.level < 99 && !(u.intel === 94 && u.level >= 98))
          .sort((a, b) => {
            const aSup = (a.cls === m.CLASS_BAND || a.cls === m.CLASS_SUPPLY) && a.level < 24 ? 1 : 0;
            const bSup = (b.cls === m.CLASS_BAND || b.cls === m.CLASS_SUPPLY) && b.level < 24 ? 1 : 0;
            if (aSup !== bSup) return bSup - aSup;
            return b.level - a.level;
          })
          .slice(0, 4)
          .map((u) => u.officer);
        const dPlan = m.planDirectTurn(bs, sc.b.map.terrain, {
          stageIntel: intel,
          items: sc.b.s.items,
          priorityOfficers,
          allowFarm: true,
          verifySafety: true,
        });
        if (trace) {
          console.log(
            `  [${snap.id} s=${seed}] T${sc.b.info.turn + 1}/${sc.b.info.turnLimit} [${dPlan.phase}] ${dPlan.summary} | ours=${bs.ours.length} foes=${bs.enemies.length}`,
          );
        }
        for (const act of dPlan.actions) {
          if (sc.b.info.result) break;
          const u = sc.units[act.slot];
          if (!u || u.status !== m.Status.Field || (u.flags & m.UnitFlag.Acted)) continue;
          const leftSlots = [];
          const handled = m.executeDirectUnit(sc.b.s, sc.b.s, act, (ls) => leftSlots.push(ls));
          if (handled) {
            if (act.kind === m.DirectKind.Tactic) directTactics++;
            if (act.kind === m.DirectKind.Item) directItems++;
            u.flags |= m.UnitFlag.Acted;
            if (leftSlots.length) await sc.leaveAll(leftSlots);
            if (!sc.b.info.result && sc.units[act.slot].status === m.Status.Field) {
              await sc.unitEvents(act.slot);
            }
            await sc.victoryCheck();
          }
        }
      }
      if (sc.b.info.result) return;
      if (slot < m.PLAYER_SLOTS && (sc.units[slot].flags & m.UnitFlag.Acted)) return;
      await origAiUnit(slot);
    };

    const origFinish = sc.finish.bind(sc);
    sc.finish = async () => {
      await origFinish();
      turns = sc.b.info.turn;
      turnLimit = sc.b.info.turnLimit;
      const endExp = snapshotRosterExp(m, g.state);
      for (const [id, val] of endExp) {
        const prev = startExp.get(id) ?? val;
        if (val > prev) expGained += val - prev;
      }
      won = sc.b.info.result === 2 && !reason;
      if (!won && !reason) {
        if (sc.b.info.turn >= sc.b.info.turnLimit) {
          reason = `TIMEOUT(${sc.b.info.turn}/${sc.b.info.turnLimit})`;
          failKind = 'timeout';
        } else {
          reason = `DEFEAT(T${sc.b.info.turn + 1})`;
          failKind = 'other';
        }
      }
    };
  };

  try {
    const r = await m.runBattle(g, snap.map);
    if (r !== 'won' && won) {
      won = false;
      if (!reason) {
        reason = `RET(${r})`;
        failKind = 'other';
      }
    }
  } catch (e) {
    won = false;
    reason = `ERR(${e?.message ?? e})`;
    failKind = 'other';
  }

  return {
    id: snap.id,
    prep: snap.prep,
    battleIdx: snap.battleIdx,
    name: snap.name,
    chapter: snap.chapter,
    map: snap.map,
    archetype: snap.archetype ?? classifyArchetype(snap),
    seed,
    won,
    failKind,
    reason,
    turns,
    turnLimit,
    expGained,
    allyRetreats,
    directTactics,
    directItems,
    ms: Date.now() - t0,
  };
}

// ============================================================================
// Worker Mode (executes a JSON slice of { snap, seed } tasks using prebuilt bundle)
// ============================================================================
if (args['worker-bundle']) {
  const origWarn = console.warn;
  console.warn = (...a) => {
    if (typeof a[0] === 'string' && a[0].includes('IndexedDB')) return;
    origWarn(...a);
  };
  const m = await import(pathToFileURL(String(args['worker-bundle'])).href);
  const files = loadGameFiles(GAME_DIR);
  const taskPayload = JSON.parse(readFileSync(String(args['worker-tasks']), 'utf8'));
  const trace = args.trace !== undefined;
  const out = [];
  for (const t of taskPayload) {
    out.push(await runSingleSnapshotTrial(m, files, t.snap, t.seed, trace));
  }
  writeFileSync(String(args['worker-out']), JSON.stringify(out));
  process.exit(0);
}

// ============================================================================
// Coordinator Mode
// ============================================================================
const snapPaths = String(args.snapshots ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (snapPaths.length === 0) {
  console.error('Pass --snapshots=/path/to/snaps-none48.json');
  process.exit(1);
}

const suite = String(args.suite ?? 'curated');
const seeds = String(args.seeds ?? '12345,77777,99999')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));
const jobs = Math.max(1, Number(args.jobs ?? Math.min(6, cpus().length)));
const filterStr = args.filter ? String(args.filter).toLowerCase() : '';
const saveResultsPath = args['save-results'] ? String(args['save-results']) : '';
const comparePath = args.compare ? String(args.compare) : '';
const trace = args.trace !== undefined;

const allSnaps = [];
const seenIds = new Set();
for (const p of snapPaths) {
  const data = JSON.parse(readFileSync(resolve(p), 'utf8'));
  const arr = Array.isArray(data) ? data : data.snapshots ?? [];
  for (const s of arr) {
    if (seenIds.has(s.id)) continue;
    seenIds.add(s.id);
    s.archetype = s.archetype ?? classifyArchetype(s);
    allSnaps.push(s);
  }
}

let selected = allSnaps.filter((s) => (suite === 'all' ? true : CURATED_IDX.has(s.battleIdx)));
if (filterStr) {
  selected = selected.filter(
    (s) =>
      s.id.toLowerCase().includes(filterStr) ||
      s.name.toLowerCase().includes(filterStr) ||
      s.archetype.toLowerCase().includes(filterStr) ||
      s.prep.toLowerCase().includes(filterStr),
  );
}
if (selected.length === 0) {
  console.error('No snapshots matched selection/filter.');
  process.exit(1);
}

const dir = mkdtempSync(join(tmpdir(), 'hero-snap-bench-'));
const bundlePath = join(dir, 'bundle.mjs');
const wallStart = Date.now();

try {
  await build({
    stdin: {
      contents: `
        export { Playthrough } from './src/native/dev/playthrough.ts';
        export { runBattle } from './src/native/battle/scene.ts';
        export { planDirectTurn } from './src/directplanner.ts';
        export { executeDirectUnit, DirectKind } from './src/direct.ts';
        export { analyzeStageIntel } from './src/stageintel.ts';
        export { Rng, maxHp, maxMp, tryCure } from './src/engine/battle/rules.ts';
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
    outfile: bundlePath,
    logLevel: 'silent',
  });

  // Build flat trial list and distribute round-robin across workers for balanced runtime
  const trials = [];
  for (const snap of selected) {
    for (const seed of seeds) trials.push({ snap, seed });
  }
  const workerCount = Math.min(jobs, trials.length);
  const buckets = Array.from({ length: workerCount }, () => []);
  trials.forEach((t, i) => buckets[i % workerCount].push(t));

  const results = [];
  if (workerCount === 1) {
    const origWarn = console.warn;
    console.warn = (...a) => {
      if (typeof a[0] === 'string' && a[0].includes('IndexedDB')) return;
      origWarn(...a);
    };
    const m = await import(pathToFileURL(bundlePath).href);
    const files = loadGameFiles(GAME_DIR);
    for (const t of trials) {
      results.push(await runSingleSnapshotTrial(m, files, t.snap, t.seed, trace));
    }
  } else {
    await Promise.all(
      buckets.map((bucket, idx) => {
        const taskFile = join(dir, `tasks-${idx}.json`);
        const outFile = join(dir, `out-${idx}.json`);
        writeFileSync(taskFile, JSON.stringify(bucket));
        return new Promise((resolveP, rejectP) => {
          const childArgs = [
            __filename,
            `--worker-bundle=${bundlePath}`,
            `--worker-tasks=${taskFile}`,
            `--worker-out=${outFile}`,
          ];
          if (trace) childArgs.push('--trace');
          const child = spawn(process.execPath, childArgs, {
            cwd: process.cwd(),
            env: process.env,
            stdio: 'inherit',
          });
          child.on('exit', (code) => {
            if (code !== 0) rejectP(new Error(`Worker ${idx} exited with code ${code}`));
            else {
              results.push(...JSON.parse(readFileSync(outFile, 'utf8')));
              resolveP();
            }
          });
          child.on('error', rejectP);
        });
      }),
    );
  }

  // Group results by snapshot ID in original order
  const byId = new Map();
  for (const r of results) {
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }

  const wallSec = ((Date.now() - wallStart) / 1000).toFixed(1);
  console.log(
    `\n=== FIXED-SNAPSHOT TACTICAL BENCHMARK (${selected.length} snapshots x ${seeds.length} seeds = ${results.length} trials, jobs=${workerCount}, ${wallSec}s) ===\n`,
  );
  console.log('ID                  | Archetype    | Battle       |  W/N  | AvgT    | VIP | T/O | AvgEXP | AvgTac | AvgMs');
  console.log('--------------------+--------------+--------------+-------+---------+-----+-----+--------+--------+------');

  const archStats = new Map();
  const perSnapSummary = {};
  for (const s of selected) {
    const arr = (byId.get(s.id) ?? []).sort((a, b) => a.seed - b.seed);
    const w = arr.filter((x) => x.won).length;
    const n = arr.length;
    const vipF = arr.filter((x) => x.failKind === 'vip').length;
    const toF = arr.filter((x) => x.failKind === 'timeout').length;
    const avgT = n ? (arr.reduce((a, x) => a + x.turns, 0) / n).toFixed(1) : '0.0';
    const avgExp = n ? Math.round(arr.reduce((a, x) => a + x.expGained, 0) / n) : 0;
    const avgTac = n ? Math.round(arr.reduce((a, x) => a + x.directTactics, 0) / n) : 0;
    const avgMs = n ? Math.round(arr.reduce((a, x) => a + x.ms, 0) / n) : 0;
    const label = `#${s.battleIdx} ${s.name}`;
    console.log(
      `${s.id.padEnd(19)} | ${s.archetype.padEnd(12)} | ${label.padEnd(12)} | ${w}/${n}   | ${avgT.padStart(4)}/${String(s.turnLimit).padEnd(2)} | ${String(vipF).padStart(3)} | ${String(toF).padStart(3)} | ${String(avgExp).padStart(6)} | ${String(avgTac).padStart(6)} | ${String(avgMs).padStart(5)}`,
    );
    perSnapSummary[s.id] = {
      id: s.id,
      archetype: s.archetype,
      name: label,
      wins: w,
      total: n,
      vipFails: vipF,
      timeouts: toF,
      avgTurns: Number(avgT),
      avgExp,
      avgTac,
      avgMs,
    };
    const as = archStats.get(s.archetype) ?? { wins: 0, total: 0, vipFails: 0, timeouts: 0, exp: 0 };
    as.wins += w;
    as.total += n;
    as.vipFails += vipF;
    as.timeouts += toF;
    as.exp += arr.reduce((a, x) => a + x.expGained, 0);
    archStats.set(s.archetype, as);
  }

  console.log('\n=== ARCHETYPE SUMMARY ===');
  const order = ['early-combat', 'mid-siege', 'escape', 'late-siege', 'none-0bean'];
  const allArchs = [...new Set([...order, ...archStats.keys()])].filter((k) => archStats.has(k));
  let totW = 0;
  let totN = 0;
  let totVip = 0;
  let totTo = 0;
  let totExp = 0;
  for (const arch of allArchs) {
    const st = archStats.get(arch);
    totW += st.wins;
    totN += st.total;
    totVip += st.vipFails;
    totTo += st.timeouts;
    totExp += st.exp;
    const pct = st.total ? ((st.wins / st.total) * 100).toFixed(1) : '0.0';
    console.log(
      `  ${arch.padEnd(14)}: ${String(st.wins).padStart(2)}/${String(st.total).padEnd(2)} (${pct.padStart(5)}%) | VIP=${st.vipFails} T/O=${st.timeouts} | AvgEXP=${Math.round(st.exp / Math.max(1, st.total))}`,
    );
  }
  const totPct = totN ? ((totW / totN) * 100).toFixed(1) : '0.0';
  console.log(
    `  ${'OVERALL'.padEnd(14)}: ${String(totW).padStart(2)}/${String(totN).padEnd(2)} (${totPct.padStart(5)}%) | VIP=${totVip} T/O=${totTo} | AvgEXP=${Math.round(totExp / Math.max(1, totN))}`,
  );

  const summaryObj = {
    version: 1,
    timestamp: new Date().toISOString(),
    seeds,
    suite,
    overall: { wins: totW, total: totN, pct: Number(totPct), vipFails: totVip, timeouts: totTo },
    archetypes: Object.fromEntries(archStats),
    snapshots: perSnapSummary,
    trials: results,
  };

  if (saveResultsPath) {
    writeFileSync(saveResultsPath, JSON.stringify(summaryObj, null, 2));
    console.log(`\nSaved benchmark results to ${saveResultsPath}`);
  }

  if (comparePath && existsSync(comparePath)) {
    const base = JSON.parse(readFileSync(comparePath, 'utf8'));
    const dW = totW - (base.overall?.wins ?? 0);
    const dPct = (Number(totPct) - (base.overall?.pct ?? 0)).toFixed(1);
    const dVip = totVip - (base.overall?.vipFails ?? 0);
    const dTo = totTo - (base.overall?.timeouts ?? 0);
    console.log(`\n=== DELTA vs BASELINE (${comparePath}) ===`);
    console.log(
      `  OVERALL: ${base.overall?.wins}/${base.overall?.total} (${base.overall?.pct}%) -> ${totW}/${totN} (${totPct}%) [${dW >= 0 ? '+' : ''}${dW} wins, ${Number(dPct) >= 0 ? '+' : ''}${dPct}%, VIP ${dVip >= 0 ? '+' : ''}${dVip}, T/O ${dTo >= 0 ? '+' : ''}${dTo}]`,
    );
    const gains = [];
    const losses = [];
    for (const [id, cur] of Object.entries(perSnapSummary)) {
      const prev = base.snapshots?.[id];
      if (!prev) continue;
      const diff = cur.wins - prev.wins;
      if (diff > 0) gains.push(`${id} (${cur.name}): ${prev.wins}/${prev.total} -> ${cur.wins}/${cur.total} (+${diff})`);
      if (diff < 0) losses.push(`${id} (${cur.name}): ${prev.wins}/${prev.total} -> ${cur.wins}/${cur.total} (${diff})`);
    }
    if (gains.length) console.log(`  IMPROVED (${gains.length}):\n    + ${gains.join('\n    + ')}`);
    if (losses.length) console.log(`  REGRESSED (${losses.length}):\n    - ${losses.join('\n    - ')}`);
    if (!gains.length && !losses.length) console.log('  EXACT PARITY (0 snapshot win-count changes).');
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
