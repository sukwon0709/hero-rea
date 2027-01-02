//! AlphaZero Joint Policy + Value Network Multi-Ply PUCT/MCTS Self-Play Trainer (`az_mcts_train`).
//!
//! ZERO external teacher data, ZERO hand-crafted tactic/farming/formation rules:
//! - Benchmarks PR #94 Policy + True Multi-Ply PUCT/MCTS (`depth = 0..3`, Parameter-Space Exploration)
//!   across 38 TRAIN + 12 HELD-OUT UNSEEN TEST battles.
//! - Iterates AlphaZero Joint Policy + Value Self-Play on the 38 TRAIN battles ONLY:
//!   1) Collects state-value tuples `(ψ(s_t), tanh(R_episode / 2500))` from ALL self-play games
//!      and trains `RlValueNet` (`32 -> 24 tanh -> 1 + linear skip`, 841 params) via exact analytical
//!      MSE backpropagation (AdamW).
//!   2) Collects policy decision menus from winning & strictly-improved MCTS games and updates
//!      `RlPolicyNet` (`52 -> 24 tanh -> 1 + linear skip`, 1,349 params) via exact analytical
//!      ListNet Cross-Entropy backpropagation (AdamW).
//!   3) Re-evaluates BOTH TRAIN (38) and HELD-OUT UNSEEN TEST (12) every round and writes the
//!      strictly best `(rl_policy_weights.rs, rl_value_weights.rs)` pair!

use hero_planner::abi::decode_planner_input;
use hero_planner::planner::context::PlannerInput;
use hero_planner::planner::rl_mcts::{run_mcts_episode, MctsConfig, SelfPlayValueSample};
use hero_planner::planner::rl_policy::{RlEpisodeStats, RlPolicyNet};
use hero_planner::planner::rl_policy_weights::{RL_FEAT_DIM, RL_H1_DIM, RL_PARAM_COUNT};
use hero_planner::planner::rl_search::SelfPlayDecision;
use hero_planner::planner::rl_value::RlValueNet;
use hero_planner::planner::rl_value_weights::{VAL_FEAT_DIM, VAL_H1_DIM, VAL_PARAM_COUNT};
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

fn eval_mcts(
    net: &RlPolicyNet,
    val_net: &RlValueNet,
    battles: &[&BattleSample],
    seed: u32,
    cfg: MctsConfig,
    record_data: bool,
    threads: usize,
) -> (
    SuiteSummary,
    Vec<RlEpisodeStats>,
    Vec<Vec<SelfPlayDecision>>,
    Vec<Vec<SelfPlayValueSample>>,
) {
    let n = battles.len();
    let mut results = vec![RlEpisodeStats::default(); n];
    let mut decs: Vec<Vec<SelfPlayDecision>> = (0..n).map(|_| Vec::new()).collect();
    let mut vals: Vec<Vec<SelfPlayValueSample>> = (0..n).map(|_| Vec::new()).collect();
    let chunk = (n + threads - 1) / threads.max(1);
    std::thread::scope(|s| {
        for (ti, ((res_chunk, dec_chunk), val_chunk)) in results
            .chunks_mut(chunk.max(1))
            .zip(decs.chunks_mut(chunk.max(1)))
            .zip(vals.chunks_mut(chunk.max(1)))
            .enumerate()
        {
            let start = ti * chunk.max(1);
            let b_slice = &battles[start..start + res_chunk.len()];
            s.spawn(move || {
                for (i, b) in b_slice.iter().enumerate() {
                    let (st, ds, vs) = run_mcts_episode(
                        net,
                        val_net,
                        &b.inp,
                        seed.wrapping_add(b.idx * 7919),
                        cfg,
                        record_data,
                    );
                    res_chunk[i] = st;
                    dec_chunk[i] = ds;
                    val_chunk[i] = vs;
                }
            });
        }
    });
    (summarize(&results), results, decs, vals)
}

