#!/usr/bin/env node
/**
 * Phase 3 Lightweight NNUE (32 -> 24 ReLU -> 1 Sigmoid) Self-Play Collector & Trainer.
 *
 * Uses the compiled Rust/WASM planner to collect thousands of clean turn-level
 * pure-Markov 32-dim state vectors across diverse campaign seeds & prep modes,
 * trains a regularized 2-layer MLP with Adam + held-out battle validation,
 * and writes `rust/src/planner/nnue_weights.rs`.
 *
 * Usage:
 *   HERO_GAME_DIR=... npx tsx scripts/train-nnue.mjs [--seeds=12345,77777,99999,20251,20252] [--epochs=80]
 */
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(here, '..');
const rustWeightsPath = resolve(webDir, '../rust/src/planner/nnue_weights.rs');

const FEAT_DIM = 32;
const HIDDEN_DIM = 24;

function parseArgs() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, '').split('=');
      return [k, v ?? 'true'];
    }),
  );
  const seeds = (args.seeds ?? '12345,77777,20251,20252').split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
  const preps = (args.preps ?? 'smart,none').split(',').map((s) => s.trim()).filter(Boolean);
  const epochs = Number(args.epochs ?? 90);
  const maxBattles = Number(args['max-battles'] ?? 49);
  const concurrency = Math.max(1, Number(args.concurrency ?? 3));
  return { seeds, preps, epochs, maxBattles, concurrency };
}

function runOneCollect(prep, seed, maxBattles) {
  return new Promise((resolveRun, rejectRun) => {
    const t0 = Date.now();
    execFile(
      'npx',
      [
        'tsx',
        'scripts/sim-real-campaign.mjs',
        `--prep=${prep}`,
        '--continue-on-fail',
        `--max-battles=${maxBattles}`,
        `--seed=${seed}`,
        '--dump-nnue',
      ],
      {
        cwd: webDir,
        env: process.env,
        maxBuffer: 128 * 1024 * 1024,
        encoding: 'utf8',
      },
      (err, stdout) => {
        if (err) return rejectRun(err);
        const rows = [];
        let bCnt = 0;
        let wCnt = 0;
        for (const line of stdout.split('\n')) {
          if (line.startsWith('NNUE_ROW ')) {
            const row = JSON.parse(line.slice(9));
            rows.push({
              battleKey: `${prep}:${seed}:${row.b}`,
              x: Float32Array.from(row.f),
              y: row.y,
              w: row.w,
            });
          } else {
            const m = line.match(/Battles:\s*(\d+)\/(\d+)\s+AI WON/);
            if (m) {
              wCnt = Number(m[1]);
              bCnt = Number(m[2]);
            }
          }
        }
        console.log(
          `  [collect] prep=${prep} seed=${seed}: ${wCnt}/${bCnt} wins, ${rows.length} states (${((Date.now() - t0) / 1000).toFixed(1)}s)`,
        );
        resolveRun({ rows, bCnt, wCnt });
      },
    );
  });
}

async function collectSamples({ seeds, preps, maxBattles, concurrency }) {
  const jobs = [];
  for (const prep of preps) {
    for (const seed of seeds) jobs.push({ prep, seed });
  }
  const results = new Array(jobs.length);
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < jobs.length) {
      const i = nextIdx++;
      results[i] = await runOneCollect(jobs[i].prep, jobs[i].seed, maxBattles);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));

  const samples = [];
  let totalBattles = 0;
  let totalWins = 0;
  for (const r of results) {
    for (const row of r.rows) samples.push(row);
    totalBattles += r.bCnt;
    totalWins += r.wCnt;
  }
  console.log(`Total collected: ${samples.length} states across ${totalBattles} battles (${totalWins} wins = ${((totalWins / Math.max(1, totalBattles)) * 100).toFixed(1)}%)`);
  return samples;
}

function sigmoid(z) {
  const c = Math.max(-12, Math.min(12, z));
  return 1 / (1 + Math.exp(-c));
}

