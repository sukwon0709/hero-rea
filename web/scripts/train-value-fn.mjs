// Offline Self-Play Trainer for the Lightweight Value Function V_theta(s) (24 -> 16 tanh -> 1 sigmoid).
//
// 1. Collects real MAIN.EXE battle trajectories across diverse out-of-sample seeds and prep modes
//    (disjoint from benchmark seeds 12345 / 77777 / 99999) via parallel `sim-real-campaign.mjs` workers.
// 2. Splits strictly by battle group (80/20 train/val, zero turn leakage).
// 3. Trains the 24 -> 16 -> 1 MLP with Adam + L2 regularization + multi-restart early stopping.
// 4. Reports held-out validation Brier score, accuracy, and ROC-AUC, and optionally writes the
//    trained weights directly into `web/src/valuefunc.ts` (`--write`).
//
// Usage:
//   HERO_GAME_DIR=/path/to/GAME node scripts/train-value-fn.mjs --collect --data=/tmp/sp.jsonl --write
//   node scripts/train-value-fn.mjs --data=/tmp/sp.jsonl --write

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(__dirname, '..');
const VALUEFUNC_PATH = join(WEB_DIR, 'src', 'valuefunc.ts');
const SIM_SCRIPT = join(__dirname, 'sim-real-campaign.mjs');

const IN_DIM = 32;
const HID_DIM = 24;

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  }),
);

const doCollect = args.collect !== undefined;
const doWrite = args.write !== undefined;
const dataPath = resolve(args.data ?? '/tmp/hero-selfplay.jsonl');
const seeds = String(args.seeds ?? '101,202,303,404,505,606,707,808,909,1111,1313,1515')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));
const preps = String(args.preps ?? 'casual,none')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const maxBattles = Number(args['max-battles'] ?? 18);
const concurrency = Math.max(1, Number(args.concurrency ?? 6));