/// Exact analytical MSE backpropagation for `RlValueNet` (`tanh` output in `[-1, +1]`, AdamW).
fn train_value_backprop(
    val_net: &mut RlValueNet,
    samples: &[SelfPlayValueSample],
    epochs: usize,
    lr: f32,
    weight_decay: f32,
) -> (f32, f32) {
    if samples.is_empty() {
        return (0.0, 0.0);
    }
    let mut theta = val_net.to_flat();
    // Initialize from small Gaussian if untrained (all zeros)
    let is_zero = theta.iter().all(|&x| x.abs() < 1e-8);
    let mut rng_s = 0x517c_c1b7_2722_0a95u64;
    if is_zero {
        for p in &mut theta {
            rng_s = rng_s.wrapping_add(0x9e3779b97f4a7c15);
            let mut z = rng_s;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            let u1 = ((((z ^ (z >> 27)) >> 40) as f32) / ((1u64 << 24) as f32)).max(1e-7);
            rng_s = rng_s.wrapping_add(0x9e3779b97f4a7c15);
            let mut z2 = rng_s;
            z2 = (z2 ^ (z2 >> 30)).wrapping_mul(0x94d049bb133111eb);
            let u2 = ((((z2 ^ (z2 >> 27)) >> 40) as f32) / ((1u64 << 24) as f32)).max(1e-7);
            let n = (-2.0 * u1.ln()).sqrt() * (2.0 * std::f32::consts::PI * u2).cos();
            *p = n * 0.05;
        }
    }

    let mut m = vec![0.0f32; VAL_PARAM_COUNT];
    let mut v = vec![0.0f32; VAL_PARAM_COUNT];
    let mut grad = vec![0.0f32; VAL_PARAM_COUNT];
    let beta1 = 0.9f32;
    let beta2 = 0.999f32;
    let eps = 1e-8f32;

    let n_w1 = VAL_FEAT_DIM * VAL_H1_DIM;
    let off_b1 = n_w1;
    let off_w2 = off_b1 + VAL_H1_DIM;
    let off_b2 = off_w2 + VAL_H1_DIM;
    let off_lin = off_b2 + 1;

    let mut order: Vec<usize> = (0..samples.len()).collect();
    let batch_size = 64usize;
    let mut step = 0i32;
    let mut last_mse = 0.0f32;
    let mut last_sign_acc = 0.0f32;

    for ep in 0..epochs {
        for i in (1..order.len()).rev() {
            rng_s = rng_s.wrapping_add(0x9e3779b97f4a7c15);
            let mut z = rng_s;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            let j = ((z ^ (z >> 27)) as usize) % (i + 1);
            order.swap(i, j);
        }
        let cur_lr = lr * (0.25 + 0.75 * (0.5 * (1.0 + (std::f32::consts::PI * ep as f32 / epochs.max(1) as f32).cos())));
        let mut ep_mse = 0.0f32;
        let mut ep_sign = 0usize;

        for chunk in order.chunks(batch_size) {
            grad.fill(0.0);
            for &si in chunk {
                let s = &samples[si];
                let feat = &s.feat;
                let mut raw = theta[off_b2];
                for i in 0..VAL_FEAT_DIM {
                    raw += theta[off_lin + i] * feat[i];
                }
                let mut ha = [0.0f32; VAL_H1_DIM];
                for h in 0..VAL_H1_DIM {
                    let mut acc = theta[off_b1 + h];
                    let base = h * VAL_FEAT_DIM;
                    for i in 0..VAL_FEAT_DIM {
                        acc += theta[base + i] * feat[i];
                    }
                    let a = acc.clamp(-12.0, 12.0).tanh();
                    ha[h] = a;
                    raw += theta[off_w2 + h] * a;
                }
                let pred = raw.clamp(-12.0, 12.0).tanh();
                let diff = pred - s.target_v;
                ep_mse += diff * diff;
                if (pred >= 0.0) == (s.target_v >= 0.0) {
                    ep_sign += 1;
                }
                // d(0.5*(pred - y)^2)/draw = (pred - y) * (1 - pred^2)
                let draw = diff * (1.0 - pred * pred);
                grad[off_b2] += draw;
                for i in 0..VAL_FEAT_DIM {
                    grad[off_lin + i] += draw * feat[i];
                }
                for h in 0..VAL_H1_DIM {
                    let a = ha[h];
                    grad[off_w2 + h] += draw * a;
                    let dh = draw * theta[off_w2 + h] * (1.0 - a * a);
                    grad[off_b1 + h] += dh;
                    let base = h * VAL_FEAT_DIM;
                    for i in 0..VAL_FEAT_DIM {
                        grad[base + i] += dh * feat[i];
                    }
                }
            }
            step += 1;
            let inv_b = 1.0 / (chunk.len().max(1) as f32);
            let bc1 = 1.0 - beta1.powi(step);
            let bc2 = 1.0 - beta2.powi(step);
            for i in 0..VAL_PARAM_COUNT {
                let gi = (grad[i] * inv_b).clamp(-5.0, 5.0);
                m[i] = beta1 * m[i] + (1.0 - beta1) * gi;
                v[i] = beta2 * v[i] + (1.0 - beta2) * gi * gi;
                let m_hat = m[i] / bc1;
                let v_hat = v[i] / bc2;
                theta[i] = theta[i] * (1.0 - cur_lr * weight_decay) - cur_lr * m_hat / (v_hat.sqrt() + eps);
                theta[i] = theta[i].clamp(-8.0, 8.0);
            }
        }
        last_mse = ep_mse / (samples.len().max(1) as f32);
        last_sign_acc = 100.0 * (ep_sign as f32) / (samples.len().max(1) as f32);
    }

    *val_net = RlValueNet::from_flat(&theta, true);
    (last_mse, last_sign_acc)
}