function trainMlp(samples, epochs) {
  // Deterministic PRNG for reproducible weight init & shuffling
  let s = 20261228 >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };

  // Group-split 85% train / 15% val by battleKey (zero leakage!)
  const keys = [...new Set(samples.map((r) => r.battleKey))];
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [keys[i], keys[j]] = [keys[j], keys[i]];
  }
  const valKeys = new Set(keys.slice(0, Math.max(1, Math.floor(keys.length * 0.15))));
  const train = samples.filter((r) => !valKeys.has(r.battleKey));
  const val = samples.filter((r) => valKeys.has(r.battleKey));

  // Balance positive/negative class weights cleanly
  const posW = train.filter((r) => r.y > 0.5).reduce((a, r) => a + r.w, 0) || 1;
  const negW = train.filter((r) => r.y <= 0.5).reduce((a, r) => a + r.w, 0) || 1;
  const scalePos = (posW + negW) / (2 * posW);
  const scaleNeg = (posW + negW) / (2 * negW);

  const W1 = new Float64Array(HIDDEN_DIM * FEAT_DIM);
  const B1 = new Float64Array(HIDDEN_DIM);
  const W2 = new Float64Array(HIDDEN_DIM);
  let B2 = 0;

  const s1 = Math.sqrt(2 / FEAT_DIM);
  for (let i = 0; i < W1.length; i++) W1[i] = (rand() * 2 - 1) * s1;
  const s2 = Math.sqrt(1 / HIDDEN_DIM);
  for (let i = 0; i < W2.length; i++) W2[i] = (rand() * 2 - 1) * s2;

  // Adam state
  const mW1 = new Float64Array(W1.length), vW1 = new Float64Array(W1.length);
  const mB1 = new Float64Array(B1.length), vB1 = new Float64Array(B1.length);
  const mW2 = new Float64Array(W2.length), vW2 = new Float64Array(W2.length);
  let mB2 = 0, vB2 = 0;

  const gW1 = new Float64Array(W1.length);
  const gB1 = new Float64Array(B1.length);
  const gW2 = new Float64Array(W2.length);
  const h = new Float64Array(HIDDEN_DIM);

  const batchSize = 64;
  const wd = 1.5e-3;
  const b1 = 0.9, b2 = 0.999, eps = 1e-8;
  let step = 0;

  const evalSet = (arr) => {
    let loss = 0;
    let brier = 0;
    let ok = 0;
    for (const r of arr) {
      let logit = B2;
      for (let j = 0; j < HIDDEN_DIM; j++) {
        let acc = B1[j];
        const row = j * FEAT_DIM;
        for (let i = 0; i < FEAT_DIM; i++) acc += W1[row + i] * r.x[i];
        const a = acc > 0 ? acc : 0;
        logit += W2[j] * a;
      }
      const p = sigmoid(logit);
      const pc = Math.max(1e-6, Math.min(1 - 1e-6, p));
      loss += -(r.y * Math.log(pc) + (1 - r.y) * Math.log(1 - pc));
      brier += (p - r.y) ** 2;
      if ((p >= 0.5 ? 1 : 0) === (r.y >= 0.5 ? 1 : 0)) ok++;
    }
    const n = Math.max(1, arr.length);
    return { loss: loss / n, brier: brier / n, acc: ok / n };
  };

  let bestValLoss = Infinity;
  let bestSnap = null;

  for (let ep = 1; ep <= epochs; ep++) {
    // Shuffle train
    for (let i = train.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [train[i], train[j]] = [train[j], train[i]];
    }
    const lr = 0.006 * (0.1 + 0.9 * 0.5 * (1 + Math.cos((Math.PI * (ep - 1)) / epochs)));

    for (let start = 0; start < train.length; start += batchSize) {
      const end = Math.min(train.length, start + batchSize);
      const bs = end - start;
      gW1.fill(0);
      gB1.fill(0);
      gW2.fill(0);
      let gB2 = 0;

      for (let k = start; k < end; k++) {
        const r = train[k];
        const sw = r.w * (r.y > 0.5 ? scalePos : scaleNeg);
        let logit = B2;
        for (let j = 0; j < HIDDEN_DIM; j++) {
          let acc = B1[j];
          const row = j * FEAT_DIM;
          for (let i = 0; i < FEAT_DIM; i++) acc += W1[row + i] * r.x[i];
          h[j] = acc > 0 ? acc : 0;
          logit += W2[j] * h[j];
        }
        const p = sigmoid(logit);
        const dl = ((p - r.y) * sw) / bs;
        gB2 += dl;
        for (let j = 0; j < HIDDEN_DIM; j++) {
          gW2[j] += dl * h[j];
          if (h[j] > 0) {
            const dh = dl * W2[j];
            gB1[j] += dh;
            const row = j * FEAT_DIM;
            for (let i = 0; i < FEAT_DIM; i++) {
              gW1[row + i] += dh * r.x[i];
            }
          }
        }
      }

      step++;
      const bc1 = 1 - b1 ** step;
      const bc2 = 1 - b2 ** step;
      const upd = (arr, g, m, v, applyWd) => {
        for (let i = 0; i < arr.length; i++) {
          const gi = g[i] + (applyWd ? wd * arr[i] : 0);
          m[i] = b1 * m[i] + (1 - b1) * gi;
          v[i] = b2 * v[i] + (1 - b2) * gi * gi;
          arr[i] -= (lr * (m[i] / bc1)) / (Math.sqrt(v[i] / bc2) + eps);
        }
      };
      upd(W1, gW1, mW1, vW1, true);
      upd(B1, gB1, mB1, vB1, false);
      upd(W2, gW2, mW2, vW2, true);
      mB2 = b1 * mB2 + (1 - b1) * gB2;
      vB2 = b2 * vB2 + (1 - b2) * gB2 * gB2;
      B2 -= (lr * (mB2 / bc1)) / (Math.sqrt(vB2 / bc2) + eps);
    }

    const vm = evalSet(val);
    if (vm.loss < bestValLoss) {
      bestValLoss = vm.loss;
      bestSnap = {
        W1: Float64Array.from(W1),
        B1: Float64Array.from(B1),
        W2: Float64Array.from(W2),
        B2,
        vm,
        ep,
      };
    }
    if (ep === 1 || ep % 15 === 0 || ep === epochs) {
      const tm = evalSet(train);
      console.log(
        `  [epoch ${String(ep).padStart(2)}] train loss=${tm.loss.toFixed(4)} acc=${(tm.acc * 100).toFixed(1)}% | val loss=${vm.loss.toFixed(4)} acc=${(vm.acc * 100).toFixed(1)}% brier=${vm.brier.toFixed(4)}`,
      );
    }
  }

  return bestSnap;
}

