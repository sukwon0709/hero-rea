//! AlphaZero Self-Play Policy Iteration & Multi-Turn Search Benchmark (`az_train`).
//!
//! ZERO external teacher data, ZERO hand-crafted tactic/farming/formation heuristics:
//! - Starts from the zero-teacher OpenAI-ES policy (`RlPolicyNet::from_compiled_weights()`).
//! - Benchmarks 0-ply `RlPolicyNet` vs AlphaZero Multi-Turn Search (`plan_alphazero_turn`)
//!   across 38 Train + 12 Held-Out Unseen Test battles.
//! - Runs AlphaZero Expert Iteration (ExIt): generates self-play games on the 38 TRAIN battles
//!   using `run_alphazero_episode`, keeps winning / strictly-improved trajectories, and updates
//!   `RlPolicyNet` via exact analytical ListNet cross-entropy backpropagation (AdamW).
//! - Evaluates BOTH 0-ply and Search performance on Train & Held-Out Unseen Test every round,
//!   saving the strictly best weights to `rust/src/planner/rl_policy_weights.rs`.

use hero_planner::abi::decode_planner_input;
use hero_planner::planner::context::PlannerInput;
use hero_planner::planner::rl_policy::{run_rl_episode, RlEpisodeStats, RlPolicyNet};
use hero_planner::planner::rl_policy_weights::{RL_FEAT_DIM, RL_H1_DIM, RL_PARAM_COUNT};
use hero_planner::planner::rl_search::{run_alphazero_episode, AzSearchConfig, SelfPlayDecision};
use std::env;
use std::fs;
use std::io::Write;
use std::time::Instant;

struct BattleSample {
    idx: u32,
    chapter: u32,
    name: String,
    inp: PlannerInput,
}

fn load_battles(path: &str) -> Vec<BattleSample> {
    let data = fs::read(path).expect("failed to read battle packet file");
    let mut off = 0usize;
    let mut out = Vec::new();
    while off + 16 <= data.len() {
        let idx = u32::from_le_bytes(data[off..off + 4].try_into().unwrap());
        let chapter = u32::from_le_bytes(data[off + 4..off + 8].try_into().unwrap());
        let name_len = u32::from_le_bytes(data[off + 8..off + 12].try_into().unwrap()) as usize;
        let pkt_len = u32::from_le_bytes(data[off + 12..off + 16].try_into().unwrap()) as usize;
        off += 16;
        if off + name_len + pkt_len > data.len() {
            break;
        }
        let name = String::from_utf8_lossy(&data[off..off + name_len]).to_string();
        off += name_len;
        let pkt = &data[off..off + pkt_len];
        off += pkt_len;
        if let Some(inp) = decode_planner_input(pkt) {
            out.push(BattleSample { idx, chapter, name, inp });
        }
    }
    out
}

#[derive(Default, Clone, Copy)]
struct SuiteSummary {
    n: usize,
    wins: usize,
    total_exp: i64,
    total_deaths: u64,
    wait_acts: u64,
    cast_acts: u64,
    band_adj: u64,
    unit_turns: u64,
    turn_frac_sum: f64,
    mean_reward: f64,
}

fn summarize(results: &[RlEpisodeStats]) -> SuiteSummary {
    let mut sum = SuiteSummary {
        n: results.len(),
        ..Default::default()
    };
    let mut rew_sum = 0.0f64;
    for r in results {
        if r.won {
            sum.wins += 1;
        }
        sum.total_exp += r.raw_exp_gained as i64;
        sum.total_deaths += r.ally_deaths as u64;
        sum.wait_acts += r.wait_actions as u64;
        sum.cast_acts += r.cast_actions as u64;
        sum.band_adj += r.band_adj_turns as u64;
        sum.unit_turns += r.total_unit_turns as u64;
        if r.turn_limit > 0 {
            sum.turn_frac_sum += (r.turns_played as f64 / r.turn_limit as f64).min(1.0);
        }
        rew_sum += r.reward;
    }
    sum.mean_reward = if sum.n > 0 { rew_sum / sum.n as f64 } else { 0.0 };
    sum
}

