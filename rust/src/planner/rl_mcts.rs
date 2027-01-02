//! AlphaZero Pure-RL Multi-Ply PUCT/MCTS Tree Search (`plan_mcts_turn`).
//!
//! ZERO teacher data, ZERO hand-crafted tactic/farming/formation heuristics:
//! - True multi-ply arena-allocated MCTS (`depth = 0..3`) with MuZero Min-Max normalized PUCT.
//! - Root & inner-node branching uses ONLY:
//!   1) `RlPolicyNet` greedy & softmax-temperature proposals,
//!   2) Policy-Guided 1-Turn Coordinate Ascent (with full VIP legal-action visibility),
//!   3) Coherent Parameter-Space Exploration (Plappert et al. 2018: `θ + ε_m` held constant
//!      across multi-turn rollouts so MCTS explores consistent multi-turn strategies).
//! - Non-terminal MCTS leaf evaluations blend exact MAIN.EXE rollout returns with the learned
//!   State Value Network `RlValueNet` (`V_ψ(s) ∈ [-1, +1]`) via `blend_alive_value_eval`,
//!   strictly preserving Z3 Theorem 15 & 16 (`WIN >= +1510 > ALIVE ∈ [-770, +1400] > VIP_DEAD <= -900`).

use crate::engine::ai::AiScratch;
use crate::engine::hex::{neighbour, SimState, StaticData};
use crate::engine::rules::{max_hp, Rng};
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::rl_policy::{
    build_live_obj_map, compute_episode_reward, enumerate_legal_actions, extract_action_features,
    select_rl_action, RlEpisodeStats, RlPolicyNet, TurnBoardFacts,
};
use crate::planner::rl_policy_weights::RL_FEAT_DIM;
use crate::planner::rl_search::{compute_horizon_eval, SelfPlayDecision};
use crate::planner::rl_value::{blend_alive_value_eval, extract_value_features, RlValueNet};
use crate::planner::rl_value_weights::VAL_FEAT_DIM;
use crate::planner::sim::{
    apply_player_action_and_events, finish_turn_after_player, inject_reinforcements, RolloutState,
};

/// Configuration for AlphaZero Multi-Ply PUCT MCTS (`plan_mcts_turn`).
#[derive(Clone, Copy, Debug)]
pub struct MctsConfig {
    /// Number of PUCT simulations per player turn.
    pub num_sims: usize,
    /// Maximum tree expansion depth (e.g., 3 -> branches at Turn 0, Turn 1, Turn 2, Turn 3).
    pub max_tree_depth: u8,
    /// PUCT exploration constant `c_puct`.
    pub c_puct: f64,
    /// Minimum visits on an inner node before expanding its children.
    pub expand_thresh: u32,
    /// Number of top policy actions tested per non-VIP unit in root CA.
    pub ca_top_k: usize,
    /// Number of coherent Parameter-Space Exploration variants at root (`θ + ε_m`).
    pub num_param_variants: usize,
    /// Number of softmax-temperature sampled root candidates.
    pub num_temp_samples: usize,
    /// Rollout depth in turns from a leaf (full remaining turns when `rem_turns <= full_horizon_cap`).
    pub rollout_horizon: usize,
    /// If remaining battle turns <= this threshold, roll out all the way to battle end.
    pub full_horizon_cap: usize,
    /// Blending weight `α ∈ [0, 0.5]` for `RlValueNet` on non-terminal ALIVE MCTS leaves.
    pub value_alpha: f64,
}

impl Default for MctsConfig {
    fn default() -> Self {
        Self {
            num_sims: 32,
            max_tree_depth: 3,
            c_puct: 1.35,
            expand_thresh: 2,
            ca_top_k: 4,
            num_param_variants: 3,
            num_temp_samples: 2,
            rollout_horizon: 10,
            full_horizon_cap: 22,
            value_alpha: 0.35,
        }
    }
}

impl MctsConfig {
    /// Fast interactive WASM & multi-core self-play configuration (~30–60ms/turn).
    pub fn fast() -> Self {
        Self {
            num_sims: 24,
            max_tree_depth: 3,
            c_puct: 1.35,
            expand_thresh: 2,
            ca_top_k: 4,
            num_param_variants: 3,
            num_temp_samples: 1,
            rollout_horizon: 9,
            full_horizon_cap: 20,
            value_alpha: 0.35,
        }
    }
}

/// Recorded state-value training sample from AlphaZero self-play (`ψ(s_t)` + final episode reward).
pub struct SelfPlayValueSample {
    pub feat: [f32; VAL_FEAT_DIM],
    pub target_v: f32, // tanh(final_reward / 2500.0) in [-1, +1]
}

