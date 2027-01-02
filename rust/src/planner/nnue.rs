//! NNUE v2 Deep Multi-Head Tactical & 1599 Value Network (48 -> 64 LeakyReLU -> 32 LeakyReLU -> 3 Sigmoid).
//! Pure-Markov spatial + threat + corner-trap + resource + 1599 EXP features (~21 KB weights, <10µs inference).
//! Output heads:
//!   - `win_prob   ∈ (0, 1)`: predicted battle victory probability
//!   - `surv_ratio ∈ (0, 1)`: predicted fraction of allies surviving at battle end (anti-corner-hiding!)
//!   - `exp_norm   ∈ (0, 1)`: predicted normalized 1599 EXP efficiency for the battle

use crate::engine::ai::on_recovery_terrain_sim;
use crate::engine::rules::*;
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::sim::RolloutState;

pub const FEAT_DIM: usize = 48;
pub const H1_DIM: usize = 64;
pub const H2_DIM: usize = 32;
pub const OUT_DIM: usize = 3;

/// Set to `true` once trained weights are written into `nnue_weights.rs` by `verify/train_nnue_v2.rs`.
pub const IS_TRAINED: bool = super::nnue_weights::TRAINED;

#[derive(Clone, Copy, Debug)]
pub struct NnueEval {
    pub win_prob: f32,
    pub surv_ratio: f32,
    pub exp_norm: f32,
}

impl Default for NnueEval {
    fn default() -> Self {
        Self {
            win_prob: 0.5,
            surv_ratio: 0.5,
            exp_norm: 0.5,
        }
    }
}

#[inline]
pub fn leaky_relu(x: f32) -> f32 {
    if !x.is_finite() {
        return 0.0;
    }
    if x > 0.0 {
        x
    } else {
        0.05 * x
    }
}

#[inline]
pub fn sigmoid_safe(z: f32) -> f32 {
    let c = if z.is_finite() { z.clamp(-12.0, 12.0) } else { 0.0 };
    1.0 / (1.0 + (-c).exp())
}

/// Strictly bounded 1-turn leaf value prior in `[-7_400.0, +7_400.0]` for Coordinate Ascent.
#[inline]
pub fn nnue_leaf_prior(nv: NnueEval) -> f64 {
    let w = if nv.win_prob.is_finite() { nv.win_prob.clamp(0.0, 1.0) as f64 } else { 0.5 };
    let s = if nv.surv_ratio.is_finite() { nv.surv_ratio.clamp(0.0, 1.0) as f64 } else { 0.5 };
    let e = if nv.exp_norm.is_finite() { nv.exp_norm.clamp(0.0, 1.0) as f64 } else { 0.5 };
    (w - 0.5) * 9_000.0 + (s - 0.5) * 5_000.0 + (e - 0.5) * 800.0
}

/// Strictly bounded Pass-3 playout tie-breaker prior in `[-113_000.0, +113_000.0]`.
/// Max swing (`226_000`) is strictly less than 1 full-horizon win step on 7 seeds (`342_857`) -> NEVER overrides higher win rate!
#[inline]
pub fn nnue_playout_prior(nv: NnueEval) -> f64 {
    let w = if nv.win_prob.is_finite() { nv.win_prob.clamp(0.0, 1.0) as f64 } else { 0.5 };
    let s = if nv.surv_ratio.is_finite() { nv.surv_ratio.clamp(0.0, 1.0) as f64 } else { 0.5 };
    let e = if nv.exp_norm.is_finite() { nv.exp_norm.clamp(0.0, 1.0) as f64 } else { 0.5 };
    (w - 0.5) * 140_000.0 + (s - 0.5) * 70_000.0 + (e - 0.5) * 16_000.0
}