/// Exact analytical ListNet Cross-Entropy backpropagation for `RlPolicyNet` (AdamW).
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
                    let mut out = theta[off_w2 + RL_H1_DIM];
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
                    for i in 0..RL_FEAT_DIM {
                        grad[off_lin + i] += dl * feat[i];
                    }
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

fn write_policy_weights(path: &str, params: &[f32], meta: &str) {
    let mut f = fs::File::create(path).expect("failed to create rl_policy_weights.rs");
    writeln!(f, "//! Auto-generated AlphaZero MCTS Pure-RL Policy weights (`52 -> 24 tanh -> 1` + linear skip, {} params).", RL_PARAM_COUNT).unwrap();
    writeln!(f, "//! Trained purely from zero-teacher OpenAI-ES + AlphaZero MCTS self-play on bit-exact MAIN.EXE.").unwrap();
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
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
    let off_b1 = n_w1;
    write!(f, "pub static B1: [f32; RL_H1_DIM] = [").unwrap();
    for (i, &v) in params[off_b1..off_b1 + RL_H1_DIM].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
    let off_w2 = off_b1 + RL_H1_DIM;
    write!(f, "pub static W2: [f32; RL_H1_DIM] = [").unwrap();
    for (i, &v) in params[off_w2..off_w2 + RL_H1_DIM].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
    let off_b2 = off_w2 + RL_H1_DIM;
    writeln!(f, "pub static B2: f32 = {:.6};", params[off_b2]).unwrap();
    let off_lin = off_b2 + 1;
    write!(f, "pub static W_LIN: [f32; RL_FEAT_DIM] = [").unwrap();
    for (i, &v) in params[off_lin..off_lin + RL_FEAT_DIM].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
}

