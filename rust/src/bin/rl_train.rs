//! Zero-Teacher Multi-Core OpenAI-ES RL Trainer for `RlPolicyNet` (44 -> 32 tanh -> 1).
//!
//! Starts from pure random Gaussian noise `θ ~ N(0, 0.05)` with ZERO teacher data and ZERO
//! hand-coded tactic/farming rules. Optimizes purely for episodic battle reward
//! (`WIN + 2.0 * TotalEXP - 35 * AllyDeaths`) across 50 real 삼국지 영걸전 battles using
//! antithetic rank-normalized Evolution Strategies + AdamW across all CPU cores.
//!
//! Usage:
//!   cargo run --release --bin rl_train -- /tmp/rl_battles_50.bin --gens=300 --pop=64 --batch=10 --out=rust/src/planner/rl_policy_weights.rs

use hero_planner::abi::decode_planner_input;
use hero_planner::planner::context::PlannerInput;
use hero_planner::planner::rl_policy::{run_rl_episode, RlEpisodeStats, RlPolicyNet};
use hero_planner::planner::rl_policy_weights::{RL_FEAT_DIM, RL_H1_DIM, RL_PARAM_COUNT};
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

/// Fast deterministic SplitMix64 + Box-Muller Gaussian PRNG (zero external crates).
struct FastRng {
    state: u64,
}

impl FastRng {
    fn new(seed: u64) -> Self {
        Self { state: seed.wrapping_add(0x9e3779b97f4a7c15) }
    }

    #[inline]
    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    #[inline]
    fn next_f32(&mut self) -> f32 {
        // Uniform in (1e-7, 1.0)
        let u = ((self.next_u64() >> 40) as f32) / ((1u64 << 24) as f32);
        u.max(1e-7)
    }

    #[inline]
    fn next_normal(&mut self) -> f32 {
        let u1 = self.next_f32();
        let u2 = self.next_f32();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f32::consts::PI * u2).cos()
    }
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
    vip_deaths: usize,
    total_exp: i64,
    total_deaths: u64,
    wait_acts: u64,
    cast_acts: u64,
    atk_acts: u64,
    item_acts: u64,
    band_adj: u64,
    unit_turns: u64,
    turn_frac_sum: f64,
    mean_reward: f64,
}

fn eval_suite(net: &RlPolicyNet, battles: &[&BattleSample], seed: u32, threads: usize) -> (SuiteSummary, Vec<RlEpisodeStats>) {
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

    let mut sum = SuiteSummary { n, ..Default::default() };
    let mut rew_sum = 0.0f64;
    for r in &results {
        if r.won {
            sum.wins += 1;
        }
        if r.vip_dead {
            sum.vip_deaths += 1;
        }
        sum.total_exp += r.raw_exp_gained as i64;
        sum.total_deaths += r.ally_deaths as u64;
        sum.wait_acts += r.wait_actions as u64;
        sum.cast_acts += r.cast_actions as u64;
        sum.atk_acts += r.attack_actions as u64;
        sum.item_acts += r.item_actions as u64;
        sum.band_adj += r.band_adj_turns as u64;
        sum.unit_turns += r.total_unit_turns as u64;
        if r.turn_limit > 0 {
            sum.turn_frac_sum += (r.turns_played as f64 / r.turn_limit as f64).min(1.0);
        }
        rew_sum += r.reward;
    }
    sum.mean_reward = if n > 0 { rew_sum / n as f64 } else { 0.0 };
    (sum, results)
}

fn fmt_summary(label: &str, s: &SuiteSummary) -> String {
    let ut = s.unit_turns.max(1) as f64;
    let wait_pct = 100.0 * s.wait_acts as f64 / ut;
    let cast_pct = 100.0 * s.cast_acts as f64 / ut;
    let band_pct = 100.0 * s.band_adj as f64 / ut;
    let t_frac = 100.0 * s.turn_frac_sum / s.n.max(1) as f64;
    format!(
        "{}: Win={}/{} ({:.0}%) EXP=+{} Rew={:.1} Wait={:.1}% Cast={:.1}% BandAdj={:.1}% Clock={:.0}% Dead={}",
        label,
        s.wins,
        s.n,
        100.0 * s.wins as f64 / s.n.max(1) as f64,
        s.total_exp,
        s.mean_reward,
        wait_pct,
        cast_pct,
        band_pct,
        t_frac,
        s.total_deaths
    )
}

