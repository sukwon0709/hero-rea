//! Formal Bounded Model Checking (Kani / CBMC) proof harnesses for the bit-exact MAIN.EXE engine.
//!
//! Run with: `cargo kani --manifest-path rust/Cargo.toml`
//!
//! Unlike randomized tests, each `#[kani::proof]` harness mathematically proves the property
//! across ALL symbolic bit-vectors in the stated domain (exhaustive SAT/SMT over CBMC).

use crate::engine::rules::{
    attack_power, combat_exp, defence_power, max_hp, max_mp, morale_loss, move_points,
    physical_damage, tactic_damage, tactic_succeeds, Rng,
};
use crate::engine::types::{ItemInfo, Officer, CLASS_COUNT, NONE, UNIT_SLOTS};

fn any_valid_officer() -> Officer {
    let cls: u8 = kani::any();
    kani::assume((cls as usize) < CLASS_COUNT);
    let level: u8 = kani::any();
    kani::assume(level >= 1 && level <= 99);
    let lead: u8 = kani::any();
    kani::assume(lead <= 100);
    let force: u8 = kani::any();
    kani::assume(force <= 100);
    let intel: u8 = kani::any();
    kani::assume(intel <= 100);
    let hp: u16 = kani::any();
    let exp: u8 = kani::any();
    kani::assume(exp < 100);
    Officer {
        lead,
        force,
        intel,
        hp,
        cls,
        level,
        exp,
        items: [NONE; 8],
    }
}

#[kani::proof]
fn proof_lcg_rng_no_panic_and_bounded() {
    let seed: u32 = kani::any();
    let n: i32 = kani::any();
    let mut rng = Rng::new(seed);
    let r = rng.rand(n);
    let m = n & 0xffff;
    if m == 0 {
        assert_eq!(r, 0);
        // Zero-modulus rand must not advance the LCG seed (MAIN.EXE 0cf5:48c4)
        assert_eq!(rng.seed, seed);
    } else {
        assert!(r >= 0 && r < m);
    }
}

#[kani::proof]
fn proof_officer_derived_stats_no_overflow_or_divzero() {
    let o = any_valid_officer();
    let morale: u8 = kani::any();
    kani::assume(morale <= 100);
    let items = [ItemInfo::default(); 256];

    let hp = max_hp(&o);
    let mp = max_mp(&o);
    let atk = attack_power(&o, morale, &items);
    let def = defence_power(&o, morale, &items);
    let mv = move_points(&o, &items);

    assert!(hp >= 300);
    assert!(mp <= 0x100);
    assert!(atk >= 1 && atk <= 0xffff);
    assert!(def >= 1 && def <= 0xffff);
    assert!(mv >= 3);
}

#[kani::proof]
fn proof_physical_damage_bounds_and_counter_monotonicity() {
    let attack: i32 = kani::any();
    kani::assume(attack >= 1 && attack <= 0xffff);
    let defence: i32 = kani::any();
    kani::assume(defence >= 1 && defence <= 0xffff);
    let a_cls: u8 = kani::any();
    let d_cls: u8 = kani::any();
    kani::assume((a_cls as usize) < CLASS_COUNT && (d_cls as usize) < CLASS_COUNT);
    let terrain: u8 = kani::any();
    kani::assume(terrain < 20);
    let hp: u16 = kani::any();
    kani::assume(hp >= 1);

    let direct = physical_damage(attack, defence, a_cls, d_cls, terrain, hp, false);
    let counter = physical_damage(attack, defence, a_cls, d_cls, terrain, hp, true);

    assert!(direct >= 1 && direct <= hp);
    assert!(counter >= 1 && counter <= hp);
    assert!(counter <= direct);
}

#[kani::proof]
fn proof_morale_loss_bounded_and_lethal_exact() {
    let kind: u8 = kani::any();
    kani::assume(kind <= 3);
    let hp: u16 = kani::any();
    kani::assume(hp >= 1);
    let dmg: u16 = kani::any();
    kani::assume(dmg <= hp);
    let lv: u8 = kani::any();
    kani::assume(lv >= 1 && lv <= 99);
    let morale: u8 = kani::any();
    kani::assume(morale <= 100);

    let loss = morale_loss(kind, dmg, hp, lv, morale);
    assert!(loss <= morale);
    if dmg == hp {
        assert_eq!(loss, morale);
    }
    if dmg > 0 && morale > 0 {
        assert!(loss >= 1);
    }
}