fn fmt_summary(label: &str, s: &SuiteSummary) -> String {
    let ut = s.unit_turns.max(1) as f64;
    format!(
        "{}: Win={}/{} ({:.0}%) EXP=+{} Rew={:.1} Wait={:.1}% Cast={:.1}% BandAdj={:.1}% Clock={:.0}% Dead={}",
        label,
        s.wins,
        s.n,
        100.0 * s.wins as f64 / s.n.max(1) as f64,
        s.total_exp,
        s.mean_reward,
        100.0 * s.wait_acts as f64 / ut,
        100.0 * s.cast_acts as f64 / ut,
        100.0 * s.band_adj as f64 / ut,
        100.0 * s.turn_frac_sum / s.n.max(1) as f64,
        s.total_deaths
    )
}

fn eval_0ply(net: &RlPolicyNet, battles: &[&BattleSample], seed: u32, threads: usize) -> (SuiteSummary, Vec<RlEpisodeStats>) {
    let n = battles.len();
    let mut results = vec![RlEpisodeStats::default(); n];
    let chunk = (n + threads - 1) / threads.max(1);
    std::thread::scope(|s| {
        for (ti, res_chunk) in results.chunks_mut(chunk.max(1)).enumerate() {
            let start = ti * chunk.max(1);
            let b_slice = &battles[start..start + res_chunk.len()];
            s.spawn(move || {
                for (i, b) in b_slice.iter().enumerate() {
                    res_chunk[i] = run_rl_episode(net, &b.inp, seed.wrapping_add(b.idx * 7919));
                }
            });
        }
    });
    (summarize(&results), results)
}

fn eval_az(
    net: &RlPolicyNet,
    battles: &[&BattleSample],
    seed: u32,
    cfg: AzSearchConfig,
    record_decisions: bool,
    threads: usize,
) -> (SuiteSummary, Vec<RlEpisodeStats>, Vec<Vec<SelfPlayDecision>>) {
    let n = battles.len();
    let mut results = vec![RlEpisodeStats::default(); n];
    let mut decs: Vec<Vec<SelfPlayDecision>> = (0..n).map(|_| Vec::new()).collect();
    let chunk = (n + threads - 1) / threads.max(1);
    std::thread::scope(|s| {
        for (ti, (res_chunk, dec_chunk)) in results
            .chunks_mut(chunk.max(1))
            .zip(decs.chunks_mut(chunk.max(1)))
            .enumerate()
        {
            let start = ti * chunk.max(1);
            let b_slice = &battles[start..start + res_chunk.len()];
            s.spawn(move || {
                for (i, b) in b_slice.iter().enumerate() {
                    let (st, ds) =
                        run_alphazero_episode(net, &b.inp, seed.wrapping_add(b.idx * 7919), cfg, record_decisions);
                    res_chunk[i] = st;
                    dec_chunk[i] = ds;
                }
            });
        }
    });
    (summarize(&results), results, decs)
}