function fmtArr(arr, perLine = 8) {
  const lines = [];
  for (let i = 0; i < arr.length; i += perLine) {
    const chunk = [];
    for (let j = i; j < Math.min(arr.length, i + perLine); j++) {
      chunk.push(Number(arr[j].toFixed(5)).toString() + (Number.isInteger(Number(arr[j].toFixed(5))) ? '.0' : ''));
    }
    lines.push('    ' + chunk.join(', ') + ',');
  }
  return lines.join('\n');
}

const cfg = parseArgs();
console.log('=== Phase 3 Lightweight NNUE Self-Play Trainer ===');
const samples = await collectSamples(cfg);
if (samples.length < 200) {
  console.error('Not enough samples collected:', samples.length);
  process.exit(1);
}
const best = trainMlp(samples, cfg.epochs);
console.log(
  `Best validation @ epoch ${best.ep}: loss=${best.vm.loss.toFixed(4)} acc=${(best.vm.acc * 100).toFixed(1)}% brier=${best.vm.brier.toFixed(4)}`,
);

const rustSrc = `//! Auto-generated Phase 3 NNUE weights (32 -> 24 ReLU -> 1 Sigmoid).
//! Trained on ${samples.length} clean Rust/WASM self-play states (val acc=${(best.vm.acc * 100).toFixed(1)}%, brier=${best.vm.brier.toFixed(4)}).
use super::nnue::{FEAT_DIM, HIDDEN_DIM};

pub const TRAINED: bool = true;

pub const W1: [f32; HIDDEN_DIM * FEAT_DIM] = [
${fmtArr(best.W1, 8)}
];

pub const B1: [f32; HIDDEN_DIM] = [
${fmtArr(best.B1, 8)}
];

pub const W2: [f32; HIDDEN_DIM] = [
${fmtArr(best.W2, 8)}
];

pub const B2: f32 = ${Number(best.B2.toFixed(5))}${Number.isInteger(Number(best.B2.toFixed(5))) ? '.0' : ''};
`;

writeFileSync(rustWeightsPath, rustSrc);
console.log(`Wrote trained NNUE weights -> ${rustWeightsPath}`);
execFileSync('node', ['scripts/build-wasm.mjs'], { cwd: webDir, stdio: 'inherit' });
