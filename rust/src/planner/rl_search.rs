//! AlphaZero-Style Pure-RL Multi-Turn Search (`plan_alphazero_turn`).
//!
//! ZERO teacher data, ZERO hand-crafted tactic/farming/formation heuristics:
//! - Root proposals come purely from `RlPolicyNet` (`52 -> 24 tanh -> 1 + linear skip`):
//!   1) Greedy policy turn (slot order & VIP-first order).
//!   2) Pure-RL Policy-Guided 1-Turn Coordinate Ascent: each unit tests its top-K legal actions
//!      ranked by `RlPolicyNet` (stratified across the 4 physical MAIN.EXE command buttons)
//!      against the actual exact 1-turn MAIN.EXE enemy phase.
//!   3) Temperature-sampled (Gumbel-Top-K / Softmax) diverse squad turns from `RlPolicyNet`.
//! - Top-B distinct candidate turns are verified by multi-turn (`H = 10..16` or full-horizon)
//!   exact MAIN.EXE rollouts guided by `RlPolicyNet` across multiple RNG seeds.
//! - Evaluation uses a strictly 3-tier Z3- & Kani-proven pure physics value function:
//!   `WIN (>= +1510)` > `ALIVE at Horizon ([-770, +1400])` > `VIP-DEAD LOSS (<= -900)`.

use crate::engine::ai::AiScratch;
use crate::engine::hex::{neighbour, SimState, StaticData};
use crate::engine::rules::{max_hp, Rng};
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::rl_policy::{
    build_live_obj_map, compute_episode_reward, enumerate_legal_actions, extract_action_features,
    select_rl_action, RlEpisodeStats, RlPolicyNet, TurnBoardFacts,
};
use crate::planner::sim::{
    apply_player_action_and_events, finish_turn_after_player, inject_reinforcements, RolloutState,
};

/// Search budget configuration for `plan_alphazero_turn`.
#[derive(Clone, Copy, Debug)]
pub struct AzSearchConfig {
    /// Number of temperature-sampled squad candidates from `RlPolicyNet`.
    pub num_samples: usize,
    /// Number of top policy-ranked actions tested per unit during 1-turn Coordinate Ascent.
    pub ca_top_k: usize,
    /// Number of top distinct root candidates promoted to multi-turn rollout verification.
    pub top_b_rollout: usize,
    /// Maximum rollout depth in turns (uses full remaining turns when `rem_turns <= full_horizon_cap`).
    pub rollout_horizon: usize,
    /// If remaining battle turns <= this threshold, roll out all the way to battle end.
    pub full_horizon_cap: usize,
    /// Number of distinct RNG seeds averaged per rollout candidate.
    pub rollout_seeds: usize,
    /// Whether to run 1-turn Policy-Guided Coordinate Ascent refinement.
    pub use_ca: bool,
}

impl Default for AzSearchConfig {
    fn default() -> Self {
        Self {
            num_samples: 8,
            ca_top_k: 5,
            top_b_rollout: 6,
            rollout_horizon: 10,
            full_horizon_cap: 20,
            rollout_seeds: 2,
            use_ca: true,
        }
    }
}

impl AzSearchConfig {
    /// Fast config suitable for interactive WASM turns (~20–45ms) and multi-core self-play generation.
    pub fn fast() -> Self {
        Self {
            num_samples: 6,
            ca_top_k: 4,
            top_b_rollout: 5,
            rollout_horizon: 9,
            full_horizon_cap: 18,
            rollout_seeds: 2,
            use_ca: true,
        }
    }
}

/// Pure 3-tier outcome evaluation for a finite-horizon AlphaZero rollout.
///
/// Mathematically proven by Z3 Theorem 15 & Kani Proof #10:
///   1) ANY terminal WIN (`>= +1510`) STRICTLY dominates ANY in-progress alive state (`<= +1400`).
///   2) ANY in-progress alive state (`>= -770`) STRICTLY dominates ANY VIP-dead loss (`<= -900`).
///   3) Among equal-death terminal WINs, strictly higher EXP strictly increases score (`+2.0 * EXP`).
#[inline]
pub fn compute_horizon_eval(
    won: bool,
    won_by_exit: bool,
    vip_dead: bool,
    timed_out: bool,
    exit_bonus_higher: bool,
    raw_exp_gained: i32,
    ally_deaths: u16,
    hp_removed_frac: f32,
    obj_progress_frac: f32,
    ally_hp_frac: f32,
    vip_hp_frac: f32,
) -> f64 {
    let exp_clamped = raw_exp_gained.max(0) as f64;
    let d = (ally_deaths.min(14)) as f64;
    let hpr = (hp_removed_frac as f64).clamp(0.0, 1.0);
    let obj = (obj_progress_frac as f64).clamp(0.0, 1.0);
    let ahp = (ally_hp_frac as f64).clamp(0.0, 1.0);
    let vhp = (vip_hp_frac as f64).clamp(0.0, 1.0);

    if won && !vip_dead {
        let exit_extra = if won_by_exit && exit_bonus_higher { 120.0 } else { 0.0 };
        2000.0 + exit_extra + 2.0 * exp_clamped - 35.0 * d
    } else if vip_dead {
        let shaping = (200.0 * hpr + 100.0 * obj).min(300.0);
        let exp_term = 0.25 * exp_clamped.min(1200.0);
        -1500.0 + shaping + exp_term - 35.0 * d
    } else if timed_out {
        let shaping = (200.0 * hpr + 100.0 * obj).min(300.0);
        let exp_term = 0.25 * exp_clamped.min(1200.0);
        -1100.0 + shaping + exp_term - 35.0 * d
    } else {
        // In-progress alive at horizon H: non-saturating sum in [0, 1395] <= 1400, minus 55*d -> [-770, +1395]!
        let raw_pos = (350.0 * hpr
            + 220.0 * obj
            + 120.0 * ahp
            + 180.0 * vhp
            + 0.35 * exp_clamped.min(1500.0))
            .clamp(0.0, 1400.0);
        raw_pos - 55.0 * d
    }
}