#[inline]
fn splitmix_f32(state: &mut u64) -> f32 {
    *state = state.wrapping_add(0x9e3779b97f4a7c15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
    let u = (((z ^ (z >> 31)) >> 40) as f32) / ((1u64 << 24) as f32);
    u.max(1e-7)
}

#[inline]
fn splitmix_normal(state: &mut u64) -> f32 {
    let u1 = splitmix_f32(state);
    let u2 = splitmix_f32(state);
    (-2.0 * u1.ln()).sqrt() * (2.0 * std::f32::consts::PI * u2).cos()
}

/// Builds a coherent Parameter-Space Exploration variant `θ + ε_m` (Plappert et al. 2018).
/// Pure zero-mean Gaussian perturbation in parameter space held fixed across an entire MCTS branch!
fn make_param_variant(base: &RlPolicyNet, variant_idx: usize, seed: u64) -> RlPolicyNet {
    if variant_idx == 0 {
        return base.clone();
    }
    let mut out = base.clone();
    let mut rng = seed
        .wrapping_mul(0x9e3779b97f4a7c15)
        .wrapping_add((variant_idx as u64).wrapping_mul(0xD1B54A32D192ED03));
    let scale_lin = 0.22f32 + 0.06f32 * ((variant_idx % 3) as f32);
    let scale_w2 = 0.08f32;
    for w in &mut out.w_lin {
        *w = (*w + splitmix_normal(&mut rng) * scale_lin).clamp(-8.0, 8.0);
    }
    for w in &mut out.w2 {
        *w = (*w + splitmix_normal(&mut rng) * scale_w2).clamp(-8.0, 8.0);
    }
    out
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

fn eval_state_with_value(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    state: &RolloutState,
    val_net: &RlValueNet,
    value_alpha: f64,
    init_exp: i32,
    init_enemy_hp: i32,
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
        best_obj_progress
    };

    let exit_hi = inp.exit_bonus_exp > inp.combat_bonus_exp && !inp.rout_victory_only;
    let base_eval = compute_horizon_eval(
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
    );

    if !won && !vip_dead && !timed_out && val_net.trained && value_alpha > 0.0 {
        let vf = extract_value_features(inp, ctx, state, init_exp);
        let v_pred = val_net.forward(&vf);
        blend_alive_value_eval(base_eval, v_pred, value_alpha)
    } else {
        base_eval
    }
}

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

fn stratified_top_actions(scored: &[(f32, DirectAction)], top_k: usize) -> Vec<DirectAction> {
    let mut out = Vec::with_capacity(top_k + 4);
    for &(_, act) in scored.iter().take(top_k) {
        out.push(act);
    }
    let mut seen_kind = [false; 5];
    for act in &out {
        seen_kind[(act.kind as usize).min(4)] = true;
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
    let u = splitmix_f32(rng);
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

fn propose_policy_turn(
    net: &RlPolicyNet,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    state_in: &RolloutState,
    order: &[u8],
    tau: f32,
    rng: &mut u64,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> Vec<DirectAction> {
    let mut state = state_in.clone();
    let mut actions = Vec::with_capacity(order.len());
    let mut live_obj_map = build_live_obj_map(inp, ctx, &state);
    let mut enemy_slots = get_alive_enemies(&state.sim);
    let mut tm = compute_threat_map(&inp.st, &state.sim, &enemy_slots);
    let mut dirty = false;

    for &s in order {
        let u = &state.sim.units[s as usize];
        if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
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

/// Steps a state forward by ONE exact player turn (`actions`) + ONE exact enemy phase at `turn_offset`.
fn step_one_turn(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    parent_state: &RolloutState,
    turn_offset: usize,
    actions: &[DirectAction],
    seed: u32,
    init_obj_dist: f32,
    prev_obj_prog: f32,
    sc: &mut AiScratch,
) -> (RolloutState, f32, bool) {
    let mut state = parent_state.clone();
    state.sim.rng = Rng::new(seed);
    state.depth = (turn_offset + 1) as u8;
    let sim_turn_1 = (inp.turn as usize) + 1 + turn_offset;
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
    let mut best_prog = prev_obj_prog;
    if init_obj_dist > 1.0 {
        if let Some(omap) = build_live_obj_map(inp, ctx, &state) {
            if let Some(d_now) = mean_ally_dist(&inp.st, &state.sim, &omap) {
                let p = ((init_obj_dist - d_now) / init_obj_dist).clamp(0.0, 1.0);
                if p > best_prog {
                    best_prog = p;
                }
            }
        }
    }
    finish_turn_after_player(&mut state, pre_bhp, inp, ctx, sc, false);
    let timed_out = state.won_turn == 0
        && state.vip_dead_turn == 0
        && ((inp.turn as usize) + turn_offset + 1) >= (inp.turn_limit as usize);
    (state, best_prog, timed_out)
}

/// Pure-RL Policy-Guided 1-Turn Coordinate Ascent (`vip_only = true` for fast inner MCTS nodes!).
fn policy_guided_ca_at_node(
    net: &RlPolicyNet,
    val_net: &RlValueNet,
    value_alpha: f64,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    node_state: &RolloutState,
    turn_offset: usize,
    order: &[u8],
    top_k: usize,
    vip_only: bool,
    seed: u32,
    init_exp: i32,
    init_enemy_hp: i32,
    init_obj_dist: f32,
    prev_obj_prog: f32,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> Vec<DirectAction> {
    let mut prefix_state = node_state.clone();
    prefix_state.sim.rng = Rng::new(seed);
    prefix_state.depth = (turn_offset + 1) as u8;
    let sim_turn_1 = (inp.turn as usize) + 1 + turn_offset;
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

        let is_v = ctx.is_vip(s);
        if vip_only && !is_v {
            let act = scored[0].1;
            chosen.push(act);
            if apply_player_action_and_events(&mut prefix_state, &act, inp, ctx, sc) {
                break;
            }
            live_obj_map = build_live_obj_map(inp, ctx, &prefix_state);
            continue;
        }

        let options = if is_v {
            let cap = if vip_only { 14 } else { 22 };
            let mut v_opts = stratified_top_actions(&scored, top_k.max(10));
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
                    if v_opts.len() >= cap {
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
            let mut obj_prog = prev_obj_prog;
            if init_obj_dist > 1.0 {
                if let Some(omap_t) = build_live_obj_map(inp, ctx, &trial) {
                    if let Some(d_now) = mean_ally_dist(&inp.st, &trial.sim, &omap_t) {
                        let p = ((init_obj_dist - d_now) / init_obj_dist).clamp(0.0, 1.0);
                        if p > obj_prog {
                            obj_prog = p;
                        }
                    }
                }
            }
            finish_turn_after_player(&mut trial, pre_bhp, inp, ctx, sc, false);
            let timed_out = trial.won_turn == 0
                && trial.vip_dead_turn == 0
                && ((inp.turn as usize) + turn_offset + 1) >= (inp.turn_limit as usize);
            let sc_val = eval_state_with_value(
                inp,
                ctx,
                &trial,
                val_net,
                value_alpha * 0.5, // lighter value blend at 1-turn CA screening
                init_exp,
                init_enemy_hp,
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

/// Continues an exact MAIN.EXE rollout from a leaf MCTS node at `start_offset` for `rem_steps` turns
/// under `rollout_net`, evaluating terminal outcomes or Value-Net-blended ALIVE leaves.
fn rollout_from_leaf(
    rollout_net: &RlPolicyNet,
    val_net: &RlValueNet,
    value_alpha: f64,
    inp: &PlannerInput,
    ctx: &BattleCtx,
    leaf_state: &RolloutState,
    start_offset: usize,
    rem_steps: usize,
    seed: u32,
    init_exp: i32,
    init_enemy_hp: i32,
    init_obj_dist: f32,
    start_obj_prog: f32,
    sc: &mut AiScratch,
    cand_buf: &mut Vec<DirectAction>,
) -> (f64, bool, i32) {
    let st = &inp.st;
    let mut state = leaf_state.clone();
    state.sim.rng = Rng::new(seed);
    let mut best_obj_progress = start_obj_prog;
    let max_total = inp.turn_limit.saturating_sub(inp.turn).max(1) as usize;
    let end_offset = (start_offset + rem_steps).min(max_total);

    for t in start_offset..end_offset {
        if state.won_turn > 0 || state.vip_dead_turn > 0 {
            break;
        }
        state.depth = (t + 1) as u8;
        let sim_turn_1 = (inp.turn as usize) + 1 + t;
        for rein in &inp.turn_reinforcements {
            if (rein.turn as usize) == sim_turn_1 {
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

        let enemy_slots = get_alive_enemies(&state.sim);
        let mut tm = compute_threat_map(st, &state.sim, &enemy_slots);
        let mut live_obj_map = build_live_obj_map(inp, ctx, &state);
        let actable = get_actable_ours(st, &state.sim);
        let mut enemies_changed = false;

        for s in actable {
            let u = &state.sim.units[s as usize];
            if u.status != status::FIELD || (u.flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0 {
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
            let (chosen, omap) = select_rl_action(rollout_net, inp, ctx, &state, live_obj_map, s, &tm, sc, cand_buf);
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
    let score = eval_state_with_value(
        inp,
        ctx,
        &state,
        val_net,
        value_alpha,
        init_exp,
        init_enemy_hp,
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

struct MctsNode {
    state: RolloutState,
    actions: Vec<DirectAction>,
    parent: usize,
    children: Vec<usize>,
    depth: u8,
    prior: f64,
    visits: u32,
    value_sum: f64,
    max_value: f64,
    bellman_q: f64,
    wins: u32,
    exp_sum: i64,
    terminal: bool,
    terminal_value: f64,
    terminal_won: bool,
    terminal_exp: i32,
    policy_variant: usize,
    obj_progress: f32,
}

impl MctsNode {
    #[inline]
    fn q_blend(&self) -> f64 {
        if self.visits == 0 {
            return 0.0;
        }
        self.bellman_q
    }
}

/// Plans ONE player turn using True Multi-Ply PUCT/MCTS + Value Network (`RlValueNet`) + Parameter-Space Exploration.
pub fn plan_mcts_turn(
    net: &RlPolicyNet,
    val_net: &RlValueNet,
    inp: &PlannerInput,
    cfg: MctsConfig,
) -> PlannerOutput {
    let ctx = build_battle_ctx(inp);
    let st = &inp.st;
    let root_state = RolloutState::from_root(inp.sim.clone(), &ctx);
    let mut sc = AiScratch::new(st.width * st.height);
    let mut cand_buf = Vec::with_capacity(96);

    let actable = get_actable_ours(st, &root_state.sim);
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

    let mut vip_first = actable.clone();
    vip_first.sort_by_key(|&s| if ctx.is_vip(s) { 0u8 } else { 1u8 });

    let init_exp = total_squad_raw_exp(st, &root_state.sim, &ctx.tracked_ours);
    let mut init_enemy_hp = 0i32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        if root_state.sim.units[s].status == status::FIELD {
            init_enemy_hp += root_state.sim.officer_of(s as u8).hp as i32;
        }
    }
    let init_obj_dist = build_live_obj_map(inp, &ctx, &root_state)
        .as_ref()
        .and_then(|m| mean_ally_dist(st, &root_state.sim, m))
        .unwrap_or(0.0);

    let base_seed = root_state.sim.rng.seed ^ ((inp.turn as u32).wrapping_mul(2654435761)) ^ 0xA5A5_1599;
    let mut rng_state = (base_seed as u64).wrapping_mul(0x9e3779b97f4a7c15) ^ 0xD1B54A32D192ED03;

    // Pre-build coherent Parameter-Space Exploration networks (variant 0 = base net, 1..=V = θ + ε_m)
    let mut variants: Vec<RlPolicyNet> = Vec::with_capacity(cfg.num_param_variants + 1);
    variants.push(net.clone());
    for vi in 1..=cfg.num_param_variants {
        variants.push(make_param_variant(net, vi, base_seed as u64));
    }

    let rem_turns = inp.turn_limit.saturating_sub(inp.turn).max(1) as usize;
    let target_horizon = if rem_turns <= cfg.full_horizon_cap {
        rem_turns
    } else {
        cfg.rollout_horizon.min(rem_turns)
    };

    // Arena-allocated MCTS tree (node 0 = root)
    let mut nodes: Vec<MctsNode> = Vec::with_capacity(64);
    nodes.push(MctsNode {
        state: root_state.clone(),
        actions: Vec::new(),
        parent: usize::MAX,
        children: Vec::new(),
        depth: 0,
        prior: 1.0,
        visits: 0,
        value_sum: 0.0,
        max_value: f64::NEG_INFINITY,
        bellman_q: 0.0,
        wins: 0,
        exp_sum: 0,
        terminal: false,
        terminal_value: 0.0,
        terminal_won: false,
        terminal_exp: 0,
        policy_variant: 0,
        obj_progress: 0.0,
    });

    // Helper: expand a node with distinct candidate turn actions & assign softmax priors from 1-turn eval
    let add_children = |nodes: &mut Vec<MctsNode>,
                            parent_idx: usize,
                            cands: Vec<(Vec<DirectAction>, usize)>,
                            sc: &mut AiScratch| {
        let p_depth = nodes[parent_idx].depth;
        let p_state = nodes[parent_idx].state.clone();
        let p_prog = nodes[parent_idx].obj_progress;
        let turn_off = p_depth as usize;
        let step_seed = base_seed.wrapping_add((turn_off as u32).wrapping_mul(7919));

        let mut staged: Vec<(Vec<DirectAction>, usize, RolloutState, f32, bool, f64)> = Vec::new();
        for (acts, v_idx) in cands {
            // Skip duplicate action lists under same parent
            let dup = nodes[parent_idx]
                .children
                .iter()
                .any(|&ci| actions_equal(&nodes[ci].actions, &acts))
                || staged.iter().any(|(a, _, _, _, _, _)| actions_equal(a, &acts));
            if dup {
                continue;
            }
            let (next_st, next_prog, timed_out) =
                step_one_turn(inp, &ctx, &p_state, turn_off, &acts, step_seed, init_obj_dist, p_prog, sc);
            let s1 = eval_state_with_value(
                inp,
                &ctx,
                &next_st,
                val_net,
                cfg.value_alpha,
                init_exp,
                init_enemy_hp,
                next_prog,
                timed_out,
            );
            let is_term = next_st.won_turn > 0 || next_st.vip_dead_turn > 0 || timed_out;
            staged.push((acts, v_idx, next_st, next_prog, is_term, s1));
        }
        if staged.is_empty() {
            return;
        }
        // Sort by 1-turn pure eval so highest-prior children are visited first
        staged.sort_by(|a, b| b.5.partial_cmp(&a.5).unwrap_or(std::cmp::Ordering::Equal));
        let max_s = staged[0].5;
        let mut p_raw: Vec<f64> = Vec::with_capacity(staged.len());
        let mut p_sum = 0.0f64;
        for &(_, _, _, _, _, s1) in &staged {
            let w = ((s1 - max_s) / 450.0).clamp(-10.0, 0.0).exp();
            p_raw.push(w);
            p_sum += w;
        }
        for (idx_s, (acts, v_idx, next_st, next_prog, is_term, s1)) in staged.into_iter().enumerate() {
            let prior = (p_raw[idx_s] / p_sum.max(1e-9)).clamp(0.03, 0.90);
            let term_won = next_st.won_turn > 0 && next_st.vip_dead_turn == 0;
            let term_exp = (total_squad_raw_exp(st, &next_st.sim, &ctx.tracked_ours) - init_exp).max(0)
                + next_st.duel_bonus_exp;
            let child_idx = nodes.len();
            nodes.push(MctsNode {
                state: next_st,
                actions: acts,
                parent: parent_idx,
                children: Vec::new(),
                depth: p_depth + 1,
                prior,
                visits: 0,
                value_sum: 0.0,
                max_value: f64::NEG_INFINITY,
                bellman_q: 0.0,
                wins: 0,
                exp_sum: 0,
                terminal: is_term,
                terminal_value: s1,
                terminal_won: term_won,
                terminal_exp: term_exp,
                policy_variant: v_idx,
                obj_progress: next_prog,
            });
            nodes[parent_idx].children.push(child_idx);
        }
    };

    // 1) Root Expansion (depth 0 -> depth 1): pure RL proposals + CA + coherent parameter-space variants
    let mut root_cands: Vec<(Vec<DirectAction>, usize)> = Vec::with_capacity(12);
    // Greedy base policy
    root_cands.push((
        propose_policy_turn(&variants[0], inp, &ctx, &root_state, &actable, 0.0, &mut rng_state, &mut sc, &mut cand_buf),
        0,
    ));
    // Policy-Guided 1-Turn CA (VIP-first, full VIP action space)
    root_cands.push((
        policy_guided_ca_at_node(
            &variants[0],
            val_net,
            cfg.value_alpha,
            inp,
            &ctx,
            &root_state,
            0,
            &vip_first,
            cfg.ca_top_k,
            false,
            base_seed,
            init_exp,
            init_enemy_hp,
            init_obj_dist,
            0.0,
            &mut sc,
            &mut cand_buf,
        ),
        0,
    ));
    if vip_first != actable {
        root_cands.push((
            policy_guided_ca_at_node(
                &variants[0],
                val_net,
                cfg.value_alpha,
                inp,
                &ctx,
                &root_state,
                0,
                &actable,
                cfg.ca_top_k.min(3),
                false,
                base_seed,
                init_exp,
                init_enemy_hp,
                init_obj_dist,
                0.0,
                &mut sc,
                &mut cand_buf,
            ),
            0,
        ));
    }
    // Coherent Parameter-Space Exploration branches (each variant stays consistent through its rollout!)
    for vi in 1..variants.len() {
        let ord = if vi % 2 == 1 { &vip_first } else { &actable };
        root_cands.push((
            propose_policy_turn(&variants[vi], inp, &ctx, &root_state, ord, 0.0, &mut rng_state, &mut sc, &mut cand_buf),
            vi,
        ));
    }
    // Softmax-temperature sampled proposals
    let temps = [0.55f32, 0.95, 1.35];
    for ti in 0..cfg.num_temp_samples {
        let tau = temps[ti % temps.len()];
        let ord = if ti % 2 == 0 { &vip_first } else { &actable };
        root_cands.push((
            propose_policy_turn(&variants[0], inp, &ctx, &root_state, ord, tau, &mut rng_state, &mut sc, &mut cand_buf),
            0,
        ));
    }
    add_children(&mut nodes, 0, root_cands, &mut sc);

    if nodes[0].children.is_empty() {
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

    // Track Min-Max Q bounds across tree for MuZero-style scale-invariant PUCT normalization
    let mut tree_min_q = f64::INFINITY;
    let mut tree_max_q = f64::NEG_INFINITY;
    let mut sims_run = 0u32;

    // Helper closure for running N MCTS PUCT simulations
    let run_sims = |n_sims: usize,
                    nodes: &mut Vec<MctsNode>,
                    tree_min_q: &mut f64,
                    tree_max_q: &mut f64,
                    sims_run: &mut u32,
                    rng_state: &mut u64,
                    sc: &mut AiScratch,
                    cand_buf: &mut Vec<DirectAction>| {
        for sim_i in 0..n_sims {
            // 1) PUCT Selection from root down to an unexpanded or terminal leaf
            let mut cur = 0usize;
            while !nodes[cur].children.is_empty() && !nodes[cur].terminal {
                let p_visits = (nodes[cur].visits as f64 + 1.0).sqrt();
                let mut best_child = nodes[cur].children[0];
                let mut best_puct = f64::NEG_INFINITY;
                let span = (*tree_max_q - *tree_min_q).max(100.0);

                for &ci in &nodes[cur].children {
                    let c = &nodes[ci];
                    if c.visits == 0 {
                        best_child = ci;
                        break;
                    }
                    let q_norm = ((c.q_blend() - *tree_min_q) / span).clamp(0.0, 1.0);
                    let u = cfg.c_puct * c.prior * p_visits / (1.0 + c.visits as f64);
                    let puct = q_norm + u;
                    if puct > best_puct {
                        best_puct = puct;
                        best_child = ci;
                    }
                }
                cur = best_child;
            }

            // 2) Multi-Ply Expansion at depth 1..max_tree_depth (Turn 1, Turn 2, Turn 3 branching!)
            if !nodes[cur].terminal
                && nodes[cur].depth < cfg.max_tree_depth
                && nodes[cur].visits >= cfg.expand_thresh
                && (nodes[cur].depth as usize) < rem_turns
            {
                let cur_state = nodes[cur].state.clone();
                let cur_depth = nodes[cur].depth as usize;
                let cur_var = nodes[cur].policy_variant;
                let cur_prog = nodes[cur].obj_progress;
                let inner_act = get_actable_ours(st, &cur_state.sim);
                if !inner_act.is_empty() {
                    let mut inner_vip = inner_act.clone();
                    inner_vip.sort_by_key(|&s| if ctx.is_vip(s) { 0u8 } else { 1u8 });
                    let mut inner_cands: Vec<(Vec<DirectAction>, usize)> = Vec::with_capacity(4);
                    // Child 0: Branch's coherent policy variant
                    inner_cands.push((
                        propose_policy_turn(&variants[cur_var], inp, &ctx, &cur_state, &inner_act, 0.0, rng_state, sc, cand_buf),
                        cur_var,
                    ));
                    // Child 1: Fast VIP-only 1-Turn CA (discovers Turn 1..3 VIP escape/survival corridors!)
                    let step_s = base_seed.wrapping_add((cur_depth as u32).wrapping_mul(7919));
                    inner_cands.push((
                        policy_guided_ca_at_node(
                            &variants[0],
                            val_net,
                            cfg.value_alpha,
                            inp,
                            &ctx,
                            &cur_state,
                            cur_depth,
                            &inner_vip,
                            3,
                            true,
                            step_s,
                            init_exp,
                            init_enemy_hp,
                            init_obj_dist,
                            cur_prog,
                            sc,
                            cand_buf,
                        ),
                        0,
                    ));
                    // Child 2: Alternative coherent parameter variant
                    let alt_v = (cur_var + 1) % variants.len();
                    inner_cands.push((
                        propose_policy_turn(&variants[alt_v], inp, &ctx, &cur_state, &inner_vip, 0.0, rng_state, sc, cand_buf),
                        alt_v,
                    ));
                    // Child 3: Softmax-sampled exploration turn
                    inner_cands.push((
                        propose_policy_turn(&variants[0], inp, &ctx, &cur_state, &inner_vip, 0.85, rng_state, sc, cand_buf),
                        0,
                    ));
                    add_children(nodes, cur, inner_cands, sc);
                    if !nodes[cur].children.is_empty() {
                        cur = nodes[cur].children[0];
                    }
                }
            }

            // 3) Leaf Evaluation (Terminal OR Coherent Multi-Turn Rollout + Value Network)
            let (val, won, exp_d) = if nodes[cur].terminal {
                (nodes[cur].terminal_value, nodes[cur].terminal_won, nodes[cur].terminal_exp)
            } else {
                let d_cur = nodes[cur].depth as usize;
                let rem_h = target_horizon.saturating_sub(d_cur);
                let v_idx = nodes[cur].policy_variant;
                let rseed = base_seed
                    .wrapping_add((*sims_run).wrapping_mul(0x9e3779b9))
                    .wrapping_add((sim_i as u32).wrapping_mul(31337));
                rollout_from_leaf(
                    &variants[v_idx],
                    val_net,
                    cfg.value_alpha,
                    inp,
                    &ctx,
                    &nodes[cur].state,
                    d_cur,
                    rem_h,
                    rseed,
                    init_exp,
                    init_enemy_hp,
                    init_obj_dist,
                    nodes[cur].obj_progress,
                    sc,
                    cand_buf,
                )
            };
            *sims_run += 1;

            if val < *tree_min_q {
                *tree_min_q = val;
            }
            if val > *tree_max_q {
                *tree_max_q = val;
            }

            // 4) Visit-Guarded Bellman Backup from leaf to root:
            //    Leaves average across stochastic RNG seeds; internal nodes blend 0.50 * best_verified_child
            //    (visits >= 2) + 0.50 * mean so proven depth-2/3 lines propagate without 1-visit lucky noise!
            let mut back = cur;
            while back != usize::MAX {
                let mut best_child_q = f64::NEG_INFINITY;
                for &ci in &nodes[back].children {
                    if nodes[ci].visits >= 2 && nodes[ci].bellman_q > best_child_q {
                        best_child_q = nodes[ci].bellman_q;
                    }
                }
                let n = &mut nodes[back];
                n.visits += 1;
                n.value_sum += val;
                if val > n.max_value {
                    n.max_value = val;
                }
                if won {
                    n.wins += 1;
                }
                n.exp_sum += exp_d as i64;
                let mean = n.value_sum / (n.visits as f64);
                n.bellman_q = if best_child_q.is_finite() {
                    0.50 * best_child_q + 0.50 * mean
                } else {
                    0.85 * mean + 0.15 * n.max_value
                };
                back = n.parent;
            }
        }
    };

    // Run primary PUCT MCTS simulations
    run_sims(
        cfg.num_sims,
        &mut nodes,
        &mut tree_min_q,
        &mut tree_max_q,
        &mut sims_run,
        &mut rng_state,
        &mut sc,
        &mut cand_buf,
    );

    // Pick best root child using Bellman-Max MCTS value (visit-robust: prefers visits >= 2 when available)
    let pick_best_root = |nodes: &[MctsNode]| -> usize {
        let has_multi = nodes[0].children.iter().any(|&ci| nodes[ci].visits >= 2);
        let mut best_ci = nodes[0].children[0];
        let mut best_sc = f64::NEG_INFINITY;
        for &ci in &nodes[0].children {
            let c = &nodes[ci];
            if c.visits == 0 || (has_multi && c.visits < 2) {
                continue;
            }
            let sc_v = c.bellman_q;
            if sc_v > best_sc {
                best_sc = sc_v;
                best_ci = ci;
            }
        }
        best_ci
    };

    let mut best_ci = pick_best_root(&nodes);

    // 2) Pure Crisis Deepening at MCTS Root: if all lines suffer VIP loss or timeout, directly expand
    //    VIP's distinct legal moves at root + run 12 extra PUCT simulations so MCTS searches multi-turn escapes!
    if nodes[best_ci].wins == 0 && nodes[best_ci].q_blend() < -150.0 {
        let mut crisis_cands: Vec<(Vec<DirectAction>, usize)> = Vec::with_capacity(10);
        if let Some(&vip_s) = vip_first.first() {
            if ctx.is_vip(vip_s) {
                let es = get_alive_enemies(&root_state.sim);
                let tm_r = compute_threat_map(st, &root_state.sim, &es);
                let omap_r = build_live_obj_map(inp, &ctx, &root_state);
                let (v_scored, _) =
                    score_unit_actions(net, inp, &ctx, &root_state, omap_r, vip_s, &tm_r, &mut sc, &mut cand_buf);
                let mut v_branch: Vec<DirectAction> = Vec::with_capacity(8);
                for &(_, act) in &v_scored {
                    if matches!(act.kind, DirectKind::Wait | DirectKind::Item)
                        && !v_branch.iter().any(|x| x.dest_x == act.dest_x && x.dest_y == act.dest_y && x.kind == act.kind)
                    {
                        v_branch.push(act);
                        if v_branch.len() >= 8 {
                            break;
                        }
                    }
                }
                let rest_ord: Vec<u8> = vip_first.iter().copied().filter(|&x| x != vip_s).collect();
                let mut tmp_buf = Vec::with_capacity(64);
                for (bi, v_act) in v_branch.into_iter().enumerate() {
                    let mut st_v = root_state.clone();
                    let mut seq = Vec::with_capacity(vip_first.len());
                    seq.push(v_act);
                    if !apply_player_action_and_events(&mut st_v, &v_act, inp, &ctx, &mut sc) {
                        let tail = propose_policy_turn(
                            &variants[bi % variants.len()],
                            inp,
                            &ctx,
                            &st_v,
                            &rest_ord,
                            0.0,
                            &mut rng_state,
                            &mut sc,
                            &mut tmp_buf,
                        );
                        seq.extend(tail);
                    }
                    crisis_cands.push((seq, bi % variants.len()));
                }
            }
        }
        add_children(&mut nodes, 0, crisis_cands, &mut sc);
        run_sims(
            12,
            &mut nodes,
            &mut tree_min_q,
            &mut tree_max_q,
            &mut sims_run,
            &mut rng_state,
            &mut sc,
            &mut cand_buf,
        );
        best_ci = pick_best_root(&nodes);
    }

    let best_node = &nodes[best_ci];
    let win_rate_pct = if best_node.visits > 0 {
        ((best_node.wins * 100) / best_node.visits).min(100) as u8
    } else {
        0
    };
    let expected_exp = if best_node.visits > 0 {
        (best_node.exp_sum / best_node.visits as i64) as i32
    } else {
        0
    };

    PlannerOutput {
        actions: nodes[best_ci].actions.clone(),
        phase: if win_rate_pct > 0 { PhaseKind::Finish } else { PhaseKind::Combat },
        macro_dir: MacroDirective::Combat,
        style: PolicyStyle::Assault,
        sandbag_slot: NONE,
        expected_exp,
        win_rate_pct,
        sims_run,
    }
}

/// Runs ONE COMPLETE BATTLE EPISODE under AlphaZero Multi-Ply MCTS (`plan_mcts_turn`),
/// optionally collecting BOTH policy decisions AND state-value training tuples!
pub fn run_mcts_episode(
    net: &RlPolicyNet,
    val_net: &RlValueNet,
    inp: &PlannerInput,
    seed: u32,
    cfg: MctsConfig,
    record_data: bool,
) -> (RlEpisodeStats, Vec<SelfPlayDecision>, Vec<SelfPlayValueSample>) {
    let ctx = build_battle_ctx(inp);
    let st = &inp.st;
    let mut state = RolloutState::from_root(inp.sim.clone(), &ctx);
    state.sim.rng = Rng::new(seed);
    let mut sc = AiScratch::new(st.width * st.height);
    let mut cand_buf = Vec::with_capacity(96);
    let mut spawned = [false; 64];
    let mut decisions = Vec::new();
    let mut state_feats: Vec<[f32; VAL_FEAT_DIM]> = Vec::new();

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

        if record_data {
            state_feats.push(extract_value_features(inp, &ctx, &state, init_exp));
        }

        let pre_bhp = if ctx.boss_slot != NONE && state.sim.units[ctx.boss_slot as usize].status == status::FIELD {
            state.sim.officer_of(ctx.boss_slot).hp as i32
        } else {
            0
        };

        let mut turn_inp = inp.clone();
        turn_inp.turn = (inp.turn as usize + t) as u16;
        turn_inp.sim = state.sim.clone();
        let plan = plan_mcts_turn(net, val_net, &turn_inp, cfg);

        for act in &plan.actions {
            let s = act.slot;
            if state.sim.units[s as usize].status != status::FIELD
                || (state.sim.units[s as usize].flags & (unit_flag::ACTED | unit_flag::CONFUSED)) != 0
            {
                continue;
            }
            if record_data {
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
                        let mut feats: Vec<[f32; RL_FEAT_DIM]> = Vec::with_capacity(cand_buf.len());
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

    // Label every turn's state feature with the normalized discounted battle outcome `tanh(reward / 2500.0)`
    let target_v = ((stats.reward / 2500.0) as f32).clamp(-10.0, 10.0).tanh();
    let val_samples: Vec<SelfPlayValueSample> = state_feats
        .into_iter()
        .map(|feat| SelfPlayValueSample { feat, target_v })
        .collect();

    (stats, decisions, val_samples)
}