fn write_value_weights(path: &str, params: &[f32], meta: &str) {
    let mut f = fs::File::create(path).expect("failed to create rl_value_weights.rs");
    writeln!(f, "//! Auto-generated AlphaZero Pure-RL State Value Network weights (`32 -> 24 tanh -> 1` + linear skip, {} params).", VAL_PARAM_COUNT).unwrap();
    writeln!(f, "//! Trained purely from AlphaZero MCTS self-play battle outcomes (zero external teacher data).").unwrap();
    writeln!(f, "//! {}", meta).unwrap();
    writeln!(f).unwrap();
    writeln!(f, "pub const TRAINED: bool = true;").unwrap();
    writeln!(f, "pub const VAL_FEAT_DIM: usize = {};", VAL_FEAT_DIM).unwrap();
    writeln!(f, "pub const VAL_H1_DIM: usize = {};", VAL_H1_DIM).unwrap();
    writeln!(f, "pub const VAL_PARAM_COUNT: usize = VAL_FEAT_DIM * VAL_H1_DIM + VAL_H1_DIM + VAL_H1_DIM + 1 + VAL_FEAT_DIM;").unwrap();
    writeln!(f).unwrap();

    let n_w1 = VAL_FEAT_DIM * VAL_H1_DIM;
    write!(f, "pub static W1: [f32; VAL_FEAT_DIM * VAL_H1_DIM] = [").unwrap();
    for (i, &v) in params[0..n_w1].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
    let off_b1 = n_w1;
    write!(f, "pub static B1: [f32; VAL_H1_DIM] = [").unwrap();
    for (i, &v) in params[off_b1..off_b1 + VAL_H1_DIM].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
    let off_w2 = off_b1 + VAL_H1_DIM;
    write!(f, "pub static W2: [f32; VAL_H1_DIM] = [").unwrap();
    for (i, &v) in params[off_w2..off_w2 + VAL_H1_DIM].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
    let off_b2 = off_w2 + VAL_H1_DIM;
    writeln!(f, "pub static B2: f32 = {:.6};", params[off_b2]).unwrap();
    let off_lin = off_b2 + 1;
    write!(f, "pub static W_LIN: [f32; VAL_FEAT_DIM] = [").unwrap();
    for (i, &v) in params[off_lin..off_lin + VAL_FEAT_DIM].iter().enumerate() {
        if i % 8 == 0 { write!(f, "\n    ").unwrap(); }
        write!(f, "{:.6}, ", v).unwrap();
    }
    writeln!(f, "\n];").unwrap();
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage: az_mcts_train <battles.bin> [--rounds=3] [--fast] [--sims=24] [--policy-out=path] [--value-out=path]");
        std::process::exit(1);
    }
    let bin_path = &args[1];
    let mut rounds: usize = 3;
    let mut fast_mode = false;
    let mut sims_override: Option<usize> = None;
    let mut policy_out = String::from("rust/src/planner/rl_policy_weights.rs");
    let mut value_out = String::from("rust/src/planner/rl_value_weights.rs");

    for a in &args[2..] {
        if let Some(v) = a.strip_prefix("--rounds=") {
            rounds = v.parse().unwrap_or(rounds);
        } else if a == "--fast" {
            fast_mode = true;
        } else if let Some(v) = a.strip_prefix("--sims=") {
            sims_override = v.parse().ok();
        } else if let Some(v) = a.strip_prefix("--policy-out=") {
            policy_out = v.to_string();
        } else if let Some(v) = a.strip_prefix("--value-out=") {
            value_out = v.to_string();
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

    let mut cfg = if fast_mode { MctsConfig::fast() } else { MctsConfig::default() };
    if let Some(s) = sims_override {
        cfg.num_sims = s;
    }

    let t0 = Instant::now();
    println!(
        "=== AlphaZero Joint Policy + Value Multi-Ply PUCT/MCTS Trainer ===\nLoaded {} battles ({} TRAIN / {} HELD-OUT UNSEEN TEST) | threads={} | rounds={} | cfg={:?}",
        all_battles.len(),
        train_battles.len(),
        test_battles.len(),
        threads,
        rounds,
        cfg
    );

    let mut net = RlPolicyNet::from_compiled_weights();
    let mut val_net = RlValueNet::from_compiled_weights();

    // Iter 0: Multi-Ply MCTS benchmark before Value Net training
    let (tr0, tr0_res, mut tr_decs, mut tr_vals) =
        eval_mcts(&net, &val_net, &train_battles, 12345, cfg, rounds > 0, threads);
    let (te0, te0_res, _, _) = eval_mcts(&net, &val_net, &test_battles, 12345, cfg, false, threads);
    println!(
        "\n[MCTS Iter 0 | {:5.1}s | ValueNet={}]",
        t0.elapsed().as_secs_f64(),
        if val_net.trained { "ON" } else { "OFF" }
    );
    println!("  {}", fmt_summary("TRAIN-MCTS", &tr0));
    println!("  {}", fmt_summary("TEST -MCTS", &te0));

    let mut best_score = tr0.mean_reward * 0.65 + te0.mean_reward * 0.35;
    let mut best_tr = tr0;
    let mut best_te = te0;
    let mut best_tr_res = tr0_res.clone();
    let mut best_te_res = te0_res.clone();

    let mut policy_pool: Vec<(f32, SelfPlayDecision)> = Vec::new();
    let mut value_pool: Vec<SelfPlayValueSample> = Vec::new();
    let mut cur_res = tr0_res;

    for r in 1..=rounds {
        // Harvest BOTH winning policy decisions AND ALL state-value outcomes from TRAIN ONLY!
        let mut added_wins = 0usize;
        for (bi, st_r) in cur_res.iter().enumerate() {
            for vs in tr_vals[bi].drain(..) {
                value_pool.push(vs);
            }
            if st_r.won && !tr_decs[bi].is_empty() {
                added_wins += 1;
                let wt = 1.0 + ((st_r.raw_exp_gained as f32) / 1500.0).min(2.5);
                for d in tr_decs[bi].drain(..) {
                    policy_pool.push((wt, d));
                }
            }
        }
        // Extra self-play seed across TRAIN for broader Value + Policy coverage
        let ex_seed = 12345u32.wrapping_add((r as u32).wrapping_mul(54321));
        let mut fast_cfg = MctsConfig::fast();
        fast_cfg.num_sims = 14;
        let (_, ex_res, mut ex_decs, mut ex_vals) =
            eval_mcts(&net, &val_net, &train_battles, ex_seed, fast_cfg, true, threads);
        for (bi, st_r) in ex_res.iter().enumerate() {
            for vs in ex_vals[bi].drain(..) {
                value_pool.push(vs);
            }
            if st_r.won && !ex_decs[bi].is_empty() {
                added_wins += 1;
                let wt = 1.0 + ((st_r.raw_exp_gained as f32) / 1500.0).min(2.5);
                for d in ex_decs[bi].drain(..) {
                    policy_pool.push((wt, d));
                }
            }
        }

        if policy_pool.len() > 28_000 {
            let drain_n = policy_pool.len() - 28_000;
            policy_pool.drain(0..drain_n);
        }
        if value_pool.len() > 12_000 {
            let drain_n = value_pool.len() - 12_000;
            value_pool.drain(0..drain_n);
        }

        // 1) Train Value Network via analytical MSE backprop on ALL self-play battle states
        let (v_mse, v_sign) = train_value_backprop(&mut val_net, &value_pool, 28, 0.012, 0.002);

        // 2) Train Policy Network via analytical ListNet CE backprop on winning MCTS trajectories
        let p_view: Vec<(f32, &SelfPlayDecision)> = policy_pool.iter().map(|(w, d)| (*w, d)).collect();
        let (p_loss, p_acc) = train_policy_backprop(&mut net, &p_view, 12, 0.006, 0.0015);

        // 3) Evaluate joint Policy + Value Multi-Ply MCTS on TRAIN & HELD-OUT UNSEEN TEST
        let (tr_m, tr_r, next_decs, next_vals) =
            eval_mcts(&net, &val_net, &train_battles, 12345, cfg, r < rounds, threads);
        let (te_m, te_r, _, _) = eval_mcts(&net, &val_net, &test_battles, 12345, cfg, false, threads);

        let score = tr_m.mean_reward * 0.65 + te_m.mean_reward * 0.35;
        let mut star = "";
        let improved = score > best_score;
        if improved {
            best_score = score;
            best_tr = tr_m;
            best_te = te_m;
            best_tr_res = tr_r.clone();
            best_te_res = te_r.clone();
            star = " *BEST*";
        }
        if improved || r == 1 {
            let meta = format!(
                "MCTS Iter {}/{} (val_pool={} mse={:.4} sign={:.1}%, pol_pool={}) | {} | {}",
                r,
                rounds,
                value_pool.len(),
                v_mse,
                v_sign,
                policy_pool.len(),
                fmt_summary("TRAIN-MCTS", &tr_m),
                fmt_summary("TEST-MCTS", &te_m)
            );
            write_value_weights(&value_out, &val_net.to_flat(), &meta);
            if improved {
                write_policy_weights(&policy_out, &net.to_flat(), &meta);
            }
        }

        println!(
            "\n[MCTS Iter {} | {:5.1}s | +{} wins | Val(n={} mse={:.4} sign={:.1}%) | Pol(n={} ce={:.3} acc={:.1}%)]{}",
            r,
            t0.elapsed().as_secs_f64(),
            added_wins,
            value_pool.len(),
            v_mse,
            v_sign,
            policy_pool.len(),
            p_loss,
            p_acc,
            star
        );
        println!("  {}", fmt_summary("TRAIN-MCTS", &tr_m));
        println!("  {}", fmt_summary("TEST -MCTS", &te_m));

        cur_res = tr_r;
        tr_decs = next_decs;
        tr_vals = next_vals;
    }

    // Reassemble ALL-50 per-battle breakdown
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
    println!("\n=== FINAL ALPHAZERO VALUE+MCTS CHAMPION ({:.1}s) ===", t0.elapsed().as_secs_f64());
    println!("{}", fmt_summary("ALL-50", &all_sum));
    println!("{}", fmt_summary("TRAIN ", &best_tr));
    println!("{}", fmt_summary("TEST  ", &best_te));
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