#[inline]
fn total_squad_raw_exp(st: &StaticData, sim: &SimState, tracked_ours: &[u8]) -> i32 {
    let mut sum = 0i32;
    for &s in tracked_ours {
        if !st.is_controllable(s) {
            continue;
        }
        let oid = sim.units[s as usize].officer as usize;
        if oid < sim.officers.len() {
            let o = &sim.officers[oid];
            sum += (o.level as i32) * 100 + (o.exp as i32);
        }
    }
    sum
}

#[inline]
fn mean_ally_dist(st: &StaticData, sim: &SimState, dmap: &[u16]) -> Option<f32> {
    let mut sum = 0.0f32;
    let mut cnt = 0u32;
    for s in 0..PLAYER_SLOTS {
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        let d = dmap[u.y as usize * st.width + u.x as usize];
        if d < u16::MAX {
            sum += d as f32;
            cnt += 1;
        }
    }
    if cnt > 0 { Some(sum / cnt as f32) } else { None }
}

/// Evaluates `state` at the end of a 1-turn or H-turn rollout relative to root baselines.
fn eval_rollout_state(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    state: &RolloutState,
    init_exp: i32,
    init_enemy_hp: i32,
    init_obj_dist: f32,
    best_obj_progress: f32,
    timed_out: bool,
) -> f64 {
    let st = &inp.st;
    let sim = &state.sim;
    let won = state.won_turn > 0 && state.vip_dead_turn == 0;
    let vip_dead = state.vip_dead_turn > 0;

    let final_exp = total_squad_raw_exp(st, sim, &ctx.tracked_ours);
    let raw_gained = (final_exp - init_exp).max(0) + state.duel_bonus_exp;
    let bonus_exp = if won {
        let alive_ours = get_alive_ours(st, sim).len() as i32;
        if state.won_by_early_exit {
            (inp.exit_bonus_exp as i32) * alive_ours
        } else {
            (inp.combat_bonus_exp as i32) * alive_ours
        }
    } else {
        0
    };
    let total_exp = raw_gained + bonus_exp;

    let mut cur_enemy_hp = 0i32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if sim.units[s].status == status::FIELD {
            cur_enemy_hp += sim.officer_of(s as u8).hp as i32;
        }
    }
    let hp_removed_frac = if init_enemy_hp > 0 {
        ((init_enemy_hp - cur_enemy_hp) as f32 / init_enemy_hp as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };

    let mut ally_hp_sum = 0.0f32;
    let mut ally_cnt = 0u32;
    let mut vip_hp_frac = 1.0f32;
    for s in 0..PLAYER_SLOTS {
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        let o = sim.officer_of(s as u8);
        let mh = max_hp(o).max(1) as f32;
        let frac = (o.hp as f32 / mh).clamp(0.0, 1.0);
        ally_hp_sum += frac;
        ally_cnt += 1;
        if ctx.is_vip(s as u8) {
            vip_hp_frac = vip_hp_frac.min(frac);
        }
    }
    let ally_hp_frac = if ally_cnt > 0 { ally_hp_sum / ally_cnt as f32 } else { 0.0 };
    if vip_dead {
        vip_hp_frac = 0.0;
    }

    let exit_progress_frac = if let Some(ref emap) = ctx.escape_map {
        if ctx.escape_reachable
            && ctx.init_escape_dist > 0
            && ctx.leader_slot != NONE
            && sim.units[ctx.leader_slot as usize].status == status::FIELD
        {
            let lu = &sim.units[ctx.leader_slot as usize];
            let d_now = emap[lu.y as usize * st.width + lu.x as usize] as i32;
            if d_now < u16::MAX as i32 {
                (((ctx.init_escape_dist - d_now) as f32 / ctx.init_escape_dist as f32).clamp(0.0, 1.0))
                    .max(best_obj_progress * 0.5)
            } else {
                best_obj_progress
            }
        } else {
            best_obj_progress
        }
    } else {
        let _ = init_obj_dist;
        best_obj_progress
    };

    let exit_hi = inp.exit_bonus_exp > inp.combat_bonus_exp && !inp.rout_victory_only;
    compute_horizon_eval(
        won,
        state.won_by_early_exit,
        vip_dead,
        timed_out,
        exit_hi,
        total_exp,
        state.dead_ally_mask.count_ones() as u16,
        hp_removed_frac,
        exit_progress_frac,
        ally_hp_frac,
        vip_hp_frac,
    )
}