function runWorker(prep, seed, outFile) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [
        SIM_SCRIPT,
        `--prep=${prep}`,
        `--seed=${seed}`,
        `--max-battles=${maxBattles}`,
        '--continue-on-fail',
        `--dump-selfplay=${outFile}`,
      ],
      {
        cwd: WEB_DIR,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let summary = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      const txt = chunk.toString();
      for (const line of txt.split('\n')) {
        if (line.includes('Battles:')) summary = line.trim();
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Worker prep=${prep} seed=${seed} exited with ${code}:\n${stderr.slice(-600)}`));
        return;
      }
      resolvePromise({ prep, seed, outFile, summary });
    });
  });
}

async function collectDataset() {
  if (!process.env.HERO_GAME_DIR) {
    console.error('Set HERO_GAME_DIR when using --collect.');
    process.exit(1);
  }
  mkdirSync(dirname(dataPath), { recursive: true });
  const jobs = [];
  for (const prep of preps) {
    for (const seed of seeds) {
      jobs.push({ prep, seed, tmpFile: `${dataPath}.${prep}.${seed}.part` });
    }
  }
  console.log(
    `[Collect] Running ${jobs.length} real MAIN.EXE campaigns (${preps.join('+')} × ${seeds.length} seeds × ${maxBattles} battles, concurrency=${concurrency})...`,
  );
  const t0 = Date.now();
  let nextIdx = 0;
  let completed = 0;
  const results = [];

  async function workerLoop() {
    while (nextIdx < jobs.length) {
      const job = jobs[nextIdx++];
      if (existsSync(job.tmpFile)) unlinkSync(job.tmpFile);
      const res = await runWorker(job.prep, job.seed, job.tmpFile);
      completed++;
      console.log(`  [${completed}/${jobs.length}] prep=${job.prep} seed=${job.seed} | ${res.summary}`);
      results.push(res);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => workerLoop()));

  // Merge all part files into dataPath and remove temps
  const allLines = [];
  for (const r of results) {
    if (existsSync(r.outFile)) {
      const txt = readFileSync(r.outFile, 'utf8').trim();
      if (txt) allLines.push(...txt.split('\n'));
      unlinkSync(r.outFile);
    }
  }
  writeFileSync(dataPath, allLines.join('\n') + '\n', 'utf8');
  console.log(`[Collect] Saved ${allLines.length} turn states to ${dataPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function sigmoid(x) {
  if (x > 20) return 1;
  if (x < -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

function forward(m, f) {
  const h = new Float64Array(HID_DIM);
  for (let j = 0; j < HID_DIM; j++) {
    let sum = m.b1[j];
    const row = j * IN_DIM;
    for (let i = 0; i < IN_DIM; i++) sum += m.w1[row + i] * f[i];
    h[j] = Math.tanh(sum);
  }
  let out = m.b2;
  for (let j = 0; j < HID_DIM; j++) out += m.w2[j] * h[j];
  return { p: sigmoid(out), h };
}

function evaluateSet(m, rows) {
  let brier = 0;
  let bce = 0;
  let correct = 0;
  let posCorrect = 0;
  let posTotal = 0;
  let negCorrect = 0;
  let negTotal = 0;
  const preds = [];

  for (const r of rows) {
    const { p } = forward(m, r.f);
    const y = r.y;
    const diff = p - y;
    brier += diff * diff;
    const pc = Math.min(1 - 1e-7, Math.max(1e-7, p));
    bce += -(y * Math.log(pc) + (1 - y) * Math.log(1 - pc));
    const pred = p >= 0.5 ? 1 : 0;
    if (pred === y) correct++;
    if (y === 1) {
      posTotal++;
      if (pred === 1) posCorrect++;
    } else {
      negTotal++;
      if (pred === 0) negCorrect++;
    }
    preds.push({ p, y });
  }

  // Exact ROC-AUC via Mann-Whitney rank statistic
  preds.sort((a, b) => a.p - b.p);
  let rankSumPos = 0;
  let i = 0;
  while (i < preds.length) {
    let j = i;
    while (j + 1 < preds.length && preds[j + 1].p === preds[i].p) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      if (preds[k].y === 1) rankSumPos += avgRank;
    }
    i = j + 1;
  }
  const auc =
    posTotal > 0 && negTotal > 0
      ? (rankSumPos - (posTotal * (posTotal + 1)) / 2) / (posTotal * negTotal)
      : 0.5;

  const n = Math.max(1, rows.length);
  return {
    brier: brier / n,
    bce: bce / n,
    acc: correct / n,
    auc,
    winRecall: posTotal > 0 ? posCorrect / posTotal : 0,
    lossRecall: negTotal > 0 ? negCorrect / negTotal : 0,
  };
}

function trainSingleModel(trainRows, valRows, restartSeed) {
  const rng = makeRng(restartSeed);
  const scale1 = Math.sqrt(2 / (IN_DIM + HID_DIM));
  const scale2 = Math.sqrt(2 / (HID_DIM + 1));

  const m = {
    w1: new Float64Array(HID_DIM * IN_DIM),
    b1: new Float64Array(HID_DIM),
    w2: new Float64Array(HID_DIM),
    b2: 0,
  };
  for (let i = 0; i < m.w1.length; i++) m.w1[i] = (rng() * 2 - 1) * scale1;
  for (let i = 0; i < m.w2.length; i++) m.w2[i] = (rng() * 2 - 1) * scale2;

  // Adam moments
  const mw1 = new Float64Array(m.w1.length);
  const vw1 = new Float64Array(m.w1.length);
  const mb1 = new Float64Array(HID_DIM);
  const vb1 = new Float64Array(HID_DIM);
  const mw2 = new Float64Array(HID_DIM);
  const vw2 = new Float64Array(HID_DIM);
  let mb2 = 0;
  let vb2 = 0;

  // Mild sqrt class balancing keeps calibrated probabilities while teaching loss states sharply
  const posCount = trainRows.filter((r) => r.y === 1).length;
  const negCount = Math.max(1, trainRows.length - posCount);
  const negBoost = Math.min(2.2, Math.max(1.0, Math.sqrt(posCount / negCount)));

  const epochs = 220;
  const batchSize = 64;
  const baseLr = 0.006;
  const wd = 0.004;
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  let step = 0;

  let bestVal = evaluateSet(m, valRows);
  let bestSnapshot = {
    w1: Float64Array.from(m.w1),
    b1: Float64Array.from(m.b1),
    w2: Float64Array.from(m.w2),
    b2: m.b2,
  };
  let stale = 0;

  const idx = Array.from({ length: trainRows.length }, (_, k) => k);
  const gw1 = new Float64Array(m.w1.length);
  const gb1 = new Float64Array(HID_DIM);
  const gw2 = new Float64Array(HID_DIM);

  for (let ep = 1; ep <= epochs; ep++) {
    // Fisher-Yates shuffle
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = idx[i];
      idx[i] = idx[j];
      idx[j] = tmp;
    }

    const lr = baseLr * (0.15 + 0.85 * 0.5 * (1 + Math.cos((Math.PI * (ep - 1)) / epochs)));

    for (let start = 0; start < idx.length; start += batchSize) {
      const end = Math.min(idx.length, start + batchSize);
      const bs = end - start;
      gw1.fill(0);
      gb1.fill(0);
      gw2.fill(0);
      let gb2 = 0;

      for (let k = start; k < end; k++) {
        const row = trainRows[idx[k]];
        const { p, h } = forward(m, row.f);
        const w = row.y === 0 ? negBoost : 1.0;
        const dOut = (p - row.y) * w;
        gb2 += dOut;
        for (let j = 0; j < HID_DIM; j++) {
          gw2[j] += dOut * h[j];
          const dHid = dOut * m.w2[j] * (1 - h[j] * h[j]);
          gb1[j] += dHid;
          const off = j * IN_DIM;
          for (let i = 0; i < IN_DIM; i++) {
            gw1[off + i] += dHid * row.f[i];
          }
        }
      }

      step++;
      const bc1 = 1 - Math.pow(beta1, step);
      const bc2 = 1 - Math.pow(beta2, step);
      const invBs = 1 / bs;

      for (let i = 0; i < m.w1.length; i++) {
        const g = gw1[i] * invBs + wd * m.w1[i];
        mw1[i] = beta1 * mw1[i] + (1 - beta1) * g;
        vw1[i] = beta2 * vw1[i] + (1 - beta2) * g * g;
        m.w1[i] -= (lr * (mw1[i] / bc1)) / (Math.sqrt(vw1[i] / bc2) + eps);
      }
      for (let j = 0; j < HID_DIM; j++) {
        const g1 = gb1[j] * invBs;
        mb1[j] = beta1 * mb1[j] + (1 - beta1) * g1;
        vb1[j] = beta2 * vb1[j] + (1 - beta2) * g1 * g1;
        m.b1[j] -= (lr * (mb1[j] / bc1)) / (Math.sqrt(vb1[j] / bc2) + eps);

        const g2 = gw2[j] * invBs + wd * m.w2[j];
        mw2[j] = beta1 * mw2[j] + (1 - beta1) * g2;
        vw2[j] = beta2 * vw2[j] + (1 - beta2) * g2 * g2;
        m.w2[j] -= (lr * (mw2[j] / bc1)) / (Math.sqrt(vw2[j] / bc2) + eps);
      }
      const gb2Avg = gb2 * invBs;
      mb2 = beta1 * mb2 + (1 - beta1) * gb2Avg;
      vb2 = beta2 * vb2 + (1 - beta2) * gb2Avg * gb2Avg;
      m.b2 -= (lr * (mb2 / bc1)) / (Math.sqrt(vb2 / bc2) + eps);
    }

    const val = evaluateSet(m, valRows);
    if (val.brier < bestVal.brier - 1e-5) {
      bestVal = val;
      bestSnapshot = {
        w1: Float64Array.from(m.w1),
        b1: Float64Array.from(m.b1),
        w2: Float64Array.from(m.w2),
        b2: m.b2,
      };
      stale = 0;
    } else {
      stale++;
      if (stale >= 30) break;
    }
  }

  return { model: bestSnapshot, val: bestVal };
}

function fmtNum(v) {
  const r = Math.round(v * 100000) / 100000;
  return Object.is(r, -0) ? '0' : String(r);
}

function writeModelToSource(model, samples, val) {
  const src = readFileSync(VALUEFUNC_PATH, 'utf8');
  const startMarker = '// VALUE_MODEL_START';
  const endMarker = '// VALUE_MODEL_END';
  const sIdx = src.indexOf(startMarker);
  const eIdx = src.indexOf(endMarker);
  if (sIdx < 0 || eIdx < 0 || eIdx <= sIdx) {
    throw new Error(`Could not find VALUE_MODEL markers in ${VALUEFUNC_PATH}`);
  }

  const w1Lines = [];
  for (let h = 0; h < HID_DIM; h++) {
    const row = Array.from(model.w1.slice(h * IN_DIM, (h + 1) * IN_DIM), fmtNum).join(', ');
    w1Lines.push(`    ${row},`);
  }
  const b1Str = Array.from(model.b1, fmtNum).join(', ');
  const w2Str = Array.from(model.w2, fmtNum).join(', ');

  const block = `${startMarker}
export const VALUE_MODEL: ValueModelWeights = {
  trained: true,
  samples: ${samples},
  valBrier: ${fmtNum(val.brier)},
  valAcc: ${fmtNum(val.acc)},
  w1: [
${w1Lines.join('\n')}
  ],
  b1: [${b1Str}],
  w2: [${w2Str}],
  b2: ${fmtNum(model.b2)},
};
${endMarker}`;

  const updated = src.slice(0, sIdx) + block + src.slice(eIdx + endMarker.length);
  writeFileSync(VALUEFUNC_PATH, updated, 'utf8');
  console.log(`[Write] Updated ${VALUEFUNC_PATH} with trained weights.`);
}

async function main() {
  if (doCollect) await collectDataset();
  if (!existsSync(dataPath)) {
    console.error(`Dataset not found: ${dataPath}. Pass --collect first.`);
    process.exit(1);
  }

  const lines = readFileSync(dataPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const byBattle = new Map();
  for (const line of lines) {
    const rec = JSON.parse(line);
    if (!Array.isArray(rec.f) || rec.f.length !== IN_DIM) continue;
    const key = rec.battleKey;
    if (!byBattle.has(key)) byBattle.set(key, { y: rec.y, rows: [] });
    byBattle.get(key).rows.push({ f: Float64Array.from(rec.f), y: rec.y });
  }

  // Deterministic stratified 80/20 battle-grouped split (zero turn leakage!)
  const winBattles = [];
  const lossBattles = [];
  for (const [key, b] of byBattle) {
    if (b.y === 1) winBattles.push({ key, rows: b.rows });
    else lossBattles.push({ key, rows: b.rows });
  }
  const rngSplit = makeRng(20261226);
  const shuffle = (arr) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rngSplit() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
  };
  shuffle(winBattles);
  shuffle(lossBattles);

  const splitGroup = (arr) => {
    const valN = Math.max(1, Math.round(arr.length * 0.2));
    return { val: arr.slice(0, valN), train: arr.slice(valN) };
  };
  const ws = splitGroup(winBattles);
  const ls = splitGroup(lossBattles);

  const trainRows = [...ws.train, ...ls.train].flatMap((b) => b.rows);
  const valRows = [...ws.val, ...ls.val].flatMap((b) => b.rows);

  const totalWins = trainRows.filter((r) => r.y === 1).length + valRows.filter((r) => r.y === 1).length;
  const totalRows = trainRows.length + valRows.length;
  console.log(
    `[Data] Battles: ${byBattle.size} (${winBattles.length} win / ${lossBattles.length} loss) | States: ${totalRows} (${((totalWins / Math.max(1, totalRows)) * 100).toFixed(1)}% win) | Split: train=${trainRows.length}, val=${valRows.length}`,
  );

  // Train 5 independent restarts and select best held-out validation Brier score
  let best = null;
  for (let r = 0; r < 5; r++) {
    const res = trainSingleModel(trainRows, valRows, 1001 + r * 7919);
    const tr = evaluateSet(res.model, trainRows);
    console.log(
      `  Restart #${r + 1}: train Brier=${tr.brier.toFixed(4)} Acc=${(tr.acc * 100).toFixed(1)}% AUC=${tr.auc.toFixed(3)} | val Brier=${res.val.brier.toFixed(4)} Acc=${(res.val.acc * 100).toFixed(1)}% AUC=${res.val.auc.toFixed(3)} (winRec=${(res.val.winRecall * 100).toFixed(0)}% lossRec=${(res.val.lossRecall * 100).toFixed(0)}%)`,
    );
    if (!best || res.val.brier < best.val.brier) best = res;
  }

  console.log(
    `[Best] Held-out Val Brier=${best.val.brier.toFixed(4)} (random=0.2500) | Acc=${(best.val.acc * 100).toFixed(1)}% | AUC=${best.val.auc.toFixed(3)} | winRec=${(best.val.winRecall * 100).toFixed(1)}% lossRec=${(best.val.lossRecall * 100).toFixed(1)}%`,
  );

  if (doWrite) {
    writeModelToSource(best.model, totalRows, best.val);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