#[kani::proof]
fn proof_combat_exp_no_divzero_and_monotonic() {
    let is_player: bool = kani::any();
    let al: u8 = kani::any();
    let dl: u8 = kani::any();
    kani::assume(al >= 1 && al <= 99 && dl >= 1 && dl <= 99);
    let slot: u8 = kani::any();
    kani::assume((slot as usize) < UNIT_SLOTS);

    let hit = combat_exp(is_player, al, dl, false, slot);
    let kill = combat_exp(is_player, al, dl, true, slot);

    if !is_player {
        assert_eq!(hit, 0);
        assert_eq!(kill, 0);
    } else {
        assert!(hit >= 4 && hit <= 16);
        assert!(kill >= hit);
        if slot == 15 {
            assert!(kill >= 52);
        }
    }
}

#[kani::proof]
fn proof_tactic_damage_and_succeeds_bounded_no_panic() {
    let caster = any_valid_officer();
    let target = any_valid_officer();
    let kind: u8 = kani::any();
    kani::assume(kind >= 1 && kind <= 3);
    let element: u8 = kani::any();
    kani::assume(element <= 2);
    let power: u8 = kani::any();
    kani::assume(power <= 3);
    let terrain: u8 = kani::any();
    kani::assume(terrain < 20);
    let weather: u8 = kani::any();
    kani::assume(weather <= 5);
    let hp: u16 = kani::any();
    let seed: u32 = kani::any();
    let mut rng = Rng::new(seed);

    let dmg = tactic_damage(&mut rng, kind, element, power, &caster, &target, terrain, weather, hp);
    assert!(dmg <= hp);

    let divisor: u8 = kani::any();
    kani::assume(divisor >= 1 && divisor <= 8);
    let _ok = tactic_succeeds(&mut rng, &caster, &target, divisor);
}

#[kani::proof]
fn proof_terrain_tables_and_tactic_terrain_no_oob() {
    use crate::engine::rules::tactic_terrain_ok;
    use crate::engine::types::{move_cost, terrain_defence};

    let mt: usize = kani::any();
    kani::assume(mt < 4);
    let terrain: u8 = kani::any(); // ALL 256 possible u8 terrain bytes (including 0xff!)
    let element: u8 = kani::any();
    kani::assume(element < 3);

    let mc = move_cost(mt, terrain);
    let td = terrain_defence(terrain);
    let _ok = tactic_terrain_ok(element, terrain);

    // Every passable terrain has move_cost >= 1 (prevents infinite 0-cost BFS loops!)
    assert!(mc >= 1);
    // Out-of-table terrains (20..=254) MUST return impassable 0xff
    if terrain >= 20 && terrain < 255 {
        assert_eq!(mc, 0xff);
        assert_eq!(td, 0xff);
    }
}

#[kani::proof]
fn proof_nnue_v2_activation_sigmoid_and_prior_bounded() {
    use crate::planner::nnue::{leaky_relu, nnue_leaf_prior, nnue_playout_prior, NnueEval};

    // 1) LeakyReLU is always finite (even on NaN / +-Inf!) and preserves sign
    let x: f32 = kani::any();
    let r = leaky_relu(x);
    assert!(r.is_finite());
    if x.is_finite() && x >= 0.0 {
        assert!(r >= 0.0);
    }

    // 2) Bounded leaf & playout priors are ALWAYS finite & strictly inside proven safety intervals
    //    even if fed arbitrary NaN, +-Inf, or out-of-range f32 values!
    let w: f32 = kani::any();
    let s: f32 = kani::any();
    let e: f32 = kani::any();
    let nv = NnueEval {
        win_prob: w,
        surv_ratio: s,
        exp_norm: e,
    };
    let lp = nnue_leaf_prior(nv);
    assert!(lp.is_finite());
    assert!(lp >= -7_401.0 && lp <= 7_401.0);

    let pp = nnue_playout_prior(nv);
    assert!(pp.is_finite());
    assert!(pp >= -113_001.0 && pp <= 113_001.0);
    // Max possible swing (2 * 113_001 = 226_002) is strictly less than 1 win out of 7 seeds (342_857)!
    assert!(pp.abs() * 2.0 < 342_857.0);
}

