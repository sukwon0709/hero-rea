//! AlphaZero Pure-RL State Value Network (`32 -> 24 tanh -> 1 + linear skip`, 841 params).
//!
//! ZERO teacher data, ZERO hand-crafted strategy rules:
//! - Extracts 32 purely objective board-state physics features `ψ(s)`.
//! - Predicts bounded battle outcome value `V_ψ(s) = tanh(raw) ∈ [-1.0, +1.0]` trained via
//!   analytical MSE backpropagation purely on AlphaZero MCTS self-play battle outcomes.
//! - Provides `compute_mcts_leaf_eval` blending rollout return & `V_ψ(s)` strictly within
//!   `[-770, +1400]` for ALIVE states, mathematically preserving Z3 Theorem 15 & 16
//!   (`WIN >= +1510 > ALIVE_MCTS_LEAF in [-770, +1400] > VIP_DEAD <= -900`).

use crate::engine::ai::on_recovery_terrain_sim;
use crate::engine::hex::neighbour;
use crate::engine::rules::{max_hp, max_mp};
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::rl_policy::build_live_obj_map;
use crate::planner::rl_value_weights::{self, VAL_FEAT_DIM, VAL_H1_DIM, VAL_PARAM_COUNT};
use crate::planner::sim::RolloutState;

/// Residual State Value Network (`tanh(w_lin · x + W2 · tanh(W1 · x + b1) + b2) ∈ [-1, 1]`).
#[derive(Clone, Debug)]
pub struct RlValueNet {
    pub trained: bool,
    pub w1: [f32; VAL_FEAT_DIM * VAL_H1_DIM],
    pub b1: [f32; VAL_H1_DIM],
    pub w2: [f32; VAL_H1_DIM],
    pub b2: f32,
    pub w_lin: [f32; VAL_FEAT_DIM],
}

impl RlValueNet {
    pub fn from_compiled_weights() -> Self {
        Self {
            trained: rl_value_weights::TRAINED,
            w1: rl_value_weights::W1,
            b1: rl_value_weights::B1,
            w2: rl_value_weights::W2,
            b2: rl_value_weights::B2,
            w_lin: rl_value_weights::W_LIN,
        }
    }

    pub fn from_flat(params: &[f32], trained: bool) -> Self {
        let mut w1 = [0.0f32; VAL_FEAT_DIM * VAL_H1_DIM];
        let mut b1 = [0.0f32; VAL_H1_DIM];
        let mut w2 = [0.0f32; VAL_H1_DIM];
        let mut w_lin = [0.0f32; VAL_FEAT_DIM];
        let mut off = 0usize;
        let n_w1 = VAL_FEAT_DIM * VAL_H1_DIM;
        w1.copy_from_slice(&params[off..off + n_w1]);
        off += n_w1;
        b1.copy_from_slice(&params[off..off + VAL_H1_DIM]);
        off += VAL_H1_DIM;
        w2.copy_from_slice(&params[off..off + VAL_H1_DIM]);
        off += VAL_H1_DIM;
        let b2 = params[off];
        off += 1;
        w_lin.copy_from_slice(&params[off..off + VAL_FEAT_DIM]);
        Self { trained, w1, b1, w2, b2, w_lin }
    }

    pub fn to_flat(&self) -> Vec<f32> {
        let mut out = Vec::with_capacity(VAL_PARAM_COUNT);
        out.extend_from_slice(&self.w1);
        out.extend_from_slice(&self.b1);
        out.extend_from_slice(&self.w2);
        out.push(self.b2);
        out.extend_from_slice(&self.w_lin);
        out
    }

    /// Finite, panic-free forward pass returning a strictly bounded value in `[-1.0, +1.0]`.
    #[inline]
    pub fn forward(&self, feat: &[f32; VAL_FEAT_DIM]) -> f32 {
        let mut out = if self.b2.is_finite() { self.b2 } else { 0.0 };
        for i in 0..VAL_FEAT_DIM {
            let x = feat[i];
            let wl = self.w_lin[i];
            if x.is_finite() && wl.is_finite() {
                out += wl * x;
            }
        }
        for h in 0..VAL_H1_DIM {
            let mut sum = self.b1[h];
            let base = h * VAL_FEAT_DIM;
            for i in 0..VAL_FEAT_DIM {
                let x = feat[i];
                let w = self.w1[base + i];
                if x.is_finite() && w.is_finite() {
                    sum += w * x;
                }
            }
            let act = if sum.is_finite() { sum.clamp(-12.0, 12.0).tanh() } else { 0.0 };
            let w2 = self.w2[h];
            if w2.is_finite() {
                out += w2 * act;
            }
        }
        if out.is_finite() {
            out.clamp(-12.0, 12.0).tanh()
        } else {
            0.0
        }
    }
}

