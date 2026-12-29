//! Phase 3 Lightweight NNUE-style Value Function (32 -> 24 ReLU -> 1 Sigmoid).
//! Pure-Markov spatial + resource + tempo features (~3 KB weights, <2µs inference).
//! Trained offline on clean high-speed Rust/WASM self-play campaign trajectories!

use crate::engine::ai::on_recovery_terrain_sim;
use crate::engine::rules::*;
use crate::engine::types::*;
use crate::planner::context::*;
use crate::planner::sim::RolloutState;

pub const FEAT_DIM: usize = 32;
pub const HIDDEN_DIM: usize = 24;

/// Set to `true` once trained weights are written into `nnue_weights.rs` by the Phase 3 trainer.
pub const IS_TRAINED: bool = super::nnue_weights::TRAINED;

/// Extracts exact 32-dim pure-Markov state feature vector for NNUE training & inference.
pub fn extract_features(node: &RolloutState, inp: &PlannerInput, ctx: &BattleCtx) -> [f32; FEAT_DIM] {
    let st = &inp.st;
    let sim = &node.sim;
    let mut f = [0.0f32; FEAT_DIM];

    let mut our_alive = 0usize;
    let mut our_hp_sum = 0.0f32;
    let mut our_max_hp_sum = 0.0f32;
    let mut our_lv_sum = 0.0f32;
    let mut our_mp_sum = 0.0f32;
    let mut our_def_sum = 0.0f32;
    let mut our_rec_cnt = 0usize;
    let mut our_x_sum = 0.0f32;
    let mut our_y_sum = 0.0f32;
    let mut vip_hp_ratio = 0.0f32;
    let mut vip_x = 0.0f32;
    let mut vip_y = 0.0f32;
    let mut vip_alive = false;
    let mut vip_on_rec = 0.0f32;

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
        our_alive += 1;
        our_hp_sum += o.hp as f32;
        our_max_hp_sum += mh;
        our_lv_sum += o.level as f32;
        our_mp_sum += u.mp as f32;
        our_def_sum += terrain_defence(sim.terrain_at(st, u.x as usize, u.y as usize)) as f32;
        if on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize) {
            our_rec_cnt += 1;
        }
        our_x_sum += u.x as f32;
        our_y_sum += u.y as f32;
        if ctx.is_vip(s as u8) {
            vip_alive = true;
            vip_hp_ratio = (o.hp as f32) / mh;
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
    let mut boss_hp_ratio = 0.0f32;
    let mut boss_on_rec = 0.0f32;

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
        if (u.flags & unit_flag::CONFUSED) != 0 {
            foe_confused += 1;
        } else if u.mode != ai_mode::HOLD && u.mode != ai_mode::WAIT {
            foe_charging += 1;
        }
        if vip_alive {
            let d = (u.x as f32 - vip_x).abs() + (u.y as f32 - vip_y).abs();
            if d < min_foe_vip_dist {
                min_foe_vip_dist = d;
            }
            if d <= 5.0 {
                foes_near_vip += 1;
            }
        }
        if s as u8 == ctx.boss_slot {
            boss_hp_ratio = (o.hp as f32) / mh;
            if on_recovery_terrain_sim(st, sim, u.x as usize, u.y as usize) {
                boss_on_rec = 1.0;
            }
        }
    }

    let our_n = (our_alive as f32).max(1.0);
    let foe_n = (foe_alive as f32).max(1.0);
    let our_avg_lv = our_lv_sum / our_n;
    let foe_avg_lv = foe_lv_sum / foe_n;
    let cx = our_x_sum / our_n;
    let cy = our_y_sum / our_n;

    // Spatial cohesion & VIP escort distance (captures corner traps!)
    let mut spread_sum = 0.0f32;
    let mut allies_near_vip = 0usize;
    for s in 0..PLAYER_SLOTS {
        if !st.is_controllable(s as u8) || sim.units[s].status != status::FIELD {
            continue;
        }
        let u = &sim.units[s];
        spread_sum += (u.x as f32 - cx).abs() + (u.y as f32 - cy).abs();
        if vip_alive && !ctx.is_vip(s as u8) {
            let dv = (u.x as f32 - vip_x).abs() + (u.y as f32 - vip_y).abs();
            if dv <= 4.0 {
                allies_near_vip += 1;
            }
        }
    }
    let vip_dist_centroid = if vip_alive {
        (vip_x - cx).abs() + (vip_y - cy).abs()
    } else {
        20.0
    };

    let rem_t = (ctx.rem_turns - node.depth as i32).max(0) as f32;
    let turn_lim = (inp.turn_limit as f32).max(1.0);
    let rein_pending: f32 = inp
        .turn_reinforcements
        .iter()
        .filter(|r| (r.turn as i32) > (inp.turn as i32 + node.depth as i32))
        .map(|r| r.spawn_count as f32)
        .sum();

    let esc_dist = if let Some(ref emap) = ctx.escape_map {
        let mut best_d = 0xffffu16;
        for &os in &ctx.tracked_ours {
            if ctx.can_trigger_exit(inp, os) && sim.units[os as usize].status == status::FIELD {
                let u = &sim.units[os as usize];
                let d = emap[(u.y as usize) * st.width + (u.x as usize)];
                if d < best_d {
                    best_d = d;
                }
            }
        }
        if best_d < 0xffff { (best_d as f32) / 30.0 } else { 1.0 }
    } else {
        1.0
    };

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

    f
}

/// Fast 2-layer NNUE MLP inference (32 -> 24 ReLU -> 1 Sigmoid), returns win probability in (0, 1).
pub fn evaluate_features(f: &[f32; FEAT_DIM]) -> f32 {
    use super::nnue_weights::*;
    if !TRAINED {
        return 0.5;
    }
    let mut h = [0.0f32; HIDDEN_DIM];
    for j in 0..HIDDEN_DIM {
        let mut acc = B1[j];
        let row = j * FEAT_DIM;
        for i in 0..FEAT_DIM {
            acc += W1[row + i] * f[i];
        }
        h[j] = if acc > 0.0 { acc } else { 0.0 };
    }
    let mut logit = B2;
    for j in 0..HIDDEN_DIM {
        logit += W2[j] * h[j];
    }
    1.0 / (1.0 + (-logit.clamp(-12.0, 12.0)).exp())
}

#[inline]
pub fn evaluate_state(node: &RolloutState, inp: &PlannerInput, ctx: &BattleCtx) -> f32 {
    let feats = extract_features(node, inp, ctx);
    evaluate_features(&feats)
}