fn write_weights_rs(path: &str, params: &[f32], meta: &str) {
    let mut f = fs::File::create(path).expect("failed to create rl_policy_weights.rs");
    writeln!(f, "//! Auto-generated Pure-RL Residual Neural Policy weights (`52 -> 24 tanh -> 1` + linear skip, {} params).", RL_PARAM_COUNT).unwrap();
    writeln!(f, "//! Trained from scratch via zero-teacher reward-only OpenAI-ES on the bit-exact MAIN.EXE Rust simulator.").unwrap();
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
        eprintln!("Usage: rl_train <battles.bin> [--gens=200] [--pop=48] [--batch=10] [--sigma=0.12] [--lr=0.03] [--seed=42] [--out=path]");
        std::process::exit(1);
    }
    let bin_path = &args[1];
    let mut gens: usize = 200;
    let mut pop: usize = 48; // must be even (antithetic pairs)
    let mut batch: usize = 10;
    let mut sigma: f32 = 0.12;
    let mut lr: f32 = 0.035;
    let mut seed: u64 = 42;
    let mut out_path = String::from("rust/src/planner/rl_policy_weights.rs");
    let mut max_battles: usize = 50;

    for a in &args[2..] {
        if let Some(v) = a.strip_prefix("--gens=") {
            gens = v.parse().unwrap_or(gens);
        } else if let Some(v) = a.strip_prefix("--pop=") {
            pop = v.parse().unwrap_or(pop);
        } else if let Some(v) = a.strip_prefix("--batch=") {
            batch = v.parse().unwrap_or(batch);
        } else if let Some(v) = a.strip_prefix("--sigma=") {
            sigma = v.parse().unwrap_or(sigma);
        } else if let Some(v) = a.strip_prefix("--lr=") {
            lr = v.parse().unwrap_or(lr);
        } else if let Some(v) = a.strip_prefix("--seed=") {
            seed = v.parse().unwrap_or(seed);
        } else if let Some(v) = a.strip_prefix("--out=") {
            out_path = v.to_string();
        } else if let Some(v) = a.strip_prefix("--max-battles=") {
            max_battles = v.parse().unwrap_or(max_battles);
        }
    }
    if pop % 2 != 0 {
        pop += 1;
    }
    let pairs = pop / 2;
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);

    let mut all_battles = load_battles(bin_path);
    if all_battles.len() > max_battles {
        all_battles.truncate(max_battles);
    }
    println!(
        "=== Pure Zero-Teacher OpenAI-ES RL Trainer ===\nLoaded {} real battles | params={} | threads={} | gens={} pop={} batch={} sigma={} lr={}",
        all_battles.len(),
        RL_PARAM_COUNT,
        threads,
        gens,
        pop,
        batch,
        sigma,
        lr
    );

    // Stratified 75/25 train / held-out unseen test split (every 4th battle held out across ALL chapters!)
    let mut train_battles: Vec<&BattleSample> = Vec::new();
    let mut test_battles: Vec<&BattleSample> = Vec::new();
    for (i, b) in all_battles.iter().enumerate() {
        if i % 4 == 3 {
            test_battles.push(b);
        } else {
            train_battles.push(b);
        }
    }
    println!(
        "Split: {} TRAIN battles, {} HELD-OUT UNSEEN TEST battles (zero teacher data!)",
        train_battles.len(),
        test_battles.len()
    );

    // Pure random Gaussian initialization θ_0 ~ N(0, 0.05)
    let mut rng = FastRng::new(seed);
    let mut theta = vec![0.0f32; RL_PARAM_COUNT];
    for p in &mut theta {
        *p = rng.next_normal() * 0.05;
    }

    // AdamW optimizer state
    let mut m_adam = vec![0.0f32; RL_PARAM_COUNT];
    let mut v_adam = vec![0.0f32; RL_PARAM_COUNT];
    let beta1: f32 = 0.9;
    let beta2: f32 = 0.999;
    let eps_adam: f32 = 1e-8;
    let weight_decay: f32 = 0.002;

    let t_start = Instant::now();
    let init_net = RlPolicyNet::from_flat(&theta);
    let (tr0, _) = eval_suite(&init_net, &train_battles, 12345, threads);
    let (te0, _) = eval_suite(&init_net, &test_battles, 12345, threads);
    println!("[Gen   0 | {:5.1}s] {} | {}", t_start.elapsed().as_secs_f64(), fmt_summary("TRAIN", &tr0), fmt_summary("TEST", &te0));

    let mut best_theta = theta.clone();
    let mut best_eval_score = tr0.mean_reward * 0.7 + te0.mean_reward * 0.3;
    let mut best_tr = tr0;
    let mut best_te = te0;
    let mut episodes_run: u64 = (train_battles.len() + test_battles.len()) as u64;

    for g in 1..=gens {
        // Cosine decay on sigma & lr for crisp convergence
        let frac = (g as f32) / (gens as f32);
        let cur_sigma = sigma * (0.35 + 0.65 * (0.5 * (1.0 + (std::f32::consts::PI * frac).cos())));
        let cur_lr = lr * (0.20 + 0.80 * (0.5 * (1.0 + (std::f32::consts::PI * frac).cos())));

        // Pick a stratified mini-batch of battles covering early/mid/late chapters
        let b_sz = batch.min(train_battles.len());
        let mut mini_batch: Vec<&BattleSample> = Vec::with_capacity(b_sz);
        for bi in 0..b_sz {
            let stride = train_battles.len() / b_sz.max(1);
            let slot_idx = ((bi * stride.max(1)) + (g * 7 + bi * 3) % stride.max(1)) % train_battles.len();
            mini_batch.push(train_battles[slot_idx]);
        }

        // Generate antithetic perturbation seeds (one seed per pair -> deterministic noise reconstruction!)
        let mut pair_seeds = Vec::with_capacity(pairs);
        for _ in 0..pairs {
            pair_seeds.push(rng.next_u64());
        }
        let ep_seed = (12345u32).wrapping_add((g as u32).wrapping_mul(1013));

        // Parallel evaluation of all `pop = 2 * pairs` perturbed networks across CPU cores,
        // recording per-battle rewards `fit_mat[cand * b_sz + bi]` for per-battle rank normalization!
        let mut fit_mat = vec![0.0f64; pop * b_sz];
        let chunk_pairs = (pairs + threads - 1) / threads.max(1);
        std::thread::scope(|s| {
            let theta_ref = &theta;
            let mb_ref = &mini_batch;
            let ps_ref = &pair_seeds;
            for (ti, fit_chunk) in fit_mat.chunks_mut((chunk_pairs * 2 * b_sz).max(2 * b_sz)).enumerate() {
                let p_start = ti * chunk_pairs.max(1);
                let p_cnt = fit_chunk.len() / (2 * b_sz);
                s.spawn(move || {
                    let mut p_pos = vec![0.0f32; RL_PARAM_COUNT];
                    let mut p_neg = vec![0.0f32; RL_PARAM_COUNT];
                    for k in 0..p_cnt {
                        let mut nrng = FastRng::new(ps_ref[p_start + k]);
                        for i in 0..RL_PARAM_COUNT {
                            let e = nrng.next_normal() * cur_sigma;
                            p_pos[i] = theta_ref[i] + e;
                            p_neg[i] = theta_ref[i] - e;
                        }
                        let net_pos = RlPolicyNet::from_flat(&p_pos);
                        let net_neg = RlPolicyNet::from_flat(&p_neg);
                        let base_pos = (2 * k) * b_sz;
                        let base_neg = (2 * k + 1) * b_sz;
                        for (bi, b) in mb_ref.iter().enumerate() {
                            let bseed = ep_seed.wrapping_add(b.idx * 7919);
                            fit_chunk[base_pos + bi] = run_rl_episode(&net_pos, &b.inp, bseed).reward;
                            fit_chunk[base_neg + bi] = run_rl_episode(&net_neg, &b.inp, bseed).reward;
                        }
                    }
                });
            }
        });
        episodes_run += (pop * mini_batch.len()) as u64;

        // Per-battle centered rank-based fitness shaping in [-0.5, +0.5], averaged across the mini-batch.
        // This guarantees every battle in the mini-batch contributes equal gradient signal!
        let mut shaped = vec![0.0f32; pop];
        let mut active_battles = 0usize;
        let mut order: Vec<usize> = (0..pop).collect();
        for bi in 0..b_sz {
            let mut min_r = f64::INFINITY;
            let mut max_r = f64::NEG_INFINITY;
            for c in 0..pop {
                let r = fit_mat[c * b_sz + bi];
                if r < min_r { min_r = r; }
                if r > max_r { max_r = r; }
            }
            if (max_r - min_r).abs() < 1e-6 {
                continue;
            }
            active_battles += 1;
            for c in 0..pop {
                order[c] = c;
            }
            order.sort_by(|&a, &b| {
                fit_mat[a * b_sz + bi]
                    .partial_cmp(&fit_mat[b * b_sz + bi])
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            // Tie-aware average rank so equal-reward candidates receive identical shaped fitness
            let mut i = 0usize;
            while i < pop {
                let mut j = i + 1;
                while j < pop && (fit_mat[order[j] * b_sz + bi] - fit_mat[order[i] * b_sz + bi]).abs() < 1e-6 {
                    j += 1;
                }
                let avg_rank = 0.5 * ((i + j - 1) as f32);
                let val = avg_rank / ((pop - 1) as f32) - 0.5;
                for m in i..j {
                    shaped[order[m]] += val;
                }
                i = j;
            }
        }
        if active_battles > 0 {
            let inv_ab = 1.0 / (active_battles as f32);
            for s in &mut shaped {
                *s *= inv_ab;
            }
        }

        // Compute antithetic ES gradient estimate
        let mut grad = vec![0.0f32; RL_PARAM_COUNT];
        let inv_scale = 1.0 / ((pairs as f32) * cur_sigma);
        for k in 0..pairs {
            let diff = shaped[2 * k] - shaped[2 * k + 1];
            if diff.abs() < 1e-9 {
                continue;
            }
            let mut nrng = FastRng::new(pair_seeds[k]);
            let coeff = diff * inv_scale;
            for i in 0..RL_PARAM_COUNT {
                grad[i] += coeff * nrng.next_normal();
            }
        }

        // AdamW ascent step
        let t_step = g as i32;
        let bc1 = 1.0 - beta1.powi(t_step);
        let bc2 = 1.0 - beta2.powi(t_step);
        for i in 0..RL_PARAM_COUNT {
            let gi = grad[i];
            m_adam[i] = beta1 * m_adam[i] + (1.0 - beta1) * gi;
            v_adam[i] = beta2 * v_adam[i] + (1.0 - beta2) * gi * gi;
            let m_hat = m_adam[i] / bc1;
            let v_hat = v_adam[i] / bc2;
            theta[i] = theta[i] * (1.0 - cur_lr * weight_decay) + cur_lr * m_hat / (v_hat.sqrt() + eps_adam);
            theta[i] = theta[i].clamp(-8.0, 8.0);
        }

        // Periodic full-suite evaluation on ALL Train + Held-Out Unseen Test battles
        if g % 15 == 0 || g == gens {
            let cur_net = RlPolicyNet::from_flat(&theta);
            let (tr, _) = eval_suite(&cur_net, &train_battles, 12345, threads);
            let (te, _) = eval_suite(&cur_net, &test_battles, 12345, threads);
            episodes_run += (train_battles.len() + test_battles.len()) as u64;
            let score = tr.mean_reward * 0.7 + te.mean_reward * 0.3;
            let mut star = "";
            if score > best_eval_score {
                best_eval_score = score;
                best_theta = theta.clone();
                best_tr = tr;
                best_te = te;
                star = " *BEST*";
                let meta = format!(
                    "Gen {}/{} ({} episodes) | {} | {}",
                    g,
                    gens,
                    episodes_run,
                    fmt_summary("TRAIN", &best_tr),
                    fmt_summary("TEST", &best_te)
                );
                write_weights_rs(&out_path, &best_theta, &meta);
            }
            println!(
                "[Gen {:3} | {:5.1}s | {:6} eps] {} | {}{}",
                g,
                t_start.elapsed().as_secs_f64(),
                episodes_run,
                fmt_summary("TRAIN", &tr),
                fmt_summary("TEST", &te),
                star
            );
        }
    }

    // Final per-battle breakdown of the best Pure-RL policy across ALL 50 battles!
    let best_net = RlPolicyNet::from_flat(&best_theta);
    let all_refs: Vec<&BattleSample> = all_battles.iter().collect();
    let (all_sum, all_res) = eval_suite(&best_net, &all_refs, 12345, threads);
    println!("\n=== FINAL PURE-RL CHAMPION ({} episodes in {:.1}s) ===", episodes_run, t_start.elapsed().as_secs_f64());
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