/// Extracts exact 48-dim pure-Markov state feature vector for NNUE v2 training & inference.
pub fn extract_features(node: &RolloutState, inp: &PlannerInput, ctx: &BattleCtx) -> [f32; FEAT_DIM] {
    let st = &inp.st;
    let sim = &node.sim;
    let mut f = [0.0f32; FEAT_DIM];

    let mut our_alive = 0usize;
    let mut our_combat_alive = 0usize;
    let mut our_hp_sum = 0.0f32;
    let mut our_max_hp_sum = 0.0f32;
    let mut our_lv_sum = 0.0f32;
    let mut our_mp_sum = 0.0f32;
    let mut our_def_sum = 0.0f32;
    let mut our_atk_sum = 0.0f32;
    let mut our_rec_cnt = 0usize;
    let mut our_x_sum = 0.0f32;
    let mut our_y_sum = 0.0f32;
    let mut vip_hp_ratio = 0.0f32;
    let mut vip_hp = 0.0f32;
    let mut vip_def = 0i32;
    let mut vip_cls = 0u8;
    let mut vip_x = 0.0f32;
    let mut vip_y = 0.0f32;
    let mut vip_alive = false;
    let mut vip_on_rec = 0.0f32;

    let mut our_slots: [u8; PLAYER_SLOTS] = [NONE; PLAYER_SLOTS];
    let mut band_pos: [(i32, i32); 4] = [(0, 0); 4];
    let mut band_cnt = 0usize;
    let mut healer_pos: [(i32, i32); 8] = [(0, 0); 8];
    let mut healer_cnt = 0usize;

    for s in 0..PLAYER_SLOTS {
        if !st.is_controllable(s as u8) {
            continue;
        }
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        let o = sim.officer_of(s as u8);
        let mh = max_hp(o).max(1) as f32;
        our_slots[our_alive] = s as u8;
        our_alive += 1;
        if o.cls != CLASS_BAND && o.cls != CLASS_SUPPLY {
            our_combat_alive += 1;
        }
        if o.cls == CLASS_BAND && band_cnt < 4 {
            band_pos[band_cnt] = (u.x as i32, u.y as i32);
            band_cnt += 1;
        }
        if (o.cls == CLASS_BAND || o.cls == CLASS_SUPPLY || o.cls == 15) && healer_cnt < 8 {
            healer_pos[healer_cnt] = (u.x as i32, u.y as i32);
            healer_cnt += 1;
        }
        our_hp_sum += o.hp as f32;
        our_max_hp_sum += mh;
        our_lv_sum += o.level as f32;
        our_mp_sum += u.mp as f32;
        our_atk_sum += attack_power(o, u.morale, &st.items).max(0) as f32;
        our_def_sum += terrain_defence(sim.terrain_at(st, u.x as usize, u.y as usize)) as f32;
        if on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize) {
            our_rec_cnt += 1;
        }
        our_x_sum += u.x as f32;
        our_y_sum += u.y as f32;
        if ctx.is_vip(s as u8) {
            vip_alive = true;
            vip_hp = o.hp as f32;
            vip_hp_ratio = (o.hp as f32) / mh;
            vip_def = defence_power(o, u.morale, &st.items);
            vip_cls = o.cls;
            vip_x = u.x as f32;
            vip_y = u.y as f32;
            if on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize) {
                vip_on_rec = 1.0;
            }
        }
    }

    let mut foe_alive = 0usize;
    let mut foe_hp_sum = 0.0f32;
    let mut foe_max_hp_sum = 0.0f32;
    let mut foe_lv_sum = 0.0f32;
    let mut foe_charging = 0usize;
    let mut foe_confused = 0usize;
    let mut min_foe_vip_dist = 30.0f32;
    let mut foes_near_vip = 0usize;
    let mut vip_threat_cnt = 0usize;
    let mut vip_incoming_dmg = 0.0f32;
    let mut boss_hp_ratio = 0.0f32;
    let mut boss_on_rec = 0.0f32;
    let mut boss_atk_val = 0.0f32;
    let mut boss_x = -1i32;
    let mut boss_y = -1i32;
    let mut sb_healthy = 0.0f32;

    // Track per-ally worst 1-turn incoming damage estimate
    let mut ally_inc_dmg = [0.0f32; PLAYER_SLOTS];

    for s in PLAYER_SLOTS..UNIT_SLOTS {
        let u = &sim.units[s];
        if u.status != status::FIELD {
            continue;
        }
        let o = sim.officer_of(s as u8);
        let mh = max_hp(o).max(1) as f32;
        foe_alive += 1;
        foe_hp_sum += o.hp as f32;
        foe_max_hp_sum += mh;
        foe_lv_sum += o.level as f32;
        let is_conf = (u.flags & unit_flag::CONFUSED) != 0;
        let is_active = !is_conf && u.mode != ai_mode::HOLD && u.mode != ai_mode::WAIT;
        if is_conf {
            foe_confused += 1;
        } else if is_active {
            foe_charging += 1;
        }
        let f_atk = attack_power(o, u.morale, &st.items);
        let f_reach = (move_points(o, &st.items) as i32) + if o.cls >= 3 && o.cls <= 5 { 2 } else { 1 };
        if vip_alive {
            let d = (u.x as f32 - vip_x).abs() + (u.y as f32 - vip_y).abs();
            if d < min_foe_vip_dist {
                min_foe_vip_dist = d;
            }
            if d <= 5.0 {
                foes_near_vip += 1;
            }
            if !is_conf && d <= f_reach as f32 {
                vip_threat_cnt += 1;
                let est = ((f_atk - vip_def).max(30) as f32) * if o.cls == vip_cls { 1.0 } else { 1.05 };
                vip_incoming_dmg += est;
            }
        }
        if !is_conf {
            for k in 0..our_alive {
                let aslot = our_slots[k] as usize;
                let au = &sim.units[aslot];
                let d = (u.x as i32 - au.x as i32).abs() + (u.y as i32 - au.y as i32).abs();
                if d <= f_reach {
                    let ao = sim.officer_of(aslot as u8);
                    let adef = defence_power(ao, au.morale, &st.items);
                    ally_inc_dmg[k] += (f_atk - adef).max(25) as f32;
                }
            }
        }
        if s as u8 == ctx.boss_slot {
            boss_hp_ratio = (o.hp as f32) / mh;
            boss_atk_val = f_atk.max(0) as f32;
            boss_x = u.x as i32;
            boss_y = u.y as i32;
            if on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize) {
                boss_on_rec = 1.0;
            }
        }
        if s as u8 == ctx.sandbag_slot && (o.hp as f32) / mh >= 0.25 {
            sb_healthy = 1.0;
        }
    }

    let our_n = (our_alive as f32).max(1.0);
    let foe_n = (foe_alive as f32).max(1.0);
    let our_avg_lv = our_lv_sum / our_n;
    let foe_avg_lv = foe_lv_sum / foe_n;
    let cx = our_x_sum / our_n;
    let cy = our_y_sum / our_n;

    // Spatial cohesion, fragmentation, Band MP coverage, lethal ally count, boss dist
    let mut spread_sum = 0.0f32;
    let mut max_spread = 0.0f32;
    let mut allies_near_vip = 0usize;
    let mut allies_lethal = 0usize;
    let mut allies_adj_band = 0usize;
    let mut min_ally_boss_dist = 30.0f32;

    for k in 0..our_alive {
        let s = our_slots[k] as usize;
        let u = &sim.units[s];
        let o = sim.officer_of(s as u8);
        let ds = (u.x as f32 - cx).abs() + (u.y as f32 - cy).abs();
        spread_sum += ds;
        if ds > max_spread {
            max_spread = ds;
        }
        if ally_inc_dmg[k] >= (o.hp as f32) {
            allies_lethal += 1;
        }
        if vip_alive && !ctx.is_vip(s as u8) {
            let dv = (u.x as f32 - vip_x).abs() + (u.y as f32 - vip_y).abs();
            if dv <= 4.0 {
                allies_near_vip += 1;
            }
        }
        for b in 0..band_cnt {
            let db = (u.x as i32 - band_pos[b].0).abs() + (u.y as i32 - band_pos[b].1).abs();
            if db == 1 {
                allies_adj_band += 1;
                break;
            }
        }
        if boss_x >= 0 {
            let dboss = ((u.x as i32 - boss_x).abs() + (u.y as i32 - boss_y).abs()) as f32;
            if dboss < min_ally_boss_dist {
                min_ally_boss_dist = dboss;
            }
        }
    }

    let vip_dist_centroid = if vip_alive {
        (vip_x - cx).abs() + (vip_y - cy).abs()
    } else {
        20.0
    };
    let vip_edge_dist = if vip_alive {
        let wx = vip_x.min((st.width.saturating_sub(1) as f32) - vip_x);
        let wy = vip_y.min((st.height.saturating_sub(1) as f32) - vip_y);
        wx.min(wy).max(0.0)
    } else {
        0.0
    };
    let mut vip_healer_dist = 15.0f32;
    if vip_alive {
        for h in 0..healer_cnt {
            let dh = ((vip_x as i32 - healer_pos[h].0).abs() + (vip_y as i32 - healer_pos[h].1).abs()) as f32;
            if dh < vip_healer_dist {
                vip_healer_dist = dh;
            }
        }
    }

    let rem_t = (ctx.rem_turns - node.depth as i32).max(0) as f32;
    let turn_lim = (inp.turn_limit as f32).max(1.0);
    let rein_pending: f32 = inp
        .turn_reinforcements
        .iter()
        .filter(|r| (r.turn as i32) > (inp.turn as i32 + node.depth as i32))
        .map(|r| r.spawn_count as f32)
        .sum();

    let mut esc_raw_mp = 0xffffu16;
    if let Some(ref emap) = ctx.escape_map {
        for &os in &ctx.tracked_ours {
            if ctx.can_trigger_exit(inp, os) && sim.units[os as usize].status == status::FIELD {
                let u = &sim.units[os as usize];
                let d = emap[(u.y as usize) * st.width + (u.x as usize)];
                if d < esc_raw_mp {
                    esc_raw_mp = d;
                }
            }
        }
    }
    let esc_reachable = esc_raw_mp < 0xffff;
    let esc_dist = if esc_reachable { (esc_raw_mp as f32) / 30.0 } else { 1.0 };
    let esc_turns = if esc_reachable { ((esc_raw_mp as f32) / 4.5).ceil() } else { 40.0 };

    // Base 32 features (compatible with v1 ordering)
    f[0] = (our_alive as f32) / 15.0;
    f[1] = (foe_alive as f32) / 30.0;
    f[2] = (our_alive as f32) / ((our_alive + foe_alive).max(1) as f32);
    f[3] = our_hp_sum / our_max_hp_sum.max(1.0);
    f[4] = foe_hp_sum / foe_max_hp_sum.max(1.0);
    f[5] = (our_hp_sum / (our_hp_sum + foe_hp_sum).max(1.0)).clamp(0.0, 1.0);
    f[6] = ((our_avg_lv - foe_avg_lv) / 25.0).clamp(-1.0, 1.0);
    f[7] = (our_avg_lv / 60.0).clamp(0.0, 1.5);
    f[8] = vip_hp_ratio;
    f[9] = node.vip_min_hp_ratio;
    f[10] = vip_on_rec;
    f[11] = (min_foe_vip_dist / 15.0).clamp(0.0, 1.0);
    f[12] = (foes_near_vip as f32) / 6.0;
    f[13] = (allies_near_vip as f32) / 6.0;
    f[14] = (vip_dist_centroid / 15.0).clamp(0.0, 1.5);
    f[15] = ((spread_sum / our_n) / 12.0).clamp(0.0, 1.5);
    f[16] = (our_def_sum / (our_n * 30.0)).clamp(0.0, 1.0);
    f[17] = (our_rec_cnt as f32) / our_n;
    f[18] = (our_mp_sum / (our_n * 80.0)).clamp(0.0, 1.5);
    f[19] = (ctx.total_team_hp_items.saturating_sub(node.items_used as usize) as f32 / 25.0).clamp(0.0, 1.5);
    f[20] = if ctx.has_band_unit { 1.0 } else { 0.0 };
    f[21] = if ctx.has_area_heal { 1.0 } else { 0.0 };
    f[22] = (foe_charging as f32) / foe_n;
    f[23] = (foe_confused as f32) / foe_n;
    f[24] = boss_hp_ratio;
    f[25] = boss_on_rec;
    f[26] = if ctx.boss_actively_charging { 1.0 } else { 0.0 };
    f[27] = (rem_t / turn_lim).clamp(0.0, 1.0);
    f[28] = ctx.pace_ratio.clamp(0.0, 2.0) * 0.5;
    f[29] = (rein_pending / 20.0).clamp(0.0, 1.5);
    f[30] = if inp.rout_victory_only { 1.0 } else { 0.0 };
    f[31] = esc_dist.clamp(0.0, 1.5);

    // Extended 16 NNUE v2 tactical, corner-trap, lethality, and 1599 features
    f[32] = ((vip_threat_cnt as f32) / 5.0).clamp(0.0, 1.5);
    f[33] = if vip_alive { (vip_incoming_dmg / vip_hp.max(1.0)).clamp(0.0, 2.0) } else { 2.0 };
    f[34] = (allies_lethal as f32) / our_n;
    f[35] = (vip_edge_dist / 6.0).clamp(0.0, 1.5);
    f[36] = (vip_healer_dist / 12.0).clamp(0.0, 1.5);
    f[37] = (max_spread / 15.0).clamp(0.0, 1.5);
    f[38] = (our_combat_alive as f32) / our_n;
    f[39] = (our_atk_sum / (foe_hp_sum * 0.2).max(100.0)).clamp(0.0, 2.0);
    f[40] = (1.0 - foe_hp_sum / foe_max_hp_sum.max(1.0)).clamp(0.0, 1.0);
    f[41] = (min_ally_boss_dist / 25.0).clamp(0.0, 1.5);
    f[42] = (boss_atk_val / (our_max_hp_sum / our_n).max(100.0)).clamp(0.0, 2.0);
    f[43] = if esc_reachable { 1.0 } else { 0.0 };
    f[44] = if esc_reachable { (esc_turns / rem_t.max(1.0)).clamp(0.0, 2.0) } else { 1.0 };
    f[45] = (allies_adj_band as f32) / our_n;
    f[46] = (node.weighted_exp_gained / ((node.depth.max(1) as f32) * our_n * 12.0).max(1.0)).clamp(0.0, 2.0);
    f[47] = sb_healthy;

    f
}