/// Blends an in-progress ALIVE physics evaluation `physics_alive ∈ [-770, +1400]` with the learned
/// Value Network prediction `val_pred ∈ [-1.0, +1.0]`.
///
/// Mathematically proven by Z3 Theorem 16 & Kani Proof #11:
///   For ALL `physics_alive ∈ [-770, +1400]`, ALL `val_pred ∈ [-1, +1]` (or even NaN/Inf!),
///   and ALL `alpha ∈ [0, 0.5]`:
///   - Output is ALWAYS finite and strictly in `[-770.0, +1400.0]`.
///   - Therefore ANY terminal WIN (`>= +1510`) STRICTLY dominates ANY Value-blended MCTS leaf,
///     and ANY Value-blended MCTS leaf STRICTLY dominates ANY VIP-dead loss (`<= -900`)!
#[inline]
pub fn blend_alive_value_eval(physics_alive: f64, val_pred: f32, alpha: f64) -> f64 {
    let p_clamped = if physics_alive.is_finite() {
        physics_alive.clamp(-770.0, 1400.0)
    } else {
        0.0
    };
    let a = if alpha.is_finite() { alpha.clamp(0.0, 0.5) } else { 0.0 };
    if a <= 0.0 {
        return p_clamped;
    }
    let v = if val_pred.is_finite() {
        (val_pred as f64).clamp(-1.0, 1.0)
    } else {
        0.0
    };
    // Maps [-1, +1] -> [-600, +1300], safely strictly inside [-770, +1400]
    let v_scaled = 350.0 + 950.0 * v;
    ((1.0 - a) * p_clamped + a * v_scaled).clamp(-770.0, 1400.0)
}