/// Scores all legal actions of `slot` with `RlPolicyNet` and returns sorted `(logit, DirectAction)` pairs.
fn score_unit_actions(
    net: &RlPolicyNet,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    state: &RolloutState,
    live_obj_map: Option<Vec<u16>>,
    slot: u8,
    tm: &ThreatMap,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> (Vec<(f32, DirectAction)>, Option<Vec<u16>>) {
    let facts = TurnBoardFacts::build(inp, ctx, state, live_obj_map);
    enumerate_legal_actions(inp, ctx, state, &facts, slot, tm, sc, cand_buf);
    let mut scored: Vec<(f32, DirectAction)> = Vec::with_capacity(cand_buf.len());
    for &act in cand_buf.iter() {
        let feat = extract_action_features(inp, ctx, state, &facts, tm, &act);
        let val = net.forward(&feat);
        scored.push((val, act));
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    (scored, facts.live_obj_map)
}

/// Picks up to `top_k` top policy actions plus the highest-scoring policy action from each distinct
/// physical MAIN.EXE command button (`Wait`, `Attack`, `Tactic`, `Item`) so search never misses an
/// alternative command type when the prior is sharp. Pure action-space stratification — zero rules.
fn stratified_top_actions(scored: &[(f32, DirectAction)], top_k: usize) -> Vec<DirectAction> {
    let mut out = Vec::with_capacity(top_k + 4);
    for &(_, act) in scored.iter().take(top_k) {
        out.push(act);
    }
    let mut seen_kind = [false; 5];
    for act in &out {
        let ki = (act.kind as usize).min(4);
        seen_kind[ki] = true;
    }
    for &(_, act) in scored.iter().skip(top_k) {
        let ki = (act.kind as usize).min(4);
        if !seen_kind[ki] {
            seen_kind[ki] = true;
            out.push(act);
        }
    }
    out
}

/// Samples one action from `scored` via softmax with temperature `tau` using `rng`.
fn sample_softmax_action(scored: &[(f32, DirectAction)], tau: f32, rng: &mut u64) -> DirectAction {
    if scored.len() <= 1 || tau <= 1e-4 {
        return scored[0].1;
    }
    let max_z = scored[0].0;
    let inv_t = 1.0 / tau;
    let mut weights = [0.0f32; 64];
    let n = scored.len().min(64);
    let mut sum = 0.0f32;
    for i in 0..n {
        let w = ((scored[i].0 - max_z) * inv_t).clamp(-20.0, 0.0).exp();
        weights[i] = w;
        sum += w;
    }
    if !sum.is_finite() || sum <= 1e-9 {
        return scored[0].1;
    }
    *rng = rng.wrapping_add(0x9e3779b97f4a7c15);
    let mut z = *rng;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
    let u = (((z ^ (z >> 31)) >> 40) as f32) / ((1u64 << 24) as f32);
    let mut acc = 0.0f32;
    let thresh = u * sum;
    for i in 0..n {
        acc += weights[i];
        if acc >= thresh {
            return scored[i].1;
        }
    }
    scored[0].1
}

/// Generates one full-squad turn under `RlPolicyNet` in `order` with softmax temperature `tau`.
fn rollout_policy_turn_proposal(
    net: &RlPolicyNet,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    root: &RolloutState,
    order: &[u8],
    tau: f32,
    rng: &mut u64,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> Vec<DirectAction> {
    let mut state = root.clone();
    let mut actions = Vec::with_capacity(order.len());
    let mut live_obj_map = build_live_obj_map(inp, ctx, &state);
    let mut enemy_slots = get_alive_enemies(&state.sim);
    let mut tm = compute_threat_map(&inp.st, &state.sim, &enemy_slots);
    let mut dirty = false;

    for &s in order {
        if state.sim.units[s as usize].status != status::FIELD
            || (state.sim.units[s as usize].flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0
        {
            continue;
        }
        if dirty {
            enemy_slots = get_alive_enemies(&state.sim);
            tm = compute_threat_map(&inp.st, &state.sim, &enemy_slots);
            live_obj_map = build_live_obj_map(inp, ctx, &state);
            dirty = false;
        }
        let pre_foes = enemy_slots.len();
        let pre_sw = state.triggered_switch_mask;
        let (scored, omap) = score_unit_actions(net, inp, ctx, &state, live_obj_map, s, &tm, sc, cand_buf);
        live_obj_map = omap;
        if scored.is_empty() {
            continue;
        }
        let act = sample_softmax_action(&scored, tau, rng);
        actions.push(act);
        if apply_player_action_and_events(&mut state, &act, inp, ctx, sc) {
            break;
        }
        if state.triggered_switch_mask != pre_sw || get_alive_enemies(&state.sim).len() != pre_foes {
            dirty = true;
        }
    }
    actions
}

/// Runs 1 exact player turn (`actions`) + 1 exact enemy turn, then evaluates via pure 3-tier physics.
fn eval_one_turn_exact(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    root: &RolloutState,
    actions: &[DirectAction],
    seed: u32,
    init_exp: i32,
    init_enemy_hp: i32,
    init_obj_dist: f32,
    sc: &mut AiScratch,
) -> f64 {
    let mut state = root.clone();
    state.sim.rng = Rng::new(seed);
    state.depth = 1;

    let sim_turn_1 = (inp.turn as usize) + 1;
    for rein in &inp.turn_reinforcements {
        if (rein.turn as usize) == sim_turn_1 {
            inject_reinforcements(&inp.st, &mut state.sim, rein);
            if (rein.effect_flags & 16) != 0 {
                state.victory_switches_expired = true;
            }
        }
    }

    let pre_bhp = if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
        state.sim.officer_of(ctx.boss_slot).hp as i32
    } else {
        0
    };

    for act in actions {
        let u = &state.sim.units[act.slot as usize];
        if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
            continue;
        }
        if apply_player_action_and_events(&mut state, act, inp, ctx, sc) {
            break;
        }
    }

    let mut obj_prog = 0.0f32;
    if init_obj_dist > 1.0 {
        if let Some(omap) = build_live_obj_map(inp, ctx, &state) {
            if let Some(d_now) = mean_ally_dist(&inp.st, &state.sim, &omap) {
                obj_prog = ((init_obj_dist - d_now) / init_obj_dist).clamp(0.0, 1.0);
            }
        }
    }

    finish_turn_after_player(&mut state, pre_bhp, inp, ctx, sc, false);
    let timed_out = state.won_turn == 0
        && state.vip_dead_turn == 0
        && (inp.turn as usize + 1) >= (inp.turn_limit as usize);
    eval_rollout_state(inp, ctx, &state, init_exp, init_enemy_hp, init_obj_dist, obj_prog, timed_out)
}

/// Pure-RL Policy-Guided 1-Turn Coordinate Ascent:
/// Steps sequentially through `order`; for each unit, evaluates its top-K actions ranked by
/// `RlPolicyNet` (completed by greedy `RlPolicyNet` for subsequent units + exact enemy phase)
/// and picks the exact 1-turn best action. Zero hand-crafted tactic rules!
fn policy_guided_coordinate_ascent(
    net: &RlPolicyNet,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    root: &RolloutState,
    order: &[u8],
    top_k: usize,
    seed: u32,
    init_exp: i32,
    init_enemy_hp: i32,
    init_obj_dist: f32,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> Vec<DirectAction> {
    let mut prefix_state = root.clone();
    prefix_state.sim.rng = Rng::new(seed);
    prefix_state.depth = 1;
    let sim_turn_1 = (inp.turn as usize) + 1;
    for rein in &inp.turn_reinforcements {
        if (rein.turn as usize) == sim_turn_1 {
            inject_reinforcements(&inp.st, &mut prefix_state.sim, rein);
            if (rein.effect_flags & 16) != 0 {
                prefix_state.victory_switches_expired = true;
            }
        }
    }
    let pre_bhp = if ctx.boss_slot != NONE && prefix_state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
        prefix_state.sim.officer_of(ctx.boss_slot).hp as i32
    } else {
        0
    };

    let mut chosen = Vec::with_capacity(order.len());
    let mut tail_buf = Vec::with_capacity(64);
    let mut live_obj_map = build_live_obj_map(inp, ctx, &prefix_state);

    for (idx, &s) in order.iter().enumerate() {
        if prefix_state.won_turn > 0 || prefix_state.vip_dead_turn > 0 {
            break;
        }
        let u = &prefix_state.sim.units[s as usize];
        if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
            continue;
        }
        let enemy_slots = get_alive_enemies(&prefix_state.sim);
        let tm = compute_threat_map(&inp.st, &prefix_state.sim, &enemy_slots);
        let (scored, omap) = score_unit_actions(net, inp, ctx, &prefix_state, live_obj_map, s, &tm, sc, cand_buf);
        live_obj_map = omap;
        if scored.is_empty() {
            continue;
        }
        let options = if ctx.is_vip(s) {
            let mut v_opts = stratified_top_actions(&scored, top_k.max(12));
            for &(_, act) in &scored {
                if matches!(act.kind, DirectKind::Wait | DirectKind::Item)
                    && !v_opts.iter().any(|x| {
                        x.dest_x == act.dest_x
                            && x.dest_y == act.dest_y
                            && x.kind == act.kind
                            && x.id == act.id
                            && x.target == act.target
                    })
                {
                    v_opts.push(act);
                    if v_opts.len() >= 24 {
                        break;
                    }
                }
            }
            v_opts
        } else {
            stratified_top_actions(&scored, top_k)
        };
        if options.len() == 1 {
            let act = options[0];
            chosen.push(act);
            if apply_player_action_and_events(&mut prefix_state, &act, inp, ctx, sc) {
                break;
            }
            live_obj_map = build_live_obj_map(inp, ctx, &prefix_state);
            continue;
        }

        let mut best_act = options[0];
        let mut best_score = f64::NEG_INFINITY;
        let remaining = &order[idx + 1..];

        for &opt in &options {
            let mut trial = prefix_state.clone();
            let ended = apply_player_action_and_events(&mut trial, &opt, inp, ctx, sc);
            if !ended && !remaining.is_empty() {
                let mut t_omap = build_live_obj_map(inp, ctx, &trial);
                let mut t_es = get_alive_enemies(&trial.sim);
                let mut t_tm = compute_threat_map(&inp.st, &trial.sim, &t_es);
                let mut t_dirty = false;
                for &rs in remaining {
                    let ru = &trial.sim.units[rs as usize];
                    if ru.status != status::FIELD || (ru.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
                        continue;
                    }
                    if t_dirty {
                        t_es = get_alive_enemies(&trial.sim);
                        t_tm = compute_threat_map(&inp.st, &trial.sim, &t_es);
                        t_omap = build_live_obj_map(inp, ctx, &trial);
                        t_dirty = false;
                    }
                    let pre_f = t_es.len();
                    let (ract, omap2) =
                        select_rl_action(net, inp, ctx, &trial, t_omap, rs, &t_tm, sc, &mut tail_buf);
                    t_omap = omap2;
                    if let Some(ra) = ract {
                        if apply_player_action_and_events(&mut trial, &ra, inp, ctx, sc) {
                            break;
                        }
                        if get_alive_enemies(&trial.sim).len() != pre_f {
                            t_dirty = true;
                        }
                    }
                }
            }
            let mut obj_prog = 0.0f32;
            if init_obj_dist > 1.0 {
                if let Some(omap_t) = build_live_obj_map(inp, ctx, &trial) {
                    if let Some(d_now) = mean_ally_dist(&inp.st, &trial.sim, &omap_t) {
                        obj_prog = ((init_obj_dist - d_now) / init_obj_dist).clamp(0.0, 1.0);
                    }
                }
            }
            finish_turn_after_player(&mut trial, pre_bhp, inp, ctx, sc, false);
            let timed_out = trial.won_turn == 0
                && trial.vip_dead_turn == 0
                && (inp.turn as usize + 1) >= (inp.turn_limit as usize);
            let sc_val = eval_rollout_state(
                inp,
                ctx,
                &trial,
                init_exp,
                init_enemy_hp,
                init_obj_dist,
                obj_prog,
                timed_out,
            );
            if sc_val > best_score {
                best_score = sc_val;
                best_act = opt;
            }
        }

        chosen.push(best_act);
        if apply_player_action_and_events(&mut prefix_state, &best_act, inp, ctx, sc) {
            break;
        }
        live_obj_map = build_live_obj_map(inp, ctx, &prefix_state);
    }

    chosen
}

/// Runs an `H`-turn exact MAIN.EXE rollout starting with `root_actions` on Turn 0, followed by
/// `RlPolicyNet` for turns `1..H`, returning `(horizon_eval, won, exp_gained)`.
fn eval_multi_turn_rollout(
    net: &RlPolicyNet,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    root: &RolloutState,
    root_actions: &[DirectAction],
    horizon: usize,
    seed: u32,
    init_exp: i32,
    init_enemy_hp: i32,
    init_obj_dist: f32,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> (f64, bool, i32) {
    let st = &inp.st;
    let mut state = root.clone();
    state.sim.rng = Rng::new(seed);
    let mut spawned = [false; 64];
    let max_rem = inp.turn_limit.saturating_sub(inp.turn).max(1) as usize;
    let steps = horizon.min(max_rem).max(1);
    let mut best_obj_progress = 0.0f32;

    for t in 0..steps {
        if state.won_turn > 0 || state.vip_dead_turn > 0 {
            break;
        }
        state.depth = (t + 1) as u8;
        let sim_turn_1 = (inp.turn as usize) + 1 + t;
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == sim_turn_1 {
                spawned[ri] = true;
                inject_reinforcements(st, &mut state.sim, rein);
                if (rein.effect_flags & 16) != 0 {
                    state.victory_switches_expired = true;
                }
            }
        }

        let pre_bhp = if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            state.sim.officer_of(ctx.boss_slot).hp as i32
        } else {
            0
        };

        if t == 0 {
            for act in root_actions {
                let u = &state.sim.units[act.slot as usize];
                if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
                    continue;
                }
                if apply_player_action_and_events(&mut state, act, inp, ctx, sc) {
                    break;
                }
            }
        } else {
            let enemy_slots = get_alive_enemies(&state.sim);
            let mut tm = compute_threat_map(st, &state.sim, &enemy_slots);
            let mut live_obj_map = build_live_obj_map(inp, ctx, &state);
            let actable = get_actable_ours(st, &state.sim);
            let mut enemies_changed = false;
            for s in actable {
                if state.sim.units[s as usize].status != status::FIELD
                    || (state.sim.units[s as usize].flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0
                {
                    continue;
                }
                if enemies_changed {
                    let es_now = get_alive_enemies(&state.sim);
                    tm = compute_threat_map(st, &state.sim, &es_now);
                    live_obj_map = build_live_obj_map(inp, ctx, &state);
                    enemies_changed = false;
                }
                let pre_foes = get_alive_enemies(&state.sim).len();
                let pre_sw = state.triggered_switch_mask;
                let (chosen, omap) = select_rl_action(net, inp, ctx, &state, live_obj_map, s, &tm, sc, cand_buf);
                live_obj_map = omap;
                if let Some(act) = chosen {
                    if apply_player_action_and_events(&mut state, &act, inp, ctx, sc) {
                        break;
                    }
                    if get_alive_enemies(&state.sim).len() != pre_foes || state.triggered_switch_mask != pre_sw {
                        enemies_changed = true;
                    }
                }
            }
        }

        if init_obj_dist > 1.0 {
            if let Some(omap) = build_live_obj_map(inp, ctx, &state) {
                if let Some(d_now) = mean_ally_dist(st, &state.sim, &omap) {
                    let p = ((init_obj_dist - d_now) / init_obj_dist).clamp(0.0, 1.0);
                    if p > best_obj_progress {
                        best_obj_progress = p;
                    }
                }
            }
        }

        finish_turn_after_player(&mut state, pre_bhp, inp, ctx, sc, false);
    }

    let won = state.won_turn > 0 && state.vip_dead_turn == 0;
    let timed_out = state.won_turn == 0
        && state.vip_dead_turn == 0
        && ((inp.turn as usize) + (state.depth as usize)) >= (inp.turn_limit as usize);
    let score = eval_rollout_state(
        inp,
        ctx,
        &state,
        init_exp,
        init_enemy_hp,
        init_obj_dist,
        best_obj_progress,
        timed_out,
    );
    let exp_delta = (total_squad_raw_exp(st, &state.sim, &ctx.tracked_ours) - init_exp).max(0) + state.duel_bonus_exp;
    (score, won, exp_delta)
}