/// Fast 3-layer Multi-Head NNUE v2 inference (48 -> 64 LeakyReLU -> 32 LeakyReLU -> 3 Sigmoid).
/// Strictly bounded in `[0.0, 1.0]^3`, NaN-free, panic-free (verified by Kani Proof #8).
pub fn evaluate_features_multi(f: &[f32; FEAT_DIM]) -> NnueEval {
    use super::nnue_weights::*;
    if !TRAINED {
        return NnueEval::default();
    }
    let mut h1 = [0.0f32; H1_DIM];
    for j in 0..H1_DIM {
        let mut acc = B1[j];
        let row = j * FEAT_DIM;
        for i in 0..FEAT_DIM {
            let fi = if f[i].is_finite() { f[i].clamp(-4.0, 4.0) } else { 0.0 };
            acc += W1[row + i] * fi;
        }
        h1[j] = leaky_relu(acc);
    }
    let mut h2 = [0.0f32; H2_DIM];
    for j in 0..H2_DIM {
        let mut acc = B2[j];
        let row = j * H1_DIM;
        for i in 0..H1_DIM {
            acc += W2[row + i] * h1[i];
        }
        h2[j] = leaky_relu(acc);
    }
    let mut out = [0.0f32; OUT_DIM];
    for k in 0..OUT_DIM {
        let mut logit = B3[k];
        let row = k * H2_DIM;
        for j in 0..H2_DIM {
            logit += W3[row + j] * h2[j];
        }
        out[k] = sigmoid_safe(logit);
    }
    NnueEval {
        win_prob: out[0],
        surv_ratio: out[1],
        exp_norm: out[2],
    }
}

/// Scalar win-probability helper for backwards compatibility.
#[inline]
pub fn evaluate_features(f: &[f32; FEAT_DIM]) -> f32 {
    evaluate_features_multi(f).win_prob
}

#[inline]
pub fn evaluate_state_multi(node: &RolloutState, inp: &PlannerInput, ctx: &BattleCtx) -> NnueEval {
    let feats = extract_features(node, inp, ctx);
    evaluate_features_multi(&feats)
}

#[inline]
pub fn evaluate_state(node: &RolloutState, inp: &PlannerInput, ctx: &BattleCtx) -> f32 {
    evaluate_state_multi(node, inp, ctx).win_prob
}
