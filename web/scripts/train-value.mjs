// Offline deterministic trainer for planner/value.ts LEARNED_HORIZON_WEIGHTS.
// Uses (1 + lambda) evolutionary / coordinate optimization with deterministic `maxEvaluations`
// over DEFAULT_BENCHMARKS + TACTICAL_BENCHMARKS (training seeds 13, 29), kept strictly separate
// from the 88-battle bench-campaign.mjs out-of-sample validation suite.
//
// Usage: node scripts/train-value.mjs [iterations=16] [maxEvals=45]

import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const iterations = Number(process.argv[2] ?? 16);
const maxEvals = Number(process.argv[3] ?? 45);
const trainSeeds = [13, 29];

const dir = mkdtempSync(join(tmpdir(), 'hero-train-value-'));
const outfile = join(dir, 'bundle.mjs');

try {
  await build({
    stdin: {
      contents: `
        export { EVOLVED_STRATEGY } from './src/commander.ts';
        export { DEFAULT_BENCHMARKS, TACTICAL_BENCHMARKS, simulateBattle } from './src/evolver.ts';
        export {
          HORIZON_FEATURE_KEYS,
          LEARNED_HORIZON_WEIGHTS,
          planTurn,
          setRuntimeHorizonWeights,
        } from './src/planner.ts';
        export { Rng } from './src/engine/battle/rules.ts';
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
  const {
    EVOLVED_STRATEGY,
    DEFAULT_BENCHMARKS,
    TACTICAL_BENCHMARKS,
    simulateBattle,
    HORIZON_FEATURE_KEYS,
    LEARNED_HORIZON_WEIGHTS,
    planTurn,
    setRuntimeHorizonWeights,
    Rng,
  } = m;

  // Pick a diverse 6-scenario training subset covering tactics/casters, chokepoints, mixed aggro,
  // outnumbered defense, static siege, and standard leveling.
  const allScenarios = [...TACTICAL_BENCHMARKS, ...DEFAULT_BENCHMARKS];
  const wantedIds = [
    'mixed_aggro_ambush',
    'bridge_chokepoint',
    'tactic_marsh',
    'outnumbered_defense',
    'static_fortress',
    'standard_clash',
  ];
  const trainScenarios = [];
  const used = new Set();
  for (const id of wantedIds) {
    const found = allScenarios.find((sc) => sc.id === id);
    if (found && !used.has(found.id)) {
      used.add(found.id);
      trainScenarios.push(found);
    }
  }
  for (const sc of allScenarios) {
    if (trainScenarios.length >= 6) break;
    if (!used.has(sc.id)) {
      used.add(sc.id);
      trainScenarios.push(sc);
    }
  }

  function evaluateWeights(weights) {
    setRuntimeHorizonWeights(weights);
    let wins = 0;
    let leaderDeaths = 0;
    let totalExp = 0;
    let totalSurvFrac = 0;
    let totalLeaderMinHp = 0;
    let battles = 0;

    for (const sc of trainScenarios) {
      for (const seed of trainSeeds) {
        const res = simulateBattle(sc, EVOLVED_STRATEGY, seed, (bs, terrain, st) => {
          const p = planTurn(bs, terrain, st, {
            maxEvaluations: maxEvals,
            maxDepth: 2,
            fastSeeds: [11, 47],
            deepSeeds: [11, 47, 97],
          });
          return { orders: p.orders, actions: p.actions, itemActions: p.itemActions, preMoves: p.preMoves };
        });
        battles++;
        if (res.won) wins++;
        if (!res.leaderAlive) leaderDeaths++;
        totalExp += res.totalExp;
        totalSurvFrac += res.survivors / Math.max(1, res.totalPlayerUnits);
        totalLeaderMinHp += res.leaderMinHpRatio;
      }
    }

    const winRate = wins / battles;
    const avgExp = totalExp / battles;
    const avgSurv = totalSurvFrac / battles;
    const avgLhp = totalLeaderMinHp / battles;
    const fitness =
      winRate * 20_000 - leaderDeaths * 4_500 + avgSurv * 4_000 + avgLhp * 3_000 + avgExp * 3.5;

    return { fitness: Math.round(fitness), winRate, leaderDeaths, avgSurv, avgLhp, avgExp: Math.round(avgExp) };
  }

  const zeroWeights = Object.fromEntries(HORIZON_FEATURE_KEYS.map((k) => [k, 0]));
  const zeroEval = evaluateWeights(zeroWeights);
  console.log(
    `[ZERO]  fit=${zeroEval.fitness} win=${Math.round(zeroEval.winRate * 100)}% lDead=${zeroEval.leaderDeaths} surv=${Math.round(zeroEval.avgSurv * 100)}% lhp=${Math.round(zeroEval.avgLhp * 100)}% exp=+${zeroEval.avgExp}`,
  );

  // Systematic residual coordinate search starting from zero baseline:
  // each orthogonal feature is tested directly at modest residual scales (+400, +900, +1600)
  // and kept ONLY if it strictly improves training fitness without adding leader deaths.
  let bestW = { ...zeroWeights };
  let bestE = zeroEval;
  const trialLevels = [400, 900, 1600];

  for (const key of HORIZON_FEATURE_KEYS) {
    let bestVal = bestW[key];
    for (const v of trialLevels) {
      const cand = { ...bestW, [key]: v };
      const ev = evaluateWeights(cand);
      const better =
        ev.leaderDeaths < bestE.leaderDeaths ||
        (ev.leaderDeaths === bestE.leaderDeaths && ev.fitness > bestE.fitness);
      if (better) {
        bestVal = v;
        bestW = cand;
        bestE = ev;
        console.log(
          `[FEAT ${key.padEnd(20)} = ${String(v).padStart(4)}] IMPROVED fit=${bestE.fitness} win=${Math.round(bestE.winRate * 100)}% lDead=${bestE.leaderDeaths} surv=${Math.round(bestE.avgSurv * 100)}% lhp=${Math.round(bestE.avgLhp * 100)}% exp=+${bestE.avgExp}`,
        );
      }
    }
    bestW[key] = bestVal;
  }

  console.log('\n=== BEST LEARNED_HORIZON_WEIGHTS ===');
  console.log(JSON.stringify(bestW, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