fn actions_equal(a: &[DirectAction], b: &[DirectAction]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b.iter()).all(|(x, y)| {
        x.slot == y.slot
            && x.dest_x == y.dest_x
            && x.dest_y == y.dest_y
            && x.kind == y.kind
            && x.id == y.id
            && x.target == y.target
    })
}

/// Plans ONE player turn using AlphaZero-style Pure-RL Policy + Multi-Turn Rollout Search.
pub fn plan_alphazero_turn(net: &RlPolicyNet, inp: &PlannerInput, cfg: AzSearchConfig) -> PlannerOutput {
    let ctx = build_battle_ctx(inp);
    let st = &inp.st;
    let root = RolloutState::from_root(inp.sim.clone(), &ctx);
    let mut sc = AiScratch::new(st.width * st.height);
    let mut cand_buf = Vec::with_capacity(96);

    let actable = get_actable_ours(st, &root.sim);
    if actable.is_empty() {
        return PlannerOutput {
            actions: Vec::new(),
            phase: PhaseKind::Combat,
            macro_dir: MacroDirective::Combat,
            style: PolicyStyle::Assault,
            sandbag_slot: NONE,
            expected_exp: 0,
            win_rate_pct: 0,
            sims_run: 0,
        };
    }

    // Two pure execution orders: standard slot order & VIP-first order (unlocks escort/retreat priority)
    let mut vip_first = actable.clone();
    vip_first.sort_by_key(|&s| if ctx.is_vip(s) { 0u8 } else { 1u8 });

    let init_exp = total_squad_raw_exp(st, &root.sim, &ctx.tracked_ours);
    let mut init_enemy_hp = 0i32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if root.sim.units[s].status == status::FIELD {
            init_enemy_hp += root.sim.officer_of(s as u8).hp as i32;
        }
    }
    let init_obj_dist = build_live_obj_map(inp, &ctx, &root)
        .as_ref()
        .and_then(|m| mean_ally_dist(st, &root.sim, m))
        .unwrap_or(0.0);

    let base_seed = root.sim.rng.seed ^ ((inp.turn as u32).wrapping_mul(2654435761)) ^ 0xA5A5_1599;
    let mut rng_state = (base_seed as u64).wrapping_mul(0x9e3779b97f4a7c15) ^ 0xD1B54A32D192ED03;

    // 1) Collect diverse Pure-RL root candidate turns (ZERO hand-crafted rules!)
    let mut raw_cands: Vec<Vec<DirectAction>> = Vec::with_capacity(cfg.num_samples + 4);

    // Greedy policy (slot order)
    raw_cands.push(rollout_policy_turn_proposal(
        net, inp, &ctx, &root, &actable, 0.0, &mut rng_state, &mut sc, &mut cand_buf,
    ));

    // Policy-Guided 1-Turn Coordinate Ascent (VIP-first & slot order)
    if cfg.use_ca && cfg.ca_top_k >= 2 {
        raw_cands.push(policy_guided_coordinate_ascent(
            net,
            inp,
            &ctx,
            &root,
            &vip_first,
            cfg.ca_top_k,
            base_seed,
            init_exp,
            init_enemy_hp,
            init_obj_dist,
            &mut sc,
            &mut cand_buf,
        ));
        if vip_first != actable {
            raw_cands.push(policy_guided_coordinate_ascent(
                net,
                inp,
                &ctx,
                &root,
                &actable,
                cfg.ca_top_k.min(4),
                base_seed,
                init_exp,
                init_enemy_hp,
                init_obj_dist,
                &mut sc,
                &mut cand_buf,
            ));
        }
    }

    // Temperature-sampled diverse Pure-RL squad turns (AlphaZero root exploration!)
    let temps = [0.35f32, 0.55, 0.80, 1.15, 0.45, 0.70, 1.00, 1.40];
    for si in 0..cfg.num_samples {
        let tau = temps[si % temps.len()];
        let ord = if si % 2 == 0 { &vip_first } else { &actable };
        raw_cands.push(rollout_policy_turn_proposal(
            net, inp, &ctx, &root, ord, tau, &mut rng_state, &mut sc, &mut cand_buf,
        ));
    }

    // Deduplicate candidate turns
    let mut unique_cands: Vec<Vec<DirectAction>> = Vec::with_capacity(raw_cands.len());
    for c in raw_cands {
        if !unique_cands.iter().any(|u| actions_equal(u, &c)) {
            unique_cands.push(c);
        }
    }

    // 2) Fast 1-turn exact screening to rank top-B distinct candidates
    let mut sims_run = 0u32;
    let mut screened: Vec<(f64, usize)> = Vec::with_capacity(unique_cands.len());
    for (ci, cand) in unique_cands.iter().enumerate() {
        let s1 = eval_one_turn_exact(
            inp,
            &ctx,
            &root,
            cand,
            base_seed,
            init_exp,
            init_enemy_hp,
            init_obj_dist,
            &mut sc,
        );
        sims_run += 1;
        screened.push((s1, ci));
    }
    screened.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

    // Always include top-B screened candidates for multi-turn rollout verification
    let rem_turns = inp.turn_limit.saturating_sub(inp.turn).max(1) as usize;
    let horizon = if rem_turns <= cfg.full_horizon_cap {
        rem_turns
    } else {
        cfg.rollout_horizon.min(rem_turns)
    };
    let n_eval = cfg.top_b_rollout.min(screened.len()).max(1);
    let n_seeds = cfg.rollout_seeds.max(1);

    let mut best_ci = screened[0].1;
    let mut best_mean_score = f64::NEG_INFINITY;
    let mut best_win_cnt = 0usize;
    let mut best_exp_avg = 0i32;

    for k in 0..n_eval {
        let ci = screened[k].1;
        let cand = &unique_cands[ci];
        let mut sum_score = 0.0f64;
        let mut wins = 0usize;
        let mut exp_sum = 0i64;
        for si in 0..n_seeds {
            let rseed = base_seed.wrapping_add((si as u32).wrapping_mul(0x9e3779b9));
            let (sc_v, won, exp_d) = eval_multi_turn_rollout(
                net,
                inp,
                &ctx,
                &root,
                cand,
                horizon,
                rseed,
                init_exp,
                init_enemy_hp,
                init_obj_dist,
                &mut sc,
                &mut cand_buf,
            );
            sims_run += 1;
            sum_score += sc_v;
            if won {
                wins += 1;
            }
            exp_sum += exp_d as i64;
        }
        let mean_score = sum_score / (n_seeds as f64);
        if mean_score > best_mean_score {
            best_mean_score = mean_score;
            best_ci = ci;
            best_win_cnt = wins;
            best_exp_avg = (exp_sum / (n_seeds as i64)) as i32;
        }
    }

    // 3) Pure Crisis Deepening (zero strategy rules!): if all top-B candidates suffered VIP loss
    //    or timeout in rollout (best_win_cnt == 0 && best_mean_score < -150), widen search via
    //    higher-temperature policy exploration + direct multi-turn rollout of VIP's distinct legal moves.
    if best_win_cnt == 0 && best_mean_score < -150.0 {
        let mut extra_cands: Vec<Vec<DirectAction>> = Vec::with_capacity(14);
        let crisis_temps = [1.0f32, 1.4, 1.8, 2.2, 1.2, 1.6];
        for (ei, &tau) in crisis_temps.iter().enumerate() {
            let ord = if ei % 2 == 0 { &vip_first } else { &actable };
            let c = rollout_policy_turn_proposal(net, inp, &ctx, &root, ord, tau, &mut rng_state, &mut sc, &mut cand_buf);
            if !unique_cands.iter().any(|u| actions_equal(u, &c)) && !extra_cands.iter().any(|u| actions_equal(u, &c)) {
                extra_cands.push(c);
            }
        }
        // Directly branch on VIP's top-8 diverse legal actions (Wait/Item/Tactic/Attack), rest by policy!
        if let Some(&vip_s) = vip_first.first() {
            if ctx.is_vip(vip_s) {
                let es = get_alive_enemies(&root.sim);
                let tm_r = compute_threat_map(st, &root.sim, &es);
                let omap_r = build_live_obj_map(inp, &ctx, &root);
                let (v_scored, _) = score_unit_actions(net, inp, &ctx, &root, omap_r, vip_s, &tm_r, &mut sc, &mut cand_buf);
                let mut v_branch: Vec<DirectAction> = Vec::with_capacity(10);
                // Pick diverse VIP tiles/actions (all distinct dest tiles among Wait/Item + top logits)
                for &(_, act) in v_scored.iter().take(4) {
                    v_branch.push(act);
                }
                for &(_, act) in &v_scored {
                    if matches!(act.kind, DirectKind::Wait | DirectKind::Item)
                        && !v_branch.iter().any(|x| x.dest_x == act.dest_x && x.dest_y == act.dest_y && x.kind == act.kind)
                    {
                        v_branch.push(act);
                        if v_branch.len() >= 10 {
                            break;
                        }
                    }
                }
                let rest_ord: Vec<u8> = vip_first.iter().copied().filter(|&x| x != vip_s).collect();
                let mut tmp_buf = Vec::with_capacity(64);
                for v_act in v_branch {
                    let mut st_v = root.clone();
                    let mut seq = Vec::with_capacity(vip_first.len());
                    seq.push(v_act);
                    if !apply_player_action_and_events(&mut st_v, &v_act, inp, &ctx, &mut sc) {
                        let tail = rollout_policy_turn_proposal(
                            net, inp, &ctx, &st_v, &rest_ord, 0.0, &mut rng_state, &mut sc, &mut tmp_buf,
                        );
                        seq.extend(tail);
                    }
                    if !unique_cands.iter().any(|u| actions_equal(u, &seq))
                        && !extra_cands.iter().any(|u| actions_equal(u, &seq))
                    {
                        extra_cands.push(seq);
                    }
                }
            }
        }

        // Screen crisis candidates with 1-turn exact sim and promote top 6 to full multi-turn rollout
        let base_len = unique_cands.len();
        unique_cands.extend(extra_cands);
        let mut c_screen: Vec<(f64, usize)> = Vec::with_capacity(unique_cands.len() - base_len);
        for ci in base_len..unique_cands.len() {
            let s1 = eval_one_turn_exact(
                inp,
                &ctx,
                &root,
                &unique_cands[ci],
                base_seed,
                init_exp,
                init_enemy_hp,
                init_obj_dist,
                &mut sc,
            );
            sims_run += 1;
            c_screen.push((s1, ci));
        }
        c_screen.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        for &(_, ci) in c_screen.iter().take(6) {
            let cand = &unique_cands[ci];
            let mut sum_score = 0.0f64;
            let mut wins = 0usize;
            let mut exp_sum = 0i64;
            for si in 0..n_seeds {
                let rseed = base_seed.wrapping_add((si as u32).wrapping_mul(0x9e3779b9));
                let (sc_v, won, exp_d) = eval_multi_turn_rollout(
                    net,
                    inp,
                    &ctx,
                    &root,
                    cand,
                    horizon,
                    rseed,
                    init_exp,
                    init_enemy_hp,
                    init_obj_dist,
                    &mut sc,
                    &mut cand_buf,
                );
                sims_run += 1;
                sum_score += sc_v;
                if won {
                    wins += 1;
                }
                exp_sum += exp_d as i64;
            }
            let mean_score = sum_score / (n_seeds as f64);
            if mean_score > best_mean_score {
                best_mean_score = mean_score;
                best_ci = ci;
                best_win_cnt = wins;
                best_exp_avg = (exp_sum / (n_seeds as i64)) as i32;
            }
        }
    }

    let win_rate_pct = ((best_win_cnt * 100) / n_seeds).min(100) as u8;
    PlannerOutput {
        actions: unique_cands.swap_remove(best_ci),
        phase: if win_rate_pct > 0 { PhaseKind::Finish } else { PhaseKind::Combat },
        macro_dir: MacroDirective::Combat,
        style: PolicyStyle::Assault,
        sandbag_slot: NONE,
        expected_exp: best_exp_avg,
        win_rate_pct,
        sims_run,
    }
}