#[kani::proof]
fn proof_rl_policy_reward_win_dominance_and_finite() {
    use crate::planner::rl_policy::{compute_episode_reward, RlEpisodeStats};

    let exp_w: i32 = kani::any();
    let exp_l: i32 = kani::any();
    let deaths: u16 = kani::any();
    let vip_dead: bool = kani::any();
    let exit_hi: bool = kani::any();
    let turns: u16 = kani::any();
    let limit: u16 = kani::any();
    kani::assume(exp_w >= 0 && exp_w <= 4000);
    kani::assume(exp_l >= 0 && exp_l <= 4000);
    kani::assume(deaths <= 14);
    kani::assume(limit >= 1 && limit <= 60 && turns <= limit);

    let win_st = RlEpisodeStats {
        won: true,
        won_by_exit: false,
        vip_dead: false,
        turns_played: turns,
        turn_limit: limit,
        raw_exp_gained: exp_w,
        ally_deaths: deaths,
        ..Default::default()
    };
    let loss_st = RlEpisodeStats {
        won: false,
        won_by_exit: false,
        vip_dead,
        turns_played: turns,
        turn_limit: limit,
        raw_exp_gained: exp_l,
        ally_deaths: deaths,
        enemy_hp_removed_frac: 1.0,
        exit_progress_frac: 1.0,
        ..Default::default()
    };

    let r_win = compute_episode_reward(&win_st, exit_hi);
    let r_loss = compute_episode_reward(&loss_st, exit_hi);
    assert!(r_win.is_finite());
    assert!(r_loss.is_finite());
    assert!(r_win > r_loss);
}

#[kani::proof]
fn proof_alphazero_horizon_3tier_dominance() {
    use crate::planner::rl_search::compute_horizon_eval;

    let exp_w: i32 = kani::any();
    let exp_a: i32 = kani::any();
    let exp_v: i32 = kani::any();
    let d_w: u16 = kani::any();
    let d_a: u16 = kani::any();
    let d_v: u16 = kani::any();
    let exit_hi: bool = kani::any();
    kani::assume(exp_w >= 0 && exp_w <= 6000);
    kani::assume(exp_a >= 0 && exp_a <= 6000);
    kani::assume(exp_v >= 0 && exp_v <= 6000);
    kani::assume(d_w <= 14 && d_a <= 14 && d_v <= 14);

    let r_win = compute_horizon_eval(true, false, false, false, exit_hi, exp_w, d_w, 0.0, 0.0, 0.0, 0.0);
    let r_alive_max = compute_horizon_eval(false, false, false, false, exit_hi, exp_a, d_a, 1.0, 1.0, 1.0, 1.0);
    let r_alive_min = compute_horizon_eval(false, false, false, false, exit_hi, 0, d_a, 0.0, 0.0, 0.0, 0.0);
    let r_vip_dead = compute_horizon_eval(false, false, true, false, exit_hi, exp_v, d_v, 1.0, 1.0, 1.0, 0.0);

    assert!(r_win.is_finite() && r_alive_max.is_finite() && r_alive_min.is_finite() && r_vip_dead.is_finite());
    assert!(r_win > r_alive_max);
    assert!(r_alive_min > r_vip_dead);
}

#[kani::proof]
fn proof_value_net_mcts_leaf_3tier_dominance() {
    use crate::planner::rl_value::blend_alive_value_eval;

    let p_alive: f64 = kani::any();
    let v_pred: f32 = kani::any();
    let alpha: f64 = kani::any();

    let blended = blend_alive_value_eval(p_alive, v_pred, alpha);
    assert!(blended.is_finite());
    assert!(blended >= -770.0 && blended <= 1400.0);
    // Universal separation from WIN (>= +1510) and VIP_DEAD (<= -900) even under NaN/Inf inputs!
    assert!(1510.0 > blended);
    assert!(blended > -900.0);
}