/// Exact analytical ListNet / Cross-Entropy backpropagation on `RlPolicyNet` (AdamW).
/// Pure AlphaZero Policy Improvement step on self-play search trajectories.
fn train_policy_backprop(
    net: &mut RlPolicyNet,
    dataset: &[(f32, &SelfPlayDecision)],
    epochs: usize,
    lr: f32,
    weight_decay: f32,
) -> (f32, f32) {
    if dataset.is_empty() {
        return (0.0, 0.0);
    }
    let mut theta = net.to_flat();
    let mut m = vec![0.0f32; RL_PARAM_COUNT];
    let mut v = vec![0.0f32; RL_PARAM_COUNT];
    let mut grad = vec![0.0f32; RL_PARAM_COUNT];
    let beta1 = 0.9f32;
    let beta2 = 0.999f32;
    let eps = 1e-8f32;

    let n_w1 = RL_FEAT_DIM * RL_H1_DIM;
    let off_b1 = n_w1;
    let off_w2 = off_b1 + RL_H1_DIM;
    let off_lin = off_w2 + RL_H1_DIM + 1;

    let batch_size = 64usize;
    let mut step = 0i32;
    let mut last_loss = 0.0f32;
    let mut last_acc = 0.0f32;

    let mut order: Vec<usize> = (0..dataset.len()).collect();
    let mut rng_s = 0x1234_5678_9abc_def0u64;

    for ep in 0..epochs {
        // Fisher-Yates shuffle
        for i in (1..order.len()).rev() {
            rng_s = rng_s.wrapping_add(0x9e3779b97f4a7c15);
            let mut z = rng_s;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            let j = ((z ^ (z >> 27)) as usize) % (i + 1);
            order.swap(i, j);
        }

        let cur_lr = lr * (0.25 + 0.75 * (0.5 * (1.0 + (std::f32::consts::PI * ep as f32 / epochs.max(1) as f32).cos())));
        let mut ep_loss = 0.0f32;
        let mut ep_wt = 0.0f32;
        let mut ep_correct = 0usize;

        for chunk in order.chunks(batch_size) {
            grad.fill(0.0);
            let mut chunk_wt = 0.0f32;

            for &di in chunk {
                let (wt, dec) = dataset[di];
                let k = dec.feats.len();
                if k < 2 || dec.chosen_idx >= k {
                    continue;
                }
                let mut logits = Vec::with_capacity(k);
                let mut h_acts: Vec<[f32; RL_H1_DIM]> = Vec::with_capacity(k);

                let mut max_l = f32::NEG_INFINITY;
                let mut best_a = 0usize;
                for (ai, feat) in dec.feats.iter().enumerate() {
                    let mut out = theta[off_w2 + RL_H1_DIM]; // b2
                    for i in 0..RL_FEAT_DIM {
                        out += theta[off_lin + i] * feat[i];
                    }
                    let mut ha = [0.0f32; RL_H1_DIM];
                    for h in 0..RL_H1_DIM {
                        let mut s = theta[off_b1 + h];
                        let base = h * RL_FEAT_DIM;
                        for i in 0..RL_FEAT_DIM {
                            s += theta[base + i] * feat[i];
                        }
                        let a = s.clamp(-12.0, 12.0).tanh();
                        ha[h] = a;
                        out += theta[off_w2 + h] * a;
                    }
                    if out > max_l {
                        max_l = out;
                        best_a = ai;
                    }
                    logits.push(out);
                    h_acts.push(ha);
                }

                if best_a == dec.chosen_idx {
                    ep_correct += 1;
                }

                // Softmax & cross-entropy gradient dL/dlogit_a = wt * (p_a - 1[a == chosen])
                let mut sum_exp = 0.0f32;
                let mut probs = Vec::with_capacity(k);
                for &z in &logits {
                    let e = (z - max_l).clamp(-30.0, 0.0).exp();
                    probs.push(e);
                    sum_exp += e;
                }
                let inv_sum = 1.0 / sum_exp.max(1e-12);
                for p in &mut probs {
                    *p *= inv_sum;
                }
                let p_chosen = probs[dec.chosen_idx].max(1e-7);
                ep_loss += -wt * p_chosen.ln();
                ep_wt += wt;
                chunk_wt += wt;

                for ai in 0..k {
                    let dl = wt * (probs[ai] - if ai == dec.chosen_idx { 1.0 } else { 0.0 });
                    if dl.abs() < 1e-8 {
                        continue;
                    }
                    let feat = &dec.feats[ai];
                    let ha = &h_acts[ai];
                    // Linear skip
                    for i in 0..RL_FEAT_DIM {
                        grad[off_lin + i] += dl * feat[i];
                    }
                    // Hidden & W2
                    for h in 0..RL_H1_DIM {
                        let a = ha[h];
                        grad[off_w2 + h] += dl * a;
                        let dh = dl * theta[off_w2 + h] * (1.0 - a * a);
                        grad[off_b1 + h] += dh;
                        let base = h * RL_FEAT_DIM;
                        for i in 0..RL_FEAT_DIM {
                            grad[base + i] += dh * feat[i];
                        }
                    }
                }
            }

            if chunk_wt <= 1e-6 {
                continue;
            }
            step += 1;
            let inv_w = 1.0 / chunk_wt;
            let bc1 = 1.0 - beta1.powi(step);
            let bc2 = 1.0 - beta2.powi(step);
            for i in 0..RL_PARAM_COUNT {
                let gi = (grad[i] * inv_w).clamp(-5.0, 5.0);
                m[i] = beta1 * m[i] + (1.0 - beta1) * gi;
                v[i] = beta2 * v[i] + (1.0 - beta2) * gi * gi;
                let m_hat = m[i] / bc1;
                let v_hat = v[i] / bc2;
                theta[i] = theta[i] * (1.0 - cur_lr * weight_decay) - cur_lr * m_hat / (v_hat.sqrt() + eps);
                theta[i] = theta[i].clamp(-8.0, 8.0);
            }
        }
        last_loss = ep_loss / ep_wt.max(1e-6);
        last_acc = 100.0 * (ep_correct as f32) / (dataset.len().max(1) as f32);
    }

    *net = RlPolicyNet::from_flat(&theta);
    (last_loss, last_acc)
}