/// Extracts the 32-dim purely objective board-state feature vector `ψ(s)` for `RlValueNet`.
pub fn extract_value_features(
    inp: &PlannerInput,
    ctx: &BattleCtx,
    state: &RolloutState,
    init_exp: i32,
) -> [f32; VAL_FEAT_DIM] {
    let mut f = [0.0f32; VAL_FEAT_DIM];
    let st = &inp.st;
    let sim = &state.sim;
    let enemy_slots = get_alive_enemies(sim);
    let tm = compute_threat_map(st, sim, &enemy_slots);
    let omap = build_live_obj_map(inp, ctx, state);

    let mut alive_allies = 0u32;
    let mut hp_frac_sum = 0.0f32;
    let mut min_hp_frac = 1.0f32;
    let mut vip_hp_frac = 1.0f32;
    let mut vip_thr_ratio = 0.0f32;
    let mut lethal_allies = 0u32;
    let mut mp_frac_sum = 0.0f32;
    let mut mp_casters = 0u32;
    let mut band_cnt = 0u32;
    let mut band_adj_casters = 0u32;
    let mut rec_allies = 0u32;
    let mut conf_allies = 0u32;
    let mut ally_lv_sum = 0.0f32;
    let mut tdef_sum = 0.0f32;
    let mut obj_dist_sum = 0.0f32;
    let mut obj_dist_cnt = 0u32;
    let mut cur_exp = 0i32;

    for s in 0..PLAYER_SLOTS {
        if st.is_controllable(s as u8) {
            let oid = sim.units[s].officer as usize;
            if oid < sim.officers.len() {
                let o = &sim.officers[oid];
                cur_exp += (o.level as i32) * 100 + (o.exp as i32);
            }
        }
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        alive_allies += 1;
        let ux = u.x as usize;
        let uy = u.y as usize;
        let o = sim.officer_of(s as u8);
        let mh = max_hp(o).max(1) as f32;
        let hpf = (o.hp as f32 / mh).clamp(0.0, 1.0);
        hp_frac_sum += hpf;
        if hpf < min_hp_frac {
            min_hp_frac = hpf;
        }
        let (thr, _, _) = estimate_cell_damage(st, sim, &tm, s as u8, ux, uy, NONE);
        let tr = (thr as f32 / (o.hp.max(1) as f32)).clamp(0.0, 2.0) * 0.5;
        if thr >= o.hp as i32 {
            lethal_allies += 1;
        }
        if ctx.is_vip(s as u8) {
            vip_hp_frac = vip_hp_frac.min(hpf);
            vip_thr_ratio = vip_thr_ratio.max(tr);
        }
        let mmp = max_mp(o);
        if mmp > 0 {
            mp_casters += 1;
            mp_frac_sum += (u.mp as f32 / mmp as f32).clamp(0.0, 1.0);
            // Check adjacency to Band unit
            for dir in 0..4usize {
                if let Some((nx, ny)) = neighbour(st, ux, uy, dir) {
                    let ns = sim.unit_at(st, nx, ny);
                    if ns != NONE
                        && (ns as usize) < PLAYER_SLOTS
                        && ns != s as u8
                        && sim.units[ns as usize].status == status::FIELD
                        && sim.officer_of(ns).cls == CLASS_BAND
                    {
                        band_adj_casters += 1;
                        break;
                    }
                }
            }
        }
        if o.cls == CLASS_BAND {
            band_cnt += 1;
        }
        if on_recovery_terrain_sim(st, sim, ux, uy) {
            rec_allies += 1;
        }
        if (u.flags & unit_flag::CONFUSED) != 0 {
            conf_allies += 1;
        }
        ally_lv_sum += o.level as f32;
        let td = terrain_defence(sim.terrain_at(st, ux, uy));
        if td < 255 {
            tdef_sum += (td as f32) / 50.0;
        }
        if let Some(ref dm) = omap {
            let d = dm[uy * st.width + ux];
            if d < u16::MAX {
                obj_dist_sum += d as f32;
                obj_dist_cnt += 1;
            }
        }
    }

    let mut alive_enemies = 0u32;
    let mut cur_enemy_hp = 0i32;
    let mut boss_alive = 0.0f32;
    let mut boss_hp_frac = 0.0f32;
    let mut conf_enemies = 0u32;
    let mut enemy_lv_sum = 0.0f32;
    for s in PLAYER_SLOTS..UNIT_SLOTS {
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        alive_enemies += 1;
        let o = sim.officer_of(s as u8);
        cur_enemy_hp += o.hp as i32;
        enemy_lv_sum += o.level as f32;
        if (u.flags & unit_flag::CONFUSED) != 0 {
            conf_enemies += 1;
        }
        if s as u8 == ctx.boss_slot {
            boss_alive = 1.0;
            boss_hp_frac = (o.hp as f32 / max_hp(o).max(1) as f32).clamp(0.0, 1.0);
        }
    }

    let aa = alive_allies.max(1) as f32;
    let ae = alive_enemies.max(1) as f32;
    let init_allies = ctx.tracked_ours.len().max(1) as f32;

    // 0..7: Squad force & survival physics
    f[0] = (alive_allies as f32 / init_allies).clamp(0.0, 1.0);
    f[1] = (alive_enemies as f32 / 20.0).clamp(0.0, 1.0);
    f[2] = ((alive_allies as f32 / ae) * 0.5).clamp(0.0, 1.0);
    f[3] = if alive_allies > 0 { hp_frac_sum / aa } else { 0.0 };
    f[4] = if alive_allies > 0 { min_hp_frac } else { 0.0 };
    f[5] = if state.vip_dead_turn > 0 { 0.0 } else { vip_hp_frac };
    f[6] = vip_thr_ratio;
    f[7] = (lethal_allies as f32 / aa).clamp(0.0, 1.0);

    // 8..15: Combat, boss, MP, Band, terrain physics
    f[8] = if ctx.init_enemy_hp > 0 {
        (cur_enemy_hp as f32 / ctx.init_enemy_hp as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    f[9] = boss_alive;
    f[10] = boss_hp_frac;
    f[11] = if mp_casters > 0 { mp_frac_sum / mp_casters as f32 } else { 0.0 };
    f[12] = (band_cnt as f32 / 3.0).clamp(0.0, 1.0);
    f[13] = if mp_casters > 0 {
        (band_adj_casters as f32 / mp_casters as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    f[14] = (rec_allies as f32 / aa).clamp(0.0, 1.0);
    f[15] = ((conf_enemies as f32 / ae) - (conf_allies as f32 / aa)).clamp(-1.0, 1.0);

    // 16..23: Clock, kinematic pace, and escape physics
    let cur_turn = (inp.turn as usize) + (state.depth as usize);
    let t_lim = (inp.turn_limit as usize).max(1);
    let rem_t = t_lim.saturating_sub(cur_turn) as f32;
    let avg_obj_d = if obj_dist_cnt > 0 {
        obj_dist_sum / obj_dist_cnt as f32
    } else {
        0.0
    };
    f[16] = (cur_turn as f32 / t_lim as f32).clamp(0.0, 1.0);
    f[17] = (rem_t / 40.0).clamp(0.0, 1.0);
    f[18] = (1.0 - rem_t / 12.0).clamp(0.0, 1.0);
    f[19] = (avg_obj_d / 30.0).clamp(0.0, 1.0);
    f[20] = (avg_obj_d / (rem_t * 3.5).max(1.0)).clamp(0.0, 1.5) / 1.5;
    let has_exit = ctx.escape_map.is_some() && ctx.escape_reachable;
    f[21] = if has_exit { 1.0 } else { 0.0 };
    f[22] = if inp.exit_bonus_exp > inp.combat_bonus_exp && !inp.rout_victory_only {
        1.0
    } else {
        0.0
    };
    if let Some(ref emap) = ctx.escape_map {
        if has_exit && ctx.leader_slot != NONE && sim.units[ctx.leader_slot as usize].status == status::FIELD {
            let lu = &sim.units[ctx.leader_slot as usize];
            let de = emap[lu.y as usize * st.width + lu.x as usize];
            if de < u16::MAX {
                f[23] = (de as f32 / 30.0).clamp(0.0, 1.0);
            }
        }
    }

    // 24..31: Switches, duels, treasures, EXP, deaths, level diff, terrain defense, reinforcements
    let rem_sw = (ctx.victory_switch_mask & !state.triggered_switch_mask).count_ones();
    let tot_sw = ctx.victory_switch_mask.count_ones();
    f[24] = if tot_sw > 0 { rem_sw as f32 / tot_sw as f32 } else { 0.0 };
    let mut act_duels = 0u32;
    for d in &inp.duels {
        let es = d.enemy_slot as usize;
        if es >= PLAYER_SLOTS && es < UNIT_SLOTS && sim.units[es].status == status::FIELD {
            act_duels += 1;
        }
    }
    f[25] = (act_duels as f32 / 3.0).clamp(0.0, 1.0);
    let mut rem_tr = 0u32;
    for (ti, _) in inp.treasures.iter().enumerate() {
        if ti < 32 && ((state.triggered_switch_mask >> ti) & 1) == 0 {
            rem_tr += 1;
        }
    }
    f[26] = (rem_tr as f32 / 6.0).clamp(0.0, 1.0);
    let exp_delta = (cur_exp - init_exp).max(0) + state.duel_bonus_exp;
    f[27] = (exp_delta as f32 / 3000.0).clamp(0.0, 1.5) / 1.5;
    f[28] = (state.dead_ally_mask.count_ones() as f32 / 14.0).clamp(0.0, 1.0);
    let avg_a_lv = if alive_allies > 0 { ally_lv_sum / aa } else { 0.0 };
    let avg_e_lv = if alive_enemies > 0 { enemy_lv_sum / ae } else { 0.0 };
    f[29] = ((avg_a_lv - avg_e_lv) / 20.0).clamp(-1.0, 1.0);
    f[30] = if alive_allies > 0 { (tdef_sum / aa).clamp(0.0, 1.0) } else { 0.0 };
    let mut upcoming_reins = 0u32;
    for r in &inp.turn_reinforcements {
        if (r.turn as usize) > cur_turn {
            upcoming_reins += 1;
        }
    }
    f[31] = (upcoming_reins as f32 / 5.0).clamp(0.0, 1.0);

    f
}
