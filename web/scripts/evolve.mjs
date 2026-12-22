import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const generations = Number(process.argv[2] ?? 8192);
const population = Number(process.argv[3] ?? 12);
const patience = Number(process.argv[4] ?? 400);
const restartEvery = Number(process.argv[5] ?? 40);

const dir = mkdtempSync(join(tmpdir(), 'hero-evolve-'));
const outfile = join(dir, 'bundle.mjs');

try {
  await build({
    stdin: {
      contents: `export { evolveStrategy, DEFAULT_BENCHMARKS, DEFAULT_SEEDS, simulateBattle } from './src/evolver.ts'; export { FARMING_STRATEGY } from './src/commander.ts';`,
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
  const t0 = Date.now();
  let lastPrint = 0;
  let lastBest = -Infinity;

  const res = mod.evolveStrategy(mod.FARMING_STRATEGY, {
    generations,
    population,
    elites: 3,
    patience,
    restartEvery,
    seeds: mod.DEFAULT_SEEDS,
    rngSeed: 2026,
    onProgress(log) {
      const improved = log.bestFitness > lastBest;
      if (improved || log.gen === 1 || log.gen - lastPrint >= 100 || log.gen === generations) {
        lastBest = Math.max(lastBest, log.bestFitness);
        lastPrint = log.gen;
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(
          `[G${String(log.gen).padStart(4)}/${generations}] bestFit=${log.bestFitness} avgFit=${log.avgFitness} win=${(log.winRate * 100).toFixed(1)}% exp=+${log.avgExp} lv=+${log.avgLevels} turns=${log.avgTurns} uniq=${log.uniqueEvaluated} cache=${log.cacheHits} (${sec}s)`,
        );
      }
    },
  });

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log('\n=== EVOLUTION SUMMARY ===');
  console.log(`Elapsed: ${elapsed}s | Generations: ${res.generationsRun} | Stopped: ${res.stoppedReason}`);
  console.log(`Scenarios: ${mod.DEFAULT_BENCHMARKS.length} | Seeds: ${mod.DEFAULT_SEEDS.length} | Battles/genome: ${mod.DEFAULT_BENCHMARKS.length * mod.DEFAULT_SEEDS.length}`);
  console.log(`Unique genomes evaluated: ${res.uniqueEvaluated} | Cache hits: ${res.cacheHits} | Diverse niches: ${res.hallOfFame.length}`);
  console.log('Baseline:', JSON.stringify(res.baseline));
  console.log('Champion:', JSON.stringify(res.best));
  console.log('Champion Strategy:', JSON.stringify({
    focus: res.bestStrategy.focus,
    chaseRange: res.bestStrategy.chaseRange,
    retreatAt: res.bestStrategy.retreatAt,
    leaderRetreatAt: res.bestStrategy.leaderRetreatAt,
    farming: res.bestStrategy.farming,
    farmingParams: res.bestStrategy.farmingParams,
  }));

  console.log('\n=== PER-SCENARIO BREAKDOWN (Champion vs Baseline) ===');
  for (const sc of mod.DEFAULT_BENCHMARKS) {
    const agg = (st) => {
      let w = 0, ld = 0, lhp = 0, e = 0, l = 0, t = 0, s = 0, ov = 0;
      for (const seed of mod.DEFAULT_SEEDS) {
        const m = mod.simulateBattle(sc, st, seed);
        if (m.won) w++;
        if (!m.leaderAlive) ld++;
        lhp += m.leaderMinHpRatio;
        e += m.totalExp; l += m.totalLevels; t += m.turnsUsed; s += m.survivors; ov += m.mpOverflowCount;
      }
      const n = mod.DEFAULT_SEEDS.length;
      return `win=${Math.round((w / n) * 100)}% ld=${ld} lhp=${Math.round((lhp / n) * 100)}% exp=+${Math.round(e / n)} lv=+${(l / n).toFixed(2)} turns=${(t / n).toFixed(1)} surv=${(s / n).toFixed(2)} ov=${ov}`;
    };
    console.log(`  ${sc.id.padEnd(16)} base: ${agg(mod.FARMING_STRATEGY)} | champ: ${agg(res.bestStrategy)}`);
  }

  console.log('\n=== DIVERSE HALL OF FAME (Top 10 Niches) ===');
  for (const entry of res.hallOfFame.slice(0, 10)) {
    const fp = entry.strategy.farmingParams;
    console.log(
      `  ${entry.key.padEnd(56)} fit=${entry.eval.avgFitness} win=${(entry.eval.winRate * 100).toFixed(1)}% ld=${entry.eval.leaderDeaths} lhp=${Math.round(entry.eval.leaderMinHpRatio * 100)}% exp=+${entry.eval.avgExp} lv=+${entry.eval.avgLevels} turns=${entry.eval.avgTurns} | ret=${entry.strategy.retreatAt}/${entry.strategy.leaderRetreatAt} chase=${entry.strategy.chaseRange} spare=${fp.spareEnemies} fin=${fp.finishTurns} boss=${fp.bossMargin} focus=${entry.strategy.focus}`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