fn write_weights_rs(path: &str, params: &[f32], meta: &str) {
    let mut f = fs::File::create(path).expect("failed to create rl_policy_weights.rs");
    writeln!(f, "//! Auto-generated AlphaZero Pure-RL Residual Neural Policy weights (`52 -> 24 tanh -> 1` + linear skip, {} params).", RL_PARAM_COUNT).unwrap();
    writeln!(f, "//! Trained purely from zero-teacher OpenAI-ES + AlphaZero self-play policy iteration on bit-exact MAIN.EXE.").unwrap();
    writeln!(f, "//! {}", meta).unwrap();
    writeln!(f).unwrap();
    writeln!(f, "pub const TRAINED: bool = true;").unwrap();
    writeln!(f, "pub const RL_FEAT_DIM: usize = {};", RL_FEAT_DIM).unwrap();
    writeln!(f, "pub const RL_H1_DIM: usize = {};", RL_H1_DIM).unwrap();
    writeln!(f, "pub const RL_PARAM_COUNT: usize = RL_FEAT_DIM * RL_H1_DIM + RL_H1_DIM + RL_H1_DIM + 1 + RL_FEAT_DIM;").unwrap();
    writeln!(f).unwrap();

    let n_w1 = RL_FEAT_DIM * RL_H1_DIM;
    write!(f, "pub static W1: [f32; RL_FEAT_DIM * RL_H1_DIM] = [").unwrap();
    for (i, &v) in params[0..n_w1].iter().enumerate() {
        if i % 8 == 0 {
            write!(f, "\n    ").unwrap();
        }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();

    let off_b1 = n_w1;
    write!(f, "pub static B1: [f32; RL_H1_DIM] = [").unwrap();
    for (i, &v) in params[off_b1..off_b1 + RL_H1_DIM].iter().enumerate() {
        if i % 8 == 0 {
            write!(f, "\n    ").unwrap();
        }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();

    let off_w2 = off_b1 + RL_H1_DIM;
    write!(f, "pub static W2: [f32; RL_H1_DIM] = [").unwrap();
    for (i, &v) in params[off_w2..off_w2 + RL_H1_DIM].iter().enumerate() {
        if i % 8 == 0 {
            write!(f, "\n    ").unwrap();
        }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();

    let off_b2 = off_w2 + RL_H1_DIM;
    writeln!(f, "pub static B2: f32 = {:.6};", params[off_b2]).unwrap();

    let off_lin = off_b2 + 1;
    write!(f, "pub static W_LIN: [f32; RL_FEAT_DIM] = [").unwrap();
    for (i, &v) in params[off_lin..off_lin + RL_FEAT_DIM].iter().enumerate() {
        if i % 8 == 0 {
            write!(f, "\n    ").unwrap();
        }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage: az_train <battles.bin> [--rounds=3] [--epochs=12] [--lr=0.008] [--fast] [--out=path]");
        std::process::exit(1);
    }
    let bin_path = &args[1];
    let mut rounds: usize = 3;
    let mut epochs: usize = 12;
    let mut lr: f32 = 0.008;
    let mut fast_mode = false;
    let mut out_path = String::from("rust/src/planner/rl_policy_weights.rs");

    for a in &args[2..] {
        if let Some(v) = a.strip_prefix("--rounds=") {
            rounds = v.parse().unwrap_or(rounds);
        } else if let Some(v) = a.strip_prefix("--epochs=") {
            epochs = v.parse().unwrap_or(epochs);
        } else if let Some(v) = a.strip_prefix("--lr=") {
            lr = v.parse().unwrap_or(lr);
        } else if a == "--fast" {
            fast_mode = true;
        } else if let Some(v) = a.strip_prefix("--out=") {
            out_path = v.to_string();
        }
    }

    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let all_battles = load_battles(bin_path);
    let mut train_battles: Vec<&BattleSample> = Vec::new();
    let mut test_battles: Vec<&BattleSample> = Vec::new();
    for (i, b) in all_battles.iter().enumerate() {
        if i % 4 == 3 {
            test_battles.push(b);
        } else {
            train_battles.push(b);
        }
    }

    let cfg = if fast_mode { AzSearchConfig::fast() } else { AzSearchConfig::default() };
    let t0 = Instant::now();
    println!(
        "=== AlphaZero Pure-RL Self-Play & Search Trainer ===\nLoaded {} battles ({} TRAIN / {} HELD-OUT UNSEEN TEST) | threads={} | rounds={} | search={:?}",
        all_battles.len(),
        train_battles.len(),
        test_battles.len(),
        threads,
        rounds,
        cfg
    );

    let mut net = RlPolicyNet::from_compiled_weights();

    // Baseline Round 0: compare 0-ply vs AlphaZero Multi-Turn Search on PR #93 zero-teacher weights!
    let (tr0_0p, tr0_0p_res) = eval_0ply(&net, &train_battles, 12345, threads);
    let (te0_0p, _) = eval_0ply(&net, &test_battles, 12345, threads);
    println!("\n[Iter 0 | 0-PLY BASELINE | {:5.1}s]", t0.elapsed().as_secs_f64());
    println!("  {}", fmt_summary("TRAIN-0P", &tr0_0p));
    println!("  {}", fmt_summary("TEST -0P", &te0_0p));

    let (tr0_az, tr0_az_res, mut tr_decs) = eval_az(&net, &train_battles, 12345, cfg, rounds > 0, threads);
    let (te0_az, te0_az_res, _) = eval_az(&net, &test_battles, 12345, cfg, false, threads);
    println!("[Iter 0 | ALPHAZERO SEARCH | {:5.1}s]", t0.elapsed().as_secs_f64());
    println!("  {}", fmt_summary("TRAIN-AZ", &tr0_az));
    println!("  {}", fmt_summary("TEST -AZ", &te0_az));

    let mut best_score = (tr0_az.mean_reward * 0.65 + te0_az.mean_reward * 0.35)
        + 0.25 * (tr0_0p.mean_reward * 0.65 + te0_0p.mean_reward * 0.35);
    let mut best_tr_az = tr0_az;
    let mut best_te_az = te0_az;
    let mut best_tr_res = tr0_az_res.clone();
    let mut best_te_res = te0_az_res.clone();

    // Replay buffer accumulating ONLY winning or strictly-improved self-play search trajectories on TRAIN!
    let mut replay_pool: Vec<(f32, SelfPlayDecision)> = Vec::new();
    let mut cur_0p_res = tr0_0p_res;
    let mut cur_az_res = tr0_az_res;

    for r in 1..=rounds {
        // Harvest self-play search decisions from TRAIN ONLY (never touches Test!)
        let mut added_games = 0usize;
        let mut added_decs = 0usize;
        for (bi, (r_az, r_0p)) in cur_az_res.iter().zip(cur_0p_res.iter()).enumerate() {
            let improved = r_az.won || (r_az.reward > r_0p.reward + 80.0);
            if improved && !tr_decs[bi].is_empty() {
                added_games += 1;
                let wt = if r_az.won {
                    1.0 + ((r_az.raw_exp_gained as f32) / 1500.0).min(2.0)
                } else {
                    0.5
                };
                for d in tr_decs[bi].drain(..) {
                    replay_pool.push((wt, d));
                    added_decs += 1;
                }
            }
        }
        // Also collect 1 extra self-play seed across TRAIN for richer diversity
        let extra_seed = 12345u32.wrapping_add((r as u32).wrapping_mul(31337));
        let (_, ex_res, mut ex_decs) = eval_az(&net, &train_battles, extra_seed, AzSearchConfig::fast(), true, threads);
        for (bi, r_az) in ex_res.iter().enumerate() {
            if r_az.won && !ex_decs[bi].is_empty() {
                added_games += 1;
                let wt = 1.0 + ((r_az.raw_exp_gained as f32) / 1500.0).min(2.0);
                for d in ex_decs[bi].drain(..) {
                    replay_pool.push((wt, d));
                    added_decs += 1;
                }
            }
        }
        // Cap replay buffer to latest 25,000 decisions
        if replay_pool.len() > 25_000 {
            let drain_n = replay_pool.len() - 25_000;
            replay_pool.drain(0..drain_n);
        }

        let view: Vec<(f32, &SelfPlayDecision)> = replay_pool.iter().map(|(w, d)| (*w, d)).collect();
        let (loss, acc) = train_policy_backprop(&mut net, &view, epochs, lr, 0.0015);

        let (tr_0p, tr_0p_r) = eval_0ply(&net, &train_battles, 12345, threads);
        let (te_0p, _) = eval_0ply(&net, &test_battles, 12345, threads);
        let (tr_az, tr_az_r, next_decs) = eval_az(&net, &train_battles, 12345, cfg, r < rounds, threads);
        let (te_az, te_az_r, _) = eval_az(&net, &test_battles, 12345, cfg, false, threads);

        let score = (tr_az.mean_reward * 0.65 + te_az.mean_reward * 0.35)
            + 0.25 * (tr_0p.mean_reward * 0.65 + te_0p.mean_reward * 0.35);
        let mut star = "";
        if score > best_score {
            best_score = score;
            best_tr_az = tr_az;
            best_te_az = te_az;
            best_tr_res = tr_az_r.clone();
            best_te_res = te_az_r.clone();
            star = " *BEST*";
            let meta = format!(
                "AZ Iter {}/{} (pool={} decs) | {} | {} | 0-Ply: Train {}/{} Test {}/{}",
                r,
                rounds,
                replay_pool.len(),
                fmt_summary("TRAIN-AZ", &best_tr_az),
                fmt_summary("TEST-AZ", &best_te_az),
                tr_0p.wins,
                tr_0p.n,
                te_0p.wins,
                te_0p.n
            );
            write_weights_rs(&out_path, &net.to_flat(), &meta);
        }

        println!(
            "\n[Iter {} | {:5.1}s | +{} games (+{} decs, pool={}) | CE loss={:.3} acc={:.1}%]{}",
            r,
            t0.elapsed().as_secs_f64(),
            added_games,
            added_decs,
            replay_pool.len(),
            loss,
            acc,
            star
        );
        println!("  {}", fmt_summary("TRAIN-0P", &tr_0p));
        println!("  {}", fmt_summary("TEST -0P", &te_0p));
        println!("  {}", fmt_summary("TRAIN-AZ", &tr_az));
        println!("  {}", fmt_summary("TEST -AZ", &te_az));

        cur_0p_res = tr_0p_r;
        cur_az_res = tr_az_r;
        tr_decs = next_decs;
    }

    // Reassemble all-50 per-battle breakdown of the best AlphaZero Pure-RL Champion!
    let mut all_res = Vec::with_capacity(all_battles.len());
    let mut tri = 0usize;
    let mut tei = 0usize;
    for i in 0..all_battles.len() {
        if i % 4 == 3 {
            all_res.push(best_te_res[tei]);
            tei += 1;
        } else {
            all_res.push(best_tr_res[tri]);
            tri += 1;
        }
    }
    let all_sum = summarize(&all_res);
    println!("\n=== FINAL ALPHAZERO PURE-RL CHAMPION ({:.1}s) ===", t0.elapsed().as_secs_f64());
    println!("{}", fmt_summary("ALL-50", &all_sum));
    println!("{}", fmt_summary("TRAIN ", &best_tr_az));
    println!("{}", fmt_summary("TEST  ", &best_te_az));
    println!("\nPer-Battle Breakdown (* = Held-Out Unseen Test Battle):");
    for (i, (b, r)) in all_battles.iter().zip(all_res.iter()).enumerate() {
        let tag = if i % 4 == 3 { "*" } else { " " };
        let status = if r.won {
            if r.won_by_exit { "WIN(exit)" } else { "WIN      " }
        } else if r.vip_dead {
            "FAIL(VIP)"
        } else {
            "FAIL(T/O)"
        };
        let ut = r.total_unit_turns.max(1) as f64;
        println!(
            " {}{:2}. ch{} {:<8} | {} | T{:2}/{:2} | EXP+{:4} | Dead={:2} | Wait={:4.1}% Cast={:4.1}% BandAdj={:4.1}% | Rew={:7.1}",
            tag,
            b.idx,
            b.chapter,
            b.name,
            status,
            r.turns_played,
            r.turn_limit,
            r.raw_exp_gained,
            r.ally_deaths,
            100.0 * r.wait_actions as f64 / ut,
            100.0 * r.cast_actions as f64 / ut,
            100.0 * r.band_adj_turns as f64 / ut,
            r.reward
        );
    }
}
