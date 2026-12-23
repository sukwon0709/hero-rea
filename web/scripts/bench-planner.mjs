import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const budgetMs = Number(process.argv[2] ?? 180);
const maxDepth = Number(process.argv[3] ?? 3);

const dir = mkdtempSync(join(tmpdir(), 'hero-plan-bench-'));
const outfile = join(dir, 'bundle.mjs');

try {
  await build({
    stdin: {
      contents: `
        export { DEFAULT_BENCHMARKS, TACTICAL_BENCHMARKS, DEFAULT_SEEDS, simulateBattle } from './src/evolver.ts';
        export { EVOLVED_STRATEGY } from './src/commander.ts';
        export { planTurn } from './src/planner.ts';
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

  const mod = await import(pathToFileURL(outfile).href);
  const allScenarios = [...mod.DEFAULT_BENCHMARKS, ...mod.TACTICAL_BENCHMARKS];
  const t0 = Date.now();
  let totalTurns = 0;
  let totalDepth = 0;
  let totalEval = 0;
  let totalPlanMs = 0;

  let bWin = 0, bTo = 0, bLd = 0, bLhp = 0, bExp = 0, bLv = 0, bSurv = 0, bOv = 0, bFit = 0;
  let pWin = 0, pTo = 0, pLd = 0, pLhp = 0, pExp = 0, pLv = 0, pSurv = 0, pOv = 0, pFit = 0;
  let total = 0;

  console.log(`=== LOOKAHEAD BENCHMARK (budget=${budgetMs}ms/turn, maxDepth=${maxDepth} [up to ${maxDepth * 2} ply], ${allScenarios.length} scenarios x ${mod.DEFAULT_SEEDS.length} seeds = ${allScenarios.length * mod.DEFAULT_SEEDS.length} battles) ===\n`);

  for (const sc of allScenarios) {
    let sbW = 0, sbLd = 0, sbLhp = 0, sbExp = 0, sbLv = 0, sbSurv = 0;
    let spW = 0, spLd = 0, spLhp = 0, spExp = 0, spLv = 0, spSurv = 0;
    for (const seed of mod.DEFAULT_SEEDS) {
      const bm = mod.simulateBattle(sc, mod.EVOLVED_STRATEGY, seed);
      if (bm.won) { bWin++; sbW++; }
      if (bm.timeout) bTo++;
      if (!bm.leaderAlive) { bLd++; sbLd++; }
      bLhp += bm.leaderMinHpRatio; sbLhp += bm.leaderMinHpRatio;
      bExp += bm.totalExp; sbExp += bm.totalExp;
      bLv += bm.totalLevels; sbLv += bm.totalLevels;
      bSurv += bm.survivors; sbSurv += bm.survivors;
      bOv += bm.mpOverflowCount;
      bFit += bm.fitness;

      const pm = mod.simulateBattle(sc, mod.EVOLVED_STRATEGY, seed, (bs, terrain, st) => {
        const res = mod.planTurn(bs, terrain, st, { budgetMs, maxDepth });
        totalTurns++;
        totalDepth += res.depthReached;
        totalEval += res.evaluated;
        totalPlanMs += res.elapsedMs;
        return { orders: res.orders, actions: res.actions, itemActions: res.itemActions, preMoves: res.preMoves };
      });
      if (pm.won) { pWin++; spW++; }
      if (pm.timeout) pTo++;
      if (!pm.leaderAlive) { pLd++; spLd++; }
      pLhp += pm.leaderMinHpRatio; spLhp += pm.leaderMinHpRatio;
      pExp += pm.totalExp; spExp += pm.totalExp;
      pLv += pm.totalLevels; spLv += pm.totalLevels;
      pSurv += pm.survivors; spSurv += pm.survivors;
      pOv += pm.mpOverflowCount;
      pFit += pm.fitness;
      total++;
    }
    const n = mod.DEFAULT_SEEDS.length;
    console.log(
      `  ${sc.id.padEnd(16)} heur: win=${String(Math.round((sbW / n) * 100)).padStart(3)}% ld=${sbLd} lhp=${String(Math.round((sbLhp / n) * 100)).padStart(3)}% exp=+${String(Math.round(sbExp / n)).padStart(3)} lv=+${(sbLv / n).toFixed(2)} surv=${(sbSurv / n).toFixed(2)} | plan: win=${String(Math.round((spW / n) * 100)).padStart(3)}% ld=${spLd} lhp=${String(Math.round((spLhp / n) * 100)).padStart(3)}% exp=+${String(Math.round(spExp / n)).padStart(3)} lv=+${(spLv / n).toFixed(2)} surv=${(spSurv / n).toFixed(2)}`,
    );
  }

  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n=== OVERALL SUMMARY (${total} BATTLES) ===`);
  console.log(`Elapsed: ${sec}s | Avg turn time: ${Math.round(totalPlanMs / Math.max(1, totalTurns))}ms | Avg depth: ${(totalDepth / Math.max(1, totalTurns)).toFixed(2)} turns | Avg plans/turn: ${Math.round(totalEval / Math.max(1, totalTurns))}`);
  console.log(`Heuristic EVOLVED: fit=${Math.round(bFit / total)} win=${((bWin / total) * 100).toFixed(1)}% (${bWin}/${total}) to=${bTo} ld=${bLd} lhp=${Math.round((bLhp / total) * 100)}% exp=+${Math.round(bExp / total)} lv=+${(bLv / total).toFixed(2)} surv=${(bSurv / total).toFixed(2)} ov=${bOv}`);
  console.log(`Lookahead Planner: fit=${Math.round(pFit / total)} win=${((pWin / total) * 100).toFixed(1)}% (${pWin}/${total}) to=${pTo} ld=${pLd} lhp=${Math.round((pLhp / total) * 100)}% exp=+${Math.round(pExp / total)} lv=+${(pLv / total).toFixed(2)} surv=${(pSurv / total).toFixed(2)} ov=${pOv}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