/// Runs ONE COMPLETE BATTLE EPISODE under AlphaZero-style Pure-RL Search (`plan_alphazero_turn`).
/// Optionally records `(52-dim feature, chosen_flag)` decision groups for AlphaZero Policy Iteration!
pub struct SelfPlayDecision {
    pub feats: Vec<[f32; crate::planner::rl_policy_weights::RL_FEAT_DIM]>,
    pub chosen_idx: usize,
}

pub fn run_alphazero_episode(
    net: &RlPolicyNet,
    inp: &PlannerInput,
    seed: u32,
    cfg: AzSearchConfig,
    record_decisions: bool,
) -> (RlEpisodeStats, Vec<SelfPlayDecision>) {
    let ctx = build_battle_ctx(inp);
    let st = &inp.st;
    let mut state = RolloutState::from_root(inp.sim.clone(), &ctx);
    state.sim.rng = Rng::new(seed);
    let mut sc = AiScratch::new(st.width * st.height);
    let mut cand_buf = Vec::with_capacity(96);
    let mut spawned = [false; 64];
    let mut decisions = Vec::new();

    let init_exp = total_squad_raw_exp(st, &state.sim, &ctx.tracked_ours);
    let max_turns = inp.turn_limit.saturating_sub(inp.turn).max(1) as usize;

    let init_obj_map = build_live_obj_map(inp, &ctx, &state);
    let init_obj_dist = init_obj_map
        .as_ref()
        .and_then(|m| mean_ally_dist(st, &state.sim, m))
        .unwrap_or(0.0);
    let mut best_obj_progress = 0.0f32;

    let mut wait_actions = 0u32;
    let mut cast_actions = 0u32;
    let mut attack_actions = 0u32;
    let mut item_actions = 0u32;
    let mut band_adj_turns = 0u32;
    let mut total_unit_turns = 0u32;

    for t in 0..max_turns {
        if state.won_turn > 0 || state.vip_dead_turn > 0 {
            break;
        }
        state.depth = (t + 1) as u8;
        let sim_turn_1 = (inp.turn as usize) + 1 + t;
        for (ri, rein) in inp.turn_reinforcements.iter().enumerate() {
            if ri < 64 && !spawned[ri] && (rein.turn as usize) == sim_turn_1 {
                spawned[ri] = true;
                inject_reinforcements(st, &mut state.sim, rein);
                if (rein.effect_flags & 16) != 0 {
                    state.victory_switches_expired = true;
                }
            }
        }

        let pre_bhp = if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            state.sim.officer_of(ctx.boss_slot).hp as i32
        } else {
            0
        };

        // Construct turn-local PlannerInput snapshot for AlphaZero root search
        let mut turn_inp = inp.clone();
        turn_inp.turn = (inp.turn as usize + t) as u16;
        turn_inp.sim = state.sim.clone();
        let plan = plan_alphazero_turn(net, &turn_inp, cfg);

        for act in &plan.actions {
            let s = act.slot;
            if state.sim.units[s as usize].status != status::FIELD
                || (state.sim.units[s as usize].flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0
            {
                continue;
            }
            if record_decisions {
                let es = get_alive_enemies(&state.sim);
                let tm = compute_threat_map(st, &state.sim, &es);
                let omap = build_live_obj_map(inp, &ctx, &state);
                let facts = TurnBoardFacts::build(inp, &ctx, &state, omap);
                enumerate_legal_actions(inp, &ctx, &state, &facts, s, &tm, &mut sc, &mut cand_buf);
                if cand_buf.len() >= 2 {
                    if let Some(pos) = cand_buf.iter().position(|c| {
                        c.dest_x == act.dest_x
                            && c.dest_y == act.dest_y
                            && c.kind == act.kind
                            && c.id == act.id
                            && c.target == act.target
                    }) {
                        let mut feats = Vec::with_capacity(cand_buf.len());
                        for c in &cand_buf {
                            feats.push(extract_action_features(inp, &ctx, &state, &facts, &tm, c));
                        }
                        decisions.push(SelfPlayDecision { feats, chosen_idx: pos });
                    }
                }
            }

            total_unit_turns += 1;
            match act.kind {
                DirectKind::Wait => wait_actions += 1,
                DirectKind::Attack => attack_actions += 1,
                DirectKind::Tactic => cast_actions += 1,
                DirectKind::Item => item_actions += 1,
                _ => wait_actions += 1,
            }
            let ended = apply_player_action_and_events(&mut state, act, inp, &ctx, &mut sc);
            if state.sim.units[s as usize].status == status::FIELD {
                let su = &state.sim.units[s as usize];
                for dir in 0..4usize {
                    if let Some((nx, ny)) = neighbour(st, su.x as usize, su.y as usize, dir) {
                        let ns = state.sim.unit_at(st, nx, ny);
                        if ns != NONE
                            && ns != s
                            && (ns as usize) < PLAYER_SLOTS
                            && state.sim.units[ns as usize].status == status::FIELD
                            && state.sim.officer_of(ns).cls == CLASS_BAND
                        {
                            band_adj_turns += 1;
                            break;
                        }
                    }
                }
            }
            if ended {
                break;
            }
        }

        if init_obj_dist > 1.0 {
            if let Some(omap) = build_live_obj_map(inp, &ctx, &state) {
                if let Some(d_now) = mean_ally_dist(st, &state.sim, &omap) {
                    let p = ((init_obj_dist - d_now) / init_obj_dist).clamp(0.0, 1.0);
                    if p > best_obj_progress {
                        best_obj_progress = p;
                    }
                }
            }
        }

        finish_turn_after_player(&mut state, pre_bhp, inp, &ctx, &mut sc, false);
    }

    let final_exp = total_squad_raw_exp(st, &state.sim, &ctx.tracked_ours);
    let raw_exp_gained = (final_exp - init_exp).max(0) + state.duel_bonus_exp;
    let won = state.won_turn > 0 && state.vip_dead_turn == 0;
    let bonus_exp = if won {
        let alive_ours = get_alive_ours(st, &state.sim).len() as i32;
        if state.won_by_early_exit {
            (inp.exit_bonus_exp as i32) * alive_ours
        } else {
            (inp.combat_bonus_exp as i32) * alive_ours
        }
    } else {
        0
    };
    let total_raw_exp = raw_exp_gained + bonus_exp;

    let mut cur_enemy_hp = 0i32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if state.sim.units[s].status == status::FIELD {
            cur_enemy_hp += state.sim.officer_of(s as u8).hp as i32;
        }
    }
    let enemy_hp_removed_frac = if ctx.init_enemy_hp > 0 {
        ((ctx.init_enemy_hp - cur_enemy_hp) as f32 / ctx.init_enemy_hp as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let exit_progress_frac = if let Some(ref emap) = ctx.escape_map {
        if ctx.escape_reachable
            && ctx.init_escape_dist > 0
            && ctx.leader_slot != NONE
            && state.sim.units[ctx.leader_slot as usize].status == status::FIELD
        {
            let lu = &state.sim.units[ctx.leader_slot as usize];
            let d_now = emap[lu.y as usize * st.width + lu.x as usize] as i32;
            if d_now < u16::MAX as i32 {
                (((ctx.init_escape_dist - d_now) as f32 / ctx.init_escape_dist as f32).clamp(0.0, 1.0))
                    .max(best_obj_progress * 0.5)
            } else {
                best_obj_progress
            }
        } else {
            best_obj_progress
        }
    } else {
        best_obj_progress
    };

    let mut stats = RlEpisodeStats {
        won,
        won_by_exit: state.won_by_early_exit,
        vip_dead: state.vip_dead_turn > 0,
        turns_played: state.depth as u16,
        turn_limit: max_turns as u16,
        raw_exp_gained: total_raw_exp,
        ally_deaths: state.dead_ally_mask.count_ones() as u16,
        wait_actions,
        cast_actions,
        attack_actions,
        item_actions,
        band_adj_turns,
        total_unit_turns,
        enemy_hp_removed_frac,
        exit_progress_frac,
        reward: 0.0,
    };
    stats.reward = compute_episode_reward(
        &stats,
        inp.exit_bonus_exp > inp.combat_bonus_exp && !inp.rout_victory_only,
    );
    (stats, decisions)
}
